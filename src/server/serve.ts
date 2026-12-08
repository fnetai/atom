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

type Handler = (req: Request) => Response | Promise<Response>;
type Routes = Record<string, Partial<Record<"GET" | "POST" | "PUT" | "PATCH" | "DELETE", Handler>>>;

/** For tests: routes beside Atom's own, answered as Atom's own are. */
export interface ServeOptions {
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
  const guarded = (handler: Handler): Handler => req => {
    // A41: what a page elsewhere points at this machine under its own name gets nothing.
    const host = req.headers.get("host")?.toLowerCase();
    if (host === undefined || !hosts.has(host)) return failure("request.misdirected");
    return handler(req);
  };

  const bunRoutes: Record<string, Record<string, Handler>> = {};
  for (const [path, methods] of Object.entries(routes)) {
    bunRoutes[path] = Object.fromEntries(Object.entries(methods).map(([method, handler]) => [method, guarded(handler!)]));
  }

  const unmatched = guarded(req => {
    // The path only: the rest of `req.url` is made of the `Host` the request sent. Bun's
    // routes match the path as it was sent, `req.url` has it made plain (`/x/../health` is
    // `/health`): what the routes did not match by the one is answered here by the other.
    const methods = routes[new URL(req.url).pathname];
    if (methods === undefined) return failure("path.unknown");
    const handler = methods[req.method as keyof typeof methods] ?? (req.method === "HEAD" ? methods.GET : undefined);
    if (handler !== undefined) return handler(req);
    const allowed = Object.keys(methods);
    if (allowed.includes("GET")) allowed.push("HEAD");
    return failure("method.unknown", { Allow: allowed.join(", ") });
  });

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
    fetch: unmatched,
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
  "request.misdirected": 421,
  "path.unknown": 404,
  "method.unknown": 405,
  "store.busy": 503,
  "store.too_new": 503,
  "store.closed": 503,
};

/** W5: a failure is answered with its name and the status that goes with it. */
export function failure(name: string, headers: Record<string, string> = {}): Response {
  return answer({ error: name }, STATUS[name] ?? 500, headers);
}

/** Every answer is JSON, kept by no cache, and read as nothing else. */
export function answer(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers },
  });
}
