// CL8, CL16, G16–G21: Object-storage `Files` backends (`s3://` via `Bun.S3Client` and
// workload-identity `https://` via `fetch`), strict SSRF/header validation, in-memory token
// caching, local `AVIOOS_CACHE/incoming` scratch, and 20-minute grace GC support.
// Zero runtime npm dependencies; storage URLs, headers, tokens, and upstream bodies are never logged or leaked.

import { S3Client } from "bun";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, statfsSync, statSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { AtomError } from "../../../../contract/model";
import { parseIp } from "../../network";
import type { Files, Incoming, KeptArchive } from "./folder";

const DIGEST_RE = /^sha256-[0-9a-f]{64}$/;
const S3_SCHEME_RE = /^s3:\/\//i;
const HTTPS_SCHEME_RE = /^https:\/\//i;
const HTTP_OR_HTTPS_RE = /^https?:\/\//i;
const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const RFC7230_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const RFC7230_VCHAR_SP_RE = /^[\t \x21-\x7E]+$/;
const FORBIDDEN_TOKEN_HEADERS = new Set(["host", "authorization", "content-length", "transfer-encoding"]);
const BEGUN = "incoming-";
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const TOKEN_TIMEOUT_MS = 10_000;
const OBJECT_TIMEOUT_MS = 30_000;
const TOKEN_REFRESH_MARGIN_MS = 60_000;
const MAX_TOKEN_TTL_SECONDS = 86_400;

export interface ParsedS3Location {
  kind: "s3";
  bucket: string;
  prefix: string;
}

export interface ParsedHttpsLocation {
  kind: "https";
  /** Normalized base URL without trailing slash (e.g. `https://storage.example/my-bucket/optional-prefix`). */
  baseUrl: string;
  /** Object path prefix inside the bucket/base URL (empty or without leading/trailing slashes). */
  prefix: string;
}

export interface ParsedTokenHeader {
  name: string;
  value: string;
}

export interface S3FilesConfig {
  bucket: string;
  prefix: string;
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  cacheDir: string;
}

export interface WorkloadIdentityFilesConfig {
  baseUrl: string;
  prefix: string;
  tokenUrl: string;
  tokenHeader: ParsedTokenHeader | null;
  cacheDir: string;
  /** Optional clock for deterministic token expiry & GC tests. */
  now?: () => number;
  /** Test-only override allowing `http://127.0.0.1` / `http://[::1]` object endpoints (never enabled by `readSettings`). */
  allowLoopbackHttp?: boolean;
}

/** Returns true if `raw` begins with `s3://`, `https://`, or `http://`. */
export function isObjectFilesUrl(raw: string): boolean {
  return S3_SCHEME_RE.test(raw) || HTTP_OR_HTTPS_RE.test(raw);
}

/** Returns true if `raw` begins with `s3://`. */
export function isS3FilesUrl(raw: string): boolean {
  return S3_SCHEME_RE.test(raw);
}

/** Returns true if `raw` begins with `https://` or `http://`. */
export function isHttpsFilesUrl(raw: string): boolean {
  return HTTP_OR_HTTPS_RE.test(raw);
}

function validatePrefix(rawPath: string, label: string): string {
  const trimmed = rawPath.replace(/^\/+|\/+$/g, "");
  if (trimmed === "") return "";
  // CL8: reject `%` (percent-encoded dot-segments/delimiters like `%2e%2e`, `%2f`, `%00`), `\`, `?`, `#`, whitespace, and controls.
  if (/[?#\\%\s]/.test(trimmed) || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new AtomError("settings.invalid", `${label} prefix contains invalid characters`);
  }
  const parts = trimmed.split("/");
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") {
      throw new AtomError("settings.invalid", `${label} prefix must not contain empty or dot segments`);
    }
  }
  return parts.join("/");
}

