// Atom over HTTP: where it listens, which requests it answers at all, and how an answer
// looks. See .justai/expert/contract/the-api.md and who-is-asking.md (A40 to A43).

import type { Server, WebSocketHandler } from "bun";
import { chmodSync, lstatSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { AtomError, type ErrorCode } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import { LOOPBACK, originOf, type StartSettings } from "./settings";
import { nameUnder } from "./gateway/names";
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
  stop(): Promise<void>;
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
  stop(): void;
}

/** MC2: the MCP Streamable HTTP endpoint (`/mcp`), wired into `Bun.serve`. */
export interface McpEndpoint {
  /** Handles `GET`, `POST`, and `DELETE` on `/mcp` with access to `server` for `server.timeout(...)`. */
  handle(req: Request, server: Server<unknown> | undefined): Response | Promise<Response>;
  /** MC2: synchronously closes every open SSE stream and clears timers before the HTTP servers stop. */
  stop(): void;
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
  /** SH1: what a path at Atom's own names answers of the shell; null where it is the API's. */
  shell?: (req: Request, path: string) => Response | null;
  /** LV1: the WebSocket endpoint for live updates (`GET /api/v1/watch`). */
  watch?: WatchEndpoint;
  /** MC2: the MCP Streamable HTTP endpoint (`/mcp`). */
  mcp?: McpEndpoint;
}

/** SH8, SH11: the paths under an app's frame, and the frame page's own script, which a page of no origin reaches without a token. */
const FRAME_PATH = /^\/api\/v1\/apps\/([^/]+\/frames\/|frame\.js$)/;
/** AS5, AS7: session-only ask routes that refuse `Origin: null` before authentication (including on `OPTIONS`), never setting `ACAO: null`. */
const ASK_PATH = /^\/api\/v1\/(me\/asks(\/[^/]+)?|runs\/[^/]+\/answer)$/;
/** AC1 to AC5: Activity read routes and manual cancel route refuse `Origin: null` before authentication (including on `OPTIONS`), never setting `ACAO: null`. */
const ACTIVITY_PATH = /^\/api\/v1\/(activity\/(runs(\/[^/]+)?|triggers(\/[^/]+)?|processes)|runs\/[^/]+\/cancel)$/;
/** VT3: Vault routes refuse `Origin: null` before authentication (including on `OPTIONS`), never setting `ACAO: null`. */
const VAULT_PATH = /^\/api\/v1\/vault(\/|$)/;
/** DI9, DI10: System update routes refuse `Origin: null` before authentication (including on `OPTIONS`), never setting `ACAO: null`. */
const UPDATE_PATH = /^\/api\/v1\/system\/update(\/|$)/;
/** OW1–OW14: Welcome, approval, and recovery-mark routes refuse `Origin: null` before authentication (including on `OPTIONS`), never setting `ACAO: null`. */
const WELCOME_APPROVAL_PATH = /^\/api\/v1\/(welcome|approvals|me\/recoveries)(\/|$)/;

/** GW3: what answers the requests that come under a name which is not Atom's own. */
export interface Hosting {
  /** GW2: whether the start settings let the gateway answer under this name. */
  lets(name: string): boolean;
  /** The answer to a request under `name`; a failure it throws is answered by its name (W5). `hold` keeps the connection for so many seconds while it is made. */
  answer(req: Request, name: string, hold: (seconds: number) => void): Response | Promise<Response>;
}

/** A17: the address each request came from, as the server found it. */
const addresses = new WeakMap<Request, string>();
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

/** OW1, OW13: whether the request came over the profile's Unix domain socket. */
export function isSocketRequest(req: Request): boolean {
  return socketRequests.has(req);
}

/**
 * A40, A41. Listens where the settings say: without a certificate, on this machine's
 * loopback addresses only. Every answer is given only to a request whose `Host` is one
 * Atom answers to.
 */
