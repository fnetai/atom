// Atom over HTTP: where it listens, which requests it answers at all, and how an answer
// looks. See .justai/expert/contract/the-api.md and who-is-asking.md (A40 to A43).

import type { Server, WebSocketHandler } from "bun";
import { chmodSync, lstatSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { AtomError, type ErrorCode } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import { LOOPBACK, originOf, ownNames, type StartSettings } from "./settings";
import { namesOf, nameUnder } from "./gateway/names";
import { ClientDisconnected } from "./changes";
import { frontMatches, plainIp } from "./network";
import { VaultRefusal } from "./vault/refusal";

/**
 * W9: the longest body Bun takes at all, before Atom sees the request: four times the
 * longest a request takes, so that a body too long for its request is refused by its name
 * (`atom.too_large`, `request.too_large`); only one longer than this is Bun's own empty 413.
 */
export const BODY_LIMIT = 10 * 1024 * 1024;

export interface Log {
  info(line: string): void;
  error(line: string, error?: unknown): void;
}

export interface Serving {
  /** The port Atom listens on, also when 0 was asked for. */
  port: number;
  /** A42: Atom's own origin. */
  origin: string;
  /** Where it listens, as URLs. */
  urls: string[];
  /** DI8: Unix domain socket path when listening on a local socket; null otherwise. */
  socket: string | null;
  /** CL14: immediately flips `/health/ready` and `/health` to `503` while `/health/live` stays `200`. */
  beginDrain?(): void;
  stop(drainMs?: number): Promise<void>;
}

/** CL5, CL14: a listener bound in starting mode before startup upgrades complete, then activated with full routes. */
export interface StartingServer extends Serving {
  activate(kernel: Kernel, options?: ServeOptions): void;
  markTooNew(): void;
  beginDrain(): void;
}

/** The parts of a path a route names with `:name`, as Bun gives them: decoded. */
export type Params = Record<string, string>;
export type Handler = (req: Request, params: Params) => Response | Promise<Response>;
export type Routes = Record<string, Partial<Record<"GET" | "POST" | "PUT" | "PATCH" | "DELETE", Handler>>>;

/** LV1: the live-updates WebSocket endpoint (`GET /api/v1/watch`), wired into `Bun.serve`. */
export interface WatchEndpoint {
  /** Validates and upgrades `GET /api/v1/watch`; returns `undefined` once upgraded, or a refusal `Response`. */
  upgrade(req: Request, server: Server<unknown> | undefined): Response | undefined | Promise<Response | undefined>;
  /** Bun WebSocket lifecycle callbacks (`open`, `message`, `close`, `drain`, bounds). */
  websocket: WebSocketHandler<unknown>;
  /** LV9: closes every open WebSocket with `1001` before the HTTP server stops. */
  stop(): void | Promise<void>;
}

/** MC2: the MCP Streamable HTTP endpoint (`/mcp`), wired into `Bun.serve`. */
export interface McpEndpoint {
  /** Handles `GET`, `POST`, and `DELETE` on `/mcp` with access to `server` for `server.timeout(...)`. */
  handle(req: Request, server: Server<unknown> | undefined): Response | Promise<Response>;
  /** MC2: synchronously closes every open SSE stream and clears timers before the HTTP servers stop. */
  stop(): void | Promise<void>;
}

export interface ServeOptions {
  /** The routes beside `/health`: the API (start.ts), and for tests their own. */
  routes?: Routes;
  /** A10: the name of the session cookie, cleared with an answer that says the session is gone (A8); known once the port is. */
  cookie?: () => string;
  /** GW3: the gateway: the names that are its own, and what answers a request that comes under one. */
  gateway?: Hosting;
  /** SH8, SH9: what a path under an app's frame answers; null for a path that is none of a frame's. */
  frames?: (req: Request, path: string) => Promise<Response | null>;
  /** SH14: whether a request carries an app's token that is on: a request of no origin is answered for one alone. */
  byApp?: (req: Request) => boolean | Promise<boolean>;
  /** #297 (SH10, SH14): whether a request carries an active app edit token (`mode: "edit"`, `atom.edit`) opened strictly on `atomId`. */
  byAppDraft?: (req: Request, atomId: string) => boolean | Promise<boolean>;
  /** SH1: what a path at Atom's own names answers of the shell; null where it is the API's. */
  shell?: (req: Request, path: string) => Response | null;
  /** LV1: the WebSocket endpoint for live updates (`GET /api/v1/watch`). */
  watch?: WatchEndpoint;
  /** MC2: the MCP Streamable HTTP endpoint (`/mcp`). */
  mcp?: McpEndpoint;
  /** For tests only: override the direct TCP peer IP (CL16 direct-peer loopback anti-spoofing tests). */
  testPeerIp?: (req: Request) => string | null;
}

/** SH8, SH11: the paths under an app's frame, and the frame page's own script, which a page of no origin reaches without a token. */
const FRAME_PATH = /^\/api\/v1\/apps\/([^/]+\/frames\/|frame\.js$)/;
/** SH10, SH13: session-only app lifecycle routes (open, spare, keep, leave) refuse `Origin: null` before authentication (including on `OPTIONS`), never setting `ACAO: null`. */
const APP_SESSION_PATH = /^\/api\/v1\/apps\/(leave|keep|[^/]+\/(open|spare))$/;
/** AS5, AS7: session-only ask routes that refuse `Origin: null` before authentication (including on `OPTIONS`), never setting `ACAO: null`. */
const ASK_PATH = /^\/api\/v1\/(me\/asks(\/[^/]+)?|runs\/[^/]+\/answer)$/;
/** AC1 to AC5, AG13, PT6, PT7: Activity routes and manual cancel route refuse `Origin: null` before authentication (including on `OPTIONS`), never setting `ACAO: null`. */
const ACTIVITY_PATH = /^\/api\/v1\/(activity\/(runs(\/[^/]+)?|triggers(\/[^/]+)?|processes(\/.*)?|agents(\/[^/]+)?)|runs\/[^/]+\/cancel)$/;
/** VT3: Vault routes refuse `Origin: null` before authentication (including on `OPTIONS`), never setting `ACAO: null`. */
const VAULT_PATH = /^\/api\/v1\/vault(\/|$)/;
/** DI9, DI10, AG15, SM11: System update, notification, and meaning routes refuse `Origin: null` before authentication (including on `OPTIONS`), never setting `ACAO: null`. */
const UPDATE_PATH = /^\/api\/v1\/system\/(update|notifications|meaning)(\/|$)/;
/** OW1–OW14: Welcome, approval, and recovery-mark routes refuse `Origin: null` before authentication (including on `OPTIONS`), never setting `ACAO: null`. */
const WELCOME_APPROVAL_PATH = /^\/api\/v1\/(welcome|approvals|me\/recoveries)(\/|$)/;
/** AG9, AG10, AG13: Held-call and agent put-back routes refuse `Origin: null` before authentication (including on `OPTIONS`), never setting `ACAO: null`. */
const HELD_CALL_PATH = /^\/api\/v1\/(held-calls(\/|$)|me\/agents\/[^/]+\/(refuse-waiting|changes\/[^/]+\/put-back)$)/;
/** FL2: Per-user preference routes refuse `Origin: null` before authentication (including on `OPTIONS`), never setting `ACAO: null`. */
const PREFS_PATH = /^\/api\/v1\/me\/prefs$/;
/** FL3: Protected-folder listing routes refuse `Origin: null` before authentication (including on `OPTIONS`), never setting `ACAO: null`. */
const PROTECTED_PATH = /^\/api\/v1\/protected(\/|$)/;
/** #297: Bin routes are session-only (`A34`) and refuse `Origin: null` before authentication (including on `OPTIONS`), never setting `ACAO: null`. */
const BIN_PATH = /^\/api\/v1\/(me\/bin|bin)(\/|$)/;
/** #297: Per-user draft and share listings are session-only (`A34`) and refuse `Origin: null` before authentication (including on `OPTIONS`), never setting `ACAO: null`. */
const ME_DRAFTS_PATH = /^\/api\/v1\/me\/drafts$/;
const ME_SHARES_PATH = /^\/api\/v1\/me\/shares$/;
const ME_HOME_PATH = /^\/api\/v1\/me\/home$/;
/** #297: Draft read/write/delete accepts `Origin: null` strictly for the matching app edit token opened on `:id` alone. */
const DRAFT_PATH = /^\/api\/v1\/atoms\/([^/]+)\/draft$/;

/** GW3: what answers the requests that come under a name which is not Atom's own. */
export interface Hosting {
  /** GW2: whether the start settings let the gateway answer under this name. */
  lets(name: string): boolean;
  /** The answer to a request under `name`; a failure it throws is answered by its name (W5). `hold` keeps the connection for so many seconds while it is made. */
  answer(req: Request, name: string, hold: (seconds: number) => void): Response | Promise<Response>;
}

/** A17: the address each request came from, as the server found it. */
const addresses = new WeakMap<Request, string>();
/** CL16, A39, OW3: the direct TCP/Unix peer address of each request (never read from forwarded headers). */
const peerAddresses = new WeakMap<Request, string>();
/** F10, AG10: per-request Bun idle-timeout extension for handlers that start flows outside a store write. */
const requestTimeouts = new WeakMap<Request, (seconds: number) => void>();

/** F10, AG10: extend Bun's idle timeout on `req` (no-op if invoked outside `serve`). */
export function extendRequestTimeout(req: Request, seconds: number): void {
  requestTimeouts.get(req)?.(seconds);
}
/** OW1, OW13: requests received over the profile's Unix socket (never inferred from address or `Host`). */
const socketRequests = new WeakSet<Request>();

/**
 * DI8: checks an existing Unix socket file before listening.
 * - If a socket answers, another Atom for this profile is already running -> stops start (`settings.invalid`).
 * - If a socket refuses connection (`ECONNREFUSED`), it was left by a crash -> removed before listening.
 * - Any existing non-socket file is refused (`settings.invalid`).
 */
export async function prepareSocket(path: string): Promise<void> {
  let st;
  try {
    st = lstatSync(path);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return;
    throw new AtomError("settings.invalid", `socket ${path} cannot be inspected`, error);
  }
  if (!st.isSocket()) throw new AtomError("settings.invalid", `socket ${path} already exists and is not a socket`);
  if (process.getuid && st.uid !== process.getuid()) {
    throw new AtomError("settings.invalid", `socket ${path} belongs to another user`);
  }
  const origDev = st.dev;
  const origIno = st.ino;

  const active = await new Promise<boolean>((resolve, reject) => {
    const conn = createConnection(path);
    const timer = setTimeout(() => {
      conn.destroy();
      resolve(true);
    }, 1000);
    conn.once("connect", () => {
      clearTimeout(timer);
      conn.destroy();
      resolve(true);
    });
    conn.once("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      conn.destroy();
      if (err.code === "ECONNREFUSED" || err.code === "ENOENT") resolve(false);
      else reject(new AtomError("settings.invalid", `socket ${path} cannot be probed: ${err.message}`, err));
    });
  });

  if (active) throw new AtomError("settings.invalid", `socket ${path} is already answering (profile already running)`);
  // Re-verify (dev, ino) before unlinking so a concurrent start's freshly bound socket is never removed.
  try {
    const after = lstatSync(path);
    if (after.dev === origDev && after.ino === origIno && after.isSocket()) {
      rmSync(path, { force: true });
    }
  } catch (error) {
    if ((error as { code?: unknown }).code !== "ENOENT") throw error;
  }
}
/** A17: the address a request came from: its connection's, or what a named front server says. */
export function addressOf(req: Request): string {
  return addresses.get(req) ?? "unknown";
}