/** Rejects raw `\` (WHATWG URL path separator quirk) and `@` in the authority portion (including empty `https://@host`). */
function hasAuthorityAtOrBackslash(raw: string): boolean {
  if (raw.includes("\\")) return true;
  const schemeEnd = raw.indexOf("://");
  if (schemeEnd === -1) return false;
  const afterScheme = raw.slice(schemeEnd + 3);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  return authority.includes("@");
}

/** CL8: validates `AVIOOS_FILES=s3://<bucket>[/<prefix>]`, refusing credentials, query, fragment, or unsafe prefixes. */
export function parseS3FilesUrl(raw: string): ParsedS3Location {
  if (typeof raw !== "string" || !S3_SCHEME_RE.test(raw) || /[\r\n\u0000]/.test(raw)) {
    throw new AtomError("settings.invalid", "files (AVIOOS_FILES) is not a valid s3:// URL");
  }
  const rest = raw.slice(raw.indexOf("://") + 3);
  if (rest.includes("?") || rest.includes("#") || rest.includes("@")) {
    throw new AtomError("settings.invalid", "files (AVIOOS_FILES) must not contain credentials, query, or fragment");
  }
  const slash = rest.indexOf("/");
  const bucket = (slash === -1 ? rest : rest.slice(0, slash)).toLowerCase();
  const rawPrefix = slash === -1 ? "" : rest.slice(slash + 1);
  if (!BUCKET_RE.test(bucket) || bucket.includes("..")) {
    throw new AtomError("settings.invalid", "files (AVIOOS_FILES) has an invalid S3 bucket name");
  }
  const prefix = validatePrefix(rawPrefix, "files (AVIOOS_FILES)");
  return { kind: "s3", bucket, prefix };
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  if (host.toLowerCase() === "localhost") return true;
  const ip = parseIp(host);
  if (ip === null) return false;
  return ip.family === 4 ? (ip.value >> 24n) === 127n : ip.value === 1n;
}

function isMetadataOrLoopbackHost(hostname: string): boolean {
  const host = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  const ip = parseIp(host);
  if (ip === null) return false;
  if (ip.family === 4) {
    // 169.254.169.254 (metadata) or 127.0.0.1 (loopback)
    return ip.canonical === "169.254.169.254" || ip.canonical === "127.0.0.1";
  }
  return ip.value === 1n; // ::1
}

