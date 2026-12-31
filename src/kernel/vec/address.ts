// SM11: embedding endpoint address classification and bounded single-lookup DNS pinning.
//
// Reuses `parseIp` from `src/shared/ip.ts` (shared with `src/server/network.ts` / `object.ts`).
// Keeps ALL validated resolved addresses in order so `http.ts` can try `::1` then `127.0.0.1`
// inside the same deadline (Ollama listens on `127.0.0.1` by default while macOS resolves
// `localhost` to `::1` first).

import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { parseIp } from "../../shared/ip";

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
  /** SM11: plain HTTP to private/Tailscale addresses is allowed from start settings (`A47`) only. */
  readonly allowPrivateHttp?: boolean;
  /** SM11: remote HTTPS requires explicit operator opt-in. */
  readonly allowRemoteHttps?: boolean;
  /** Conservative pre-flight character limit per input string (defaults to `12_000`). */
  readonly maxInputChars?: number;
  /** Optional server context token limit (used for single-text OpenAI-compatible `usage.prompt_tokens`). */
  readonly maxTokens?: number;
  /** Optional test override for DNS resolution. */
  readonly lookup?: (hostname: string) => Promise<readonly string[]>;
}

export interface ResolvedTarget {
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

const ALIBABA_IMDS_V4 = (100n << 24n) | (100n << 16n) | (100n << 8n) | 200n;
const AWS_IMDS_V6 = (0xfd00n << 112n) | (0x0ec2n << 96n) | 0x0254n;

function classifyIpv4Value(v: bigint): AddressClass {
  const a = Number((v >> 24n) & 0xffn);
  const b = Number((v >> 16n) & 0xffn);
  if (a === 0) return "forbidden"; // 0.0.0.0/8 unspecified ("this network")
  if (v === ALIBABA_IMDS_V4) return "forbidden"; // Alibaba metadata 100.100.100.200
  if (a === 169 && b === 254) return "forbidden"; // 169.254.0.0/16 link-local / cloud metadata
  if (a >= 224) return "forbidden"; // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved & broadcast
  if (a === 127) return "loopback"; // 127.0.0.0/8 loopback
  if (a === 10) return "private"; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return "private"; // 100.64.0.0/10 Tailscale / CGNAT
  if (a === 172 && b >= 16 && b <= 31) return "private"; // 172.16.0.0/12
  if (a === 192 && b === 168) return "private"; // 192.168.0.0/16
  return "public";
}

/**
 * Classifies a literal IPv4 or IPv6 address (normalizing IPv4-mapped IPv6 via `src/shared/ip.ts`).
 * - Always forbids unspecified, link-local, zone IDs, multicast, reserved/broadcast, IPv6
 *   transition prefixes (`::a.b.c.d`, `::ffff:0:0:0/96`, `64:ff9b::/96`, `2002::/16`,
 *   `2001::/32`), deprecated site-local (`fec0::/10`), Alibaba metadata (`100.100.100.200`),
 *   and AWS IPv6 IMDS (`fd00:ec2::254`).
 * - Classifies `100.64.0.0/10` (Tailscale / CGNAT) as `private` (plain HTTP only from `A47`
 *   start settings, counts as `leavesMachine: true`).
 */
export function classifyIpAddress(rawIp: string): AddressClass {
  const ip = rawIp.startsWith("[") && rawIp.endsWith("]") ? rawIp.slice(1, -1) : rawIp;
  const parsed = parseIp(ip);
  if (parsed === null) return "forbidden";
  if (parsed.family === 4) return classifyIpv4Value(parsed.value);

  const v = parsed.value;
  if (v === 0n) return "forbidden"; // ::
  if (v === 1n) return "loopback"; // ::1
  if (v === AWS_IMDS_V6) return "forbidden"; // AWS IPv6 IMDS fd00:ec2::254
  // IPv4-compatible (::a.b.c.d) — deprecated transition prefix
  if ((v >> 32n) === 0n) return "forbidden";
  // IPv4-translated (::ffff:0:0:0/96)
  if ((v >> 32n) === 0xffff00000000n) return "forbidden";
  // NAT64 well-known prefix (64:ff9b::/96)
  if ((v >> 32n) === 0x0064ff9b0000000000000000n) return "forbidden";
  const g0 = Number((v >> 112n) & 0xffffn);
  const g1 = Number((v >> 96n) & 0xffffn);
  // 6to4 (2002::/16) and Teredo (2001:0000::/32)
  if (g0 === 0x2002 || (g0 === 0x2001 && g1 === 0x0000)) return "forbidden";
  // Multicast (ff00::/8)
  if ((g0 & 0xff00) === 0xff00) return "forbidden";
  // Link-local (fe80::/10) and deprecated site-local (fec0::/10)
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return "forbidden";
  // Unique local private (fc00::/7)
  if ((g0 & 0xfe00) === 0xfc00) return "private";

  return "public";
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

function lookupWithBudget(
  lookupFn: (hostname: string) => Promise<readonly string[]>,
  hostname: string,
  remainingMs: number,
  callerSignal?: AbortSignal,
): Promise<{ ok: true; ips: readonly string[] } | { ok: false; error: EmbedderError }> {
  return new Promise(resolve => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (callerSignal !== undefined) callerSignal.removeEventListener("abort", onAbort);
    };
    const finish = (res: { ok: true; ips: readonly string[] } | { ok: false; error: EmbedderError }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };
    const onAbort = () => finish({ ok: false, error: { kind: "aborted" } });

    if (callerSignal?.aborted) {
      finish({ ok: false, error: { kind: "aborted" } });
      return;
    }
    if (remainingMs <= 0) {
      finish({ ok: false, error: { kind: "timeout" } });
      return;
    }

    if (callerSignal !== undefined) callerSignal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(
      () => finish({ ok: false, error: { kind: "timeout" } }),
      Math.min(2_147_483_647, Math.max(1, remainingMs)),
    );
    if (typeof timer.unref === "function") timer.unref();

    lookupFn(hostname).then(
      ips => finish({ ok: true, ips }),
      () => finish({ ok: false, error: { kind: "unreachable" } }),
    );
  });
}

