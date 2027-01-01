// SM8b, SM8c, SM9, SM11: pure single-shot embedding protocol client (Ollama `/api/embed` and
// OpenAI-compatible `/v1/embeddings`).
//
// - No backoff and no strike counters here (waiting and strikes belong to the filler in e5).
// - No user-facing prose strings here (returns typed state and error kinds only).
// - Address validation/DNS pinning lives in `./address.ts`, bounded HTTP in `./http.ts`, and
//   `PROBE_SENTENCE`-gated filler bisection in `./bisect.ts`.

import type http from "node:http";
import {
  classifyIpAddress,
  resolveTargets,
  type AddressClass,
  type EmbedderEndpoint,
  type EmbedderError,
  type EmbedderErrorKind,
  type EmbedderProtocol,
} from "./address";
import { sendHttpWithFallback } from "./http";
import { MAX_EMBED_DIM, validateVector } from "./quantize";

export {
  classifyIpAddress,
  type AddressClass,
  type EmbedderEndpoint,
  type EmbedderError,
  type EmbedderErrorKind,
  type EmbedderProtocol,
};

/** Structured runtime status snapshot (no user-facing sentences, keys, bodies, or text). */
export interface EmbedderState {
  readonly enabled: boolean;
  readonly state: "off" | "ready" | "unavailable";
  readonly lastErrorKind: EmbedderErrorKind | null;
  readonly lastErrorStatus: number | null;
  readonly lastErrorAt: string | null;
  readonly lastOkAt: string | null;
  readonly modelId: string | null;
  readonly dim: number | null;
  readonly calibrated: boolean;
  readonly leavesMachine: boolean;
}

export interface EmbedCallOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Optional guard invoked right before sending note-text requests (skipped for `PROBE_SENTENCE`). */
  readonly beforeSend?: () => Promise<boolean> | boolean;
}

export type EmbedResult =
  | {
      readonly ok: true;
      readonly vectors: readonly Float32Array[];
      readonly dim: number;
      readonly digest: string | null;
      readonly model: string | null;
      readonly leavesMachine: boolean;
    }
  | {
      readonly ok: false;
      readonly error: EmbedderError;
    };

/** Hard global ceiling for any single embedding response body after decoding (64 MiB). */
export const MAX_RESPONSE_BYTES_CAP = 64 * 1024 * 1024;

/** Per-number byte budget: servers printing float32 as double emit ~22 chars + comma/space. */
export const BYTES_PER_VECTOR_NUMBER = 32;

/** JSON envelope overhead allowed beyond vector numbers. */
export const RESPONSE_ENVELOPE_BYTES = 64 * 1024;

/** Default interactive query deadline (SM8c: 5 s from asking). */
export const QUERY_TIMEOUT_MS = 5_000;

/** Default filler batch deadline. */
export const FILLER_TIMEOUT_MS = 30_000;

/** Default pre-check input character cap (passages from `passages.ts` are <= 1,500 cp). */
export const DEFAULT_MAX_INPUT_CHARS = 12_000;

/** Maximum `Retry-After` hint accepted from a server (60 s). */
export const MAX_RETRY_AFTER_MS = 60_000;

/** Printable ASCII without whitespace/CTL allowed in bearer API keys. */
const INVALID_API_KEY_CHAR = /[^\x21-\x7e]/;

/** Computes the decoded response byte ceiling for a batch and expected dimension. */
export function maxResponseBytesFor(batchSize: number, expectedDim?: number | null): number {
  const safeBatch = Number.isFinite(batchSize) ? Math.max(1, Math.floor(batchSize)) : 1;
  const dim = expectedDim !== undefined && expectedDim !== null && expectedDim >= 1 && expectedDim <= MAX_EMBED_DIM
    ? expectedDim
    : MAX_EMBED_DIM;
  return Math.min(MAX_RESPONSE_BYTES_CAP, safeBatch * dim * BYTES_PER_VECTOR_NUMBER + RESPONSE_ENVELOPE_BYTES);
}

