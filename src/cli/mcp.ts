// MC3: local stdio bridge (`avioos mcp [--profile <name>]`) speaking newline-delimited JSON-RPC 2.0
// over `stdin`/`stdout` to a profile's `/mcp` Streamable HTTP endpoint (Unix socket for local/`unix:`
// profiles, HTTPS for remote profiles, omitting `Origin`). Diagnostics and errors go to `stderr` alone.

import { MCP_BODY_LIMIT, MCP_PROTOCOL_VERSION } from "../shared/mcp";
import { escapeWireJson, plainShown } from "../shared/shown";
import { resolveStoredAgent } from "./agent";
import { clientFor, verifySocketOwner } from "./client";
import { asCliError, EXIT_FAIL, EXIT_OK } from "./errors";
import { readProfileToken, type Profile } from "./profiles";
import { CLI_WORDS } from "./words";

/** MC3: maximum bytes for a single newline-delimited JSON-RPC frame on `stdin` (matches MC10). */
export const MAX_STDIO_LINE_BYTES = MCP_BODY_LIMIT;
const MAX_IN_FLIGHT_POSTS = 8;
const MAX_SSE_BUFFER_BYTES = 256 * 1024;
const DELETE_TIMEOUT_MS = 1_000;
const SSE_RECONNECT_MIN_MS = 250;
const SSE_RECONNECT_MAX_MS = 5_000;

export interface McpBridgeOptions {
  platform?: NodeJS.Platform;
  /** AG16: connect using this stored agent's key file instead of the profile's personal token. */
  agent?: string;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  /** Set false in tests to avoid attaching process SIGINT/SIGTERM listeners. */
  signals?: boolean;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isClosedPipeError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "EPIPE" || code === "ERR_STREAM_DESTROYED";
}

function safeSnippet(text: string): string {
  return plainShown(text.slice(0, 256)).trim();
}

function safeJsonLine(value: unknown): string {
  return escapeWireJson(JSON.stringify(value));
}

const HTTP_ERROR_CODE_RE = /^[a-z0-9._-]{1,64}$/;
const RETRY_AFTER_RE = /^\d{1,9}$/;
const MAX_WAIT_SECONDS = 86_400;
const MAX_ERROR_BODY_BYTES = 16 * 1024;

