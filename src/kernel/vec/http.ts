// SM9, SM11: single bounded HTTP/HTTPS/Unix POST transport for embedding requests.
//
// - Uses `node:http` / `node:https` with `agent: false` so `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`
//   are never consulted (Bun 1.5.0's `fetch` with `proxy: ""` still routes loopback through proxy).
// - Connects directly to each pre-validated pinned literal IP in order inside the single deadline,
//   advancing to the next address ONLY when the connection itself fails before any response arrives.
// - Rejects `3xx` redirects immediately without following `Location`.
// - Sends `Accept-Encoding: identity` and enforces both wire-byte and decoded-byte caps.

import http from "node:http";
import https from "node:https";
import type { Transform } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { EmbedderError, EmbedderErrorKind, ResolvedTarget } from "./address";

/** Maximum bytes buffered from an HTTP 400 error body solely to detect context-length truncation. */
export const ERROR_BODY_CAP = 16 * 1024;

/** Maximum time spent attempting to connect to a non-final resolved address before trying the next. */
export const CONNECT_FALLBACK_MS = 1_000;

function makeDecompressor(encoding: string, maxDecodedBytes: number): Transform | null | "identity" {
  // Note: Bun 1.5.0 ignores `maxOutputLength` on streaming zlib decompressors, so `sendOneTarget`
  // strictly enforces both wire bytes (`res.on("data")`) and decoded bytes (`stream.on("data")`).
  const norm = encoding.trim().toLowerCase();
  if (norm === "" || norm === "identity") return "identity";
  if (norm === "gzip" || norm === "x-gzip") return createGunzip({ maxOutputLength: maxDecodedBytes });
  if (norm === "deflate") return createInflate({ maxOutputLength: maxDecodedBytes });
  if (norm === "br") return createBrotliDecompress({ maxOutputLength: maxDecodedBytes });
  return null;
}

type SingleHttpResult =
  | { readonly ok: true; readonly status: number; readonly headers: http.IncomingHttpHeaders; readonly body: string; readonly target: ResolvedTarget }
  | { readonly ok: false; readonly error: EmbedderError; readonly connectFailed: boolean };