function parseRetryAfterMs(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (!Number.isFinite(secs) || secs < 0) return undefined;
    return Math.min(MAX_RETRY_AFTER_MS, secs * 1_000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    return delta <= 0 ? 0 : Math.min(MAX_RETRY_AFTER_MS, Math.ceil(delta));
  }
  return undefined;
}

function isJsonContentType(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const media = raw.split(";", 1)[0]!.trim().toLowerCase();
  return media === "application/json";
}

function classifyHttpError(
  status: number,
  body: string,
  headers: http.IncomingHttpHeaders,
  contentType: string | undefined,
): EmbedderError {
  const retryAfterRaw = typeof headers["retry-after"] === "string" ? headers["retry-after"] : undefined;
  const retryAfterMs = status === 429 || status === 503 ? parseRetryAfterMs(retryAfterRaw) : undefined;

  if (status === 400 && body.length > 0 && isJsonContentType(contentType)) {
    try {
      const parsed: unknown = JSON.parse(body);
      if (typeof parsed === "object" && parsed !== null) {
        const rawErr = (parsed as Record<string, unknown>).error;
        const rawMsg =
          typeof rawErr === "string"
            ? rawErr
            : typeof rawErr === "object" && rawErr !== null && typeof (rawErr as Record<string, unknown>).message === "string"
              ? ((rawErr as Record<string, unknown>).message as string)
              : "";
        const msg = rawMsg.slice(0, 1024);
        if (/context length|exceeds.{0,64}length|too long|token limit|input length/i.test(msg)) {
          return { kind: "truncated", status };
        }
      }
    } catch {
      // Discard malformed error bodies; never propagate them.
    }
  }

  return retryAfterMs !== undefined ? { kind: "http_status", status, retryAfterMs } : { kind: "http_status", status };
}

function toFloat32Vector(raw: unknown, expectedDim: number | null): { ok: true; vec: Float32Array; dim: number } | { ok: false; kind: EmbedderErrorKind } {
  if (!Array.isArray(raw)) return { ok: false, kind: "invalid_response" };
  const check = validateVector(raw, expectedDim);
  if (!check.ok) return { ok: false, kind: check.kind };
  const out = new Float32Array(check.dim);
  for (let i = 0; i < check.dim; i++) {
    out[i] = Math.fround(raw[i]!);
  }
  return { ok: true, vec: out, dim: check.dim };
}

function parseOllamaResponse(body: string, batchSize: number, expectedDim: number | null): EmbedResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ok: false, error: { kind: "invalid_response" } };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: { kind: "invalid_response" } };
  }
  const obj = parsed as Record<string, unknown>;
  const rawEmbeddings = obj.embeddings;
  if (!Array.isArray(rawEmbeddings)) return { ok: false, error: { kind: "invalid_response" } };
  if (rawEmbeddings.length !== batchSize) return { ok: false, error: { kind: "count_mismatch" } };

  let dim: number | null = expectedDim;
  const vectors: Float32Array[] = [];
  for (const item of rawEmbeddings) {
    const converted = toFloat32Vector(item, dim);
    if (!converted.ok) return { ok: false, error: { kind: converted.kind } };
    dim = converted.dim;
    vectors.push(converted.vec);
  }
  const digest = typeof obj.digest === "string" && obj.digest.length <= 256 ? obj.digest : null;
  const model = typeof obj.model === "string" && obj.model.length <= 256 ? obj.model : null;
  return { ok: true, vectors, dim: dim!, digest, model, leavesMachine: false };
}