/** CL16, A39, OW3: the direct TCP/Unix peer address of the connection, never trusting `X-Forwarded-For`. */
export function peerAddressOf(req: Request): string {
  return peerAddresses.get(req) ?? "unknown";
}

/** OW1, OW13: whether the request came over the profile's Unix domain socket. */
export function isSocketRequest(req: Request): boolean {
  return socketRequests.has(req);
}

const READY_PROBE_TIMEOUT_MS = 2_000;
const READY_CACHE_MS = 1_000;

/**
 * CL5, CL14: binds the HTTP/Unix listener immediately in starting mode (`200` on `/health/live`,
 * `503` on `/health/ready`, `/health`, and all non-probe routes) before startup upgrades run;
 * `activate()` swaps in full routes and flips readiness to `true` without rebinding ports.
 */
export function openStartingServer(settings: StartSettings, log: Log): StartingServer {
  let active: { kernel: Kernel; options: ServeOptions; routes: Routes } | null = null;
  let stopping = false;
  let tooNew = false;
  let readyCache: { ok: boolean; at: number } | null = null;
  let readyInFlight: Promise<boolean> | null = null;
  const inFlightPings = new Set<Promise<unknown>>();
  let inFlightHttp = 0;
  let nextReqId = 0;
  const inFlightRequests = new Map<number, string>();
  let drainWaiters: Array<() => void> = [];

  const trackPing = <T>(p: Promise<T>): Promise<T> => {
    inFlightPings.add(p);
    void p.then(
      () => {
        inFlightPings.delete(p);
      },
      () => {
        inFlightPings.delete(p);
      },
    );
    return p;
  };

  const beginDrain = (): void => {
    stopping = true;
    readyCache = null;
  };

  const finishInFlight = (): void => {
    inFlightHttp = Math.max(0, inFlightHttp - 1);
    if (inFlightHttp === 0 && drainWaiters.length > 0) {
      const waiters = drainWaiters;
      drainWaiters = [];
      for (const resolve of waiters) resolve();
    }
  };

  const markTooNew = (): void => {
    tooNew = true;
    readyCache = null;
  };

  async function probeStoreReady(): Promise<boolean> {
    if (stopping || tooNew || active === null) return false;
    const now = Date.now();
    if (readyCache !== null && now - readyCache.at < READY_CACHE_MS) return readyCache.ok;
    if (readyInFlight !== null) return readyInFlight;
    const kernel = active.kernel;
    const run = (async () => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        const pingPromise = trackPing(kernel.ping());
        const ok = await Promise.race([
          pingPromise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new AtomError("store.busy", "readiness probe timed out")), READY_PROBE_TIMEOUT_MS);
            timer.unref();
          }),
        ]);
        if (stopping || tooNew || !ok) {
          readyCache = { ok: false, at: Date.now() };
          return false;
        }
        readyCache = { ok: true, at: Date.now() };
        return true;
      } catch (error) {
        if (error instanceof AtomError && error.code === "store.too_new") {
          markTooNew();
        } else {
          readyCache = { ok: false, at: Date.now() };
        }
        return false;
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    })().finally(() => {
      readyInFlight = null;
    });
    readyInFlight = run;
    return run;
  }

  /**
   * W5: a failure is answered by its name, and nothing of the store, a path or a stack. What
   * it was is for the log, when it is a failure of Atom's: what a request did wrong is its
   * answer alone, so that whoever asks cannot fill the log, nor write lines of their own into it.
   */
  const logged = new WeakSet<object>();
  const failed = (error: unknown): Response => {
    if (error instanceof ClientDisconnected) return failure("input.invalid");
    const name = error instanceof AtomError ? error.code : "server.failed";
    if (name === "store.too_new") markTooNew();
    const again = typeof error === "object" && error !== null && logged.has(error);
    if (typeof error === "object" && error !== null) logged.add(error);
    if ((STATUS[name as ErrorCode] ?? 500) >= 500 && !again) log.error(`a request failed: ${JSON.stringify(error instanceof AtomError ? error.message : String(error))}`, error);
    // A15, LV1, SR11, VT16, MC10, OW13, AG9, AG17, F6, F11, G17, GW12: a request that has to wait is told how long, in seconds.
    if (
      (name === "sign_in.too_many" ||
        name === "approval.slow_down" ||
        name === "watch.too_many" ||
        name === "search.too_many" ||
        name === "vault.too_many" ||
        name === "mcp.too_many" ||
        name === "agent.too_fast" ||
        name === "held_call.too_fast" ||
        name === "flow.busy" ||
        name === "files.busy" ||
        name === "copy.busy") &&
      error instanceof AtomError
    ) {
      const wait = waitSeconds(error.about);
      return answer({ error: name, wait }, 429, { "Retry-After": String(wait) });
    }
    // AG11, AG16: mark ended agent keys belonging to a stopped agent via header while preserving `401 { error: "token.ended" }`.
    if (name === "token.ended" && error instanceof AtomError && error.about === "agent.stopped") {
      return failure(name, { "X-Atom-Agent": "stopped" });
    }
    // W4: what may be seen and not done is refused with the permission that was asked for.
    if (name === "permission.denied" && error instanceof AtomError && error.about !== undefined) return failure(name, {}, { permission: error.about });
    // G4: unsupported package runtime tells the publisher to rebuild on Bun (fixed text, never echoing input).
    if (name === "registry.runtime_unsupported" && error instanceof AtomError && error.about !== undefined) return failure(name, {}, { hint: error.about });
    // VT3, VT5: vault refusals carry safe identifiers (never a secret value).
    if (error instanceof VaultRefusal) return failure(error.code, {}, error.said);
    // A8: a session that ended or is unknown clears the cookie.
    if ((name === "session.ended" || name === "session.unknown") && active?.options.cookie) return failure(name, { "Set-Cookie": cleared(active.options.cookie()) });
    return failure(name);
  };

  let hosts = new Set<string>();
  let ownOrigin = "";
  let unixServer: Server<unknown> | null = null;
  // GW3: gateway host matcher computed upfront so starting mode never answers Atom's probes on a gateway host.
  const startingGatewayNames = namesOf(settings.gatewayHosts, ownNames(settings));

  const dispatch = async (req: Request, server: Server<unknown>): Promise<Response> => {
    const host = req.headers.get("host")?.toLowerCase();
    const gateway = active?.options.gateway;
    // GW3: a name that is not Atom's own and that the settings let is the gateway's, whatever path a route matched.
    const under = host === undefined || hosts.has(host) ? null : nameUnder(host);
    const isGatewayHost = under !== null && (gateway !== undefined ? gateway.lets(under) : startingGatewayNames.lets(under));
    const hosting = isGatewayHost && gateway !== undefined ? gateway : null;

    let pathname: string | null = null;
    try {
      pathname = new URL(req.url).pathname;
    } catch {
      pathname = null;
    }

    // CL14: exact `GET`/`HEAD` `/health/live` and `/health/ready` probes are Host-exempt (unless matching a
    // GW3 gateway host), bypass CORS (`readableBy`), never emit `Access-Control-*`, and expose no version (`DI9`).
    if (!isGatewayHost && (pathname === "/health/live" || pathname === "/health/ready")) {
      if (req.method === "GET" || req.method === "HEAD") {
        if (pathname === "/health/live") {
          return answer({ up: true }, 200);
        }
        const ok = await probeStoreReady();
        return answer({ ready: ok, store: ok }, ok ? 200 : 503);
      }
      if (host !== undefined && hosts.has(host)) {
        return failure("method.unknown", { Allow: "GET, HEAD" });
      }
    }

    // A41: what a page elsewhere points at this machine under its own name gets nothing.
    if (host === undefined || pathname === null || (!hosts.has(host) && !isGatewayHost)) {
      return failure("request.misdirected", { Vary: "Origin" });
    }

    // A17, DI8, CL16: record both the direct peer address (for A39/OW3 anti-spoofing) and the resolved
    // client address (trusting `X-Forwarded-For` only from `settings.front` IPs/CIDRs, never on Unix socket).
    const onSocket = unixServer !== null && server === unixServer;
    if (onSocket) socketRequests.add(req);
    const rawIp = onSocket ? "127.0.0.1" : (active?.options.testPeerIp?.(req) ?? server?.requestIP(req)?.address ?? null);
    const directPeer = onSocket ? "127.0.0.1" : rawIp === null ? "unknown" : plain(rawIp);
    peerAddresses.set(req, directPeer);
    const address = addressFrom(req, rawIp, onSocket ? [] : settings.front);
    // W13: an answer of the API says that it differs by `Origin`; under a host of the gateway none does (GW3).
    if (address === null) return failure("request.forwarded", !isGatewayHost ? { Vary: "Origin" } : {});
    addresses.set(req, address);

    // CL14: track active non-probe HTTP requests by method + route pattern (or fixed word) — never raw paths, query, or frame keys.
    const tracked = pathname !== "/health";
    const reqId = tracked ? ++nextReqId : 0;
    const safeMethod = /^[\x21-\x7e]{1,16}$/.test(req.method) ? req.method : "UNKNOWN";
    if (tracked) {
      inFlightHttp++;
      inFlightRequests.set(reqId, `${safeMethod} unknown`);
    }
    try {
      return await dispatchTracked(req, server, pathname, isGatewayHost, hosting, under, reqId, safeMethod);
    } finally {
      if (tracked) {
        inFlightRequests.delete(reqId);
        finishInFlight();
      }
    }
  };

  const dispatchTracked = async (
    req: Request,
    server: Server<unknown>,
    pathname: string,
    isGatewayHost: boolean,
    hosting: Hosting | null,
    under: string | null,
    reqId: number,
    safeMethod: string,
  ): Promise<Response> => {
    // CL5: before startup upgrades complete, `/health` answers 503 `{ up: true, store: false }` and non-probe routes answer `503 store.busy`.
    if (active === null) {
      if (isGatewayHost) {
        return failure("store.busy");
      }
      if (pathname === "/health") {
        if (req.method !== "GET" && req.method !== "HEAD") {
          return readableBy(req, failure("method.unknown", { Allow: "GET, HEAD" }), settings.origins);
        }
        return readableBy(req, answer({ up: true, store: false }, 503), settings.origins);
      }
      return readableBy(req, failure("store.busy"), settings.origins);
    }

    const { options, routes } = active;
    if (hosting !== null) {
      if (reqId !== 0) inFlightRequests.set(reqId, `${safeMethod} gateway`);
      // GW3: nothing of the API is there: no route, no other origin answered about (W13).
      try {
        // F10: the server ends a request without a body (a `GET`, a `DELETE`) that is not answered within ten seconds or so, unless it is told how long this one may take.
        return await hosting.answer(req, under!, seconds => server?.timeout(req, seconds));
      } catch (error) {
        return failed(error);
      }
    }

    const reqOrigin = req.headers.get("origin");
    const isMcp = pathname === "/mcp" || pathname.startsWith("/mcp/");
    if (isMcp) {
      // MC2, MC4 step 3: pre-auth Origin validation on EVERY method (including OPTIONS),
      // rejecting `Origin: null` and any non-allowed Origin with 403 request.forged and no ACAO.
      if (reqOrigin !== null && (reqOrigin === "null" || (reqOrigin !== ownOrigin && !settings.origins.includes(reqOrigin)))) {
        return failure("request.forged", { Vary: "Origin" });
      }
      if (pathname === "/mcp" && options.mcp !== undefined) {
        if (reqId !== 0) inFlightRequests.set(reqId, `${safeMethod} /mcp`);
        if (req.method === "OPTIONS") {
          if (reqOrigin === null) {
            return failure("method.unknown", { Allow: "GET, POST, DELETE", Vary: "Origin" });
          }
          const preflight = new Response(null, {
            status: 204,
            headers: {
              "Access-Control-Allow-Methods": "GET, POST, DELETE",
              "Access-Control-Allow-Headers": "authorization, content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id",
              "Access-Control-Max-Age": "600",
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
            },
          });
          return readableBy(req, preflight, settings.origins, false, true);
        }
        if (req.method !== "GET" && req.method !== "POST" && req.method !== "DELETE") {
          return readableBy(req, failure("method.unknown", { Allow: "GET, POST, DELETE" }), settings.origins, false, true);
        }
        let answered: Response;
        try {
          answered = await options.mcp.handle(req, server);
        } catch (error) {
          answered = failed(error);
        }
        return readableBy(req, answered, settings.origins, false, true);
      }
    }

    // SH14, LV1, AS5, AS7, AC1-AC5, VT3, DI9-DI10, OW1-OW14: Origin: null handling.
    const fromNowhere = reqOrigin === "null";
    const framePath = fromNowhere && FRAME_PATH.test(pathname);
    const watchPath = fromNowhere && pathname === "/api/v1/watch";
    const askPath = fromNowhere && ASK_PATH.test(pathname);
    const activityPath = fromNowhere && ACTIVITY_PATH.test(pathname);
    const vaultPath = fromNowhere && VAULT_PATH.test(pathname);
    const updatePath = fromNowhere && UPDATE_PATH.test(pathname);
    const welcomeApprovalPath = fromNowhere && WELCOME_APPROVAL_PATH.test(pathname);
    const heldCallPath = fromNowhere && HELD_CALL_PATH.test(pathname);
    const prefsPath = fromNowhere && PREFS_PATH.test(pathname);
    const protectedPath = fromNowhere && PROTECTED_PATH.test(pathname);
    const binPath = fromNowhere && BIN_PATH.test(pathname);
    const meDraftsPath = fromNowhere && ME_DRAFTS_PATH.test(pathname);
    const meSharesPath = fromNowhere && ME_SHARES_PATH.test(pathname);
    const meHomePath = fromNowhere && ME_HOME_PATH.test(pathname);
    const appSessionPath = fromNowhere && APP_SESSION_PATH.test(pathname);
    if (askPath || activityPath || vaultPath || updatePath || welcomeApprovalPath || heldCallPath || prefsPath || protectedPath || binPath || meDraftsPath || meSharesPath || meHomePath || appSessionPath) return failure("request.forged", { Vary: "Origin" });
    const draftMatch = fromNowhere ? DRAFT_PATH.exec(pathname) : null;
    let byApp = false;
    if (fromNowhere && !framePath && !watchPath && req.method !== "OPTIONS") {
      if (draftMatch !== null) {
        let draftAtomId: string | null = null;
        try {
          draftAtomId = decodeURIComponent(draftMatch[1]!);
        } catch {
          draftAtomId = null;
        }
        byApp = draftAtomId !== null && ((await options.byAppDraft?.(req, draftAtomId)) ?? false);
      } else {
        byApp = (await options.byApp?.(req)) ?? false;
      }
    }
    if (fromNowhere && !framePath && req.method !== "OPTIONS" && !byApp) return failure("request.forged", { Vary: "Origin" });

    let answered: Response | undefined;
    try {
      // SH8, SH9: what lies under an app's frame, whatever its depth.
      if (reqId !== 0 && FRAME_PATH.test(pathname)) {
        inFlightRequests.set(reqId, `${safeMethod} ${pathname === "/api/v1/apps/frame.js" ? "/api/v1/apps/frame.js" : "/api/v1/apps/:id/frames/:key"}`);
      }
      const framedAnswer = (await options.frames?.(req, pathname)) ?? null;
      if (framedAnswer !== null) {
        answered = framedAnswer;
      } else {
        const found = matching(routes, pathname);
        if (found.length === 0) {
          // SH1: a path that no route takes, and is not the API's, is the shell's.
          if (reqId !== 0 && options.shell !== undefined) inFlightRequests.set(reqId, `${safeMethod} shell`);
          answered = options.shell?.(req, pathname) ?? failure("path.unknown");
        } else {
          const allowedHere = new Set(found.flatMap(({ methods }) => Object.keys(methods)));
          const asking = req.headers.get("origin") ?? "";
          if (req.method === "OPTIONS" && (settings.origins.includes(asking) || asking === "null")) {
            answered = new Response(null, {
              status: 204,
              headers: {
                "Access-Control-Allow-Methods": [...allowedHere].join(", "),
                "Access-Control-Allow-Headers": "authorization, content-type, if-match",
                "Access-Control-Max-Age": "600",
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
              },
            });
          } else {
            const want = (req.method === "HEAD" ? "GET" : req.method) as keyof Routes[string];
            const route = found.find(({ methods }) => methods[want] !== undefined);
            if (route !== undefined) {
              if (reqId !== 0) inFlightRequests.set(reqId, `${safeMethod} ${route.pattern}`);
              if (pathname === "/api/v1/watch" && want === "GET" && options.watch) {
                answered = await options.watch.upgrade(req, server);
              } else {
                requestTimeouts.set(req, seconds => server.timeout(req, seconds));
                answered = await route.methods[want]!(req, route.params);
              }
            } else {
              const allowed = new Set(found.flatMap(({ methods }) => Object.keys(methods)));
              if (allowed.has("GET")) allowed.add("HEAD");
              answered = failure("method.unknown", { Allow: [...allowed].join(", ") });
            }
          }
        }
      }
    } catch (error) {
      answered = failed(error);
    }
    if (answered === undefined) return undefined as unknown as Response;
    return readableBy(req, answered, settings.origins, byApp || (fromNowhere && !framePath && req.method === "OPTIONS"));
  };

  // Forwarding WebSocket handler so `Bun.serve` can accept upgrades once `activate()` wires `watch`.
  const websocket: WebSocketHandler<unknown> = {
    maxPayloadLength: 4096,
    idleTimeout: 60,
    open(ws) {
      active?.options.watch?.websocket.open?.(ws);
    },
    message(ws, msg) {
      active?.options.watch?.websocket.message?.(ws, msg);
    },
    close(ws, code, reason) {
      active?.options.watch?.websocket.close?.(ws, code, reason);
    },
    drain(ws) {
      active?.options.watch?.websocket.drain?.(ws);
    },
    error(err, ws) {
      active?.options.watch?.websocket.error?.(err, ws);
    },
  };

  const options_ = (hostname: string, port: number) => ({
    hostname,
    port,
    reusePort: false,
    development: false,
    maxRequestBodySize: Math.max(BODY_LIMIT, 4 * settings.filesLimit),
    ...(settings.tls ? { tls: { cert: Bun.file(settings.tls.cert), key: Bun.file(settings.tls.key) } } : {}),
    websocket,
    fetch: (req: Request, server: Server<unknown>) => dispatch(req, server),
    error: failed,
  });

  // Every address on one port: the first one chooses it when 0 is asked for.
  const servers: Server<unknown>[] = [];
  try {
    for (const address of settings.listen) {
      const port = servers.length === 0 ? settings.port : servers[0]!.port!;
      try {
        servers.push(Bun.serve(options_(address, port)));
      } catch (error) {
        if (goesWithout(address, error, settings) && servers.length > 0) {
          log.info(`not listening on ${address}: this system has no IPv6`);
          continue;
        }
        throw new AtomError("settings.invalid", `${address} port ${port}: ${(error as Error).message}`, error);
      }
    }
  } catch (error) {
    for (const server of servers) server.stop(true);
    throw error;
  }

  const port = servers[0]!.port!;
  hosts = new Set([...["localhost", "127.0.0.1", "[::1]"].map(name => `${name}:${port}`), ...settings.hosts]);
  const origin = originOf(settings, port);
  ownOrigin = origin;
  if (settings.origins.includes(origin)) {
    for (const server of servers) server.stop(true);
    throw new AtomError("settings.invalid", `origins (AVIOOS_ORIGINS) names Atom's own origin, ${origin}`);
  }

  // DI8: second `Bun.serve` on the profile's Unix socket sharing the exact same handler and routes.
  let unixInode: { dev: number; ino: number } | null = null;
  if (settings.socket !== null) {
    try {
      const prevUmask = process.umask(0o177);
      try {
        unixServer = Bun.serve({
          unix: settings.socket,
          development: false,
          maxRequestBodySize: Math.max(BODY_LIMIT, 4 * settings.filesLimit),
          websocket,
          fetch: (req: Request, server: Server<unknown>) => dispatch(req, server),
          error: failed,
        });
      } finally {
        process.umask(prevUmask);
      }
      servers.push(unixServer);
      chmodSync(settings.socket, 0o600);
      const sockStat = lstatSync(settings.socket);
      unixInode = { dev: sockStat.dev, ino: sockStat.ino };
    } catch (error) {
      for (const server of servers) server.stop(true);
      if (unixServer !== null) rmSync(settings.socket, { force: true });
      throw new AtomError("settings.invalid", `socket ${settings.socket}: ${(error as Error).message}`, error);
    }
  }

  return {
    port,
    origin,
    urls: servers.filter(s => s !== unixServer).map(server => server.url.href),
    socket: settings.socket,
    activate(kernel: Kernel, options: ServeOptions = {}) {
      const routes: Routes = {
        "/health": {
          GET: () => (stopping || tooNew ? answer({ up: true, store: false }, 503) : trackPing(health(kernel, markTooNew))),
        },
        ...(options.watch ? { "/api/v1/watch": { GET: () => failure("input.invalid") } } : {}),
        ...options.routes,
      };
      active = { kernel, options, routes };
      readyCache = null;
    },
    markTooNew,
    beginDrain,
    async stop(drainMs = 0) {
      beginDrain();
      const drainStart = Date.now();
      const cur = active;
      // MC2, LV9, CL14: close open WebSockets (1001) and MCP SSE streams immediately so long-lived streams never block drain.
      await Promise.allSettled([
        Promise.resolve(cur?.options.mcp?.stop()),
        Promise.resolve(cur?.options.watch?.stop()),
      ]);
      // CL14: wait up to `drainMs` (`AVIOOS_SHUTDOWN_SECONDS`) for in-flight HTTP requests and store pings
      // while `/health/live` stays 200 and `/health/ready` stays 503.
      let timedOut = false;
      const waitBudget = (budgetMs: number, work: Promise<unknown>): Promise<void> => {
        if (budgetMs <= 0) {
          timedOut = true;
          return Promise.resolve();
        }
        let timer: ReturnType<typeof setTimeout> | null = null;
        return Promise.race([
          work.then(() => {}),
          new Promise<void>(resolve => {
            timer = setTimeout(() => {
              timedOut = true;
              resolve();
            }, budgetMs);
            timer.unref();
          }),
        ]).finally(() => {
          if (timer !== null) clearTimeout(timer);
        });
      };
      const remainingMs = () => Math.max(0, drainMs - (Date.now() - drainStart));
      if (drainMs > 0 && (inFlightHttp > 0 || inFlightPings.size > 0)) {
        const waitAll = (async () => {
          while (inFlightHttp > 0 || inFlightPings.size > 0) {
            if (inFlightHttp > 0) {
              await new Promise<void>(resolve => {
                if (inFlightHttp === 0) resolve();
                else drainWaiters.push(resolve);
              });
            }
            if (inFlightPings.size > 0) {
              await Promise.allSettled([...inFlightPings]);
            }
          }
        })();
        await waitBudget(remainingMs(), waitAll);
      } else if (inFlightPings.size > 0) {
        // When drainMs = 0, wait briefly for any in-flight /health or /health/ready ping to finish its reading (ST13).
        await waitBudget(2_000, Promise.allSettled([...inFlightPings]));
      }
      // Stop HTTP/Unix listeners cleanly (or force-close if drain window expired).
      if (timedOut) {
        if (inFlightRequests.size > 0) {
          const all = [...inFlightRequests.values()];
          const shown = all.slice(0, 20).join(", ");
          const more = all.length > 20 ? `, and ${all.length - 20} more` : "";
          log.error(`stop gave up with ${all.length} request(s) in flight: ${shown}${more}`);
        }
        for (const server of servers) server.stop(true);
      } else {
        let forceTimer: ReturnType<typeof setTimeout> | null = null;
        const stopBudget = drainMs > 0 ? Math.max(1_000, remainingMs()) : 5_000;
        await Promise.race([
          Promise.allSettled(servers.map(server => server.stop())),
          new Promise<void>(resolve => {
            forceTimer = setTimeout(() => {
              for (const server of servers) server.stop(true);
              resolve();
            }, stopBudget);
            forceTimer.unref();
          }),
        ]);
        if (forceTimer !== null) clearTimeout(forceTimer);
      }
      // Final brief wait for any in-flight pings spawned just before server.stop() to release their reading before kernel.close() (ST13).
      if (inFlightPings.size > 0 && !timedOut) {
        await waitBudget(Math.min(1_000, Math.max(200, remainingMs())), Promise.allSettled([...inFlightPings]));
      }
      if (settings.socket !== null && unixInode !== null) {
        try {
          const stat = lstatSync(settings.socket);
          if (stat.dev === unixInode.dev && stat.ino === unixInode.ino) rmSync(settings.socket, { force: true });
        } catch {
          // Already removed.
        }
      }
    },
  };
}