/** CL8: validates `AVIOOS_S3_ENDPOINT` (`https://`, or `http://` loopback for tests only; no credentials/query/fragment). */
export function parseS3Endpoint(raw: string): string {
  if (typeof raw !== "string" || !HTTP_OR_HTTPS_RE.test(raw) || /[\r\n\u0000]/.test(raw) || hasAuthorityAtOrBackslash(raw) || raw.includes("?") || raw.includes("#")) {
    throw new AtomError("settings.invalid", "s3_endpoint (AVIOOS_S3_ENDPOINT) must be a clean https:// URL without credentials, query, or fragment");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AtomError("settings.invalid", "s3_endpoint (AVIOOS_S3_ENDPOINT) is not a valid URL");
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new AtomError("settings.invalid", "s3_endpoint (AVIOOS_S3_ENDPOINT) must not contain credentials, query, or fragment");
  }
  if (url.protocol === "http:") {
    if (!isLoopbackHost(url.hostname)) {
      throw new AtomError("settings.invalid", "s3_endpoint (AVIOOS_S3_ENDPOINT) requires https:// (http:// is allowed for loopback only)");
    }
  } else if (url.protocol !== "https:") {
    throw new AtomError("settings.invalid", "s3_endpoint (AVIOOS_S3_ENDPOINT) must use https://");
  }
  if (url.hostname === "") {
    throw new AtomError("settings.invalid", "s3_endpoint (AVIOOS_S3_ENDPOINT) is missing a host");
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

/**
 * CL8: validates `AVIOOS_FILES=https://<host>/<bucket>[/<prefix>]` for workload-identity HTTPS storage.
 * Rejects embedded credentials, query, fragment, and unsafe path segments.
 */
export function parseHttpsFilesUrl(raw: string, opts: { allowLoopbackHttp?: boolean } = {}): ParsedHttpsLocation {
  if (typeof raw !== "string" || /[\r\n\u0000]/.test(raw) || hasAuthorityAtOrBackslash(raw) || raw.includes("?") || raw.includes("#")) {
    throw new AtomError("settings.invalid", "files (AVIOOS_FILES) must be a clean https:// URL without credentials, query, or fragment");
  }
  const allowedScheme = opts.allowLoopbackHttp ? HTTP_OR_HTTPS_RE.test(raw) : HTTPS_SCHEME_RE.test(raw);
  if (!allowedScheme) {
    throw new AtomError("settings.invalid", "files (AVIOOS_FILES) must use https:// for workload-identity object storage");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AtomError("settings.invalid", "files (AVIOOS_FILES) is not a valid https:// URL");
  }
  if (url.protocol === "http:" && (!opts.allowLoopbackHttp || !isLoopbackHost(url.hostname))) {
    throw new AtomError("settings.invalid", "files (AVIOOS_FILES) must use https://");
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new AtomError("settings.invalid", "files (AVIOOS_FILES) must not contain credentials, query, or fragment");
  }
  if (url.hostname === "") {
    throw new AtomError("settings.invalid", "files (AVIOOS_FILES) is missing a host");
  }
  // Check raw pathname before URL normalization so `..` segments are rejected explicitly.
  const afterScheme = raw.slice(raw.indexOf("://") + 3);
  const pathStart = afterScheme.indexOf("/");
  if (pathStart === -1) {
    throw new AtomError("settings.invalid", "files (AVIOOS_FILES) must include a bucket path");
  }
  const rawPath = afterScheme.slice(pathStart + 1);
  const cleaned = validatePrefix(rawPath, "files (AVIOOS_FILES)");
  if (cleaned === "") {
    throw new AtomError("settings.invalid", "files (AVIOOS_FILES) must include a bucket path");
  }
  const firstSlash = cleaned.indexOf("/");
  const bucket = firstSlash === -1 ? cleaned : cleaned.slice(0, firstSlash);
  const prefix = firstSlash === -1 ? "" : cleaned.slice(firstSlash + 1);
  if (!BUCKET_RE.test(bucket.toLowerCase())) {
    throw new AtomError("settings.invalid", "files (AVIOOS_FILES) has an invalid bucket name");
  }
  return {
    kind: "https",
    baseUrl: `${url.origin}/${bucket}`,
    prefix,
  };
}

/**
 * CL8: validates `AVIOOS_FILES_TOKEN_URL`: allows `https://` or `http://` strictly for loopback/link-local
 * metadata addresses (`169.254.169.254`, `127.0.0.1`, `[::1]`). Rejects embedded credentials and fragments.
 */
export function parseTokenUrl(raw: string): string {
  if (typeof raw !== "string" || !HTTP_OR_HTTPS_RE.test(raw) || /[\r\n\u0000]/.test(raw) || hasAuthorityAtOrBackslash(raw) || raw.includes("#")) {
    throw new AtomError("settings.invalid", "files_token_url (AVIOOS_FILES_TOKEN_URL) must be a clean URL without credentials or fragment");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AtomError("settings.invalid", "files_token_url (AVIOOS_FILES_TOKEN_URL) is not a valid URL");
  }
  if (url.username !== "" || url.password !== "" || url.hash !== "") {
    throw new AtomError("settings.invalid", "files_token_url (AVIOOS_FILES_TOKEN_URL) must not contain credentials or fragment");
  }
  if (url.hostname === "") {
    throw new AtomError("settings.invalid", "files_token_url (AVIOOS_FILES_TOKEN_URL) is missing a host");
  }
  if (url.protocol === "http:") {
    if (!isMetadataOrLoopbackHost(url.hostname)) {
      throw new AtomError(
        "settings.invalid",
        "files_token_url (AVIOOS_FILES_TOKEN_URL) allows http:// only for 169.254.169.254, 127.0.0.1, or [::1]",
      );
    }
  } else if (url.protocol !== "https:") {
    throw new AtomError("settings.invalid", "files_token_url (AVIOOS_FILES_TOKEN_URL) must use https://");
  }
  return url.toString();
}

/**
 * CL8: validates `AVIOOS_FILES_TOKEN_HEADER` as strict RFC 7230 `<name>: <value>` with no CR/LF/NUL,
 * forbidding `Host`, `Authorization`, `Content-Length`, and `Transfer-Encoding`.
 */
export function parseTokenHeader(raw: string): ParsedTokenHeader {
  if (typeof raw !== "string" || /[\r\n\u0000]/.test(raw)) {
    throw new AtomError("settings.invalid", "files_token_header (AVIOOS_FILES_TOKEN_HEADER) contains invalid control characters");
  }
  const colon = raw.indexOf(":");
  if (colon <= 0) {
    throw new AtomError("settings.invalid", "files_token_header (AVIOOS_FILES_TOKEN_HEADER) must be `<name>: <value>`");
  }
  const name = raw.slice(0, colon);
  const value = raw.slice(colon + 1).trim();
  if (!RFC7230_TOKEN_RE.test(name)) {
    throw new AtomError("settings.invalid", "files_token_header (AVIOOS_FILES_TOKEN_HEADER) has an invalid header name");
  }
  if (FORBIDDEN_TOKEN_HEADERS.has(name.toLowerCase())) {
    throw new AtomError("settings.invalid", `files_token_header (AVIOOS_FILES_TOKEN_HEADER) forbids header ${name}`);
  }
  if (value === "" || !RFC7230_VCHAR_SP_RE.test(value)) {
    throw new AtomError("settings.invalid", "files_token_header (AVIOOS_FILES_TOKEN_HEADER) has an invalid header value");
  }
  return { name, value };
}

/** Validates an archive digest before constructing any object key or URL (`CL8`). */
function requireDigest(digest: string): string {
  if (!DIGEST_RE.test(digest)) {
    throw new AtomError("input.invalid", "digest: sha256-<64 lowercase hex>");
  }
  return digest;
}

function objectKey(prefix: string, digest: string): string {
  requireDigest(digest);
  return prefix === "" ? `archives/${digest}` : `${prefix}/archives/${digest}`;
}

function keyPrefix(prefix: string): string {
  return prefix === "" ? "archives/" : `${prefix}/archives/`;
}

/** Ensures a private `0700` local scratch directory under `AVIOOS_CACHE` (`CL8`, `ST14`). */
function ensureScratchDir(cacheDir: string): string {
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new AtomError("settings.invalid", `cache: ${cacheDir} is not a folder that can be made`, error);
  }
  const parentStat = lstatSync(cacheDir);
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new AtomError("settings.invalid", `cache: ${cacheDir} is not a folder`);
  }
  if (process.getuid && parentStat.uid !== process.getuid()) {
    throw new AtomError("settings.invalid", `cache: ${cacheDir} belongs to another user`);
  }
  if ((parentStat.mode & 0o077) !== 0) {
    throw new AtomError("settings.invalid", `cache: ${cacheDir} is accessible to others than its owner`);
  }
  const incomingDir = join(cacheDir, "incoming");
  try {
    mkdirSync(incomingDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new AtomError("settings.invalid", `cache: ${incomingDir} cannot be made`, error);
  }
  const st = lstatSync(incomingDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new AtomError("settings.invalid", `cache: ${incomingDir} is not a folder`);
  }
  if (process.getuid && st.uid !== process.getuid()) {
    throw new AtomError("settings.invalid", `cache: ${incomingDir} belongs to another user`);
  }
  if ((st.mode & 0o077) !== 0) {
    throw new AtomError("settings.invalid", `cache: ${incomingDir} is accessible to others than its owner`);
  }
  return incomingDir;
}

function createScratchHandle(incomingDir: string, paths: WeakMap<Incoming, string>): Incoming {
  const path = join(incomingDir, `${BEGUN}${crypto.randomUUID()}`);
  let fd: number | null = openSync(path, "wx", 0o600);
  const incoming: Incoming = {
    write(piece) {
      for (let done = 0; done < piece.length; ) done += writeSync(fd!, piece, done);
    },
    finish() {
      fsyncSync(fd!);
      closeSync(fd!);
      fd = null;
    },
    drop() {
      if (fd !== null) closeSync(fd);
      fd = null;
      try {
        unlinkSync(path);
      } catch {
        // Already removed.
      }
    },
  };
  paths.set(incoming, path);
  return incoming;
}

function sweepScratchDir(incomingDir: string, staleMs: number): void {
  try {
    for (const name of readdirSync(incomingDir)) {
      if (!name.startsWith(BEGUN)) continue;
      try {
        const p = join(incomingDir, name);
        if (lstatSync(p).mtimeMs < staleMs) unlinkSync(p);
      } catch {
        // Gone already.
      }
    }
  } catch {
    // Scratch directory unavailable.
  }
}

/** Bounds an async storage operation so an unresponsive object endpoint cannot hang a handler or GC. */
async function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new AtomError("store.failed", message)), ms);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * CL8: S3-compatible object storage backend on `Bun.S3Client` (zero runtime npm deps).
 * Downloads ALWAYS use `s3file.stream()` and `s3file.slice(start, end + 1).stream()` (never `new Response(s3file)`).
 */