function parseOpenAiResponse(body: string, batchSize: number, expectedDim: number | null, maxTokens?: number): EmbedResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ok: false, error: { kind: "invalid_response" } };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: { kind: "invalid_response" } };
  }
  const obj = parsed as Record<string, unknown>;
  // SM9: OpenAI-compatible servers that truncate report at most their limit; for a single text,
  // `prompt_tokens >= maxTokens` signals truncation. For batches, `maxInputChars` protects instead.
  if (batchSize === 1 && maxTokens !== undefined && typeof obj.usage === "object" && obj.usage !== null) {
    const promptTokens = (obj.usage as Record<string, unknown>).prompt_tokens;
    if (typeof promptTokens === "number" && Number.isFinite(promptTokens) && promptTokens >= maxTokens) {
      return { ok: false, error: { kind: "truncated" } };
    }
  }

  const rawData = obj.data;
  if (!Array.isArray(rawData)) return { ok: false, error: { kind: "invalid_response" } };
  if (rawData.length !== batchSize) return { ok: false, error: { kind: "count_mismatch" } };

  const ordered: (Float32Array | null)[] = new Array(batchSize).fill(null);
  let dim: number | null = expectedDim;
  for (const entry of rawData) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return { ok: false, error: { kind: "invalid_response" } };
    }
    const rec = entry as Record<string, unknown>;
    const idx = rec.index;
    if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || idx >= batchSize) {
      return { ok: false, error: { kind: "invalid_response" } };
    }
    if (ordered[idx] !== null) {
      return { ok: false, error: { kind: "invalid_response" } };
    }
    const converted = toFloat32Vector(rec.embedding, dim);
    if (!converted.ok) return { ok: false, error: { kind: converted.kind } };
    dim = converted.dim;
    ordered[idx] = converted.vec;
  }

  const vectors: Float32Array[] = [];
  for (let i = 0; i < batchSize; i++) {
    const v = ordered[i];
    if (v === null || v === undefined) return { ok: false, error: { kind: "count_mismatch" } };
    vectors.push(v);
  }
  const model = typeof obj.model === "string" && obj.model.length <= 256 ? obj.model : null;
  return { ok: true, vectors, dim: dim!, digest: null, model, leavesMachine: false };
}

/**
 * Single-shot embedding request. Sends one POST (trying resolved pinned addresses in order on
 * connect failure only) with zero retries, zero backoff, and zero strike accounting.
 */
export async function embedOnce(
  endpoint: EmbedderEndpoint,
  inputs: readonly string[],
  options: EmbedCallOptions = {},
): Promise<EmbedResult> {
  if (inputs.length === 0) return { ok: false, error: { kind: "invalid_endpoint" } };
  const maxInputChars = endpoint.maxInputChars ?? DEFAULT_MAX_INPUT_CHARS;
  for (const text of inputs) {
    if (text.length > maxInputChars) {
      return { ok: false, error: { kind: "truncated" } };
    }
  }

  if (options.signal?.aborted) {
    return { ok: false, error: { kind: "aborted" } };
  }

  const deadlineAt = Date.now() + (options.timeoutMs ?? QUERY_TIMEOUT_MS);
  const resolved = await resolveTargets(endpoint, deadlineAt, options.signal);
  if (!resolved.ok) return resolved;
  const targets = resolved.targets;

  const payload =
    endpoint.protocol === "ollama"
      ? JSON.stringify({ model: endpoint.model, input: inputs, truncate: false })
      : JSON.stringify({ model: endpoint.model, input: inputs });
  const payloadBytes = Buffer.byteLength(payload, "utf8");

  const headers: Record<string, string> = {
    Host: targets[0]!.hostHeader,
    "Content-Type": "application/json",
    "Content-Length": String(payloadBytes),
    "Accept-Encoding": "identity",
    Connection: "close",
  };

  if (endpoint.apiKey !== undefined && endpoint.apiKey !== "") {
    if (INVALID_API_KEY_CHAR.test(endpoint.apiKey)) {
      return { ok: false, error: { kind: "invalid_endpoint" } };
    }
    const allowedOrigin = endpoint.apiKeyOrigin ?? targets[0]!.origin;
    if (targets[0]!.origin === allowedOrigin) {
      headers.Authorization = `Bearer ${endpoint.apiKey}`;
    }
  }

  const maxBytes = maxResponseBytesFor(inputs.length, endpoint.expectedDim);
  const res = await sendHttpWithFallback(targets, headers, payload, maxBytes, deadlineAt, options.signal);
  if (!res.ok) return res;

  const contentType = typeof res.headers["content-type"] === "string" ? res.headers["content-type"] : undefined;
  if (res.status < 200 || res.status >= 300) {
    return { ok: false, error: classifyHttpError(res.status, res.body, res.headers, contentType) };
  }
  if (!isJsonContentType(contentType)) {
    return { ok: false, error: { kind: "bad_content_type", status: res.status } };
  }

  const parsed =
    endpoint.protocol === "ollama"
      ? parseOllamaResponse(res.body, inputs.length, endpoint.expectedDim ?? null)
      : parseOpenAiResponse(res.body, inputs.length, endpoint.expectedDim ?? null, endpoint.maxTokens);
  if (!parsed.ok) return parsed;
  // SM11: `leavesMachine` follows the class of the address that actually connected.
  return { ...parsed, leavesMachine: res.target.leavesMachine };
}

