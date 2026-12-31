// SM8b, SM8c, SM9, SM11: pure single-shot embedding HTTP client (Ollama `/api/embed` and
// OpenAI-compatible `/v1/embeddings`).
//
// Guarantees:
// - Off by default (`DI14`); never makes a request unless explicitly called.
// - No backoff and no strike counters here (waiting and strikes belong to the filler in e5).
// - No user-facing prose strings here (returns typed state and error kinds only).
// - Never reads `HTTP_PROXY`/`HTTPS_PROXY` (uses `node:http` / `node:https` with `agent: false`).
// - Resolves DNS once, rejects unspecified/link-local/multicast addresses unconditionally, and
//   connects directly to the validated literal IP (eliminating DNS-rebinding TOCTOU between check
//   and connect) with original `Host` header and verified TLS `servername`.
// - Rejects redirects (`3xx`), enforces `Accept-Encoding: identity` with bounded decoded byte
//   counting (`32 bytes × expectedDim × batchSize + 64 KiB`, capped at 64 MiB), requires exact
//   count/dim/order/finiteness/non-zero norm, and discards response bodies/keys/text from errors.

import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import type { Transform } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { MAX_EMBED_DIM, validateVector } from "./quantize";

export type EmbedderProtocol = "ollama" | "openai";

export type AddressClass = "unix" | "loopback" | "private" | "public" | "forbidden";

export type EmbedderErrorKind =
  | "timeout"
  | "aborted"
  | "unreachable"
  | "invalid_endpoint"
  | "forbidden_address"
  | "policy_denied"
  | "redirect"
  | "http_status"
  | "body_too_large"
  | "bad_content_type"
  | "bad_content_encoding"
  | "invalid_response"
  | "dim_mismatch"
  | "count_mismatch"
  | "non_finite"
  | "zero_norm"
  | "truncated";

/** Structured error carrying kind, optional HTTP status, and optional Retry-After ms ONLY (never bodies, keys, or text). */
export interface EmbedderError {
  readonly kind: EmbedderErrorKind;
  readonly status?: number;
  readonly retryAfterMs?: number;
}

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

export interface EmbedderEndpoint {
  readonly protocol: EmbedderProtocol;
  /** HTTP/HTTPS base URL (e.g. `http://127.0.0.1:11434`), or `unix:///path/to.sock`. */
  readonly url: string;
  readonly model: string;
  /** Optional pinned expected dimension (used for response byte bound and validation). */
  readonly expectedDim?: number | null;
  /** Optional origin-bound bearer API key (never sent to a different origin or across redirects). */
  readonly apiKey?: string;
  /** Exact origin that `apiKey` is bound to (defaults to `new URL(url).origin` for HTTP/HTTPS). */
  readonly apiKeyOrigin?: string;
  /** SM11: plain HTTP to RFC1918/ULA private addresses is allowed from start settings (`A47`) only. */
  readonly allowPrivateHttp?: boolean;
  /** SM11: remote HTTPS requires explicit operator opt-in. */
  readonly allowRemoteHttps?: boolean;
  /** Conservative pre-flight character limit per input string (defaults to `12_000`). */
  readonly maxInputChars?: number;
  /** Optional server context token limit (used when OpenAI-compatible `usage.prompt_tokens` is reported). */
  readonly maxTokens?: number;
  /** Optional test override for DNS resolution. */
  readonly lookup?: (hostname: string) => Promise<readonly string[]>;
}

export interface EmbedCallOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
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
export const ASK_TIMEOUT_MS = 5_000;

/** Default filler batch deadline. */
export const FILLER_TIMEOUT_MS = 30_000;

/** Default pre-check input character cap (passages from `passages.ts` are <= 1,500 cp). */
export const DEFAULT_MAX_INPUT_CHARS = 12_000;

/** Maximum `Retry-After` hint accepted from a server (60 s). */
export const MAX_RETRY_AFTER_MS = 60_000;