/**
 * A40, A41. Listens where the settings say: without a certificate, on this machine's
 * loopback addresses only. Every answer is given only to a request whose `Host` is one
 * Atom answers to.
 */
export function serve(kernel: Kernel, settings: StartSettings, log: Log, options: ServeOptions = {}): Serving {
  const starting = openStartingServer(settings, log);
  starting.activate(kernel, options);
  return starting;
}

/**
 * A17: the address of a request. A request that carries `Forwarded`, `X-Forwarded-For` or
 * `X-Real-IP` is believed only from a front server the settings name, and then the address
 * is the right-most that is not that server's; from anywhere else it is refused (null).
 */
export function addressFrom(req: Request, given: string | null, front: string[]): string | null {
  const said = req.headers.get("x-forwarded-for") ?? req.headers.get("forwarded") ?? req.headers.get("x-real-ip");
  // On `::`, a client over IPv4 comes as `::ffff:a.b.c.d` (or hex `::ffff:xxxx:xxxx`): normalize to `a.b.c.d`.
  const connection = given === null ? null : plain(given);
  const from = connection ?? "unknown";
  if (said === null) return from;
  if (connection === null || !frontMatches(front, connection)) return null;
  // From a front server (IP or CIDR, CL16), `X-Forwarded-For` alone, to which it adds the address it was asked
  // from: what a client wrote there itself is to the left of that. `Forwarded` and
  // `X-Real-IP` are not read, so that a client cannot set one the front leaves alone.
  const named = (req.headers.get("x-forwarded-for") ?? "").split(",").map(part => plain(part.trim())).filter(part => part !== "");
  return named.reverse().find(address => !frontMatches(front, address)) ?? from;
}

