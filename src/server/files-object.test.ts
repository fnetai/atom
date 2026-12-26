// CL8, CL16, G15–G21: Shared POSIX volume, S3 (`Bun.S3Client`), and workload-identity HTTPS
// archive storage tests, including SSRF/header validation, `redirect: "error"`, upload-before-lock,
// `G18` validation, `s3file.stream()` / end-exclusive `slice(start, end + 1)`, and 20-minute grace GC.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { AtomError } from "../../contract/model";
import { exportStore, importStore } from "../cli/export";
import { Kernel } from "../kernel/kernel";
import { loadSeedFresh } from "./seed/upgrade";
import { openFiles } from "./registry/files/folder";
import {
  openWorkloadIdentityFiles,
  parseHttpsFilesUrl,
  parseS3Endpoint,
  parseS3FilesUrl,
  parseTokenHeader,
  parseTokenUrl,
} from "./registry/files/object";
import { tidy } from "./registry/files/waiting";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { SEED, start } from "./start";
import { readSnapshot } from "../../contract/snapshot";

const rootDir = realpathSync(mkdtempSync(join(tmpdir(), "atom-files-obj-")));
afterAll(() => rmSync(rootDir, { recursive: true, force: true }));

const silentLog: Log = { info() {}, error() {} };

function makeDir(name: string, mode = 0o700): string {
  const dir = join(rootDir, name);
  mkdirSync(dir, { recursive: true, mode });
  chmodSync(dir, mode);
  return dir;
}

/** Builds a valid POSIX ustar `.tar.gz` archive. */
function makeTarGz(files: Record<string, string>): { bytes: Buffer; digest: string } {
  const blocks: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, "utf8");
    const hdr = Buffer.alloc(512, 0);
    hdr.write(name, 0, Math.min(100, Buffer.byteLength(name)), "utf8");
    hdr.write("0000644\0", 100, 8, "ascii");
    hdr.write("0000000\0", 108, 8, "ascii");
    hdr.write("0000000\0", 116, 8, "ascii");
    hdr.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    hdr.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
    hdr.fill(0x20, 148, 156);
    hdr[156] = 0x30;
    hdr.write("ustar\0", 257, 6, "ascii");
    hdr.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i]!;
    hdr.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(hdr);
    if (data.length > 0) {
      const padded = Math.ceil(data.length / 512) * 512;
      const body = Buffer.alloc(padded, 0);
      data.copy(body);
      blocks.push(body);
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  const gz = Buffer.from(gzipSync(Buffer.concat(blocks)));
  const digest = `sha256-${new Bun.CryptoHasher("sha256").update(gz).digest("hex")}`;
  return { bytes: gz, digest };
}

function refused(fn: () => unknown): AtomError {
  try {
    fn();
  } catch (err) {
    if (err instanceof AtomError) return err;
    throw err;
  }
  throw new Error("expected AtomError refusal");
}

