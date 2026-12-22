// DI4, DI8: HTTP client speaking to a local profile (strictly over its Unix socket, never its port)
// or a remote profile (strictly over HTTPS with certificate verification or over a user-owned `unix:` socket).
// Never follows redirects (`3xx` is refused) and never lets a user path escape the profile's origin.

import { lstatSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type { ErrorCode } from "../../contract/model";
import { maxSocketPathBytes } from "../server/settings";
import { CliError, EXIT_FAIL, EXIT_USAGE } from "./errors";
import { readProfileToken, type Profile } from "./profiles";

export interface ApiResponse<T = unknown> {
  status: number;
  ok: boolean;
  body: T;
  cookies: string[];
  headers: Headers;
}

export interface RequestOptions {
  method?: string;
  /** Must be an API path starting with `/` (never `//` or a full URL). */
  path: string;
  body?: unknown;
  /** Attach the profile's stored bearer token (default true). */
  auth?: boolean;
  /** Explicit cookie header for interactive sign-in sessions (DI8). */
  cookie?: string;
  /** Explicit X-Atom-Guard header for session writes (W11). */
  guard?: string;
  /** Override origin header when needed. */
  extraHeaders?: Record<string, string>;
  /** Optional abort signal for bounding probe/request duration. */
  signal?: AbortSignal;
}

/** Verifies a Unix socket and its parent directory belong to the current user and are not group/world writable. */
export function verifySocketOwner(
  socketPath: string,
  kind: "local" | "remote" = "local",
  platform: NodeJS.Platform = process.platform,
): void {
  const errCode = kind === "remote" ? "remote.insecure" : "settings.invalid";
  if (!isAbsolute(socketPath) || socketPath.includes("\0")) {
    throw new CliError(errCode, `socket ${socketPath} is not an absolute path`, { exitCode: EXIT_FAIL });
  }
  const maxBytes = maxSocketPathBytes(platform);
  if (Buffer.byteLength(socketPath, "utf8") > maxBytes) {
    throw new CliError(errCode, `socket ${socketPath} exceeds Unix path limit of ${maxBytes} bytes`, { exitCode: EXIT_FAIL });
  }
  const parent = dirname(socketPath);
  let dirStat;
  try {
    dirStat = statSync(parent);
  } catch (error) {
    throw new CliError(errCode, `socket folder ${parent} does not exist`, { exitCode: EXIT_FAIL, cause: error });
  }
  if (!dirStat.isDirectory()) throw new CliError(errCode, `${parent} is not a folder`, { exitCode: EXIT_FAIL });
  if (process.getuid && dirStat.uid !== process.getuid()) {
    throw new CliError(errCode, `socket folder ${parent} belongs to another user`, { exitCode: EXIT_FAIL });
  }
  if ((dirStat.mode & 0o022) !== 0) {
    throw new CliError(errCode, `socket folder ${parent} is writable by others`, { exitCode: EXIT_FAIL });
  }

  let sockStat;
  try {
    sockStat = lstatSync(socketPath);
  } catch (error) {
    throw new CliError("store.closed", `socket ${socketPath} is not listening`, { exitCode: EXIT_FAIL, cause: error });
  }
  if (sockStat.isSymbolicLink() || !sockStat.isSocket()) {
    throw new CliError(errCode, `${socketPath} is not a socket`, { exitCode: EXIT_FAIL });
  }
  if (process.getuid && sockStat.uid !== process.getuid()) {
    throw new CliError(errCode, `socket ${socketPath} belongs to another user`, { exitCode: EXIT_FAIL });
  }
}

/** Converts a non-2xx API response into a `CliError` carrying Atom's error code and metadata. */
export function throwApiError(res: ApiResponse<unknown>): never {
  const errObj = res.body as { error?: string; permission?: string; wait?: number } | null;
  const code = (typeof errObj?.error === "string" ? errObj.error : "server.failed") as ErrorCode;
  const detail = errObj?.permission
    ? `missing permission ${errObj.permission}`
    : errObj?.wait !== undefined
      ? `wait ${errObj.wait}s`
      : `HTTP ${res.status}`;
  throw new CliError(code, detail, {
    exitCode: code === "input.invalid" ? EXIT_USAGE : EXIT_FAIL,
    extra: errObj?.permission ? { permission: errObj.permission } : errObj?.wait !== undefined ? { wait: errObj.wait } : undefined,
  });
}

export interface StreamRequestOptions {
  method?: string;
  /** Must be an API/MCP path starting with `/` (never `//` or a full URL). */
  path: string;
  /** Pre-serialized body string or bytes. */
  body?: string | Uint8Array;
  /** Attach the profile's stored bearer token (default true). */
  auth?: boolean;
  /** Extra headers; `Origin` is intentionally omitted for non-browser CLI/MCP calls (MC3). */
  extraHeaders?: Record<string, string>;
  /** Optional abort signal for streaming or bounded cleanup requests. */
  signal?: AbortSignal;
}

export interface ProfileClient {
  profile: Profile;
  origin: string;
  socketPath: string | null;
  request<T = unknown>(options: RequestOptions): Promise<ApiResponse<T>>;
  /** MC3: sends a streaming request without `Origin`, keeping socket-owner check, no-redirect, and strict TLS. */
  stream(options: StreamRequestOptions): Promise<Response>;
  /** Sends a request and throws `CliError` carrying Atom's error code on any non-2xx response. */
  json<T = unknown>(options: RequestOptions): Promise<T>;
}

export interface ClientOptions {
  /** AG16: explicit bearer token (e.g. an agent's key) used instead of the profile's personal token. */
  token?: string;
}

/** DI4, DI8, AG16: builds a client pinned to `profile`'s Unix socket or HTTPS origin. */
export function clientFor(profile: Profile, platform: NodeJS.Platform = process.platform, clientOptions: ClientOptions = {}): ProfileClient {
  let socketPath: string | null = null;
  let hostHeader: string;
  let originHeader: string;
  let fetchBase: string;
  let caPem: string | undefined;

  if (profile.kind === "local") {
    // DI8: a local profile is ALWAYS spoken to over its Unix socket, never its TCP port.
    if (typeof profile.settings.socket !== "string" || !isAbsolute(profile.settings.socket)) {
      throw new CliError("settings.invalid", "local profile has no valid Unix socket", { exitCode: EXIT_FAIL });
    }
    socketPath = profile.settings.socket;
    hostHeader = `localhost:${profile.settings.port}`;
    originHeader = new URL(profile.origin).origin;
    // The Unix socket speaks plain HTTP (no TLS), even when the profile's own origin is https://.
    fetchBase = `http://${hostHeader}`;
  } else if (profile.config.origin.startsWith("unix:")) {
    socketPath = profile.config.origin.slice("unix:".length);
    if (!isAbsolute(socketPath)) {
      throw new CliError("remote.insecure", "unix: remote socket must be an absolute path", { exitCode: EXIT_FAIL });
    }
    hostHeader = profile.config.host ?? "localhost:4280";
    originHeader = `http://${hostHeader}`;
    fetchBase = originHeader;
  } else {
    if (!profile.config.origin.startsWith("https://")) {
      throw new CliError("remote.insecure", "remote profiles require https:// (or unix:<path>)", { exitCode: EXIT_FAIL });
    }
    const remoteUrl = new URL(profile.config.origin);
    hostHeader = remoteUrl.host;
    originHeader = remoteUrl.origin;
    fetchBase = remoteUrl.origin;
    if (profile.config.ca_file !== undefined) {
      caPem = readFileSync(profile.config.ca_file, "utf8");
    }
  }

  const fetchBaseUrl = new URL(fetchBase);

  const request = async <T = unknown>(options: RequestOptions): Promise<ApiResponse<T>> => {
    const apiPath = options.path;
    // DI4: never allow a path to escape the profile's origin or cross route boundaries via dot-segments.
    if (!apiPath.startsWith("/") || apiPath.startsWith("//") || apiPath.includes("\\")) {
      throw new CliError("input.invalid", "API path must start with a single '/'", { exitCode: EXIT_USAGE });
    }
    const targetUrl = new URL(apiPath, fetchBase);
    const expectedPathname = apiPath.split("?")[0]!;
    if (targetUrl.origin !== fetchBaseUrl.origin || targetUrl.pathname !== expectedPathname) {
      throw new CliError("input.invalid", "request target escapes profile origin or route", { exitCode: EXIT_USAGE });
    }

    if (socketPath !== null) {
      // DI4, DI8: verify socket & parent directory ownership before sending any token or credential.
      verifySocketOwner(socketPath, profile.kind, platform);
    }

    const headers: Record<string, string> = {
      host: hostHeader,
      origin: originHeader,
      ...(options.extraHeaders ?? {}),
    };

    if (options.auth !== false) {
      const token = clientOptions.token ?? readProfileToken(profile);
      headers.authorization = `Bearer ${token}`;
    }
    if (options.cookie !== undefined) headers.cookie = options.cookie;
    if (options.guard !== undefined) headers["x-atom-guard"] = options.guard;

    let payload: string | undefined;
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(options.body);
    }

    const fetchInit: RequestInit & { unix?: string; tls?: { rejectUnauthorized: boolean; ca?: string } } = {
      method: options.method ?? "GET",
      headers,
      body: payload,
      // DI4: never follow redirects; a 3xx response must fail without resending tokens.
      redirect: "manual",
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    };

    if (socketPath !== null) {
      fetchInit.unix = socketPath;
    } else {
      // DI4: always verify TLS certificates regardless of NODE_TLS_REJECT_UNAUTHORIZED.
      fetchInit.tls = caPem === undefined ? { rejectUnauthorized: true } : { rejectUnauthorized: true, ca: caPem };
    }

    let response: Response;
    try {
      response = await fetch(targetUrl.href, fetchInit);
    } catch (error) {
      throw new CliError("store.closed", `cannot reach ${profile.kind === "local" ? `profile ${profile.name}` : originHeader}`, {
        exitCode: EXIT_FAIL,
        cause: error,
      });
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      throw new CliError("remote.insecure", `refused redirect (HTTP ${response.status})`, { exitCode: EXIT_FAIL });
    }

    const text = await response.text();
    let parsed: unknown = null;
    if (text !== "") {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }
    }

    return {
      status: response.status,
      ok: response.ok,
      body: parsed as T,
      cookies: response.headers.getSetCookie(),
      headers: response.headers,
    };
  };

  const stream = async (options: StreamRequestOptions): Promise<Response> => {
    const apiPath = options.path;
    if (!apiPath.startsWith("/") || apiPath.startsWith("//") || apiPath.includes("\\")) {
      throw new CliError("input.invalid", "API path must start with a single '/'", { exitCode: EXIT_USAGE });
    }
    const targetUrl = new URL(apiPath, fetchBase);
    const expectedPathname = apiPath.split("?")[0]!;
    if (targetUrl.origin !== fetchBaseUrl.origin || targetUrl.pathname !== expectedPathname) {
      throw new CliError("input.invalid", "request target escapes profile origin or route", { exitCode: EXIT_USAGE });
    }

    if (socketPath !== null) {
      verifySocketOwner(socketPath, profile.kind, platform);
    }

    const headers: Record<string, string> = {
      host: hostHeader,
      ...(options.extraHeaders ?? {}),
    };
    // MC3: never send `Origin` on non-browser MCP bridge calls (so `unix:` profiles speaking to `https://` Atoms are accepted).
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === "origin") delete headers[k];
    }

    if (options.auth !== false) {
      const token = clientOptions.token ?? readProfileToken(profile);
      headers.authorization = `Bearer ${token}`;
    }

    const fetchInit: RequestInit & { unix?: string; tls?: { rejectUnauthorized: boolean; ca?: string } } = {
      method: options.method ?? "GET",
      headers,
      body: options.body,
      redirect: "manual",
      signal: options.signal,
    };

    if (socketPath !== null) {
      fetchInit.unix = socketPath;
    } else {
      fetchInit.tls = caPem === undefined ? { rejectUnauthorized: true } : { rejectUnauthorized: true, ca: caPem };
    }

    let response: Response;
    try {
      response = await fetch(targetUrl.href, fetchInit);
    } catch (error) {
      throw new CliError("store.closed", `cannot reach ${profile.kind === "local" ? `profile ${profile.name}` : originHeader}`, {
        exitCode: EXIT_FAIL,
        cause: error,
      });
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      throw new CliError("remote.insecure", `refused redirect (HTTP ${response.status})`, { exitCode: EXIT_FAIL });
    }

    return response;
  };

  const json = async <T = unknown>(options: RequestOptions): Promise<T> => {
    const res = await request<T>(options);
    if (!res.ok) throwApiError(res);
    return res.body;
  };

  return { profile, origin: originHeader, socketPath, request, stream, json };
}