/** Computes the decoded response byte ceiling for a batch and expected dimension. */
export function maxResponseBytesFor(batchSize: number, expectedDim?: number | null): number {
  const safeBatch = Math.max(1, batchSize);
  const dim = expectedDim !== undefined && expectedDim !== null && expectedDim >= 1 && expectedDim <= MAX_EMBED_DIM
    ? expectedDim
    : MAX_EMBED_DIM;
  return Math.min(MAX_RESPONSE_BYTES_CAP, safeBatch * dim * BYTES_PER_VECTOR_NUMBER + RESPONSE_ENVELOPE_BYTES);
}

function parseIpv4(addr: string): [number, number, number, number] | null {
  const parts = addr.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function classifyIpv4(octets: readonly [number, number, number, number]): AddressClass {
  const [a, b] = octets;
  if (a === 0) return "forbidden"; // 0.0.0.0/8 unspecified ("this network")
  if (a === 169 && b === 254) return "forbidden"; // 169.254.0.0/16 link-local / cloud metadata
  if (a >= 224) return "forbidden"; // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved & broadcast
  if (a === 127) return "loopback"; // 127.0.0.0/8 loopback
  if (a === 10) return "private"; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return "private"; // 172.16.0.0/12
  if (a === 192 && b === 168) return "private"; // 192.168.0.0/16
  return "public";
}

function expandIpv6(addr: string): number[] | null {
  // Strip optional zone ID (e.g. `%en0` on link-local fe80::1%en0) only after rejecting it or normalizing.
  const bare = addr.split("%")[0]!.toLowerCase();
  const halves = bare.split("::");
  if (halves.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (part === "") return [];
    const tokens = part.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4(tok);
        if (v4 === null) return null;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        groups.push(parseInt(tok, 16));
      }
    }
    return groups;
  };

  const left = parseGroups(halves[0]!);
  if (left === null) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parseGroups(halves[1]!);
  if (right === null) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * Classifies a literal IPv4 or IPv6 address (including IPv4-mapped IPv6 `::ffff:a.b.c.d`).
 * Always marks unspecified, link-local, multicast, and reserved/broadcast addresses as `forbidden`.
 */
export function classifyIpAddress(rawIp: string): AddressClass {
  const ip = rawIp.startsWith("[") && rawIp.endsWith("]") ? rawIp.slice(1, -1) : rawIp;
  const v4 = parseIpv4(ip);
  if (v4 !== null) return classifyIpv4(v4);

  if (ip.includes("%")) return "forbidden"; // scoped zone IDs are link-local
  const groups = expandIpv6(ip);
  if (groups === null) return "forbidden";

  // Check IPv4-mapped IPv6 (::ffff:0:0/96)
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    return classifyIpv4([
      groups[6]! >>> 8,
      groups[6]! & 0xff,
      groups[7]! >>> 8,
      groups[7]! & 0xff,
    ]);
  }

  // Unspecified (::)
  if (groups.every(g => g === 0)) return "forbidden";
  // Loopback (::1)
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0 && groups[6] === 0 && groups[7] === 1) {
    return "loopback";
  }
  const g0 = groups[0]!;
  // Multicast (ff00::/8)
  if ((g0 & 0xff00) === 0xff00) return "forbidden";
  // Link-local (fe80::/10)
  if ((g0 & 0xffc0) === 0xfe80) return "forbidden";
  // Unique local private (fc00::/7)
  if ((g0 & 0xfe00) === 0xfc00) return "private";

  return "public";
}

interface ResolvedTarget {
  readonly transport: "unix" | "http" | "https";
  readonly socketPath?: string;
  readonly connectHost?: string;
  readonly connectFamily?: 4 | 6;
  readonly port?: number;
  readonly hostHeader: string;
  readonly sniServername?: string;
  readonly path: string;
  readonly origin: string;
  readonly addressClass: AddressClass;
  readonly leavesMachine: boolean;
}

function hasHeaderCtl(value: string): boolean {
  return /[\r\n\0-\x1f\x7f]/.test(value);
}