describe("CL8: object storage validation, S3, workload-identity HTTPS, and 20-minute grace GC", () => {
  test("CL8, CL16: SSRF, URL, and RFC 7230 token header validation fail closed without echoing secrets", () => {
    // S3 URLs
    expect(parseS3FilesUrl("s3://atom-archives/team-a/prod")).toEqual({ kind: "s3", bucket: "atom-archives", prefix: "team-a/prod" });
    expect(refused(() => parseS3FilesUrl("s3://user:secret@bucket/p")).code).toBe("settings.invalid");
    expect(refused(() => parseS3FilesUrl("s3://bucket/a/../b")).code).toBe("settings.invalid");
    expect(refused(() => parseS3FilesUrl("s3://bucket/%2e%2e/other")).code).toBe("settings.invalid");
    expect(refused(() => parseS3FilesUrl("s3://bucket/p?foo=bar")).code).toBe("settings.invalid");
    expect(refused(() => parseS3FilesUrl("s3://bucket/p#frag")).code).toBe("settings.invalid");

    // S3 endpoints: https:// allowed; http:// allowed ONLY on loopback
    expect(parseS3Endpoint("https://s3.storage.example:9000")).toBe("https://s3.storage.example:9000");
    expect(parseS3Endpoint("http://127.0.0.1:9000")).toBe("http://127.0.0.1:9000");
    expect(parseS3Endpoint("http://[::1]:9000")).toBe("http://[::1]:9000");
    expect(refused(() => parseS3Endpoint("http://10.0.0.5:9000")).code).toBe("settings.invalid");
    expect(refused(() => parseS3Endpoint("https://user:pw@s3.storage.example")).code).toBe("settings.invalid");
    expect(refused(() => parseS3Endpoint("https://@s3.storage.example")).code).toBe("settings.invalid");
    expect(refused(() => parseS3Endpoint("https://s3.storage.example\\foo")).code).toBe("settings.invalid");
    expect(refused(() => parseS3Endpoint("https://s3.storage.example?x=1")).code).toBe("settings.invalid");
    expect(refused(() => parseS3Endpoint("https://s3.storage.example#frag")).code).toBe("settings.invalid");

    // Workload-identity HTTPS archive URLs
    expect(parseHttpsFilesUrl("https://objects.example/atom-bucket/ns")).toEqual({
      kind: "https",
      baseUrl: "https://objects.example/atom-bucket",
      prefix: "ns",
    });
    expect(refused(() => parseHttpsFilesUrl("http://objects.example/atom-bucket")).code).toBe("settings.invalid");
    expect(refused(() => parseHttpsFilesUrl("https://u:p@objects.example/atom-bucket")).code).toBe("settings.invalid");
    expect(refused(() => parseHttpsFilesUrl("https://@objects.example/atom-bucket")).code).toBe("settings.invalid");
    expect(refused(() => parseHttpsFilesUrl("https://objects.example\\bucket/prefix")).code).toBe("settings.invalid");
    expect(refused(() => parseHttpsFilesUrl("https://objects.example/atom-bucket/%2e%2e/other")).code).toBe("settings.invalid");
    expect(refused(() => parseHttpsFilesUrl("https://objects.example/atom-bucket?x=1")).code).toBe("settings.invalid");
    expect(refused(() => parseHttpsFilesUrl("https://objects.example/atom-bucket/a/../b")).code).toBe("settings.invalid");

    // Token URL: https:// or strictly loopback / link-local metadata 169.254.169.254
    expect(parseTokenUrl("https://idp.internal/token")).toBe("https://idp.internal/token");
    expect(parseTokenUrl("http://169.254.169.254/metadata/v1/token")).toBe("http://169.254.169.254/metadata/v1/token");
    expect(parseTokenUrl("http://127.0.0.1:8080/token")).toBe("http://127.0.0.1:8080/token");
    expect(parseTokenUrl("http://[::1]:8080/token")).toBe("http://[::1]:8080/token");
    expect(refused(() => parseTokenUrl("http://10.0.0.5/token")).code).toBe("settings.invalid");
    expect(refused(() => parseTokenUrl("http://metadata.internal/token")).code).toBe("settings.invalid");
    expect(refused(() => parseTokenUrl("http://127.0.0.2/token")).code).toBe("settings.invalid");
    expect(refused(() => parseTokenUrl("https://u:p@idp.internal/token")).code).toBe("settings.invalid");
    expect(refused(() => parseTokenUrl("https://@idp.internal/token")).code).toBe("settings.invalid");
    expect(refused(() => parseTokenUrl("https://idp.internal/token#")).code).toBe("settings.invalid");

    // Token header: strict RFC 7230, forbidding Host/Authorization/Content-Length/Transfer-Encoding and CR/LF/NUL
    expect(parseTokenHeader("X-Metadata-Flavor: Internal")).toEqual({ name: "X-Metadata-Flavor", value: "Internal" });
    for (const bad of [
      "Host: evil.example",
      "Authorization: Bearer leaked",
      "Content-Length: 0",
      "Transfer-Encoding: chunked",
      "X-Test: val\r\nInjected: yes",
      "X-Test: val\u0000bad",
      "Bad Header: val",
      "MissingColon",
    ]) {
      expect(refused(() => parseTokenHeader(bad)).code).toBe("settings.invalid");
    }
  });

  test("CL8: S3 backend supports upload-before-lock, s3file.stream(), end-exclusive 206 slice(start, end+1), G18 validation, and 20-minute grace GC", async () => {
    const objects = new Map<string, { bytes: Buffer; lastModified: number }>();
    const requests: Array<{ method: string; path: string; range: string | null }> = [];
    let failPuts = false;
    let clockNow = Date.parse("2026-06-01T12:00:00.000Z");
    let onPut: (() => Promise<void>) | null = null;

    const mockS3 = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url);
        const range = req.headers.get("range");
        requests.push({ method: req.method, path: u.pathname + u.search, range });
        const key = u.pathname.replace(/^\/atom-bucket\/?/, "");

        if (req.method === "GET" && u.searchParams.get("list-type") === "2") {
          const pref = u.searchParams.get("prefix") ?? "";
          const items: string[] = [];
          for (const [k, v] of objects) {
            if (!k.startsWith(pref)) continue;
            items.push(`<Contents><Key>${k}</Key><LastModified>${new Date(v.lastModified).toISOString()}</LastModified><Size>${v.bytes.length}</Size></Contents>`);
          }
          return new Response(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${items.join("")}</ListBucketResult>`, {
            headers: { "Content-Type": "application/xml" },
          });
        }
        if (req.method === "PUT") {
          if (failPuts) {
            return new Response("upstream secret diagnostic body", { status: 500 });
          }
          if (onPut !== null) await onPut();
          const buf = Buffer.from(await req.arrayBuffer());
          objects.set(key, { bytes: buf, lastModified: clockNow });
          return new Response(null, { status: 200, headers: { ETag: '"ok"' } });
        }
        if (req.method === "HEAD") {
          const obj = objects.get(key);
          if (!obj) return new Response(null, { status: 404 });
          return new Response(null, {
            status: 200,
            headers: {
              "Content-Length": String(obj.bytes.length),
              "Last-Modified": new Date(obj.lastModified).toUTCString(),
              ETag: '"ok"',
            },
          });
        }
        if (req.method === "GET") {
          const obj = objects.get(key);
          if (!obj) return new Response("missing", { status: 404 });
          if (range !== null) {
            const m = /^bytes=(\d+)-(\d+)$/.exec(range);
            if (!m) return new Response(null, { status: 416 });
            const start = Number(m[1]);
            const end = Number(m[2]);
            const slice = obj.bytes.subarray(start, end + 1);
            return new Response(slice, {
              status: 206,
              headers: {
                "Content-Range": `bytes ${start}-${end}/${obj.bytes.length}`,
                "Content-Length": String(slice.length),
              },
            });
          }
          return new Response(obj.bytes, { status: 200, headers: { "Content-Length": String(obj.bytes.length) } });
        }
        if (req.method === "DELETE") {
          objects.delete(key);
          return new Response(null, { status: 204 });
        }
        return new Response("bad", { status: 400 });
      },
    });

    const cacheDir = makeDir("s3-cache");
    const credsFile = join(rootDir, "s3-creds.json");
    writeFileSync(credsFile, JSON.stringify({ access_key_id: "ak-test", secret_access_key: "sk-super-secret" }), { mode: 0o600 });
    chmodSync(credsFile, 0o600);

    try {
      const settings = testSettings({
        AVIOOS_STORE: ":memory:",
        AVIOOS_PORT: "0",
        AVIOOS_FILES: "s3://atom-bucket/env1",
        AVIOOS_S3_ENDPOINT: `http://127.0.0.1:${mockS3.port}`,
        AVIOOS_S3_REGION: "us-east-1",
        AVIOOS_S3_CREDENTIALS_FILE: credsFile,
        AVIOOS_CACHE: cacheDir,
        AVIOOS_KEY_IN_ENVIRONMENT: "no",
      });

      const atom = await start(settings, silentLog, {
        askedBy: async () => ({ how: "token", user: (await atom.kernel.byUrn("user/root"))!.id }),
        builtinApps: [],
      });
      try {
        atom.archives.now = () => clockNow;
        const pkg = makeTarGz({ "package/index.html": "<h1>from s3</h1>\n" });
        const expectedKey = `env1/archives/${pkg.digest}`;

        // 1. G18 invalid gzip refused BEFORE any S3 PUT.
        const badBytes = Buffer.from("not-a-gzip-archive");
        const badDigest = `sha256-${new Bun.CryptoHasher("sha256").update(badBytes).digest("hex")}`;
        const badRes = await fetch(`http://127.0.0.1:${atom.port}/api/v1/registry/@team/web/files/${badDigest}`, {
          method: "PUT",
          headers: { host: `localhost:${atom.port}`, "x-atom-request": "1" },
          body: badBytes,
        });
        expect(badRes.status).toBe(400);
        expect(objects.size).toBe(0);

        // 2. Upload fault returns 500 `store.failed` (G21) without echoing S3 credentials or upstream error body.
        failPuts = true;
        const failRes = await fetch(`http://127.0.0.1:${atom.port}/api/v1/registry/@team/web/files/${pkg.digest}`, {
          method: "PUT",
          headers: { host: `localhost:${atom.port}`, "x-atom-request": "1" },
          body: pkg.bytes,
        });
        failPuts = false;
        expect(failRes.status).toBe(500);
        const failJson = (await failRes.json()) as { error: string };
        expect(failJson.error).toBe("store.failed");
        expect(JSON.stringify(failJson)).not.toContain("sk-super-secret");
        expect(JSON.stringify(failJson)).not.toContain("upstream secret diagnostic");

        // 3. Successful upload streams from AVIOOS_CACHE/incoming to S3 BEFORE DB transaction (`tryTransaction` succeeds during PUT!).
        let writeLockFreeDuringPut = false;
        onPut = async () => {
          await atom.kernel.tryTransaction(async () => {
            writeLockFreeDuringPut = true;
          });
        };
        const putRes = await fetch(`http://127.0.0.1:${atom.port}/api/v1/registry/@team/web/files/${pkg.digest}`, {
          method: "PUT",
          headers: { host: `localhost:${atom.port}`, "x-atom-request": "1" },
          body: pkg.bytes,
        });
        onPut = null;
        expect(putRes.status).toBe(201);
        expect(writeLockFreeDuringPut).toBe(true);
        expect(objects.has(expectedKey)).toBe(true);
        expect(existsSync(join(cacheDir, "incoming"))).toBe(true);

        // 4. Publish version and download via `s3file.stream()` (200, never 302 redirect!).
        const pubRes = await fetch(`http://127.0.0.1:${atom.port}/api/v1/registry/@team/web/1.0.0`, {
          method: "PUT",
          headers: { host: `localhost:${atom.port}`, "x-atom-request": "1", "content-type": "application/json" },
          body: JSON.stringify({ kind: "fnet.package", files: { build: pkg.digest } }),
        });
        expect(pubRes.status).toBe(201);

        const dlRes = await fetch(`http://127.0.0.1:${atom.port}/api/v1/registry/@team/web/1.0.0/files/build`, {
          headers: { host: `localhost:${atom.port}` },
          redirect: "manual",
        });
        expect(dlRes.status).toBe(200);
        const dlBuf = Buffer.from(await dlRes.arrayBuffer());
        expect(dlBuf.equals(pkg.bytes)).toBe(true);

        // 5. End-exclusive `s3file.slice(start, end + 1).stream()` returns exact inclusive bytes [5..14].
        const partial = await atom.archives.files.body(pkg.digest, { start: 5, end: 14 });
        const partialBuf = Buffer.from(await new Response(partial).arrayBuffer());
        expect(partialBuf.equals(pkg.bytes.subarray(5, 15))).toBe(true);
        expect(requests.some(r => r.method === "GET" && r.range === "bytes=5-14")).toBe(true);

        // 6. Unpacking writes into pod-local `AVIOOS_CACHE/unpacked` (not S3!).
        const opened = await atom.unpacked.of(pkg.digest, "@team");
        expect(opened.files.has("package/index.html")).toBe(true);
        expect(existsSync(join(cacheDir, "unpacked"))).toBe(true);

        // 7. 20-minute grace GC on BOTH withdrawal (`gone`) AND startup `tidy`:
        // 7a. Simulate an unreferenced orphan object in S3 (e.g. from a crashed upload before DB commit).
        const orphanDigest = `sha256-${"f".repeat(64)}`;
        const orphanKey = `env1/archives/${orphanDigest}`;
        objects.set(orphanKey, { bytes: Buffer.from("orphan"), lastModified: clockNow });

        // Tidy at +19 minutes (< 2 * UPLOAD_MINUTES = 20 min) -> orphan preserved!
        await tidy(atom.kernel, atom.archives.files, clockNow + 19 * 60_000, atom.archives.uploadMs);
        expect(objects.has(orphanKey)).toBe(true);

        // Tidy at +21 minutes (> 20 min) -> aged orphan deleted cleanly!
        await tidy(atom.kernel, atom.archives.files, clockNow + 21 * 60_000, atom.archives.uploadMs);
        expect(objects.has(orphanKey)).toBe(false);

        // 7b. Expire the 60-min waiting upload (`waiting: 1 -> 0`, leaving only `held: 1` on version 1.0.0),
        // then withdraw 1.0.0 with a FRESH LastModified (< 20 min): `gone` MUST preserve the object!
        await tidy(atom.kernel, atom.archives.files, clockNow + 65 * 60_000, atom.archives.uploadMs);
        expect(objects.has(expectedKey)).toBe(true);
        const withdrawTime = clockNow + 65 * 60_000;
        objects.get(expectedKey)!.lastModified = withdrawTime - 5 * 60_000; // 5 min old (< 20 min grace)
        atom.archives.now = () => withdrawTime;
        const wRes = await fetch(`http://127.0.0.1:${atom.port}/api/v1/registry/@team/web/1.0.0/withdrawn`, {
          method: "PUT",
          headers: { host: `localhost:${atom.port}`, "x-atom-request": "1", "content-type": "application/json" },
          body: JSON.stringify({ withdrawn: true }),
        });
        expect(wRes.status).toBe(200);
        // Unreferenced in DB now, but < 20 min old -> grace GC keeps it safe from concurrent upload races!
        expect(objects.has(expectedKey)).toBe(true);

        // Once 21 minutes past LastModified, tidy deletes it cleanly!
        await tidy(atom.kernel, atom.archives.files, withdrawTime + 16 * 60_000, atom.archives.uploadMs);
        expect(objects.has(expectedKey)).toBe(false);
      } finally {
        await atom.stop();
      }
    } finally {
      mockS3.stop(true);
    }
  });

  test("CL8: workload-identity HTTPS backend fetches/caches tokens, enforces redirect:error & 64 KiB cap, and runs 20-min grace GC", async () => {
    const objects = new Map<string, { bytes: Buffer; lastModified: number }>();
    let tokenFetches = 0;
    let tokenMode: "ok" | "redirect" | "oversized" | "bad-expiry" | "bad-chars" = "ok";
    let objectRedirect = false;
    let badListJson = false;
    let clockNow = Date.parse("2026-06-01T12:00:00.000Z");

    const metadataSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        tokenFetches++;
        if (req.headers.get("x-metadata-request") !== "true") {
          return new Response("missing header", { status: 403 });
        }
        if (tokenMode === "redirect") {
          return new Response(null, { status: 302, headers: { Location: "http://127.0.0.1:1/evil" } });
        }
        if (tokenMode === "oversized") {
          return new Response("x".repeat(70 * 1024), { status: 200 });
        }
        if (tokenMode === "bad-expiry") {
          return Response.json({ access_token: "tok", expires_in: -5 });
        }
        if (tokenMode === "bad-chars") {
          return Response.json({ access_token: "bad\u0100token", expires_in: 300 });
        }
        return Response.json({ access_token: `wi-token-${tokenFetches}`, expires_in: 300 });
      },
    });

    const objectSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        if (objectRedirect) {
          objectRedirect = false;
          return new Response(null, { status: 302, headers: { Location: "https://evil.invalid/steal" } });
        }
        const auth = req.headers.get("authorization") ?? "";
        if (!auth.startsWith("Bearer wi-token-")) {
          return new Response("unauthorized", { status: 401 });
        }
        const u = new URL(req.url);
        const key = u.pathname.replace(/^\/atom-wi\/?/, "");
        if (req.method === "GET" && u.searchParams.get("list-type") === "2") {
          if (badListJson) {
            badListJson = false;
            return new Response("{broken json", { status: 200, headers: { "content-type": "application/json" } });
          }
          const pref = u.searchParams.get("prefix") ?? "";
          const items = [...objects.entries()]
            .filter(([k]) => k.startsWith(pref))
            .map(([k, v]) => ({ name: k, updated: new Date(v.lastModified).toISOString() }));
          return Response.json({ items });
        }
        if (req.method === "PUT") {
          objects.set(key, { bytes: Buffer.from(await req.arrayBuffer()), lastModified: clockNow });
          return new Response(null, { status: 200 });
        }
        if (req.method === "HEAD") {
          const obj = objects.get(key);
          if (!obj) return new Response(null, { status: 404 });
          return new Response(null, {
            status: 200,
            headers: { "Content-Length": String(obj.bytes.length), "Last-Modified": new Date(obj.lastModified).toUTCString() },
          });
        }
        if (req.method === "GET") {
          const obj = objects.get(key);
          if (!obj) return new Response(null, { status: 404 });
          const range = req.headers.get("range");
          if (range) {
            const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
            const s = Number(m[1]);
            const e = Number(m[2]);
            return new Response(obj.bytes.subarray(s, e + 1), { status: 206 });
          }
          return new Response(obj.bytes, { status: 200 });
        }
        if (req.method === "DELETE") {
          objects.delete(key);
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 405 });
      },
    });

    const cacheDir = makeDir("wi-cache");
    try {
      const files = openWorkloadIdentityFiles({
        baseUrl: `http://127.0.0.1:${objectSrv.port}/atom-wi`,
        prefix: "cluster1",
        tokenUrl: `http://127.0.0.1:${metadataSrv.port}/token`,
        tokenHeader: parseTokenHeader("X-Metadata-Request: true"),
        cacheDir,
        now: () => clockNow,
        allowLoopbackHttp: true,
      });

      const pkg = makeTarGz({ "package/hello.txt": "workload-identity-ok" });
      const inc = files.begin();
      inc.write(pkg.bytes);
      inc.finish();
      await files.keep(inc, pkg.digest);
      inc.drop();

      // Token cached in memory across PUT + HEAD + GET + RANGE + LIST (strictly 1 metadata fetch!).
      expect(await files.has(pkg.digest)).toBe(true);
      const gotFull = Buffer.from(await new Response(await files.body(pkg.digest)).arrayBuffer());
      expect(gotFull.equals(pkg.bytes)).toBe(true);
      const gotPart = Buffer.from(await new Response(await files.body(pkg.digest, { start: 2, end: 9 })).arrayBuffer());
      expect(gotPart.equals(pkg.bytes.subarray(2, 10))).toBe(true);
      const listed = await files.keptEntries!(clockNow - 20 * 60_000);
      expect(listed.map(e => e.digest)).toEqual([pkg.digest]);
      expect(tokenFetches).toBe(1);

      // Object redirect (`302`) fails closed (`redirect: "error"`).
      objectRedirect = true;
      await expect(files.body(pkg.digest)).rejects.toThrow();

      // 20-minute grace `removeIfOlder`: refuses while fresh, deletes once > 20 minutes old!
      expect(await files.removeIfOlder!(pkg.digest, clockNow + 19 * 60_000 - 20 * 60_000)).toBe(false);
      expect(objects.size).toBe(1);
      expect(await files.removeIfOlder!(pkg.digest, clockNow + 21 * 60_000 - 20 * 60_000)).toBe(true);
      expect(objects.size).toBe(0);

      // Token refresh after expiry margin + refusal on redirect / oversized / invalid expires_in.
      clockNow += 260_000;
      tokenMode = "redirect";
      const inc2 = files.begin();
      inc2.write(pkg.bytes);
      inc2.finish();
      await expect(files.keep(inc2, pkg.digest)).rejects.toThrow(/token/);

      tokenMode = "oversized";
      await expect(files.keep(inc2, pkg.digest)).rejects.toThrow(/size limit/);

      tokenMode = "bad-expiry";
      await expect(files.keep(inc2, pkg.digest)).rejects.toThrow(/expires_in/);

      tokenMode = "bad-chars";
      await expect(files.keep(inc2, pkg.digest)).rejects.toThrow(/access_token/);

      tokenMode = "ok";
      await files.keep(inc2, pkg.digest);
      inc2.drop();
      expect(tokenFetches).toBe(6);

      // Malformed JSON list response fails cleanly with `store.failed` (never raw SyntaxError).
      badListJson = true;
      await expect(files.keptEntries!(clockNow - 20 * 60_000)).rejects.toThrow(/archives could not be listed/);
    } finally {
      metadataSrv.stop(true);
      objectSrv.stop(true);
    }
  });

  test("CL8: shared POSIX volume with separate AVIOOS_CACHE enforces 20-minute grace GC in tidy & gone", async () => {
    const sharedDir = makeDir("shared-posix");
    const cacheDir = makeDir("shared-posix-cache");
    const files = openFiles(sharedDir, { scratchDir: join(cacheDir, "incoming"), shared: true });
    const k = await Kernel.open(":memory:");
    try {
      await loadSeedFresh(k, await readSnapshot(SEED), silentLog);
      const pkg = makeTarGz({ "package/a.txt": "hello" });
      const inc = files.begin();
      inc.write(pkg.bytes);
      inc.finish();
      await files.keep(inc, pkg.digest);
      inc.drop();
      expect(files.has(pkg.digest)).toBe(true);

      const now = Date.now();
      const uploadMs = 10 * 60_000;
      // Unreferenced archive written just now (< 20 min old) MUST survive tidy!
      await tidy(k, files, now, uploadMs);
      expect(files.has(pkg.digest)).toBe(true);

      // Backdate mtime by 25 minutes -> tidy deletes it cleanly!
      const oldSec = Math.floor((now - 25 * 60_000) / 1000);
      utimesSync(join(sharedDir, pkg.digest), oldSec, oldSec);
      await tidy(k, files, now, uploadMs);
      expect(files.has(pkg.digest)).toBe(false);
    } finally {
      await k.close();
    }
  });

  test("CL7, CL8: avioos export/import --archives supports s3:// object storage round-trip", async () => {
    const objects = new Map<string, Buffer>();
    const s3Server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        const key = u.pathname.replace(/^\/atom-bucket\/?/, "");
        if (req.method === "PUT") {
          objects.set(key, Buffer.from(await req.arrayBuffer()));
          return new Response(null, { status: 200, headers: { ETag: '"ok"' } });
        }
        if (req.method === "HEAD") {
          const obj = objects.get(key);
          if (!obj) return new Response(null, { status: 404 });
          return new Response(null, { status: 200, headers: { "Content-Length": String(obj.length), ETag: '"ok"' } });
        }
        if (req.method === "GET") {
          const obj = objects.get(key);
          if (!obj) return new Response("missing", { status: 404 });
          return new Response(obj, { status: 200, headers: { "Content-Length": String(obj.length) } });
        }
        return new Response("bad", { status: 405 });
      },
    });
    const dir = makeDir("s3-export-import");
    const srcDb = join(dir, "src.sqlite");
    const dstDb = join(dir, "dst.sqlite");
    const dumpPath = join(dir, "dump.ndjson");
    const credsFile = join(dir, "s3.creds");
    writeFileSync(credsFile, JSON.stringify({ access_key_id: "expkey", secret_access_key: "expsecret" }), { mode: 0o600 });
    chmodSync(credsFile, 0o600);
    const env = {
      AVIOOS_S3_ENDPOINT: `http://127.0.0.1:${s3Server.port}`,
      AVIOOS_S3_REGION: "us-east-1",
      AVIOOS_S3_CREDENTIALS_FILE: credsFile,
      AVIOOS_KEY_IN_ENVIRONMENT: "no",
    };
    const profileEnv = { env, platform: process.platform, homedir: () => dir, channel: "dev" as const };

    const pkg = makeTarGz({ "package/index.html": "<h1>migrated</h1>" });
    const src = await Kernel.open(srcDb);
    try {
      await loadSeedFresh(src, await readSnapshot(SEED), silentLog);
      const reg = (await src.byUrn("registry"))!;
      const scope = await src.create({ parent_id: reg.id, doc: { name: "@mig", type: "registry.scope" } });
      const entry = await src.create({ parent_id: scope.id, doc: { name: "site", type: "registry.entry" } });
      await src.create({
        parent_id: entry.id,
        doc: { name: "1.0.0", type: "registry.version", files: { build: { digest: pkg.digest, size: pkg.bytes.length, count: 1 } } },
      });
      mkdirSync(`${srcDb}.files`, { recursive: true, mode: 0o700 });
      writeFileSync(join(`${srcDb}.files`, pkg.digest), pkg.bytes, { mode: 0o600 });
    } finally {
      await src.close();
    }

    try {
      // Export from local SQLite + POSIX archives -> s3://atom-bucket/stage!
      const exp = await exportStore({
        store: srcDb,
        out: dumpPath,
        archives: "s3://atom-bucket/stage",
        env,
        profileEnv,
      });
      expect(exp.archives).toBe(1);
      expect(objects.has(`stage/archives/${pkg.digest}`)).toBe(true);

      // Import from s3://atom-bucket/stage -> dst SQLite with AVIOOS_FILES=s3://atom-bucket/target!
      const imp = await importStore({
        store: dstDb,
        inPath: dumpPath,
        archives: "s3://atom-bucket/stage",
        env: { ...env, AVIOOS_FILES: "s3://atom-bucket/target" },
        profileEnv,
      });
      expect(imp.archives).toBe(1);
      expect(objects.has(`target/archives/${pkg.digest}`)).toBe(true);
      expect(objects.get(`target/archives/${pkg.digest}`)!.equals(pkg.bytes)).toBe(true);

      // Verify `registry.archive` row exists with `held: 1`.
      const dst = await Kernel.open(dstDb);
      try {
        const archFolder = (await dst.byUrn("archives"))!;
        const archAtom = await dst.child(archFolder.id, pkg.digest);
        expect(archAtom).not.toBeNull();
        expect(archAtom!.doc.held).toBe(1);
        expect(archAtom!.doc.size).toBe(pkg.bytes.length);
      } finally {
        await dst.close();
      }
    } finally {
      s3Server.stop(true);
    }
  });
});
