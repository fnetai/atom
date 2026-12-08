// Atom over HTTP: where it listens, which requests it answers at all, and how an answer
// looks. See .justai/expert/contract/the-api.md and who-is-asking.md (A40 to A43).

import type { Server } from "bun";
import { AtomError } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import { LOOPBACK, originOf, type StartSettings } from "./settings";

/** W9: the longest body Bun takes at all; each request asks for less where it has to. */
export const BODY_LIMIT = 2.5 * 1024 * 1024;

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
  stop(): Promise<void>;
}

/** The parts of a path a route names with `:name`, as Bun gives them: decoded. */
export type Params = Record<string, string>;
export type Handler = (req: Request, params: Params) => Response | Promise<Response>;
export type Routes = Record<string, Partial<Record<"GET" | "POST" | "PUT" | "PATCH" | "DELETE", Handler>>>;

export interface ServeOptions {
  /** The routes beside `/health`: the API (start.ts), and for tests their own. */
  routes?: Routes;
}

/**
 * A40, A41. Listens where the settings say: without a certificate, on this machine's
 * loopback addresses only. Every answer is given only to a request whose `Host` is one
 * Atom answers to.
 */
export function serve(kernel: Kernel, settings: StartSettings, log: Log, options: ServeOptions = {}): Serving {
  const routes: Routes = {
    "/health": { GET: () => health(kernel) },
    ...options.routes,
  };

  let hosts = new Set<string>();
  const guarded = (handler: Handler) => (req: Request, params: Params) => {
    // A41: what a page elsewhere points at this machine under its own name gets nothing.
    const host = req.headers.get("host")?.toLowerCase();
    if (host === undefined || !hosts.has(host)) return failure("request.misdirected");
    return handler(req, params);
  };

  // Bun gives a route the server as its second argument, and what the path names as `req.params`.
  const bunRoutes: Record<string, Record<string, (req: Request) => Response | Promise<Response>>> = {};
  for (const [path, methods] of Object.entries(routes)) {
    bunRoutes[path] = Object.fromEntries(
      Object.entries(methods).map(([method, handler]) => {
        const answered = guarded(handler!);
        return [method, (req: Request) => answered(req, (req as Request & { params?: Params }).params ?? {})];
      }),
    );
  }

  const unmatched = (req: Request) => guarded(() => {
    // The path only: the rest of `req.url` is made of the `Host` the request sent. Bun's
    // routes match the path as it was sent, `req.url` has it made plain (`/x/../health` is
    // `/health`), and a method a route does not take comes here too: what the routes did
    // not answer is matched here again, by the plain path.
    const found = matching(routes, new URL(req.url).pathname);
    if (found === null) return failure("path.unknown");
    const { methods, params } = found;
    const handler = methods[req.method as keyof typeof methods] ?? (req.method === "HEAD" ? methods.GET : undefined);
    if (handler !== undefined) return handler(req, params);
    const allowed = Object.keys(methods);
    if (allowed.includes("GET")) allowed.push("HEAD");
    return failure("method.unknown", { Allow: allowed.join(", ") });
  })(req, {});

  const options_ = (hostname: string, port: number) => ({
    hostname,
    port,
    // With `development: false` and this left unsaid, Bun 1.4.5 shares the port with another
    // process that listens on it (macOS and Linux; the types say the default is false): a
    // second Atom would take half of the requests. Said, the second is refused.
    reusePort: false,
    development: false,
    maxRequestBodySize: BODY_LIMIT,
    ...(settings.tls ? { tls: { cert: Bun.file(settings.tls.cert), key: Bun.file(settings.tls.key) } } : {}),
    routes: bunRoutes,
    // Bun gives `fetch` the server as its second argument, never params.
    fetch: (req: Request) => unmatched(req),
    error(error: Error) {
      // W5: the name, and nothing of the store, a path or a stack. What it was is for the log.
      log.error("a request failed", error);
      return failure(error instanceof AtomError ? error.code : "server.failed");
    },
  });

  // Every address on one port: the first one chooses it when 0 is asked for.
  const servers: Server<undefined>[] = [];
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

  return {
    port,
    origin: originOf(settings, port),
    urls: servers.map(server => server.url.href),
    async stop() {
      await Promise.all(servers.map(server => server.stop()));
    },
  };
}

/** The route a path is, and what it names, as Bun matches it: a `:name` is one part, never empty. */
function matching(routes: Routes, path: string): { methods: Routes[string]; params: Params } | null {
  const parts = path.split("/");
  for (const [pattern, methods] of Object.entries(routes)) {
    const wanted = pattern.split("/");
    if (wanted.length !== parts.length) continue;
    const params: Params = {};
    if (wanted.every((part, i) => (part.startsWith(":") ? parts[i] !== "" && (params[part.slice(1)] = decoded(parts[i]!)) !== undefined : part === parts[i]))) {
      return { methods, params };
    }
  }
  return null;
}

function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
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
function health(kernel: Kernel): Response {
  let answers: boolean;
  try {
    // Any read of the store will do; this is the smallest.
    kernel.keyFingerprint();
    answers = true;
  } catch {
    answers = false;
  }
  return answer({ up: true, store: answers }, answers ? 200 : 503);
}

/** The statuses of the-api.md, for the names this server answers so far; anything else is 500. */
const STATUS: Partial<Record<string, number>> = {
  "input.invalid": 400,
  "page.invalid": 400,
  "permission.unknown": 400,
  "permission.denied": 403,
  "atom.not_found": 404,
  "path.unknown": 404,
  "method.unknown": 405,
  "request.misdirected": 421,
  "store.busy": 503,
  "store.too_new": 503,
  "store.closed": 503,
};

/**
 * W5: a failure is answered with its name and the status that goes with it; what it was
 * about only where it is something the request itself said (`with`).
 */
export function failure(name: string, headers: Record<string, string> = {}, with_: Record<string, string> = {}): Response {
  return answer({ error: name, ...with_ }, STATUS[name] ?? 500, headers);
}

/** Every answer is JSON, kept by no cache, and read as nothing else. */
export function answer(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers },
  });
}