/**
 * Validates URL, resolves DNS once within the remaining deadline/AbortSignal, validates EVERY
 * returned IP against `forbidden` and `SM11` policy, and returns ALL validated pinned literal
 * IP targets in order so `http.ts` can fall back on connect failure (e.g. `::1` -> `127.0.0.1`).
 */
export async function resolveTargets(
  endpoint: EmbedderEndpoint,
  deadlineAt: number,
  callerSignal?: AbortSignal,
): Promise<{ ok: true; targets: readonly ResolvedTarget[] } | { ok: false; error: EmbedderError }> {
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
    if (process.platform === "win32" || parsed.hostname !== "") {
      return { ok: false, error: { kind: "invalid_endpoint" } };
    }
    let socketPath: string;
    try {
      socketPath = decodeURIComponent(parsed.pathname);
    } catch {
      return { ok: false, error: { kind: "invalid_endpoint" } };
    }
    if (!socketPath.startsWith("/") || socketPath.includes("\0")) {
      return { ok: false, error: { kind: "invalid_endpoint" } };
    }
    return {
      ok: true,
      targets: [
        {
          transport: "unix",
          socketPath,
          hostHeader: "localhost",
          path: endpointPathFor(endpoint.protocol, "/"),
          origin: `unix://${socketPath}`,
          addressClass: "unix",
          leavesMachine: false,
        },
      ],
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

  const literalVersion = isIP(bareHostname);
  let resolvedIps: readonly string[];
  if (literalVersion !== 0) {
    resolvedIps = [bareHostname];
  } else {
    const dnsRes = await lookupWithBudget(endpoint.lookup ?? defaultLookup, bareHostname, deadlineAt - Date.now(), callerSignal);
    if (!dnsRes.ok) return dnsRes;
    if (dnsRes.ips.length === 0) {
      return { ok: false, error: { kind: "unreachable" } };
    }
    resolvedIps = dnsRes.ips;
  }

  const targets: ResolvedTarget[] = [];
  const seen = new Set<string>();
  const defaultPort = isHttps ? 443 : 80;
  const hostHeader = port === defaultPort ? rawHostname : `${rawHostname}:${port}`;
  const sniServername = isHttps && literalVersion === 0 ? bareHostname : undefined;
  const path = endpointPathFor(endpoint.protocol, parsed.pathname);

  for (const rawIp of resolvedIps) {
    const cls = classifyIpAddress(rawIp);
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
    const bareIp = rawIp.startsWith("[") && rawIp.endsWith("]") ? rawIp.slice(1, -1) : rawIp;
    const normalized = parseIp(bareIp);
    if (normalized === null) {
      return { ok: false, error: { kind: "forbidden_address" } };
    }
    const key = `${normalized.family}:${normalized.canonical}`;
    if (seen.has(key)) continue;
    seen.add(key);

    targets.push({
      transport: isHttps ? "https" : "http",
      connectHost: normalized.canonical,
      connectFamily: normalized.family,
      port,
      hostHeader,
      sniServername,
      path,
      origin: parsed.origin,
      addressClass: cls,
      leavesMachine: cls !== "loopback",
    });
  }

  if (targets.length === 0) {
    return { ok: false, error: { kind: "unreachable" } };
  }
  return { ok: true, targets };
}