export function serve(kernel: Kernel, settings: StartSettings, log: Log, options: ServeOptions = {}): Serving {
  const routes: Routes = {
    "/health": { GET: () => health(kernel) },
    ...(options.watch ? { "/api/v1/watch": { GET: () => failure("input.invalid") } } : {}),
    ...options.routes,
  };

  /**
   * W5: a failure is answered by its name, and nothing of the store, a path or a stack. What
   * it was is for the log, when it is a failure of Atom's: what a request did wrong is its
   * answer alone, so that whoever asks cannot fill the log, nor write lines of their own into it.
   */
  // One failure that is the answer to many requests, as a provider's that is kept a while (A23), is logged once.
  const logged = new WeakSet<object>();
  const failed = (error: unknown): Response => {
    const name = error instanceof AtomError ? error.code : "server.failed";
    const again = typeof error === "object" && error !== null && logged.has(error);
    if (typeof error === "object" && error !== null) logged.add(error);
    if ((STATUS[name as ErrorCode] ?? 500) >= 500 && !again) log.error(`a request failed: ${JSON.stringify(error instanceof AtomError ? error.message : String(error))}`, error);
    // A15, LV1, SR11, VT16, MC10, OW13: a request that has to wait is told how long, in seconds.
    if (
      (name === "sign_in.too_many" || name === "approval.slow_down" || name === "watch.too_many" || name === "search.too_many" || name === "vault.too_many" || name === "mcp.too_many") &&
      error instanceof AtomError &&
      /^\d+$/.test(error.about ?? "")
    ) {
      return answer({ error: name, wait: Number(error.about) }, 429, { "Retry-After": error.about! });
    }
    // W4: what may be seen and not done is refused with the permission that was asked for.
    if (name === "permission.denied" && error instanceof AtomError && error.about !== undefined) return failure(name, {}, { permission: error.about });
    // VT3, VT5: vault refusals carry safe identifiers (never a secret value).
    if (error instanceof VaultRefusal) return failure(error.code, {}, error.said);
    // A8: a session that ended or is unknown clears the cookie.
    if ((name === "session.ended" || name === "session.unknown") && options.cookie) return failure(name, { "Set-Cookie": cleared(options.cookie()) });
    return failure(name);
  };

  let hosts = new Set<string>();
  let ownOrigin = "";
  let unixServer: Server<unknown> | null = null;
  const guarded = (handler: (req: Request, params: Params, server?: Server<unknown>) => Response | undefined | Promise<Response | undefined>) => async (req: Request, params: Params, server?: Server<unknown>) => {
    // A41: what a page elsewhere points at this machine under its own name gets nothing.
    const host = req.headers.get("host")?.toLowerCase();
    // GW3: a name that is not Atom's own and that the settings let is the gateway's, whatever path a route matched.
    const under = host === undefined || hosts.has(host) || options.gateway === undefined ? null : nameUnder(host);
    const hosting = under !== null && options.gateway!.lets(under) ? options.gateway! : null;
    if (host === undefined || (!hosts.has(host) && hosting === null)) return failure("request.misdirected", { Vary: "Origin" });
    // A17, DI8: the address is the connection's; on the Unix domain socket `requestIP` is null,
    // which means this machine (`127.0.0.1`), and forwarded headers are never trusted over it.
    const onSocket = unixServer !== null && server === unixServer;
    if (onSocket) socketRequests.add(req);
    const rawIp = server?.requestIP(req)?.address ?? null;
    const address = addressFrom(req, onSocket ? "127.0.0.1" : rawIp, onSocket ? [] : settings.front);
    // W13: an answer of the API says that it differs by `Origin`; under a host of the gateway none does (GW3).
    if (address === null) return failure("request.forwarded", hosting === null ? { Vary: "Origin" } : {});
    addresses.set(req, address);
    if (hosting !== null) {
      // GW3: nothing of the API is there: no route, no other origin answered about (W13).
      try {
        // F10: the server ends a request without a body (a `GET`, a `DELETE`) that is not answered within ten seconds or so, unless it is told how long this one may take.
        return await hosting.answer(req, under!, seconds => server?.timeout(req, seconds));
      } catch (error) {
        return failed(error);
      }
    }
    const reqOrigin = req.headers.get("origin");
    const pathname = new URL(req.url).pathname;
    const isMcp = pathname === "/mcp" || pathname.startsWith("/mcp/");
    if (isMcp) {
      // MC2, MC4 step 3: pre-auth Origin validation on EVERY method (including OPTIONS),
      // rejecting `Origin: null` and any non-allowed Origin with 403 request.forged and no ACAO.
      if (reqOrigin !== null && (reqOrigin === "null" || (reqOrigin !== ownOrigin && !settings.origins.includes(reqOrigin)))) {
        return failure("request.forged", { Vary: "Origin" });
      }
      if (pathname === "/mcp" && options.mcp !== undefined) {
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
    // SH14: a request of no origin is refused before anything else, whatever its method, unless it carries an app's token;
    // LV1: `/api/v1/watch` refuses `Origin: null` before authentication even for an app's token (never setting ACAO: null);
    // AS5, AS7: the ask routes refuse `Origin: null` before authentication on every method, `OPTIONS` included, never setting ACAO: null.
    const fromNowhere = reqOrigin === "null";
    const framePath = fromNowhere && FRAME_PATH.test(pathname);
    const watchPath = fromNowhere && pathname === "/api/v1/watch";
    const askPath = fromNowhere && ASK_PATH.test(pathname);
    const activityPath = fromNowhere && ACTIVITY_PATH.test(pathname);
    const vaultPath = fromNowhere && VAULT_PATH.test(pathname);
    const updatePath = fromNowhere && UPDATE_PATH.test(pathname);
    const welcomeApprovalPath = fromNowhere && WELCOME_APPROVAL_PATH.test(pathname);
    if (askPath || activityPath || vaultPath || updatePath || welcomeApprovalPath) return failure("request.forged", { Vary: "Origin" });
    const byApp = fromNowhere && !framePath && !watchPath && req.method !== "OPTIONS" && ((await options.byApp?.(req)) ?? false);
    if (fromNowhere && !framePath && req.method !== "OPTIONS" && !byApp) return failure("request.forged", { Vary: "Origin" });
    let answered: Response | undefined;
    try {
      answered = await handler(req, params, server);
    } catch (error) {
      answered = failed(error);
    }
    if (answered === undefined) return undefined as unknown as Response;
    return readableBy(req, answered, settings.origins, byApp || (fromNowhere && !framePath && req.method === "OPTIONS"));
  };

  // Bun gives a route the server as its second argument, and what the path names as `req.params`.
  const bunRoutes: Record<string, Record<string, (req: Request, server: Server<unknown>) => Response | Promise<Response>>> = {};
  for (const [path, methods] of Object.entries(routes)) {
    bunRoutes[path] = Object.fromEntries(
      Object.entries(methods).map(([method, handler]) => {
        const invoke =
          path === "/api/v1/watch" && method === "GET" && options.watch
            ? (req: Request, _params: Params, server?: Server<unknown>) => options.watch!.upgrade(req, server)
            : (req: Request, params: Params) => handler!(req, params);
        const answered = guarded(invoke);
        return [method, (req: Request, server: Server<unknown>) => answered(req, (req as Request & { params?: Params }).params ?? {}, server)];
      }),
    );
  }

  const unmatched = (req: Request, server: Server<unknown>) => guarded(async () => {
    // The path only: the rest of `req.url` is made of the `Host` the request sent. Bun's
    // routes match the path as it was sent, `req.url` has it made plain (`/x/../health` is
    // `/health`), and a method a route does not take comes here too: what the routes did
    // not answer is matched here again, by the plain path.
    const path = new URL(req.url).pathname;
    // SH8, SH9: what lies under an app's frame, whatever its depth.
    const framedAnswer = (await options.frames?.(req, path)) ?? null;
    if (framedAnswer !== null) return framedAnswer;
    const found = matching(routes, path);
    // SH1: a path that no route takes, and is not the API's, is the shell's.
    if (found.length === 0) return options.shell?.(req, path) ?? failure("path.unknown");
    // W13: a browser asks first whether another origin may send this request; one the start
    // settings name is told which methods and headers it may send, and the cookie is not one.
    const allowedHere = new Set(found.flatMap(({ methods }) => Object.keys(methods)));
    const asking = req.headers.get("origin") ?? "";
    // SH14: a page of no origin is told it may send a token, which the request itself is then asked for.
    if (req.method === "OPTIONS" && (settings.origins.includes(asking) || asking === "null")) {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Methods": [...allowedHere].join(", "),
          "Access-Control-Allow-Headers": "authorization, content-type, if-match",
          "Access-Control-Max-Age": "600",
          // W22: kept by no cache and read as nothing else; with no body, it has no type.
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    // HEAD is answered as GET is, as Bun answers it.
    const want = (req.method === "HEAD" ? "GET" : req.method) as keyof Routes[string];
    const route = found.find(({ methods }) => methods[want] !== undefined);
    if (route !== undefined) {
      if (path === "/api/v1/watch" && want === "GET" && options.watch) return options.watch.upgrade(req, server);
      return route.methods[want]!(req, route.params);
    }
    const allowed = new Set(found.flatMap(({ methods }) => Object.keys(methods)));
    if (allowed.has("GET")) allowed.add("HEAD");
    return failure("method.unknown", { Allow: [...allowed].join(", ") });
  })(req, {}, server);

  const options_ = (hostname: string, port: number) => ({
    hostname,
    port,
    // With `development: false` and this left unsaid, Bun 1.4.5 shares the port with another
    // process that listens on it (macOS and Linux; the types say the default is false): a
    // second Atom would take half of the requests. Said, the second is refused.
    reusePort: false,
    development: false,
    // G19: four times the longest archive, where that is more: so that an archive too long is Atom's to refuse by name.
    maxRequestBodySize: Math.max(BODY_LIMIT, 4 * settings.filesLimit),
    ...(settings.tls ? { tls: { cert: Bun.file(settings.tls.cert), key: Bun.file(settings.tls.key) } } : {}),
    ...(options.watch ? { websocket: options.watch.websocket } : {}),
    routes: bunRoutes,
    // Bun gives `fetch` the server as its second argument, never params.
    fetch: (req: Request, server: Server<unknown>) => unmatched(req, server),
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
  // W13: Atom's own origin is never one of the others. Said in the settings, they refuse it;
  // made of the port, it is known only now, and Atom does not start with it named.
  const origin = originOf(settings, port);
  ownOrigin = origin;
  if (settings.origins.includes(origin)) {
    for (const server of servers) server.stop(true);
    throw new AtomError("settings.invalid", `origins (AVIOOS_ORIGINS) names Atom's own origin, ${origin}`);
  }

  // DI8: second `Bun.serve` on the profile's Unix socket sharing the exact same handler and routes.
  // Wrap bind in umask 0o177 so the socket inode is atomically created 0600 (no bind->chmod race window).
  let unixInode: { dev: number; ino: number } | null = null;
  if (settings.socket !== null) {
    try {
      const prevUmask = process.umask(0o177);
      try {
        unixServer = Bun.serve({
          unix: settings.socket,
          development: false,
          maxRequestBodySize: Math.max(BODY_LIMIT, 4 * settings.filesLimit),
          ...(options.watch ? { websocket: options.watch.websocket } : {}),
          routes: bunRoutes,
          fetch: (req: Request, server: Server<unknown>) => unmatched(req, server),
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
    async stop() {
      // MC2, LV9: close open MCP SSE streams and WebSockets before stopping the HTTP servers so stop() returns promptly.
      await Promise.allSettled([
        Promise.resolve(options.mcp?.stop()),
        Promise.resolve(options.watch?.stop()),
        ...servers.map(server => server.stop()),
      ]);
      if (settings.socket !== null && unixInode !== null) {
        try {
          const cur = lstatSync(settings.socket);
          if (cur.dev === unixInode.dev && cur.ino === unixInode.ino) rmSync(settings.socket, { force: true });
        } catch {
          // Already removed.
        }
      }
    },
  };
}

/**
 * A17: the address of a request. A request that carries `Forwarded`, `X-Forwarded-For` or
 * `X-Real-IP` is believed only from a front server the settings name, and then the address
 * is the right-most that is not that server's; from anywhere else it is refused (null).
 */
export function addressFrom(req: Request, given: string | null, front: string[]): string | null {
  const said = req.headers.get("x-forwarded-for") ?? req.headers.get("forwarded") ?? req.headers.get("x-real-ip");
  // On `::`, a client over IPv4 comes as `::ffff:a.b.c.d`: it is `a.b.c.d`.
  const connection = given === null ? null : plain(given);
  const from = connection ?? "unknown";
  if (said === null) return from;
  if (connection === null || !front.includes(connection)) return null;
  // From a front server, `X-Forwarded-For` alone, to which it adds the address it was asked
  // from: what a client wrote there itself is to the left of that. `Forwarded` and
  // `X-Real-IP` are not read, so that a client cannot set one the front leaves alone.
  const named = (req.headers.get("x-forwarded-for") ?? "").split(",").map(part => plain(part.trim())).filter(part => part !== "");
  return named.reverse().find(address => !front.includes(address)) ?? from;
}

/** An IPv4 address mapped into IPv6 is the IPv4 address it maps. */
export function plain(address: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  return mapped === null ? address : mapped[1]!;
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
function matching(routes: Routes, path: string): { methods: Routes[string]; params: Params }[] {
  const parts = path.split("/");
  const found: { methods: Routes[string]; params: Params }[] = [];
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
    if (fits) found.push({ methods: routes[wanted.join("/")]!, params });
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
async function health(kernel: Kernel): Promise<Response> {
  let answers: boolean;
  try {
    // Any read of the store will do; this is the smallest.
    await kernel.keyFingerprint();
    answers = true;
  } catch {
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
  "files.unknown": 400,
  "files.invalid": 400,
  "files.too_many": 400,
  "files.too_large": 413,
  "files.withdrawn": 410,
  "files.busy": 429,
  "files.no_space": 507,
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
  "system.unsupported": 409,
  "store.busy": 503,
  "store.too_new": 503,
  "store.unsupported": 503,
  "store.closed": 503,
};

/**
 * W5: a failure is answered with its name and the status that goes with it; what it was
 * about only where it is something the request itself said (`with`).
 */
export function failure(name: ErrorCode, headers: Record<string, string> = {}, with_: Record<string, string> = {}): Response {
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