function endpointPathFor(protocol: EmbedderProtocol, basePathname: string): string {
  const base = basePathname.replace(/\/+$/, "");
  const suffix = protocol === "ollama" ? "/api/embed" : "/v1/embeddings";
  if (base.endsWith(suffix)) return base;
  if (protocol === "openai" && base.endsWith("/v1")) return `${base}/embeddings`;
  return `${base}${suffix}`;
}

async function defaultLookup(hostname: string): Promise<readonly string[]> {
  const entries = await dnsLookup(hostname, { all: true, verbatim: true });
  return entries.map(e => e.address);
}

/**
 * Validates URL, resolves DNS once, checks EVERY returned IP against `forbidden` and `SM11`
 * policy, and returns a pinned literal IP target so the socket never re-resolves DNS.
 */
async function resolveTarget(endpoint: EmbedderEndpoint): Promise<{ ok: true; target: ResolvedTarget } | { ok: false; error: EmbedderError }> {
  let parsed: URL;
  try {
    parsed = new URL(endpoint.url);
  } catch {
    return { ok: false, error: { kind: "invalid_endpoint" } };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, error: { kind: "invalid_endpoint" } };
  }

  if (parsed.protocol === "unix:") {
    const socketPath = decodeURIComponent(parsed.pathname);
    if (!socketPath.startsWith("/") || socketPath.includes("\0")) {
      return { ok: false, error: { kind: "invalid_endpoint" } };
    }
    return {
      ok: true,
      target: {
        transport: "unix",
        socketPath,
        hostHeader: "localhost",
        path: endpointPathFor(endpoint.protocol, "/"),
        origin: `unix://${socketPath}`,
        addressClass: "unix",
        leavesMachine: false,
      },
    };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: { kind: "invalid_endpoint" } };
  }

  const isHttps = parsed.protocol === "https:";
  const rawHostname = parsed.hostname;
  const bareHostname = rawHostname.startsWith("[") && rawHostname.endsWith("]") ? rawHostname.slice(1, -1) : rawHostname;
  const port = parsed.port !== "" ? Number(parsed.port) : isHttps ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: { kind: "invalid_endpoint" } };
  }

  // Resolve literal IP directly or via single DNS lookup.
  const literalVersion = isIP(bareHostname);
  let resolvedIps: readonly string[];
  if (literalVersion !== 0) {
    resolvedIps = [bareHostname];
  } else {
    try {
      resolvedIps = await (endpoint.lookup ?? defaultLookup)(bareHostname);
    } catch {
      return { ok: false, error: { kind: "unreachable" } };
    }
    if (resolvedIps.length === 0) {
      return { ok: false, error: { kind: "unreachable" } };
    }
  }

  // Validate EVERY returned address; reject whole endpoint if any address is forbidden or denied.
  let chosenIp: string | null = null;
  let chosenClass: AddressClass | null = null;
  for (const ip of resolvedIps) {
    const cls = classifyIpAddress(ip);
    if (cls === "forbidden") {
      return { ok: false, error: { kind: "forbidden_address" } };
    }
    if (!isHttps) {
      if (cls === "public") {
        return { ok: false, error: { kind: "policy_denied" } };
      }
      if (cls === "private" && endpoint.allowPrivateHttp !== true) {
        return { ok: false, error: { kind: "policy_denied" } };
      }
    } else if (cls === "public" && endpoint.allowRemoteHttps !== true) {
      return { ok: false, error: { kind: "policy_denied" } };
    }
    if (chosenIp === null) {
      chosenIp = ip;
      chosenClass = cls;
    }
  }

  if (chosenIp === null || chosenClass === null) {
    return { ok: false, error: { kind: "unreachable" } };
  }

  // Classify "leavesMachine" on the actual connected class (private or public).
  const leavesMachine = chosenClass !== "loopback";
  const connectHost = chosenIp.startsWith("[") && chosenIp.endsWith("]") ? chosenIp.slice(1, -1) : chosenIp;
  const connectFamily: 4 | 6 = isIP(connectHost) === 6 ? 6 : 4;
  const defaultPort = isHttps ? 443 : 80;
  const hostHeader = port === defaultPort ? rawHostname : `${rawHostname}:${port}`;
  const sniServername = isHttps && literalVersion === 0 ? bareHostname : undefined;

  return {
    ok: true,
    target: {
      transport: isHttps ? "https" : "http",
      connectHost,
      connectFamily,
      port,
      hostHeader,
      sniServername,
      path: endpointPathFor(endpoint.protocol, parsed.pathname),
      origin: parsed.origin,
      addressClass: chosenClass,
      leavesMachine,
    },
  };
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

