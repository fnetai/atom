// CL1, CL16: explicit PostgreSQL URL parsing so ambient `PG*` environment variables
// (`PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`, `PGSSLMODE`) can never
// redirect connections, and connection URLs or credentials are never echoed in errors.

import { SQL } from "bun";
import { AtomError } from "../../contract/model";

const PG_SCHEME_RE = /^postgres(?:ql)?:\/\//i;
const SAFE_HOST_RE = /^[^\s/?#@\u0000-\u001f]+$/;

/** Ambient environment variables that `Bun.SQL` / libpq can consult when fields are omitted or empty. */
const AMBIENT_PG_ENV_KEYS = [
  "PGHOST",
  "PGPORT",
  "PGUSER",
  "PGPASSWORD",
  "PGDATABASE",
  "PGSSLMODE",
  "PGCHANNELBINDING",
  "PGOPTIONS",
  "PGAPPNAME",
  "DATABASE_URL",
  "POSTGRES_URL",
] as const;

export type PgSslMode = "disable" | "allow" | "prefer" | "require" | "verify-ca" | "verify-full";
export type PgChannelBinding = "disable" | "prefer" | "require";

/** Returns true if `raw` begins with `postgres://` or `postgresql://`. */
export function isPostgresUrl(raw: string): boolean {
  return PG_SCHEME_RE.test(raw);
}

/** Returns true if a PostgreSQL URL carries embedded credentials (`userinfo@` or `password=` query parameter). */
export function hasPostgresCredentials(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.username !== "" || u.password !== "") return true;
    for (const key of u.searchParams.keys()) {
      if (key.toLowerCase() === "password") return true;
    }
    return false;
  } catch {
    return /:\/\/[^/?#]*@/.test(raw) || /[?&]password=/i.test(raw);
  }
}

export interface PgConnectOptions {
  adapter: "postgres";
  url: string;
  hostname: string;
  port: number;
  username: string;
  password: string;
  database: string;
  tls: PgSslMode;
  channelBinding: PgChannelBinding;
  connection: { application_name: string };
  max: number;
  idleTimeout: number;
  connectionTimeout: number;
  bigint: false;
}

/**
 * Parses a `postgres://` or `postgresql://` URL into explicit `Bun.SQL` connection options.
 * Fails closed with `settings.invalid` (never echoing the URL, username, or password) on malformed
 * URLs, control characters, invalid ports, missing host/database, or unsupported `sslmode`.
 */