/** Maximum decoded bytes accepted from local Ollama `/api/show` (64 KiB). */
const OLLAMA_SHOW_MAX_BYTES = 64 * 1024;

/**
 * SM11: checks whether an Ollama `/api/show` or `/api/tags` object declares a remote host/model.
 * Fails closed (`true`) when either field is defined, non-null, and non-string or non-empty.
 */
function hasOllamaRemoteFields(obj: Record<string, unknown>): boolean {
  const hasRemoteHost =
    obj.remote_host !== undefined &&
    obj.remote_host !== null &&
    (typeof obj.remote_host !== "string" || obj.remote_host.trim().length > 0);
  const hasRemoteModel =
    obj.remote_model !== undefined &&
    obj.remote_model !== null &&
    (typeof obj.remote_model !== "string" || obj.remote_model.trim().length > 0);
  return hasRemoteHost || hasRemoteModel;
}

function parseOllamaCapabilities(obj: Record<string, unknown>): readonly string[] | null {
  if (!Array.isArray(obj.capabilities)) return null;
  return obj.capabilities.filter((c): c is string => typeof c === "string");
}

const OLLAMA_TAGS_MAX_BYTES = 512 * 1024;

/**
 * SM11: queries local Ollama `POST /api/show` (and falls through to `GET /api/tags` because
 * real Ollama Cloud models report `remote_host`/`remote_model` in `/api/tags`, not `/api/show`).
 * Literal loopback by default, no DNS, no proxy, no redirects. Fails closed (`remote: true`) if
 * either endpoint reports a non-null, non-empty, or non-string `remote_host` or `remote_model`,
 * or if the model is missing from a reachable `/api/tags` response.
 */
export async function checkOllamaModelLocal(options: {
  readonly url?: string;
  readonly model: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<
  | { readonly ok: true; readonly remote: boolean; readonly capabilities: readonly string[] | null }
  | { readonly ok: false; readonly error: EmbedderError }
> {
  if (options.signal?.aborted) return { ok: false, error: { kind: "aborted" } };
  const baseUrl = (options.url ?? "http://127.0.0.1:11434").replace(/\/+$/, "");
  const endpoint: EmbedderEndpoint = {
    protocol: "ollama",
    url: baseUrl,
    model: options.model,
    allowPrivateHttp: false,
    allowRemoteHttps: false,
  };
  const deadlineAt = Date.now() + (options.timeoutMs ?? QUERY_TIMEOUT_MS);
  const resolved = await resolveTargets(endpoint, deadlineAt, options.signal);
  if (!resolved.ok) return resolved;
  const targets = resolved.targets.map(t => ({ ...t, path: "/api/show" }));

  const payload = JSON.stringify({ model: options.model });
  const headers: Record<string, string> = {
    Host: targets[0]!.hostHeader,
    "Content-Type": "application/json",
    "Content-Length": String(Buffer.byteLength(payload, "utf8")),
    "Accept-Encoding": "identity",
    Connection: "close",
  };
  const res = await sendHttpWithFallback(targets, headers, payload, OLLAMA_SHOW_MAX_BYTES, deadlineAt, options.signal);
  if (!res.ok) return res;
  const contentType = typeof res.headers["content-type"] === "string" ? res.headers["content-type"] : undefined;
  if (res.status < 200 || res.status >= 300) {
    return { ok: false, error: { kind: "http_status", status: res.status } };
  }
  if (!isJsonContentType(contentType)) {
    return { ok: false, error: { kind: "bad_content_type", status: res.status } };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.body);
  } catch {
    return { ok: false, error: { kind: "invalid_response", status: res.status } };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: { kind: "invalid_response", status: res.status } };
  }
  const obj = parsed as Record<string, unknown>;
  const showCaps = parseOllamaCapabilities(obj);
  if (hasOllamaRemoteFields(obj)) {
    return { ok: true, remote: true, capabilities: showCaps };
  }
  // Real Ollama Cloud models report `remote_host`/`remote_model` in `GET /api/tags` only, not `POST /api/show`.
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0) {
    return { ok: false, error: { kind: "timeout" } };
  }
  const tags = await listOllamaLocalModels({ url: baseUrl, timeoutMs: remainingMs, signal: options.signal });
  if (!tags.ok) {
    if (tags.error.kind === "http_status" && tags.error.status === 404) {
      return { ok: true, remote: false, capabilities: showCaps };
    }
    return tags;
  }
  const match = tags.models.find(
    m => m.name === options.model || (!options.model.includes(":") && m.name === `${options.model}:latest`),
  );
  const capabilities = showCaps ?? match?.capabilities ?? null;
  // Fail closed when the model is missing from a reachable `/api/tags` listing.
  return { ok: true, remote: match === undefined ? true : match.remote, capabilities };
}