/** An IPv4 address mapped into IPv6 (dotted-quad or hex) is the IPv4 address it maps (`CL16`). */
export function plain(address: string): string {
  return plainIp(address);
}

/** A9: the cookie that ends one: the same name, emptied, kept for no time. */
export function cleared(name: string): string {
  return new Bun.Cookie(name, "", { path: "/", httpOnly: true, secure: true, sameSite: "lax", maxAge: 0 }).serialize();
}

/**
 * The routes a path is, and what they name, as Bun matches them: a `:name` is one part,
 * never empty, and a part written out is taken before a `:name` in the same place. Bun
 * chooses for each method apart, so every pattern that fits is kept, the closest first.
 */
function matching(routes: Routes, path: string): { pattern: string; methods: Routes[string]; params: Params }[] {
  const parts = path.split("/");
  const found: { pattern: string; methods: Routes[string]; params: Params }[] = [];
  const patterns = Object.keys(routes)
    .map(pattern => pattern.split("/"))
    .filter(wanted => wanted.length === parts.length)
    .sort(moreWrittenOut);
  for (const wanted of patterns) {
    const params: Params = {};
    const fits = wanted.every((part, i) => {
      if (!part.startsWith(":")) return part === parts[i];
      if (parts[i] === "") return false;
      params[part.slice(1)] = decoded(parts[i]!);
      return true;
    });
    if (fits) {
      const pattern = wanted.join("/");
      found.push({ pattern, methods: routes[pattern]!, params });
    }
  }
  return found;
}

