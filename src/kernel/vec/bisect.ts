// SM9: PROBE_SENTENCE-gated bounded bisection for filler batches.
//
// When a batch fails with HTTP `400`, `413`, `500`, or `truncated`:
// - Sends ONE known-good text (`PROBE_SENTENCE`) to distinguish server/config faults from bad texts.
// - Probe fails -> `{ ok: false, fault: "server" }` (no text strikes, stop immediately).
// - Probe passes -> bisects the batch to completion (even when every text fails); every single-item
//   failure is reported in `refusedIndices` so the filler can count strikes and quarantine bad texts.
// - If bisect ends with refusals after the last success, asks `PROBE_SENTENCE` once more: if the
//   server died mid-batch, drops those trailing refusals, keeps succeeded vectors, and sets `serverFault`.
// - Total requests made are strictly bounded to `2 * inputs.length + 2`.

import {
  embedOnce,
  FILLER_TIMEOUT_MS,
  type EmbedCallOptions,
  type EmbedderEndpoint,
  type EmbedderError,
} from "./embedder";
import { PROBE_SENTENCE } from "./models";

export type BisectBatchResult =
  | {
      readonly ok: true;
      readonly vectors: readonly (Float32Array | null)[];
      readonly dim: number;
      readonly refusedIndices: readonly number[];
      readonly digest: string | null;
      readonly requestsMade: number;
      readonly serverFault: EmbedderError | null;
    }
  | {
      readonly ok: false;
      /** `server` means the probe or a non-bisectable transport/config error failed — no text strikes. */
      readonly fault: "server";
      readonly error: EmbedderError;
      readonly requestsMade: number;
    };

function isBisectable(err: EmbedderError): boolean {
  return err.kind === "truncated" || (err.kind === "http_status" && (err.status === 400 || err.status === 413 || err.status === 500));
}

export async function embedBatchBisected(
  endpoint: EmbedderEndpoint,
  inputs: readonly string[],
  options: EmbedCallOptions = {},
): Promise<BisectBatchResult> {
  if (inputs.length === 0) {
    return { ok: false, fault: "server", error: { kind: "invalid_endpoint" }, requestsMade: 0 };
  }

  const deadlineAt = Date.now() + (options.timeoutMs ?? FILLER_TIMEOUT_MS);
  const maxRequests = 2 * inputs.length + 2;
  const vectors: (Float32Array | null)[] = new Array(inputs.length).fill(null);
  const refusals: { index: number; order: number }[] = [];
  let dim: number | null = endpoint.expectedDim ?? null;
  let digest: string | null = null;
  let requestsMade = 0;
  let probeChecked = false;
  let serverFault: EmbedderError | null = null;
  let opSeq = 0;
  let lastSuccessOrder = 0;
  let lastRefusalOrder = 0;

  const callWithBudget = async (slice: readonly string[], isProbe: boolean) => {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) return { ok: false as const, error: { kind: "timeout" as const } };
    if (!isProbe && options.beforeSend !== undefined) {
      const allowed = await options.beforeSend();
      if (!allowed) return { ok: false as const, error: { kind: "aborted" as const } };
    }
    requestsMade++;
    return embedOnce(endpoint, slice, { timeoutMs: remainingMs, signal: options.signal });
  };

  // Initial whole-batch attempt.
  const first = await callWithBudget(inputs, false);
  if (first.ok) {
    return {
      ok: true,
      vectors: first.vectors,
      dim: first.dim,
      refusedIndices: [],
      digest: first.digest,
      requestsMade,
      serverFault: null,
    };
  }

  if (!isBisectable(first.error)) {
    return { ok: false, fault: "server", error: first.error, requestsMade };
  }

  // Ask ONE known-good sentence to tell server/config fault from bad input text(s).
  const probe = await callWithBudget([PROBE_SENTENCE], true);
  if (!probe.ok) {
    return { ok: false, fault: "server", error: probe.error, requestsMade };
  }
  probeChecked = true;
  if (dim === null) dim = probe.dim;
  else if (probe.dim !== dim) {
    return { ok: false, fault: "server", error: { kind: "dim_mismatch" }, requestsMade };
  }
  if (probe.digest !== null) digest = probe.digest;

  // Single-item batch already known to fail while probe passed: refuse it directly.
  if (inputs.length === 1) {
    return {
      ok: true,
      vectors: [null],
      dim,
      refusedIndices: [0],
      digest,
      requestsMade,
      serverFault: null,
    };
  }

  // Probe passed: bisect all sub-ranges to completion.
  const runRange = async (start: number, end: number): Promise<boolean> => {
    if (requestsMade >= maxRequests - 1) {
      serverFault = { kind: "timeout" };
      return false;
    }
    const slice = inputs.slice(start, end);
    const res = await callWithBudget(slice, false);
    if (res.ok) {
      if (res.dim !== dim) {
        serverFault = { kind: "dim_mismatch" };
        return false;
      }
      if (digest === null && res.digest !== null) digest = res.digest;
      for (let i = 0; i < res.vectors.length; i++) {
        vectors[start + i] = res.vectors[i]!;
      }
      lastSuccessOrder = ++opSeq;
      return true;
    }

    if (!isBisectable(res.error)) {
      serverFault = res.error;
      return false;
    }
    if (slice.length === 1) {
      const order = ++opSeq;
      lastRefusalOrder = order;
      refusals.push({ index: start, order });
      return true;
    }
    const mid = start + Math.floor(slice.length / 2);
    if (!(await runRange(start, mid))) return false;
    return runRange(mid, end);
  };

  const mid = Math.floor(inputs.length / 2);
  if (probeChecked) {
    const leftOk = await runRange(0, mid);
    if (leftOk) await runRange(mid, inputs.length);
  }

  // If `beforeSend` aborted mid-bisection, stop immediately without sending a trailing probe or returning partial results.
  if (serverFault !== null && (serverFault as EmbedderError).kind === "aborted") {
    return {
      ok: false,
      fault: "server",
      error: serverFault,
      requestsMade,
    };
  }

  // If bisect ended with refusals after the last success, confirm the server is still healthy.
  let keptRefusals = refusals;
  if (refusals.length > 0 && lastRefusalOrder > lastSuccessOrder) {
    const confirm = await callWithBudget([PROBE_SENTENCE], true);
    if (!confirm.ok) {
      serverFault = confirm.error;
      keptRefusals = refusals.filter(r => r.order < lastSuccessOrder);
    }
  }

  const refusedIndices = keptRefusals.map(r => r.index);
  const anySucceeded = vectors.some(v => v !== null);
  if (!anySucceeded && refusedIndices.length === 0) {
    return {
      ok: false,
      fault: "server",
      error: serverFault ?? { kind: "invalid_response" },
      requestsMade,
    };
  }

  return {
    ok: true,
    vectors,
    dim: dim!,
    refusedIndices,
    digest,
    requestsMade,
    serverFault,
  };
}