/** Reads an HTTP response body up to `limitBytes`, cancelling the stream immediately past the cap. */
async function readBoundedText(res: Response, limitBytes: number): Promise<string> {
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = limitBytes - total;
      if (value.byteLength <= remaining) {
        chunks.push(value);
        total += value.byteLength;
      } else {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(out);
}

interface ParsedHttpError {
  readonly status: number;
  readonly error?: string;
  readonly wait?: number;
  readonly retryAfter?: number;
  readonly message: string;
  readonly data?: Record<string, unknown>;
}

type ReinitOutcome = "ok" | "auth_failed" | "agent_stopped" | "failed" | { kind: "http_error"; error: ParsedHttpError };

/**
 * MC3: extracts safe rate-limit/error metadata (`error`, `wait`, `Retry-After`) from an HTTP error
 * response so `avioos mcp` hands wait times on to the MCP client instead of bare `"HTTP 429"`.
 */
function parseHttpError(res: Response, bodyText: string): ParsedHttpError {
  const rawRetry = res.headers.get("retry-after")?.trim();
  let retryAfter: number | undefined;
  if (rawRetry !== undefined && RETRY_AFTER_RE.test(rawRetry)) {
    const n = Number(rawRetry);
    if (Number.isSafeInteger(n) && n >= 1) retryAfter = Math.min(n, MAX_WAIT_SECONDS);
  }
  let errorCode: string | undefined;
  let wait: number | undefined;
  if (bodyText.length <= MAX_ERROR_BODY_BYTES) {
    try {
      const parsed = JSON.parse(bodyText);
      if (isPlainObject(parsed)) {
        if (typeof parsed.error === "string" && HTTP_ERROR_CODE_RE.test(parsed.error)) {
          errorCode = parsed.error;
        }
        if (typeof parsed.wait === "number" && Number.isInteger(parsed.wait) && parsed.wait >= 1) {
          wait = Math.min(parsed.wait, MAX_WAIT_SECONDS);
        }
      }
    } catch {
      // Non-JSON error body; keep header metadata only.
    }
  }
  if (wait === undefined && retryAfter !== undefined) wait = retryAfter;
  const message =
    errorCode !== undefined && wait !== undefined
      ? `HTTP ${res.status} ${errorCode}: wait ${wait}s`
      : wait !== undefined
        ? `HTTP ${res.status}: wait ${wait}s`
        : errorCode !== undefined
          ? `HTTP ${res.status} ${errorCode}`
          : `HTTP ${res.status}`;
  const data: Record<string, unknown> | undefined =
    errorCode !== undefined || wait !== undefined || retryAfter !== undefined
      ? {
          status: res.status,
          ...(errorCode !== undefined ? { error: errorCode } : {}),
          ...(wait !== undefined ? { wait } : {}),
          ...(retryAfter !== undefined ? { retry_after: retryAfter } : {}),
        }
      : undefined;
  return { status: res.status, error: errorCode, wait, retryAfter, message, data };
}

function formatJsonRpcHttpError(rpcId: unknown, err: ParsedHttpError): string {
  return safeJsonLine({
    jsonrpc: "2.0",
    id: rpcId,
    error: {
      code: -32000,
      message: err.message,
      ...(err.data !== undefined ? { data: err.data } : {}),
    },
  });
}

/**
 * MC3: bridges `stdin`/`stdout` JSON-RPC 2.0 frames to `profile`'s `/mcp` endpoint.
 * Eagerly checks profile token and Unix socket ownership BEFORE reading `stdin`.
 */
export async function runMcpBridge(profile: Profile, options: McpBridgeOptions = {}): Promise<number> {
  const platform = options.platform ?? process.platform;
  const stdin: NodeJS.ReadableStream = options.stdin ?? process.stdin;
  const stdout: NodeJS.WritableStream = options.stdout ?? process.stdout;
  const stderr: NodeJS.WritableStream = options.stderr ?? process.stderr;
  const attachSignals = options.signals ?? true;

  // MC3, AG16: eager token/agent-key & socket-ownership validation BEFORE reading stdin (`token.missing`/unknown/bad-perms -> exit 1, empty stdout).
  let agentName: string | null = null;
  let bearerToken: string | undefined;
  if (options.agent !== undefined) {
    const stored = resolveStoredAgent(profile, options.agent);
    agentName = stored.name;
    bearerToken = stored.key;
  } else {
    readProfileToken(profile);
  }
  const client = clientFor(profile, platform, bearerToken !== undefined ? { token: bearerToken } : {});
  if (client.socketPath !== null) {
    verifySocketOwner(client.socketPath, profile.kind, platform);
  }

  let sessionId: string | null = null;
  let protocolVersion = MCP_PROTOCOL_VERSION;
  let lastInitLine: string | null = null;
  let lastInitializedLine: string | null = null;
  let reinitPromise: Promise<ReinitOutcome> | null = null;
  let reinitSubSeq = 0;
  let sseConsecutive404 = 0;
  const shutdownAbort = new AbortController();
  let shuttingDown = false;
  let pipeBroken = false;
  let exitCode = EXIT_OK;

  const activeSubscriptions = new Set<string>();
  let sseAbort: AbortController | null = null;
  let sseLoop: Promise<void> | null = null;
  let sseConnecting: Promise<void> | null = null;
  let cancelDrainWait: (() => void) | null = null;

  const writeStderr = (line: string): void => {
    try {
      stderr.write(`avioos mcp: ${line}\n`);
    } catch {
      // Ignore stderr write failures.
    }
  };

  // AG6, AG16: warn on stderr (never stdout) when bridging an agent on a local or unix: profile (host runs under the profile's account).
  if (agentName !== null && (profile.kind === "local" || profile.origin.startsWith("unix:"))) {
    writeStderr(CLI_WORDS.agentHostWarning);
  }

  // Serialized, backpressure-aware `stdout` writer with clean EPIPE/close/shutdown handling (MC3).
  let writeChain = Promise.resolve();
  const writeStdoutLine = (jsonText: string): Promise<void> => {
    const clean = jsonText.replace(/[\r\n]+/g, " ").trim();
    if (clean === "" || pipeBroken) return Promise.resolve();
    writeChain = writeChain.then(
      () =>
        new Promise<void>(resolve => {
          if (pipeBroken || shuttingDown) {
            resolve();
            return;
          }
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            cancelDrainWait = null;
            stdout.off("drain", onDrain);
            stdout.off("error", onErr);
            stdout.off("close", onClose);
            resolve();
          };
          const onDrain = () => finish();
          const onClose = () => {
            pipeBroken = true;
            beginShutdown(EXIT_OK);
            finish();
          };
          const onErr = (err: NodeJS.ErrnoException) => {
            if (isClosedPipeError(err)) {
              pipeBroken = true;
              beginShutdown(EXIT_OK);
            }
            finish();
          };

          try {
            const ok = stdout.write(`${clean}\n`, "utf8", err => {
              if (err && isClosedPipeError(err)) {
                pipeBroken = true;
                beginShutdown(EXIT_OK);
                finish();
              }
            });
            if (ok) {
              finish();
            } else {
              cancelDrainWait = finish;
              stdout.once("drain", onDrain);
              stdout.once("error", onErr);
              stdout.once("close", onClose);
            }
          } catch (err) {
            if (isClosedPipeError(err)) {
              pipeBroken = true;
              beginShutdown(EXIT_OK);
            }
            finish();
          }
        }),
    );
    return writeChain;
  };

  const onStdoutError = (err: NodeJS.ErrnoException) => {
    if (isClosedPipeError(err)) {
      pipeBroken = true;
      beginShutdown(EXIT_OK);
    }
  };
  stdout.on("error", onStdoutError);

  // Shutdown coordination.
  let resolveDone!: () => void;
  const donePromise = new Promise<void>(resolve => {
    resolveDone = resolve;
  });

  function stopSse(): void {
    const ac = sseAbort;
    sseAbort = null;
    if (ac !== null) {
      try {
        ac.abort();
      } catch {
        // Ignore abort errors.
      }
    }
  }

  function beginShutdown(code: number): void {
    if (code !== EXIT_OK) exitCode = code;
    if (shuttingDown) return;
    shuttingDown = true;
    shutdownAbort.abort();
    stopSse();
    (cancelDrainWait as (() => void) | null)?.();
    resolveDone();
  }

  // Opens GET /mcp SSE and resolves as soon as HTTP 200 text/event-stream headers arrive (MC3: before subscribe reply).
  async function ensureSseOpen(): Promise<void> {
    while (!shuttingDown && sessionId !== null && activeSubscriptions.size > 0) {
      if (sseAbort !== null && sseLoop !== null) {
        await (sseConnecting ?? Promise.resolve());
        return;
      }
      if (sseLoop !== null) {
        await sseLoop.catch(() => {});
        continue;
      }
      break;
    }
    if (shuttingDown || sessionId === null || activeSubscriptions.size === 0) return;

    const ac = new AbortController();
    sseAbort = ac;

    let resolveHeaders!: () => void;
    const headersReady = new Promise<void>(resolve => {
      resolveHeaders = resolve;
    });
    let settledHeaders = false;
    const markHeadersReady = () => {
      if (!settledHeaders) {
        settledHeaders = true;
        resolveHeaders();
      }
    };

    const runLoop = async () => {
      let backoffMs = SSE_RECONNECT_MIN_MS;
      while (!shuttingDown && !ac.signal.aborted && sessionId !== null && activeSubscriptions.size > 0) {
        const sentSessionId = sessionId;
        let sseRetryDelayMs: number | null = null;
        try {
          const res = await client.stream({
            method: "GET",
            path: "/mcp",
            extraHeaders: {
              accept: "text/event-stream",
              "mcp-protocol-version": protocolVersion,
              "mcp-session-id": sentSessionId,
            },
            signal: ac.signal,
          });

          if (res.status === 401) {
            const agentStopped = agentName !== null && res.headers.get("x-atom-agent") === "stopped";
            await res.body?.cancel().catch(() => {});
            markHeadersReady();
            writeStderr(
              agentStopped
                ? `agent.stopped: ${CLI_WORDS.agentStopped(agentName!)}`
                : "authentication failed on SSE stream (HTTP 401)",
            );
            beginShutdown(EXIT_FAIL);
            return;
          }
          if (res.status === 404) {
            await res.body?.cancel().catch(() => {});
            markHeadersReady();
            // MC3 (#191): allow at most 1 SSE-triggered re-init without an intervening SSE 200,
            // and never self-coalesce while a re-init is already in flight.
            if (!shuttingDown && !ac.signal.aborted && lastInitLine !== null && reinitPromise === null && sseConsecutive404 === 0) {
              sseConsecutive404++;
              void reinitializeSession(sentSessionId).then(outcome => {
                if (outcome === "auth_failed" || outcome === "agent_stopped") beginShutdown(EXIT_FAIL);
              });
              return;
            }
            if (sessionId === sentSessionId) sessionId = null;
            activeSubscriptions.clear();
            writeStderr("MCP session expired or server restarted (HTTP 404)");
            return;
          }
          if (!res.ok || res.body === null) {
            const rawRetry = res.headers.get("retry-after")?.trim();
            if (res.status === 429 && rawRetry !== undefined && RETRY_AFTER_RE.test(rawRetry)) {
              const sec = Math.min(Math.max(1, Number(rawRetry)), 60);
              sseRetryDelayMs = sec * 1000;
            }
            await res.body?.cancel().catch(() => {});
            markHeadersReady();
            writeStderr(
              sseRetryDelayMs !== null
                ? `SSE stream refused (HTTP ${res.status}, Retry-After: ${sseRetryDelayMs / 1000}s)`
                : `SSE stream refused (HTTP ${res.status})`,
            );
          } else {
            sseConsecutive404 = 0;
            backoffMs = SSE_RECONNECT_MIN_MS;
            markHeadersReady();
            const reader = res.body.getReader();
            const decoder = new TextDecoder("utf-8");
            let buf = "";
            let dataLines: string[] = [];
            let dataBytes = 0;
            let droppingEvent = false;
            try {
              for (;;) {
                const { done, value } = await reader.read();
                if (done || shuttingDown || ac.signal.aborted) break;
                buf += decoder.decode(value, { stream: true });
                if (buf.length > MAX_SSE_BUFFER_BYTES) {
                  writeStderr("SSE buffer exceeded limit; reconnecting");
                  break;
                }
                for (;;) {
                  const nl = buf.indexOf("\n");
                  if (nl === -1) break;
                  let line = buf.slice(0, nl);
                  buf = buf.slice(nl + 1);
                  if (line.endsWith("\r")) line = line.slice(0, -1);
                  if (line === "") {
                    if (droppingEvent) {
                      droppingEvent = false;
                      dataLines = [];
                      dataBytes = 0;
                    } else if (dataLines.length > 0) {
                      const payload = dataLines.join("\n").trim();
                      dataLines = [];
                      dataBytes = 0;
                      if (payload !== "" && !shuttingDown && !ac.signal.aborted) {
                        await writeStdoutLine(payload);
                      }
                    }
                    continue;
                  }
                  if (droppingEvent || line.startsWith(":")) continue;
                  if (line.startsWith("data:")) {
                    const v = line.slice(5);
                    const piece = v.startsWith(" ") ? v.slice(1) : v;
                    dataBytes += piece.length;
                    if (dataBytes > MAX_SSE_BUFFER_BYTES) {
                      writeStderr("SSE event exceeded size limit; dropping event");
                      dataLines = [];
                      dataBytes = 0;
                      droppingEvent = true;
                      continue;
                    }
                    dataLines.push(piece);
                  }
                }
              }
            } finally {
              await reader.cancel().catch(() => {});
            }
          }
        } catch (error) {
          markHeadersReady();
          if (shuttingDown || ac.signal.aborted) return;
          const cliErr = asCliError(error);
          writeStderr(`SSE error: ${cliErr.code}${cliErr.detail ? ` (${safeSnippet(cliErr.detail)})` : ""}`);
        }

        if (shuttingDown || ac.signal.aborted || sessionId === null || activeSubscriptions.size === 0) break;
        await new Promise<void>(resolve => {
          const onAbort = () => {
            clearTimeout(t);
            resolve();
          };
          const waitMs = sseRetryDelayMs !== null ? Math.max(backoffMs, sseRetryDelayMs) : backoffMs;
          const t = setTimeout(() => {
            ac.signal.removeEventListener("abort", onAbort);
            resolve();
          }, waitMs);
          t.unref();
          ac.signal.addEventListener("abort", onAbort, { once: true });
        });
        backoffMs = Math.min(SSE_RECONNECT_MAX_MS, backoffMs * 2);
      }
    };

    sseConnecting = headersReady;
    const loop = runLoop().finally(() => {
      markHeadersReady();
      if (sseAbort === ac) sseAbort = null;
      if (sseLoop === loop) {
        sseLoop = null;
        sseConnecting = null;
      }
    });
    sseLoop = loop;
    await headersReady;
  }

  // Bounded concurrency for in-flight POSTs (direct slot handoff) + post-initialize pipelining gate (MC3).
  let initGate: Promise<void> | null = null;
  let inFlightCount = 0;
  const inFlightWaiters: Array<() => void> = [];
  const activePosts = new Set<Promise<void>>();

  const acquirePostSlot = async (): Promise<void> => {
    if (inFlightCount < MAX_IN_FLIGHT_POSTS) {
      inFlightCount++;
      return;
    }
    await new Promise<void>(resolve => inFlightWaiters.push(resolve));
  };

  const releasePostSlot = (): void => {
    const next = inFlightWaiters.shift();
    if (next !== undefined) {
      next();
    } else {
      inFlightCount = Math.max(0, inFlightCount - 1);
    }
  };

  /**
   * MC3 (#191): transparently re-initializes an expired or server-restarted MCP session once
   * (single-flight across concurrent in-flight requests), replaying the host's original
   * `initialize` + `notifications/initialized` and re-creating any active resource subscriptions.
   */
  async function reinitializeSession(staleSessionId: string | null): Promise<ReinitOutcome> {
    if (shuttingDown || pipeBroken || lastInitLine === null) return "failed";
    // Always await an in-flight re-init BEFORE checking `sessionId !== staleSessionId` so concurrent
    // callers never race ahead of `notifications/initialized` and subscription restoration.
    if (reinitPromise !== null) return await reinitPromise;
    if (sessionId !== null && sessionId !== staleSessionId) return "ok";

    const handleReinit401 = (res: Response, bodyText: string, stage: string): "auth_failed" | "agent_stopped" => {
      const agentStopped = agentName !== null && res.headers.get("x-atom-agent") === "stopped";
      writeStderr(
        agentStopped
          ? `agent.stopped: ${CLI_WORDS.agentStopped(agentName!)}`
          : `authentication failed during session re-init ${stage} (HTTP 401): ${safeSnippet(bodyText) || "unauthorized"}`,
      );
      if (sessionId !== null) sessionId = null;
      activeSubscriptions.clear();
      stopSse();
      return agentStopped ? "agent_stopped" : "auth_failed";
    };

    const deleteOrphanSession = async (sid: string): Promise<void> => {
      try {
        const res = await client.stream({
          method: "DELETE",
          path: "/mcp",
          extraHeaders: {
            "mcp-protocol-version": protocolVersion,
            "mcp-session-id": sid,
          },
          signal: AbortSignal.timeout(DELETE_TIMEOUT_MS),
        });
        await res.body?.cancel().catch(() => {});
      } catch {
        // Best-effort orphan cleanup on shutdown race.
      }
    };

    const run = (async (): Promise<ReinitOutcome> => {
      const subsToRestore = [...activeSubscriptions];
      sessionId = null;
      stopSse();

      try {
        const initRes = await client.stream({
          method: "POST",
          path: "/mcp",
          body: lastInitLine!,
          extraHeaders: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": protocolVersion,
          },
          signal: shutdownAbort.signal,
        });
        const initBody = await readBoundedText(initRes, initRes.ok ? MAX_STDIO_LINE_BYTES : MAX_ERROR_BODY_BYTES);
        if (initRes.status === 401) {
          return handleReinit401(initRes, initBody, "initialize");
        }
        const newSid = initRes.headers.get("mcp-session-id")?.trim() ?? "";
        if (shuttingDown || pipeBroken) {
          if (initRes.ok && newSid !== "") await deleteOrphanSession(newSid);
          return "failed";
        }
        if (!initRes.ok || newSid === "") {
          const parsedErr = parseHttpError(initRes, initBody);
          writeStderr(
            `MCP session re-init failed (${parsedErr.message}${parsedErr.retryAfter !== undefined ? `, Retry-After: ${parsedErr.retryAfter}s` : ""}): ${safeSnippet(initBody) || safeSnippet(initRes.statusText)}`,
          );
          activeSubscriptions.clear();
          return !initRes.ok ? { kind: "http_error", error: parsedErr } : "failed";
        }

        sessionId = newSid;
        try {
          const reply = JSON.parse(initBody);
          if (isPlainObject(reply) && isPlainObject(reply.result) && typeof reply.result.protocolVersion === "string") {
            protocolVersion = reply.result.protocolVersion;
          }
        } catch {
          // Keep current protocolVersion.
        }

        if (lastInitializedLine !== null && !shuttingDown && !pipeBroken) {
          const notifRes = await client.stream({
            method: "POST",
            path: "/mcp",
            body: lastInitializedLine,
            extraHeaders: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              "mcp-protocol-version": protocolVersion,
              "mcp-session-id": newSid,
            },
            signal: shutdownAbort.signal,
          });
          if (notifRes.status === 401) {
            const notifBody = await readBoundedText(notifRes, MAX_ERROR_BODY_BYTES);
            return handleReinit401(notifRes, notifBody, "initialized");
          }
          await notifRes.body?.cancel().catch(() => {});
        }

        // Restore active resource subscriptions on the new session and re-open SSE (MC3).
        if (subsToRestore.length > 0 && !shuttingDown && !pipeBroken) {
          for (const uri of subsToRestore) {
            if (shuttingDown || pipeBroken || sessionId !== newSid) break;
            try {
              const subRes = await client.stream({
                method: "POST",
                path: "/mcp",
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: `avioos-reinit-sub-${++reinitSubSeq}`,
                  method: "resources/subscribe",
                  params: { uri },
                }),
                extraHeaders: {
                  "content-type": "application/json",
                  accept: "application/json, text/event-stream",
                  "mcp-protocol-version": protocolVersion,
                  "mcp-session-id": newSid,
                },
                signal: shutdownAbort.signal,
              });
              const subBody = await readBoundedText(subRes, subRes.ok ? MAX_STDIO_LINE_BYTES : MAX_ERROR_BODY_BYTES);
              if (subRes.status === 401) {
                return handleReinit401(subRes, subBody, "subscribe");
              }
              if (!subRes.ok) {
                activeSubscriptions.delete(uri);
                continue;
              }
              try {
                const parsedSub = JSON.parse(subBody);
                if (isPlainObject(parsedSub) && Object.prototype.hasOwnProperty.call(parsedSub, "error")) {
                  activeSubscriptions.delete(uri);
                }
              } catch {
                activeSubscriptions.delete(uri);
              }
            } catch {
              activeSubscriptions.delete(uri);
            }
          }
          if (activeSubscriptions.size > 0 && !shuttingDown && !pipeBroken && sessionId === newSid) {
            await ensureSseOpen();
          }
        }

        if (shuttingDown || pipeBroken) return "failed";
        writeStderr("MCP session expired; re-initialized automatically");
        return "ok";
      } catch (error) {
        if (shuttingDown || pipeBroken || shutdownAbort.signal.aborted) return "failed";
        const cliErr = asCliError(error);
        writeStderr(`MCP session re-init error: ${cliErr.code}${cliErr.detail ? ` (${safeSnippet(cliErr.detail)})` : ""}`);
        activeSubscriptions.clear();
        return "failed";
      }
    })().finally(() => {
      if (reinitPromise === run) reinitPromise = null;
    });

    reinitPromise = run;
    return await run;
  }

  async function forwardFrame(line: string): Promise<void> {
    if (shuttingDown || pipeBroken) return;
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Forward malformed JSON so the server returns standard JSON-RPC -32700.
    }

    const obj = isPlainObject(parsed) ? parsed : null;
    const isInit = obj !== null && obj.method === "initialize";
    const isInitializedNotif = obj !== null && obj.method === "notifications/initialized";
    const isSubscribe = obj !== null && obj.method === "resources/subscribe";
    const isUnsubscribe = obj !== null && obj.method === "resources/unsubscribe";
    const subUri =
      (isSubscribe || isUnsubscribe) && obj !== null && isPlainObject(obj.params) && typeof obj.params.uri === "string"
        ? obj.params.uri
        : null;
    const rpcId = obj !== null && Object.prototype.hasOwnProperty.call(obj, "id") ? obj.id : undefined;

    if (!isInit && initGate !== null) {
      await initGate;
    }
    if (!isInit && reinitPromise !== null) {
      await reinitPromise;
    }
    if (shuttingDown || pipeBroken) return;

    if (isInitializedNotif) {
      lastInitializedLine = line;
    }

    await acquirePostSlot();
    try {
      if (shuttingDown || pipeBroken) return;

      // MC3 (#191): if a prior 404 (e.g. from SSE) cleared sessionId while we still have the
      // host's original `initialize`, transparently re-initialize before sending instead of sending
      // a sessionless POST that would come back HTTP 400.
      if (!isInit && sessionId === null && lastInitLine !== null) {
        const preReinit = await reinitializeSession(null);
        if (preReinit === "auth_failed" || preReinit === "agent_stopped") {
          if (rpcId !== undefined && !pipeBroken) {
            await writeStdoutLine(
              safeJsonLine({
                jsonrpc: "2.0",
                id: rpcId,
                error: { code: -32001, message: preReinit === "agent_stopped" ? "agent.stopped" : "Authentication failed" },
              }),
            );
          }
          beginShutdown(EXIT_FAIL);
          return;
        }
        if (shuttingDown || pipeBroken) return;
        if (typeof preReinit === "object" && preReinit.kind === "http_error") {
          if (rpcId !== undefined) {
            await writeStdoutLine(formatJsonRpcHttpError(rpcId, preReinit.error));
          }
          return;
        }
        if (preReinit === "failed") {
          writeStderr("HTTP 404: MCP session expired and re-initialization failed");
          if (rpcId !== undefined) {
            await writeStdoutLine(
              safeJsonLine({
                jsonrpc: "2.0",
                id: rpcId,
                error: { code: -32000, message: "HTTP 404" },
              }),
            );
          }
          return;
        }
      }

      const sendPost = async (): Promise<{ res: Response; sentSessionId: string | null }> => {
        const sentSessionId = isInit ? null : sessionId;
        const headers: Record<string, string> = {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": protocolVersion,
        };
        if (sentSessionId !== null) {
          headers["mcp-session-id"] = sentSessionId;
        }
        const res = await client.stream({
          method: "POST",
          path: "/mcp",
          body: line,
          extraHeaders: headers,
        });
        return { res, sentSessionId };
      };

      let { res, sentSessionId } = await sendPost();

      // MC3 (#191): on HTTP 404 (expired idle session or restarted server), re-initialize once
      // and retry the failed request transparently.
      if (res.status === 404 && !isInit && sentSessionId !== null && lastInitLine !== null) {
        await res.body?.cancel().catch(() => {});
        const reinit = await reinitializeSession(sentSessionId);
        if (reinit === "ok" && !shuttingDown && !pipeBroken) {
          ({ res, sentSessionId } = await sendPost());
        } else if (reinit === "auth_failed" || reinit === "agent_stopped") {
          if (rpcId !== undefined && !pipeBroken) {
            await writeStdoutLine(
              safeJsonLine({
                jsonrpc: "2.0",
                id: rpcId,
                error: { code: -32001, message: reinit === "agent_stopped" ? "agent.stopped" : "Authentication failed" },
              }),
            );
          }
          beginShutdown(EXIT_FAIL);
          return;
        } else if (typeof reinit === "object" && reinit.kind === "http_error") {
          if (rpcId !== undefined && !shuttingDown && !pipeBroken) {
            await writeStdoutLine(formatJsonRpcHttpError(rpcId, reinit.error));
          }
          return;
        } else {
          writeStderr("HTTP 404: MCP session expired and re-initialization failed");
          if (rpcId !== undefined && !shuttingDown && !pipeBroken) {
            await writeStdoutLine(
              safeJsonLine({
                jsonrpc: "2.0",
                id: rpcId,
                error: { code: -32000, message: "HTTP 404" },
              }),
            );
          }
          return;
        }
      }

      if (res.status === 202 || res.status === 204) {
        await res.body?.cancel().catch(() => {});
        return;
      }

      const bodyText = await readBoundedText(res, res.ok ? MAX_STDIO_LINE_BYTES : MAX_ERROR_BODY_BYTES);

      if (res.status === 401) {
        const agentStopped = agentName !== null && res.headers.get("x-atom-agent") === "stopped";
        if (agentStopped) {
          writeStderr(`agent.stopped: ${CLI_WORDS.agentStopped(agentName!)}`);
        } else {
          writeStderr(`authentication failed (HTTP 401): ${safeSnippet(bodyText) || "unauthorized"}`);
        }
        if (rpcId !== undefined) {
          await writeStdoutLine(
            safeJsonLine({
              jsonrpc: "2.0",
              id: rpcId,
              error: { code: -32001, message: agentStopped ? "agent.stopped" : "Authentication failed" },
            }),
          );
        }
        beginShutdown(EXIT_FAIL);
        return;
      }

      if (res.status === 404 && sentSessionId !== null && sessionId === sentSessionId) {
        sessionId = null;
        activeSubscriptions.clear();
        stopSse();
      }

      if (!res.ok) {
        const parsedErr = parseHttpError(res, bodyText);
        writeStderr(
          `${parsedErr.message}${parsedErr.retryAfter !== undefined ? ` (Retry-After: ${parsedErr.retryAfter}s)` : ""}: ${safeSnippet(bodyText) || safeSnippet(res.statusText)}`,
        );
        if (rpcId !== undefined) {
          await writeStdoutLine(formatJsonRpcHttpError(rpcId, parsedErr));
        }
        return;
      }

      if (isInit) {
        const sid = res.headers.get("mcp-session-id");
        if (sid !== null && sid.trim() !== "") {
          sessionId = sid.trim();
          lastInitLine = line;
        }
        try {
          const reply = JSON.parse(bodyText);
          if (isPlainObject(reply) && isPlainObject(reply.result) && typeof reply.result.protocolVersion === "string") {
            protocolVersion = reply.result.protocolVersion;
          }
        } catch {
          // Keep default protocolVersion.
        }
      }

      // MC3: open GET /mcp SSE BEFORE forwarding the `resources/subscribe` response to stdout.
      if (isSubscribe && subUri !== null && sessionId !== null) {
        try {
          const reply = JSON.parse(bodyText);
          if (isPlainObject(reply) && !Object.prototype.hasOwnProperty.call(reply, "error")) {
            activeSubscriptions.add(subUri);
            await ensureSseOpen();
          }
        } catch {
          // Non-JSON reply; fall through.
        }
      }

      // MC3, DI14: close SSE when active subscriptions drop back to 0.
      if (isUnsubscribe && subUri !== null) {
        try {
          const reply = JSON.parse(bodyText);
          if (isPlainObject(reply) && !Object.prototype.hasOwnProperty.call(reply, "error")) {
            activeSubscriptions.delete(subUri);
            if (activeSubscriptions.size === 0) stopSse();
          }
        } catch {
          // Fall through.
        }
      }

      if (!shuttingDown && !pipeBroken && bodyText.trim() !== "") {
        await writeStdoutLine(bodyText);
      }
    } catch (error) {
      const cliErr = asCliError(error);
      writeStderr(`${cliErr.code}${cliErr.detail ? `: ${safeSnippet(cliErr.detail)}` : ""}`);
      if (rpcId !== undefined && !shuttingDown && !pipeBroken) {
        await writeStdoutLine(
          safeJsonLine({
            jsonrpc: "2.0",
            id: rpcId,
            error: { code: -32000, message: cliErr.detail || cliErr.code },
          }),
        );
      }
    } finally {
      releasePostSlot();
    }
  }

  function dispatchLine(line: string): void {
    const trimmed = line.trim();
    if (trimmed === "" || shuttingDown || pipeBroken) return;
    let isInit = false;
    try {
      const parsed = JSON.parse(trimmed);
      isInit = isPlainObject(parsed) && parsed.method === "initialize";
    } catch {
      // Handled inside forwardFrame.
    }
    const task = forwardFrame(trimmed);
    if (isInit) {
      initGate = task.then(() => {}).catch(() => {});
    }
    activePosts.add(task);
    task.finally(() => activePosts.delete(task));
  }

  // Signal handlers for clean shutdown on SIGINT / SIGTERM (MC3).
  const onSignal = () => beginShutdown(EXIT_OK);
  if (attachSignals) {
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }

  // Streaming UTF-8 line reader on `stdin` with 2.5 MiB byte cap (handles split multi-byte UTF-8 safely).
  let lineChunks: Uint8Array[] = [];
  let lineBytes = 0;
  let droppingOversized = false;

  const flushLineBytes = () => {
    if (droppingOversized) {
      droppingOversized = false;
      lineChunks = [];
      lineBytes = 0;
      writeStderr(`dropped stdin frame exceeding ${MAX_STDIO_LINE_BYTES} bytes`);
      void writeStdoutLine(safeJsonLine({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request too large" } }));
      return;
    }
    if (lineBytes === 0) {
      lineChunks = [];
      return;
    }
    let buf = lineChunks.length === 1 ? lineChunks[0]! : Buffer.concat(lineChunks);
    lineChunks = [];
    lineBytes = 0;
    if (buf.byteLength > 0 && buf[buf.byteLength - 1] === 0x0d) {
      buf = buf.subarray(0, buf.byteLength - 1);
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    } catch {
      writeStderr("invalid UTF-8 frame on stdin");
      void writeStdoutLine(safeJsonLine({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
      return;
    }
    dispatchLine(text);
  };

  const onStdinData = (raw: Buffer | Uint8Array | string) => {
    if (shuttingDown || pipeBroken) return;
    const chunk = typeof raw === "string" ? Buffer.from(raw, "utf8") : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    let start = 0;
    for (let i = 0; i < chunk.byteLength; i++) {
      if (chunk[i] === 0x0a) {
        const piece = chunk.subarray(start, i);
        if (!droppingOversized) {
          if (lineBytes + piece.byteLength > MAX_STDIO_LINE_BYTES) {
            droppingOversized = true;
            lineChunks = [];
            lineBytes = 0;
          } else if (piece.byteLength > 0) {
            lineChunks.push(piece.slice());
            lineBytes += piece.byteLength;
          }
        }
        flushLineBytes();
        start = i + 1;
      }
    }
    if (start < chunk.byteLength && !droppingOversized) {
      const tail = chunk.subarray(start);
      if (lineBytes + tail.byteLength > MAX_STDIO_LINE_BYTES) {
        droppingOversized = true;
        lineChunks = [];
        lineBytes = 0;
      } else {
        lineChunks.push(tail.slice());
        lineBytes += tail.byteLength;
      }
    }
  };

  let stdinEnded = false;
  const onStdinEnd = () => {
    if (stdinEnded) return;
    stdinEnded = true;
    if (lineBytes > 0 || droppingOversized) flushLineBytes();
    resolveDone();
  };

  stdin.on("data", onStdinData);
  stdin.once("end", onStdinEnd);
  stdin.once("close", onStdinEnd);
  if (typeof (stdin as { resume?: () => void }).resume === "function") {
    (stdin as { resume: () => void }).resume();
  }

  await donePromise;

  stdin.off("data", onStdinData);
  stdin.off("end", onStdinEnd);
  stdin.off("close", onStdinEnd);
  if (attachSignals) {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }

  // On clean EOF, wait for any in-flight POSTs and background re-init to finish before sending DELETE /mcp.
  if (!shuttingDown && activePosts.size > 0) {
    await Promise.allSettled([...activePosts]);
  }
  if (!shuttingDown && reinitPromise !== null) {
    await (reinitPromise as Promise<unknown>).catch(() => {});
  }

  shuttingDown = true;
  shutdownAbort.abort();
  stopSse();
  const pendingSse = sseLoop as Promise<void> | null;
  if (pendingSse !== null) {
    await pendingSse.catch(() => {});
  }

  // MC3: best-effort DELETE /mcp with 1-second timeout if initialized.
  if (sessionId !== null) {
    const sid = sessionId;
    sessionId = null;
    try {
      const res = await client.stream({
        method: "DELETE",
        path: "/mcp",
        extraHeaders: {
          "mcp-protocol-version": protocolVersion,
          "mcp-session-id": sid,
        },
        signal: AbortSignal.timeout(DELETE_TIMEOUT_MS),
      });
      await res.body?.cancel().catch(() => {});
    } catch {
      // Best-effort cleanup on exit.
    }
  }

  (cancelDrainWait as (() => void) | null)?.();
  await writeChain;
  stdout.off("error", onStdoutError);
  return exitCode;
}