/** The pattern with a part written out where the other has a `:name` comes first. */
function moreWrittenOut(a: string[], b: string[]): number {
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!.startsWith(":");
    const right = b[i]!.startsWith(":");
    if (left !== right) return left ? 1 : -1;
  }
  return 0;
}

/**
 * As Bun 1.4.5 decodes a part (measured): a `%` without two hex digits is U+FFFD, and so is
 * each sequence of bytes that is not UTF-8, once for the sequence.
 */
function decoded(part: string): string {
  const bytes: number[] = [];
  const text = new TextEncoder();
  for (let i = 0; i < part.length; ) {
    if (part[i] === "%") {
      const hex = part.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        bytes.push(parseInt(hex, 16));
        i += 3;
      } else {
        // Bun takes the two that follow with it when there are two, and the `%` alone at the end.
        bytes.push(0xef, 0xbf, 0xbd);
        i += hex.length === 2 ? 3 : 1;
      }
      continue;
    }
    const char = String.fromCodePoint(part.codePointAt(i)!);
    bytes.push(...text.encode(char));
    i += char.length;
  }
  return utf8(bytes);
}

/** UTF-8, with one U+FFFD for each sequence that is not: overlong, a surrogate, past U+10FFFF, cut short. */
function utf8(bytes: number[]): string {
  let out = "";
  for (let i = 0; i < bytes.length; ) {
    const lead = bytes[i]!;
    const length = lead < 0x80 ? 1 : lead >= 0xc0 && lead < 0xe0 ? 2 : lead >= 0xe0 && lead < 0xf0 ? 3 : lead >= 0xf0 && lead < 0xf8 ? 4 : 0;
    if (length === 1) {
      out += String.fromCharCode(lead);
      i++;
      continue;
    }
    if (length === 0) {
      out += "\uFFFD";
      i++;
      continue;
    }
    let following = 0;
    while (following < length - 1 && i + 1 + following < bytes.length && (bytes[i + 1 + following]! & 0xc0) === 0x80) following++;
    if (following < length - 1) {
      out += "\uFFFD";
      i += 1 + following;
      continue;
    }
    let point = lead & (0xff >> (length + 1));
    for (let k = 1; k < length; k++) point = (point << 6) | (bytes[i + k]! & 0x3f);
    const least = [0, 0, 0x80, 0x800, 0x10000][length]!;
    out += point < least || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff) ? "\uFFFD" : String.fromCodePoint(point);
    i += length;
  }
  return out;
}