export function openS3Files(config: S3FilesConfig): Files {
  const incomingDir = ensureScratchDir(config.cacheDir);
  const paths = new WeakMap<Incoming, string>();
  const client = new S3Client({
    bucket: config.bucket,
    endpoint: config.endpoint,
    region: config.region,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
  });
  const listPrefix = keyPrefix(config.prefix);

  const MAX_LIST_PAGES = 1_000;
  const keptEntries = async (stale: number): Promise<KeptArchive[]> => {
    sweepScratchDir(incomingDir, stale);
    const out: KeptArchive[] = [];
    let continuationToken: string | undefined;
    const seenTokens = new Set<string>();
    for (let pages = 0; pages < MAX_LIST_PAGES; pages++) {
      let page;
      try {
        page = await withTimeout(client.list({ prefix: listPrefix, continuationToken }), OBJECT_TIMEOUT_MS, "archives could not be listed");
      } catch {
        throw new AtomError("store.failed", "archives could not be listed");
      }
      for (const item of page.contents ?? []) {
        if (!item.key.startsWith(listPrefix)) continue;
        const name = item.key.slice(listPrefix.length);
        if (!DIGEST_RE.test(name)) continue;
        const mod = item.lastModified !== undefined ? Date.parse(String(item.lastModified)) : NaN;
        out.push({ digest: name, modifiedAt: Number.isFinite(mod) ? mod : null });
      }
      if (!page.isTruncated || !page.nextContinuationToken) break;
      if (seenTokens.has(page.nextContinuationToken)) break;
      seenTokens.add(page.nextContinuationToken);
      continuationToken = page.nextContinuationToken;
    }
    return out;
  };

  return {
    shared: true,
    begin() {
      return createScratchHandle(incomingDir, paths);
    },
    async keep(incoming, digest) {
      const key = objectKey(config.prefix, digest);
      const scratchPath = paths.get(incoming);
      if (scratchPath === undefined) {
        throw new AtomError("store.failed", "an archive could not be written");
      }
      try {
        await withTimeout(client.write(key, Bun.file(scratchPath), { type: "application/gzip" }), OBJECT_TIMEOUT_MS, "an archive could not be written");
      } catch {
        // W5, CL8: never echo storage URL, credentials, or upstream error body.
        throw new AtomError("store.failed", "an archive could not be written");
      }
    },
    async has(digest) {
      const key = objectKey(config.prefix, digest);
      try {
        return await withTimeout(client.exists(key), OBJECT_TIMEOUT_MS, "archive lookup timed out");
      } catch {
        return false;
      }
    },
    async remove(digest) {
      const key = objectKey(config.prefix, digest);
      try {
        await withTimeout(client.delete(key), OBJECT_TIMEOUT_MS, "archive delete timed out");
      } catch {
        // Gone already or unavailable; GC will retry.
      }
    },
    async removeIfOlder(digest, olderThanMs) {
      const key = objectKey(config.prefix, digest);
      try {
        const st = await withTimeout(client.stat(key), OBJECT_TIMEOUT_MS, "archive stat timed out");
        const mod = st.lastModified instanceof Date ? st.lastModified.getTime() : Date.parse(String(st.lastModified));
        if (!Number.isFinite(mod) || mod >= olderThanMs) return false;
        await withTimeout(client.delete(key), OBJECT_TIMEOUT_MS, "archive delete timed out");
        return true;
      } catch {
        return false;
      }
    },
    async body(digest, range) {
      const key = objectKey(config.prefix, digest);
      const file = client.file(key);
      // CL8: always `.stream()` (and end-exclusive `slice(start, end + 1).stream()` for ranges), never `new Response(s3file)`.
      if (range !== undefined) {
        return file.slice(range.start, range.end + 1).stream();
      }
      return file.stream();
    },
    room() {
      const disk = statfsSync(incomingDir);
      return disk.bavail * disk.bsize;
    },
    async kept(stale) {
      const entries = await keptEntries(stale);
      return entries.map(e => e.digest);
    },
    keptEntries,
  };
}