/** One installed model reported by local Ollama `GET /api/tags`. */
export interface OllamaTagModel {
  readonly name: string;
  readonly sizeBytes: number | null;
  readonly remote: boolean;
  readonly capabilities: readonly string[] | null;
}

/**
 * SM11: queries local Ollama `GET /api/tags` (literal loopback by default, no DNS, no proxy,
 * no redirects, 512 KiB cap) to list installed models for the one-press Turn on probe.
 */
export async function listOllamaLocalModels(options: {
  readonly url?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
} = {}): Promise<{ readonly ok: true; readonly models: readonly OllamaTagModel[] } | { readonly ok: false; readonly error: EmbedderError }> {
  if (options.signal?.aborted) return { ok: false, error: { kind: "aborted" } };
  const baseUrl = (options.url ?? "http://127.0.0.1:11434").replace(/\/+$/, "");
  const endpoint: EmbedderEndpoint = {
    protocol: "ollama",
    url: baseUrl,
    model: "",
    allowPrivateHttp: false,
    allowRemoteHttps: false,
  };
  const deadlineAt = Date.now() + (options.timeoutMs ?? QUERY_TIMEOUT_MS);
  const resolved = await resolveTargets(endpoint, deadlineAt, options.signal);
  if (!resolved.ok) return resolved;
  const targets = resolved.targets.map(t => ({ ...t, path: "/api/tags" }));
  const res = await sendHttpWithFallback(
    targets,
    {
      Host: targets[0]!.hostHeader,
      "Accept-Encoding": "identity",
      Connection: "close",
    },
    "",
    OLLAMA_TAGS_MAX_BYTES,
    deadlineAt,
    options.signal,
    "GET",
  );
  if (!res.ok) return res;
  const contentType = typeof res.headers["content-type"] === "string" ? res.headers["content-type"] : undefined;
  if (res.status < 200 || res.status >= 300) {
    return { ok: false, error: { kind: "http_status", status: res.status } };
  }
  if (!isJsonContentType(contentType)) {
    return { ok: false, error: { kind: "bad_content_type", status: res.status } };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.body);
  } catch {
    return { ok: false, error: { kind: "invalid_response", status: res.status } };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: { kind: "invalid_response", status: res.status } };
  }
  const rawModels = (parsed as Record<string, unknown>).models;
  if (!Array.isArray(rawModels)) {
    return { ok: false, error: { kind: "invalid_response", status: res.status } };
  }
  const models: OllamaTagModel[] = [];
  for (const item of rawModels) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name.trim() : "";
    if (name === "" || name.length > 200) continue;
    const sizeBytes = typeof obj.size === "number" && Number.isFinite(obj.size) && obj.size >= 0 ? Math.floor(obj.size) : null;
    models.push({ name, sizeBytes, remote: hasOllamaRemoteFields(obj), capabilities: parseOllamaCapabilities(obj) });
  }
  return { ok: true, models };
}