/**
 * A41: a system without IPv6 has no ::1, and Atom goes on without it, when nothing else was
 * said about where it listens. Any other failure, the port taken above all, stops it: who
 * holds [::1] on Atom's port would get what a browser sends to localhost.
 */
export function goesWithout(address: string, error: unknown, settings: Pick<StartSettings, "listenDefault">): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return settings.listenDefault && address === LOOPBACK[1] && (code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT");
}

/** W19: whether the process is up, and whether its store answers. Nothing else. */
async function health(kernel: Kernel, onTooNew?: () => void): Promise<Response> {
  let answers: boolean;
  try {
    answers = await kernel.ping();
  } catch (error) {
    if (error instanceof AtomError && error.code === "store.too_new") onTooNew?.();
    answers = false;
  }
  return answer({ up: true, store: answers }, answers ? 200 : 503);
}

/** The statuses of the-api.md, for the names this server answers so far; anything else is 500. */
export const STATUS: Partial<Record<ErrorCode, number>> = {
  "input.invalid": 400,
  "page.invalid": 400,
  "permission.unknown": 400,
  "atom.name_required": 400,
  "atom.type_required": 400,
  "atom.name_invalid": 400,
  "atom.type_invalid": 400,
  "atom.urn_invalid": 400,
  "permission.denied": 403,
  "atom.not_found": 404,
  "atom.parent_not_found": 404,
  "path.unknown": 404,
  "method.unknown": 405,
  "atom.name_taken": 409,
  "atom.urn_taken": 409,
  "atom.cycle": 409,
  "atom.too_deep": 409,
  "atom.too_many": 409,
  "grant.fixed": 409,
  "atom.kept": 409,
  "atom.changed": 412,
  "atom.too_large": 413,
  "request.too_large": 413,
  "session.ended": 401,
  "session.unknown": 401,
  "token.ended": 401,
  "token.unknown": 401,
  "token.too_many": 409,
  "agent.exists": 409,
  "agent.too_many": 409,
  "agent.stopped": 409,
  "agent.too_fast": 429,
  "agent.trail_full": 409,
  "held_call.full": 409,
  "held_call.too_fast": 429,
  "held_call.stale": 409,
  "held_call.ended": 410,
  "sign_in.refused": 401,
  "sign_in.again": 401,
  "sign_in.step_required": 401,
  "sign_in.too_many": 429,
  "sign_in.way_off": 403,
  "approval.wrong_code": 400,
  "approval.denied": 403,
  "approval.ended": 410,
  "approval.slow_down": 429,
  "provider.unreachable": 502,
  "type.unknown": 400,
  "type.refused": 400,
  "version.exists": 409,
  "registry.kind_unknown": 400,
  "registry.kind_mismatch": 409,
  "registry.runtime_unsupported": 422,
  "files.unknown": 400,
  "files.invalid": 400,
  "files.too_many": 400,
  "files.too_large": 413,
  "files.withdrawn": 410,
  "files.busy": 429,
  "files.no_space": 507,
  "file.too_large": 413,
  "file.blob_unsupported": 400,
  "file.schema_invalid": 400,
  "bin.full": 409,
  "bin.too_large": 413,
  "bin.not_allowed": 409,
  "bin.id_taken": 409,
  "bin.undo_over": 409,
  "bin.place_gone": 409,
  "draft.full": 409,
  "copy.too_large": 413,
  "copy.busy": 429,
  "password.invalid": 400,
  "setup.refused": 403,
  "request.forged": 403,
  "request.forwarded": 400,
  "request.misdirected": 421,
  "address.refused": 400,
  "address.unknown": 404,
  "range.unsatisfiable": 416,
  "trigger.refused": 400,
  "flow.unfit": 400,
  "flow.unloadable": 502,
  "flow.failed": 502,
  "flow.timeout": 504,
  "flow.busy": 429,
  "run.not_waiting": 409,
  "run.over": 409,
  "run.too_many": 507,
  "process.over": 409,
  "ask.invalid": 422,
  "app.refused": 400,
  "app.unconsented": 403,
  "watch.too_many": 429,
  "search.too_many": 429,
  "vault.full": 409,
  "vault.bound": 409,
  "vault.gone": 410,
  "vault.too_many": 429,
  "mcp.session_unknown": 404,
  "mcp.too_many": 429,
  "update.homebrew": 409,
  "update.managed": 409,
  "update.remote": 409,
  "update.reinstall": 409,
  "meaning.locked": 409,
  "meaning.needs_consent": 409,
  "meaning.busy": 409,
  "meaning.unavailable": 502,
  "system.unsupported": 409,
  "store.busy": 503,
  "store.too_new": 503,
  "store.unsupported": 503,
  "store.closed": 503,
};