function makeDecompressor(encoding: string, maxDecodedBytes: number): Transform | null | "identity" {
  const norm = encoding.trim().toLowerCase();
  if (norm === "" || norm === "identity") return "identity";
  if (norm === "gzip" || norm === "x-gzip") return createGunzip({ maxOutputLength: maxDecodedBytes });
  if (norm === "deflate") return createInflate({ maxOutputLength: maxDecodedBytes });
  if (norm === "br") return createBrotliDecompress({ maxOutputLength: maxDecodedBytes });
  return null;
}

function sendHttpRequest(
  target: ResolvedTarget,
  headers: Record<string, string>,
  body: string,
  maxBytes: number,
  timeoutMs: number,
  callerSignal?: AbortSignal,
): Promise<
  | { ok: true; status: number; headers: http.IncomingHttpHeaders; body: string }
  | { ok: false; error: EmbedderError }
> {
  return new Promise(resolve => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let activeReq: http.ClientRequest | null = null;
    let activeDecomp: Transform | null = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (callerSignal !== undefined) {
        callerSignal.removeEventListener("abort", onAbort);
      }
    };

    const finish = (
      result:
        | { ok: true; status: number; headers: http.IncomingHttpHeaders; body: string }
        | { ok: false; error: EmbedderError },
    ) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const destroyAll = () => {
      if (activeDecomp !== null) activeDecomp.destroy();
      if (activeReq !== null) activeReq.destroy();
    };

    const onAbort = () => {
      aborted = true;
      destroyAll();
      finish({ ok: false, error: { kind: "aborted" } });
    };

    if (callerSignal?.aborted) {
      finish({ ok: false, error: { kind: "aborted" } });
      return;
    }
    if (timeoutMs <= 0) {
      finish({ ok: false, error: { kind: "timeout" } });
      return;
    }

    if (callerSignal !== undefined) {
      callerSignal.addEventListener("abort", onAbort, { once: true });
    }
    timer = setTimeout(() => {
      timedOut = true;
      destroyAll();
      finish({ ok: false, error: { kind: "timeout" } });
    }, timeoutMs);

    const commonOpts: http.RequestOptions =
      target.transport === "unix"
        ? {
            socketPath: target.socketPath,
            path: target.path,
            method: "POST",
            agent: false,
            headers,
          }
        : {
            host: target.connectHost,
            family: target.connectFamily,
            port: target.port,
            path: target.path,
            method: "POST",
            agent: false,
            headers,
          };

    const onResponse = (res: http.IncomingMessage) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        res.destroy();
        finish({ ok: false, error: { kind: "redirect", status } });
        return;
      }

      const rawEncoding = typeof res.headers["content-encoding"] === "string" ? res.headers["content-encoding"] : "";
      const decomp = makeDecompressor(rawEncoding, maxBytes);
      if (decomp === null) {
        res.destroy();
        finish({ ok: false, error: { kind: "bad_content_encoding", status } });
        return;
      }

      const stream: NodeJS.ReadableStream = decomp === "identity" ? res : res.pipe(decomp);
      if (decomp !== "identity") {
        activeDecomp = decomp;
        decomp.on("error", (err: NodeJS.ErrnoException) => {
          res.destroy();
          if (aborted) return finish({ ok: false, error: { kind: "aborted" } });
          if (timedOut) return finish({ ok: false, error: { kind: "timeout" } });
          if (err.code === "ERR_BUFFER_TOO_LARGE") {
            return finish({ ok: false, error: { kind: "body_too_large", status } });
          }
          finish({ ok: false, error: { kind: "invalid_response", status } });
        });
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      stream.on("data", (chunk: Buffer) => {
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          res.destroy();
          destroyAll();
          finish({ ok: false, error: { kind: "body_too_large", status } });
          return;
        }
        chunks.push(chunk);
      });

      stream.on("error", () => {
        if (aborted) return finish({ ok: false, error: { kind: "aborted" } });
        if (timedOut) return finish({ ok: false, error: { kind: "timeout" } });
        finish({ ok: false, error: { kind: "unreachable", status } });
      });

      stream.on("end", () => {
        finish({
          ok: true,
          status,
          headers: res.headers,
          body: Buffer.concat(chunks, totalBytes).toString("utf8"),
        });
      });
    };

    const req =
      target.transport === "https"
        ? https.request(
            {
              ...commonOpts,
              servername: target.sniServername,
              rejectUnauthorized: true,
              minVersion: "TLSv1.2",
            },
            onResponse,
          )
        : http.request(commonOpts, onResponse);
    activeReq = req;

    req.on("error", () => {
      if (aborted) return finish({ ok: false, error: { kind: "aborted" } });
      if (timedOut) return finish({ ok: false, error: { kind: "timeout" } });
      finish({ ok: false, error: { kind: "unreachable" } });
    });

    req.end(body);
  });
}