function sendOneTarget(
  target: ResolvedTarget,
  headers: Record<string, string>,
  body: string,
  maxBytes: number,
  timeoutMs: number,
  connectTimeoutMs: number | null,
  callerSignal?: AbortSignal,
  method: "POST" | "GET" = "POST",
): Promise<SingleHttpResult> {
  return new Promise(resolve => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let destroyedByUs = false;
    let socketConnected = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    let activeReq: http.ClientRequest | null = null;
    let activeRes: http.IncomingMessage | null = null;
    let activeDecomp: Transform | null = null;

    const clearConnectTimer = () => {
      if (connectTimer !== null) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
    };

    const cleanup = () => {
      clearConnectTimer();
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (callerSignal !== undefined) {
        callerSignal.removeEventListener("abort", onAbort);
      }
    };

    const finish = (result: SingleHttpResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const destroyAll = () => {
      destroyedByUs = true;
      if (activeDecomp !== null) activeDecomp.destroy();
      if (activeRes !== null) activeRes.destroy();
      if (activeReq !== null) activeReq.destroy();
    };

    const onAbort = () => {
      aborted = true;
      destroyAll();
      finish({ ok: false, error: { kind: "aborted" }, connectFailed: false });
    };

    if (callerSignal?.aborted) {
      finish({ ok: false, error: { kind: "aborted" }, connectFailed: false });
      return;
    }
    if (timeoutMs <= 0) {
      finish({ ok: false, error: { kind: "timeout" }, connectFailed: false });
      return;
    }

    if (callerSignal !== undefined) {
      callerSignal.addEventListener("abort", onAbort, { once: true });
    }
    timer = setTimeout(() => {
      timedOut = true;
      destroyAll();
      finish({ ok: false, error: { kind: "timeout" }, connectFailed: false });
    }, Math.min(2_147_483_647, Math.max(1, timeoutMs)));
    if (typeof timer.unref === "function") timer.unref();

    if (connectTimeoutMs !== null && connectTimeoutMs < timeoutMs) {
      connectTimer = setTimeout(() => {
        if (socketConnected || settled) return;
        destroyAll();
        finish({ ok: false, error: { kind: "timeout" }, connectFailed: true });
      }, Math.min(2_147_483_647, Math.max(1, connectTimeoutMs)));
      if (typeof connectTimer.unref === "function") connectTimer.unref();
    }

    const commonOpts: http.RequestOptions =
      target.transport === "unix"
        ? {
            socketPath: target.socketPath,
            path: target.path,
            method,
            agent: false,
            headers,
          }
        : {
            host: target.connectHost,
            family: target.connectFamily,
            port: target.port,
            path: target.path,
            method,
            agent: false,
            headers,
          };

    const onResponse = (res: http.IncomingMessage) => {
      socketConnected = true;
      clearConnectTimer();
      activeRes = res;
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        destroyAll();
        finish({ ok: false, error: { kind: "redirect", status }, connectFailed: false });
        return;
      }

      const failStream = (fallbackKind: EmbedderErrorKind) => {
        destroyAll();
        if (aborted) return finish({ ok: false, error: { kind: "aborted" }, connectFailed: false });
        if (timedOut) return finish({ ok: false, error: { kind: "timeout" }, connectFailed: false });
        finish({ ok: false, error: { kind: fallbackKind, status }, connectFailed: false });
      };

      // Buffer at most 16 KiB for HTTP 400 (truncation check) and 0 bytes for all other non-2xx.
      const isNon2xx = status < 200 || status >= 300;
      const bodyCap = !isNon2xx ? maxBytes : status === 400 ? Math.min(maxBytes, ERROR_BODY_CAP) : 0;

      if (bodyCap === 0) {
        destroyAll();
        finish({ ok: true, status, headers: res.headers, body: "", target });
        return;
      }

      const rawEncoding = typeof res.headers["content-encoding"] === "string" ? res.headers["content-encoding"] : "";
      const decomp = makeDecompressor(rawEncoding, bodyCap);
      if (decomp === null) {
        destroyAll();
        finish({ ok: false, error: { kind: "bad_content_encoding", status }, connectFailed: false });
        return;
      }

      // Wire byte counter stops empty-gzip-member streams even when decoded output stays 0 bytes.
      let wireBytes = 0;
      res.on("data", (chunk: Buffer) => {
        if (settled || destroyedByUs) return;
        wireBytes += chunk.byteLength;
        if (wireBytes > bodyCap && isNon2xx) {
          finish({ ok: true, status, headers: res.headers, body: "", target });
          destroyAll();
          return;
        }
        if (wireBytes > maxBytes) {
          finish({ ok: false, error: { kind: "body_too_large", status }, connectFailed: false });
          destroyAll();
        }
      });
      res.on("error", () => {
        if (!destroyedByUs) failStream("unreachable");
      });
      res.on("aborted", () => {
        if (!destroyedByUs) failStream("unreachable");
      });
      res.on("close", () => {
        if (!settled && !destroyedByUs && !res.complete) failStream("unreachable");
      });

      const stream: NodeJS.ReadableStream = decomp === "identity" ? res : res.pipe(decomp);
      if (decomp !== "identity") {
        activeDecomp = decomp;
        decomp.on("error", (err: NodeJS.ErrnoException) => {
          destroyAll();
          if (aborted) return finish({ ok: false, error: { kind: "aborted" }, connectFailed: false });
          if (timedOut) return finish({ ok: false, error: { kind: "timeout" }, connectFailed: false });
          if (err.code === "ERR_BUFFER_TOO_LARGE") {
            return finish({ ok: false, error: { kind: "body_too_large", status }, connectFailed: false });
          }
          finish({ ok: false, error: { kind: "invalid_response", status }, connectFailed: false });
        });
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      stream.on("data", (chunk: Buffer) => {
        if (settled || destroyedByUs) return;
        totalBytes += chunk.byteLength;
        if (totalBytes > bodyCap) {
          if (isNon2xx) {
            finish({ ok: true, status, headers: res.headers, body: "", target });
            destroyAll();
            return;
          }
          finish({ ok: false, error: { kind: "body_too_large", status }, connectFailed: false });
          destroyAll();
          return;
        }
        chunks.push(chunk);
      });

      stream.on("end", () => {
        finish({
          ok: true,
          status,
          headers: res.headers,
          body: Buffer.concat(chunks, totalBytes).toString("utf8"),
          target,
        });
      });
    };

    try {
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
      req.on("socket", sock => {
        const markConnected = () => {
          socketConnected = true;
          clearConnectTimer();
        };
        if (!sock.connecting) {
          markConnected();
        } else {
          sock.once(target.transport === "https" ? "secureConnect" : "connect", markConnected);
        }
      });

      req.on("error", () => {
        if (aborted) return finish({ ok: false, error: { kind: "aborted" }, connectFailed: false });
        if (timedOut) return finish({ ok: false, error: { kind: "timeout" }, connectFailed: false });
        finish({ ok: false, error: { kind: "unreachable" }, connectFailed: !socketConnected });
      });

      if (body.length > 0) req.end(body);
      else req.end();
    } catch {
      destroyAll();
      finish({ ok: false, error: { kind: "invalid_endpoint" }, connectFailed: false });
    }
  });
}

/**
 * Sends one POST trying each pre-validated pinned target in order inside `deadlineAt`.
 * Advances to the next target ONLY when connection fails before any response is received.
 */
export async function sendHttpWithFallback(
  targets: readonly ResolvedTarget[],
  headers: Record<string, string>,
  body: string,
  maxBytes: number,
  deadlineAt: number,
  callerSignal?: AbortSignal,
  method: "POST" | "GET" = "POST",
): Promise<
  | { readonly ok: true; readonly status: number; readonly headers: http.IncomingHttpHeaders; readonly body: string; readonly target: ResolvedTarget }
  | { readonly ok: false; readonly error: EmbedderError }
> {
  let lastError: EmbedderError = { kind: "unreachable" };
  for (let i = 0; i < targets.length; i++) {
    const remainingMs = deadlineAt - Date.now();
    if (callerSignal?.aborted) return { ok: false, error: { kind: "aborted" } };
    if (remainingMs <= 0) return { ok: false, error: { kind: "timeout" } };
    const isLast = i === targets.length - 1;
    const connectTimeoutMs = isLast ? null : Math.min(CONNECT_FALLBACK_MS, remainingMs);
    const res = await sendOneTarget(targets[i]!, headers, body, maxBytes, remainingMs, connectTimeoutMs, callerSignal, method);
    if (res.ok) return res;
    lastError = res.error;
    // Only fall back to the next resolved address when the socket itself failed to connect.
    if (!res.connectFailed) return { ok: false, error: res.error };
  }
  return { ok: false, error: lastError };
}