export function parsePostgresUrl(raw: string, opts: { max?: number; connectionTimeout?: number; idleTimeout?: number } = {}): PgConnectOptions {
  if (typeof raw !== "string" || !PG_SCHEME_RE.test(raw) || /[\r\n\u0000]/.test(raw)) {
    throw new AtomError("settings.invalid", "store: invalid PostgreSQL URL");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AtomError("settings.invalid", "store: invalid PostgreSQL URL");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new AtomError("settings.invalid", "store: invalid PostgreSQL URL scheme");
  }
  if (url.hash !== "") {
    throw new AtomError("settings.invalid", "store: PostgreSQL URL must not contain a fragment");
  }

  // Query parameters (case-insensitive lookup for `sslmode`, `channel_binding`, `port`, `user`, `password`).
  const params = new Map<string, string>();
  for (const [k, v] of url.searchParams.entries()) {
    params.set(k.toLowerCase(), v);
  }

  let hostname = url.hostname;
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    hostname = hostname.slice(1, -1);
  }
  if (hostname === "" || !SAFE_HOST_RE.test(hostname)) {
    throw new AtomError("settings.invalid", "store: PostgreSQL URL is missing a valid host");
  }

  let port = 5432;
  const rawPort = url.port || params.get("port") || "";
  if (rawPort !== "") {
    if (!/^\d+$/.test(rawPort)) {
      throw new AtomError("settings.invalid", "store: PostgreSQL URL has an invalid port");
    }
    const parsedPort = Number(rawPort);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      throw new AtomError("settings.invalid", "store: PostgreSQL URL port must be between 1 and 65535");
    }
    port = parsedPort;
  }

  const rawDb = url.pathname.replace(/^\/+/, "");
  let database: string;
  try {
    database = decodeURIComponent(rawDb);
  } catch {
    throw new AtomError("settings.invalid", "store: PostgreSQL URL has an invalid database name");
  }
  if (database === "" || database.includes("/") || /[\r\n\u0000]/.test(database)) {
    throw new AtomError("settings.invalid", "store: PostgreSQL URL is missing a valid database name");
  }

  let username = "";
  let password = "";
  try {
    username = url.username !== "" ? decodeURIComponent(url.username) : (params.get("user") ?? "");
    password = url.password !== "" ? decodeURIComponent(url.password) : (params.get("password") ?? "");
  } catch {
    throw new AtomError("settings.invalid", "store: PostgreSQL URL has invalid credentials encoding");
  }
  if (username === "") {
    throw new AtomError("settings.invalid", "store: PostgreSQL URL must specify a user");
  }
  if (/[\r\n\u0000]/.test(username) || /[\r\n\u0000]/.test(password)) {
    throw new AtomError("settings.invalid", "store: PostgreSQL URL has invalid characters");
  }

  // CL1 / CL16: pass Bun.SQL's native SSL mode strings explicitly so `verify-ca`/`verify-full`
  // verify certificates/hostnames, `prefer` negotiates TLS when offered, and `PGSSLMODE` is ignored.
  const rawSslmode = (params.get("sslmode") ?? "prefer").toLowerCase();
  let tls: PgSslMode;
  switch (rawSslmode) {
    case "disable":
    case "allow":
    case "prefer":
    case "require":
    case "verify-ca":
    case "verify-full":
      tls = rawSslmode;
      break;
    default:
      throw new AtomError("settings.invalid", "store: PostgreSQL URL has an unsupported sslmode");
  }

  const rawChannelBinding = (params.get("channel_binding") ?? "disable").toLowerCase();
  let channelBinding: PgChannelBinding;
  switch (rawChannelBinding) {
    case "disable":
    case "prefer":
    case "require":
      channelBinding = rawChannelBinding;
      break;
    default:
      throw new AtomError("settings.invalid", "store: PostgreSQL URL has an unsupported channel_binding");
  }

  // Canonical URL with explicit host/port/db/user (suppresses ambient `DATABASE_URL` fallback).
  const hostForUrl = hostname.includes(":") ? `[${hostname}]` : hostname;
  const canonicalUrl = `postgres://${encodeURIComponent(username)}@${hostForUrl}:${port}/${encodeURIComponent(database)}`;

  return {
    adapter: "postgres",
    url: canonicalUrl,
    hostname,
    port,
    username,
    password,
    database,
    tls,
    channelBinding,
    connection: { application_name: "atom" },
    max: Math.max(opts.max ?? 10, 2),
    idleTimeout: opts.idleTimeout ?? 30,
    connectionTimeout: opts.connectionTimeout ?? 10,
    bigint: false,
  };
}

/**
 * Constructs a `Bun.SQL` client from parsed explicit options while synchronously isolating
 * `process.env` from ambient `PG*`, `DATABASE_URL`, and `POSTGRES_URL` variables (defense in
 * depth for empty passwords and libpq startup options).
 */
export function createPostgresSql(connectOpts: PgConnectOptions): SQL {
  const saved: [string, string | undefined][] = [];
  for (const key of AMBIENT_PG_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) {
      saved.push([key, val]);
      delete process.env[key];
    }
  }
  try {
    return new SQL(connectOpts as unknown as PgSqlOptions);
  } finally {
    for (const [key, val] of saved) {
      process.env[key] = val;
    }
  }
}

/** Convenience type alias matching `new SQL(options)` without ambient env lookup. */
export type PgSqlOptions = ConstructorParameters<typeof SQL>[0];