/** Reads a fetch Response body up to `maxBytes`, failing closed if larger. */
async function readBoundedText(res: Response, maxBytes: number, label = "response"): Promise<string> {
  const cl = res.headers.get("content-length");
  if (cl !== null && Number(cl) > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new AtomError("store.failed", `${label} exceeded size limit`);
  }
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new AtomError("store.failed", `${label} exceeded size limit`);
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Parses S3 XML `<ListBucketResult>` or JSON `{ items / contents }` listing responses. */
function parseObjectListResponse(body: string, contentType: string, listPrefix: string): { entries: KeptArchive[]; nextToken: string | null } {
  const entries: KeptArchive[] = [];
  let nextToken: string | null = null;
  const trimmed = body.trim();
  if (contentType.includes("json") || trimmed.startsWith("{")) {
    let parsed: {
      items?: Array<{ name?: string; updated?: string; key?: string; lastModified?: string }>;
      contents?: Array<{ name?: string; updated?: string; key?: string; lastModified?: string }>;
      nextPageToken?: string;
      nextContinuationToken?: string;
    };
    try {
      const raw = JSON.parse(trimmed);
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        throw new AtomError("store.failed", "archives could not be listed");
      }
      parsed = raw as typeof parsed;
    } catch (error) {
      if (error instanceof AtomError) throw error;
      throw new AtomError("store.failed", "archives could not be listed");
    }
    const list = parsed.items ?? parsed.contents ?? [];
    for (const item of list) {
      const key = item.name ?? item.key;
      const lm = item.updated ?? item.lastModified;
      if (typeof key !== "string" || !key.startsWith(listPrefix)) continue;
      const name = key.slice(listPrefix.length);
      if (!DIGEST_RE.test(name)) continue;
      const mod = typeof lm === "string" ? Date.parse(lm) : NaN;
      entries.push({ digest: name, modifiedAt: Number.isFinite(mod) ? mod : null });
    }
    nextToken = parsed.nextPageToken ?? parsed.nextContinuationToken ?? null;
    return { entries, nextToken };
  }

  // XML `<ListBucketResult>` parsing (strict tag extraction for `<Contents><Key>...</Key><LastModified>...</LastModified></Contents>`).
  const contentsRe = /<Contents>([\s\S]*?)<\/Contents>/g;
  for (const m of body.matchAll(contentsRe)) {
    const block = m[1]!;
    const keyMatch = /<Key>([^<]+)<\/Key>/.exec(block);
    const modMatch = /<LastModified>([^<]+)<\/LastModified>/.exec(block);
    if (!keyMatch) continue;
    const key = unescapeXml(keyMatch[1]!);
    if (!key.startsWith(listPrefix)) continue;
    const name = key.slice(listPrefix.length);
    if (!DIGEST_RE.test(name)) continue;
    const mod = modMatch ? Date.parse(modMatch[1]!) : NaN;
    entries.push({ digest: name, modifiedAt: Number.isFinite(mod) ? mod : null });
  }
  const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(body);
  if (truncated) {
    const tokMatch = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(body);
    nextToken = tokMatch ? unescapeXml(tokMatch[1]!) : null;
  }
  return { entries, nextToken };
}