/** Parses a positive integer wait time in seconds from an AtomError `about` / `Retry-After` string (minimum 1 s). */
export function waitSeconds(raw: string | undefined, fallback = 1): number {
  if (raw !== undefined && /^\d{1,9}$/.test(raw)) {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n >= 1) return n;
  }
  return fallback;
}

/**
 * W5: a failure is answered with its name and the status that goes with it; what it was
 * about only where it is something the request itself said (`with`).
 */
export function failure(name: ErrorCode, headers: Record<string, string> = {}, with_: Record<string, string | number> = {}): Response {
  return answer({ error: name, ...with_ }, STATUS[name] ?? 500, headers);
}

/**
 * W13: an answer to a request from an origin the start settings name may be read by it: it
 * is told so, by name (never `*`), with what it may read of the headers; it is never told it
 * may send the cookie (no `Access-Control-Allow-Credentials`), so a browser sends none and
 * reads no answer to one. Every answer says that it differs by `Origin`.
 */
function readableBy(req: Request, answered: Response, origins: readonly string[], fromNowhere = false, exposeMcpSession = false): Response {
  const origin = req.headers.get("origin");
  answered.headers.append("Vary", "Origin");
  const expose = exposeMcpSession ? "ETag, Retry-After, Mcp-Session-Id" : "ETag, Retry-After";
  // SH14: a page of no origin, for an app's token alone, and never with the cookie.
  if (fromNowhere) {
    answered.headers.set("Access-Control-Allow-Origin", "null");
    answered.headers.set("Access-Control-Expose-Headers", expose);
    return answered;
  }
  if (origin === null || !origins.includes(origin)) return answered;
  answered.headers.set("Access-Control-Allow-Origin", origin);
  answered.headers.set("Access-Control-Expose-Headers", expose);
  return answered;
}

/** Every answer is JSON, kept by no cache, and read as nothing else. */
export function answer(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers },
  });
}