/** Extracts `name=value` cookie pairs from `Set-Cookie` headers into a single `Cookie` header value. */
export function mergeCookies(existing: Map<string, string>, setCookies: readonly string[]): string {
  for (const header of setCookies) {
    const pair = header.split(";")[0]?.trim();
    if (!pair) continue;
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq);
    const val = pair.slice(eq + 1);
    if (val === "") existing.delete(name);
    else existing.set(name, val);
  }
  return [...existing.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

/** Encodes a single URL path segment safely (DI4: rejects empty or dot-segments so user input never alters the route). */
export function seg(value: string): string {
  if (value === "" || value === "." || value === "..") {
    throw new CliError("input.invalid", `invalid path segment ${JSON.stringify(value)}`, { exitCode: EXIT_USAGE });
  }
  return encodeURIComponent(value);
}

/** Default timeout when probing a local profile's Unix socket for a live Atom (3 s). */
export const PROBE_TIMEOUT_MS = 3_000;

/** Probes whether a local profile's Atom is currently answering `/health` over its Unix socket. */
export async function probeProfileHealth(profile: Profile): Promise<boolean> {
  try {
    const client = clientFor(profile);
    const res = await client.request<{ up?: boolean }>({ path: "/health", auth: false });
    return res.ok && res.body?.up === true;
  } catch {
    return false;
  }
}

/**
 * DI10, PT12: probes whether a local profile's Atom is alive on its Unix socket with a hard
 * `timeoutMs` bound (default `3 s`). A socket that accepts the connection and stays silent past
 * `timeoutMs` counts as `true` ("somebody is there") so neither `avioos rollback` nor `PT12`
 * crash sweeps ever treat a wedged live Atom as stopped.
 */
export async function probeProfileRunning(
  profile: Profile,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<boolean> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(1, timeoutMs));
  timer.unref?.();
  try {
    const client = clientFor(profile);
    const res = await client.request<{ up?: boolean }>({
      path: "/health",
      auth: false,
      signal: controller.signal,
    });
    return res.ok && res.body?.up === true;
  } catch {
    return timedOut;
  } finally {
    clearTimeout(timer);
  }
}