function classifyHttpError(status: number, body: string, headers: http.IncomingHttpHeaders, contentType: string | undefined): EmbedderError {
  const retryAfterRaw = typeof headers["retry-after"] === "string" ? headers["retry-after"] : undefined;
  const retryAfterMs = status === 429 || status === 503 ? parseRetryAfterMs(retryAfterRaw) : undefined;

  if (status === 400 && isJsonContentType(contentType)) {
    try {
      const parsed: unknown = JSON.parse(body);
      if (typeof parsed === "object" && parsed !== null) {
        const rawErr = (parsed as Record<string, unknown>).error;
        const msg =
          typeof rawErr === "string"
            ? rawErr
            : typeof rawErr === "object" && rawErr !== null && typeof (rawErr as Record<string, unknown>).message === "string"
              ? ((rawErr as Record<string, unknown>).message as string)
              : "";
        if (/context length|exceeds.*length|too long|token limit|input length/i.test(msg)) {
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
  if (maxTokens !== undefined && typeof obj.usage === "object" && obj.usage !== null) {
    const promptTokens = (obj.usage as Record<string, unknown>).prompt_tokens;
    if (typeof promptTokens === "number" && Number.isFinite(promptTokens) && promptTokens > maxTokens * batchSize) {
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
 * Single-shot embedding request. Sends one HTTP POST with zero retries, zero backoff, and zero
 * strike accounting; returns vectors or a typed `{ kind, status?, retryAfterMs? }` error.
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

  const resolved = await resolveTarget(endpoint);
  if (!resolved.ok) return resolved;
  const target = resolved.target;

  const payload =
    endpoint.protocol === "ollama"
      ? JSON.stringify({ model: endpoint.model, input: inputs, truncate: false })
      : JSON.stringify({ model: endpoint.model, input: inputs });
  const payloadBytes = Buffer.byteLength(payload, "utf8");

  const headers: Record<string, string> = {
    Host: target.hostHeader,
    "Content-Type": "application/json",
    "Content-Length": String(payloadBytes),
    "Accept-Encoding": "identity",
    Connection: "close",
  };

  if (endpoint.apiKey !== undefined && endpoint.apiKey !== "") {
    if (hasHeaderCtl(endpoint.apiKey)) {
      return { ok: false, error: { kind: "invalid_endpoint" } };
    }
    const allowedOrigin = endpoint.apiKeyOrigin ?? target.origin;
    if (target.origin === allowedOrigin) {
      headers.Authorization = `Bearer ${endpoint.apiKey}`;
    }
  }

  const maxBytes = maxResponseBytesFor(inputs.length, endpoint.expectedDim);
  const timeoutMs = options.timeoutMs ?? ASK_TIMEOUT_MS;
  const res = await sendHttpRequest(target, headers, payload, maxBytes, timeoutMs, options.signal);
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
  return { ...parsed, leavesMachine: target.leavesMachine };
}

export type BisectBatchResult =
  | {
      readonly ok: true;
      readonly vectors: readonly (Float32Array | null)[];
      readonly dim: number;
      readonly refusedIndices: readonly number[];
      readonly digest: string | null;
      readonly requestsMade: number;
      readonly abortedEarly: boolean;
      readonly serverFault: EmbedderError | null;
    }
  | {
      readonly ok: false;
      /** `server` means zero items passed (or request error) — filler must NOT count strikes. */
      readonly fault: "server";
      readonly error: EmbedderError;
      readonly requestsMade: number;
    };

/**
 * Bounded recursive bisection helper for filler batches.
 * - Bisects only on `truncated`, HTTP `400`, or HTTP `413` when `batch.length > 1`.
 * - Caps extra requests at `2 * inputs.length` total.
 * - Stops early when the first two single-item requests fail with the same `(kind, status)`.
 * - If zero items succeed, reports `{ ok: false, fault: "server" }` (no text strikes).
 */
export async function embedBatchBisected(
  endpoint: EmbedderEndpoint,
  inputs: readonly string[],
  options: EmbedCallOptions = {},
): Promise<BisectBatchResult> {
  if (inputs.length === 0) {
    return { ok: false, fault: "server", error: { kind: "invalid_endpoint" }, requestsMade: 0 };
  }
  const maxRequests = Math.max(1, 2 * inputs.length);
  const vectors: (Float32Array | null)[] = new Array(inputs.length).fill(null);
  const refusedIndices: number[] = [];
  let dim: number | null = endpoint.expectedDim ?? null;
  let digest: string | null = null;
  let requestsMade = 0;
  let singleFailCount = 0;
  let firstSingleFailKey: string | null = null;
  let lastError: EmbedderError | null = null;
  let abortedEarly = false;

  const isBisectable = (err: EmbedderError): boolean =>
    err.kind === "truncated" || (err.kind === "http_status" && (err.status === 400 || err.status === 413));

  const runRange = async (start: number, end: number): Promise<boolean> => {
    if (abortedEarly || requestsMade >= maxRequests) {
      abortedEarly = true;
      return false;
    }
    const slice = inputs.slice(start, end);
    requestsMade++;
    const res = await embedOnce(endpoint, slice, options);
    if (res.ok) {
      if (dim === null) dim = res.dim;
      else if (res.dim !== dim) {
        lastError = { kind: "dim_mismatch" };
        abortedEarly = true;
        return false;
      }
      if (digest === null && res.digest !== null) digest = res.digest;
      for (let i = 0; i < res.vectors.length; i++) {
        vectors[start + i] = res.vectors[i]!;
      }
      return true;
    }

    lastError = res.error;
    if (res.error.kind === "aborted" || res.error.kind === "timeout") {
      abortedEarly = true;
      return false;
    }
    if (!isBisectable(res.error)) {
      abortedEarly = true;
      return false;
    }

    if (slice.length === 1) {
      refusedIndices.push(start);
      const key = `${res.error.kind}:${res.error.status ?? ""}`;
      if (singleFailCount === 0) {
        firstSingleFailKey = key;
        singleFailCount = 1;
      } else if (singleFailCount === 1 && key === firstSingleFailKey) {
        // First two single items failed with the exact same error/status: stop early as server/config fault.
        abortedEarly = true;
        return false;
      } else {
        singleFailCount++;
      }
      return true;
    }

    const mid = start + Math.floor(slice.length / 2);
    const leftOk = await runRange(start, mid);
    if (!leftOk) return false;
    return runRange(mid, end);
  };

  await runRange(0, inputs.length);

  const succeeded = vectors.some(v => v !== null);
  if (!succeeded || dim === null) {
    return {
      ok: false,
      fault: "server",
      error: lastError ?? { kind: "invalid_response" },
      requestsMade,
    };
  }

  return {
    ok: true,
    vectors,
    dim,
    refusedIndices,
    digest,
    requestsMade,
    abortedEarly,
    serverFault: abortedEarly ? lastError : null,
  };
}