/**
 * CL8: Workload-identity HTTPS object storage backend (zero long-lived storage keys, zero npm deps).
 * Acquires short-lived bearer tokens from `tokenUrl` over `fetch` (`redirect: "error"`, <= 64 KiB,
 * validated finite `expires_in`, in-memory single-flight cache) and performs authenticated HTTPS
 * `PUT`/`HEAD`/`GET`/`DELETE`/`LIST` with `redirect: "error"` and bounded timeouts.
 */
export function openWorkloadIdentityFiles(config: WorkloadIdentityFilesConfig): Files {
  const loc = parseHttpsFilesUrl(`${config.baseUrl}${config.prefix ? `/${config.prefix}` : ""}`, {
    allowLoopbackHttp: config.allowLoopbackHttp,
  });
  const tokenUrl = parseTokenUrl(config.tokenUrl);
  const incomingDir = ensureScratchDir(config.cacheDir);
  const paths = new WeakMap<Incoming, string>();
  const clock = config.now ?? (() => Date.now());
  const listPrefix = keyPrefix(loc.prefix);

  let cachedToken: { token: string; refreshAt: number } | null = null;
  let tokenInFlight: Promise<string> | null = null;

  async function fetchToken(): Promise<string> {
    const nowMs = clock();
    if (cachedToken !== null && nowMs < cachedToken.refreshAt) {
      return cachedToken.token;
    }
    if (tokenInFlight !== null) return tokenInFlight;
    const run = (async () => {
      const headers: Record<string, string> = {};
      if (config.tokenHeader !== null) {
        headers[config.tokenHeader.name] = config.tokenHeader.value;
      }
      let res: Response;
      try {
        res = await fetch(tokenUrl, {
          method: "GET",
          headers,
          redirect: "error",
          signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
        });
      } catch {
        throw new AtomError("store.failed", "workload identity token request failed");
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new AtomError("store.failed", "workload identity token request refused");
      }
      const text = await readBoundedText(res, MAX_TOKEN_RESPONSE_BYTES, "token response");
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new AtomError("store.failed", "workload identity token response is not JSON");
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new AtomError("store.failed", "workload identity token response is invalid");
      }
      const rec = parsed as { access_token?: unknown; expires_in?: unknown };
      if (
        typeof rec.access_token !== "string" ||
        !/^[\x21-\x7E]+$/.test(rec.access_token) ||
        typeof rec.expires_in !== "number" ||
        !Number.isFinite(rec.expires_in) ||
        rec.expires_in <= 0
      ) {
        throw new AtomError("store.failed", "workload identity token response is missing access_token or finite expires_in");
      }
      const ttlSeconds = Math.min(rec.expires_in, MAX_TOKEN_TTL_SECONDS);
      const ttlMs = ttlSeconds * 1000;
      const margin = Math.min(TOKEN_REFRESH_MARGIN_MS, Math.floor(ttlMs / 4));
      cachedToken = { token: rec.access_token, refreshAt: clock() + Math.max(0, ttlMs - margin) };
      return rec.access_token;
    })().finally(() => {
      tokenInFlight = null;
    });
    tokenInFlight = run;
    return run;
  }

  async function authedFetch(url: string, init: RequestInit, retryOn401 = true): Promise<Response> {
    const token = await fetchToken();
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    let res: Response;
    try {
      res = await fetch(url, {
        ...init,
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(OBJECT_TIMEOUT_MS),
      });
    } catch {
      throw new AtomError("store.failed", "object storage request failed");
    }
    if (res.status === 401 && retryOn401) {
      await res.body?.cancel().catch(() => {});
      cachedToken = null;
      return authedFetch(url, init, false);
    }
    return res;
  }

  const objectUrl = (digest: string): string => `${loc.baseUrl}/${objectKey(loc.prefix, digest)}`;

  const MAX_LIST_PAGES = 1_000;
  const keptEntries = async (stale: number): Promise<KeptArchive[]> => {
    sweepScratchDir(incomingDir, stale);
    const out: KeptArchive[] = [];
    let nextToken: string | null = null;
    const seenTokens = new Set<string>();
    for (let pages = 0; pages < MAX_LIST_PAGES; pages++) {
      const params = new URLSearchParams({ "list-type": "2", prefix: listPrefix });
      if (nextToken !== null) params.set("continuation-token", nextToken);
      const res = await authedFetch(`${loc.baseUrl}?${params.toString()}`, { method: "GET" });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new AtomError("store.failed", "archives could not be listed");
      }
      const text = await readBoundedText(res, 4 * 1024 * 1024, "archive list response");
      const parsed = parseObjectListResponse(text, res.headers.get("content-type") ?? "", listPrefix);
      out.push(...parsed.entries);
      if (parsed.nextToken === null) break;
      if (seenTokens.has(parsed.nextToken)) break;
      seenTokens.add(parsed.nextToken);
      nextToken = parsed.nextToken;
    }
    return out;
  };

  return {
    shared: true,
    begin() {
      return createScratchHandle(incomingDir, paths);
    },
    async keep(incoming, digest) {
      const url = objectUrl(digest);
      const scratchPath = paths.get(incoming);
      if (scratchPath === undefined) {
        throw new AtomError("store.failed", "an archive could not be written");
      }
      const st = statSync(scratchPath);
      const res = await authedFetch(url, {
        method: "PUT",
        headers: {
          "Content-Type": "application/gzip",
          "Content-Length": String(st.size),
        },
        body: Bun.file(scratchPath),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new AtomError("store.failed", "an archive could not be written");
      }
      await res.body?.cancel().catch(() => {});
    },
    async has(digest) {
      const url = objectUrl(digest);
      try {
        const res = await authedFetch(url, { method: "HEAD" });
        await res.body?.cancel().catch(() => {});
        return res.ok;
      } catch {
        return false;
      }
    },
    async remove(digest) {
      const url = objectUrl(digest);
      try {
        const res = await authedFetch(url, { method: "DELETE" });
        await res.body?.cancel().catch(() => {});
      } catch {
        // Gone already or unavailable; GC will retry.
      }
    },
    async removeIfOlder(digest, olderThanMs) {
      const url = objectUrl(digest);
      try {
        const head = await authedFetch(url, { method: "HEAD" });
        await head.body?.cancel().catch(() => {});
        if (!head.ok) return false;
        const lm = head.headers.get("last-modified");
        const mod = lm !== null ? Date.parse(lm) : NaN;
        if (!Number.isFinite(mod) || mod >= olderThanMs) return false;
        const del = await authedFetch(url, { method: "DELETE" });
        await del.body?.cancel().catch(() => {});
        return del.ok || del.status === 404;
      } catch {
        return false;
      }
    },
    async body(digest, range) {
      const url = objectUrl(digest);
      const headers: Record<string, string> = {};
      if (range !== undefined) {
        headers.Range = `bytes=${range.start}-${range.end}`;
      }
      const res = await authedFetch(url, { method: "GET", headers });
      if (range !== undefined ? res.status !== 206 : !res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`archive ${digest} could not be read from object storage`);
      }
      if (res.body === null) {
        return new Uint8Array(0);
      }
      return res.body;
    },
    room() {
      const disk = statfsSync(incomingDir);
      return disk.bavail * disk.bsize;
    },
    async kept(stale) {
      const entries = await keptEntries(stale);
      return entries.map(e => e.digest);
    },
    keptEntries,
  };
}
