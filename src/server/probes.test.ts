// CL14, CL16: Graceful SIGTERM/stop() drain, AVIOOS_FRONT IPv4/IPv6 CIDRs + hex/dotted ::ffff:
// normalization, direct-peer A39/OW3 loopback anti-spoofing, and split secret vs settings mount checks.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError } from "../../contract/model";
import { Kernel } from "../kernel/kernel";
import { findKey } from "./key";
import { frontMatches, isLoopbackIp, parseFrontCidr, plainIp } from "./network";
import { addressFrom, addressOf, answer, peerAddressOf, serve, type Log } from "./serve";
import { readSettings } from "./settings";
import { requireLoopbackHost } from "./signin/welcome";
import { start } from "./start";

const folder = realpathSync(mkdtempSync(join(tmpdir(), "atom-probes-")));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const silentLog: Log = { info() {}, error() {} };

function refused(fn: () => unknown): AtomError {
  try {
    fn();
  } catch (err) {
    if (err instanceof AtomError) return err;
    throw err;
  }
  throw new Error("expected AtomError refusal");
}

describe("CL14 & CL16: graceful drain, AVIOOS_FRONT CIDRs, direct-peer loopback, and mount permissions", () => {
  test("CL14: graceful drain immediately flips /health/ready & /health to 503 while /health/live stays 200 and finishes in-flight HTTP", async () => {
    let enteredSlow!: () => void;
    const slowEntered = new Promise<void>(r => (enteredSlow = r));
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>(r => (releaseSlow = r));

    const atom = await start(
      readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_SHUTDOWN_SECONDS: "5" }),
      silentLog,
      {
        routes: {
          "/api/v1/test-slow": {
            GET: async () => {
              enteredSlow();
              await slowGate;
              return answer({ drained: true }, 200);
            },
          },
        },
      },
    );

    const host = `localhost:${atom.port}`;
    // Confirm ready before drain.
    const before = await fetch(`http://127.0.0.1:${atom.port}/health/ready`, { headers: { host: `10.0.0.5:${atom.port}` } });
    expect(before.status).toBe(200);

    // Start slow in-flight request.
    const slowPromise = fetch(`http://127.0.0.1:${atom.port}/api/v1/test-slow`, { headers: { host } });
    await slowEntered;

    // Begin graceful shutdown (SIGTERM / atom.stop()): /health/ready & /health flip to 503 immediately while /health/live stays 200!
    const stopPromise = atom.stop();
    const readyDuringDrain = await fetch(`http://127.0.0.1:${atom.port}/health/ready`, { headers: { host: `10.0.0.5:${atom.port}` } });
    expect(readyDuringDrain.status).toBe(503);
    expect(await readyDuringDrain.json()).toEqual({ ready: false, store: false });

    const healthDuringDrain = await fetch(`http://127.0.0.1:${atom.port}/health`, { headers: { host } });
    expect(healthDuringDrain.status).toBe(503);
    expect(await healthDuringDrain.json()).toEqual({ up: true, store: false });

    const liveDuringDrain = await fetch(`http://127.0.0.1:${atom.port}/health/live`, { headers: { host: `10.0.0.5:${atom.port}` } });
    expect(liveDuringDrain.status).toBe(200);
    expect(await liveDuringDrain.json()).toEqual({ up: true });

    // Release slow request -> completes 200, then stop() finishes cleanly!
    releaseSlow();
    const slowRes = await slowPromise;
    expect(slowRes.status).toBe(200);
    expect(await slowRes.json()).toEqual({ drained: true });
    await stopPromise;
  });

  test("CL14: hung in-flight request is bounded by AVIOOS_SHUTDOWN_SECONDS and logs method and matched route pattern on timeout", async () => {
    let enteredHung!: () => void;
    const hungEntered = new Promise<void>(r => (enteredHung = r));
    const errors: string[] = [];

    const atom = await start(
      readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_SHUTDOWN_SECONDS: "1" }),
      { info: () => {}, error: line => errors.push(line) },
      {
        routes: {
          "/api/v1/test-hung": {
            GET: async () => {
              enteredHung();
              await new Promise(() => {});
              return answer({ never: true });
            },
          },
        },
      },
    );

    const hungPromise = fetch(`http://127.0.0.1:${atom.port}/api/v1/test-hung?secret=never-log`, { headers: { host: `localhost:${atom.port}` } }).catch(() => null);
    await hungEntered;

    const t0 = Date.now();
    await atom.stop();
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(4_000);
    expect(errors.some(line => line.includes("GET /api/v1/test-hung") && !line.includes("never-log"))).toBe(true);
    await hungPromise;
  });

  test("CL16: AVIOOS_FRONT IPv4/IPv6 CIDRs, hex/dotted ::ffff: normalization, and /0 & ::ffff:0:0/96 refusal", () => {
    // Hex & dotted-quad IPv4-mapped IPv6 normalization
    expect(plainIp("::ffff:192.0.2.9")).toBe("192.0.2.9");
    expect(plainIp("::ffff:c000:0209")).toBe("192.0.2.9");
    expect(plainIp("0:0:0:0:0:ffff:0a0a:0005")).toBe("10.10.0.5");
    expect(isLoopbackIp("::ffff:7f00:0001")).toBe(true);
    expect(isLoopbackIp("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackIp("::1")).toBe(true);
    expect(isLoopbackIp("fe80::1%lo0")).toBe(false);

    // Valid CIDRs and single IPs
    expect(parseFrontCidr("10.10.0.0/24")?.canonical).toBe("10.10.0.0/24");
    expect(parseFrontCidr("2001:db8:1::/48")?.canonical).toBe("2001:db8:1::/48");
    expect(parseFrontCidr("::ffff:10.10.0.0/120")?.canonical).toBe("10.10.0.0/24");
    expect(parseFrontCidr("::ffff:0a0a:0001")?.canonical).toBe("10.10.0.1");

    // Refused: DNS names, zone IDs, /0, and any IPv6 CIDR covering all of ::ffff:0:0/96
    for (const bad of [
      "proxy.internal",
      "fe80::1%eth0",
      "0.0.0.0/0",
      "::/0",
      "::/1",
      "::/80",
      "::ffff:0:0/96",
      "::ffff:0:0/80",
      "10.0.0.0/33",
      "10.0.0.0/08",
    ]) {
      expect(parseFrontCidr(bad)).toBeNull();
      expect(refused(() => readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_FRONT: bad })).code).toBe("settings.invalid");
    }

    // Matching CIDRs across hex & dotted IPv4-mapped forms and IPv6 subnets
    const front = readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_FRONT: "10.10.0.0/24, 2001:db8:1::/48" }).front;
    expect(frontMatches(front, "10.10.0.42")).toBe(true);
    expect(frontMatches(front, "::ffff:10.10.0.42")).toBe(true);
    expect(frontMatches(front, "::ffff:0a0a:002a")).toBe(true);
    expect(frontMatches(front, "10.10.1.1")).toBe(false);
    expect(frontMatches(front, "2001:db8:1:abcd::5")).toBe(true);
    expect(frontMatches(front, "2001:db8:2::1")).toBe(false);

    // addressFrom walks X-Forwarded-For right-to-left skipping trusted front CIDRs (including hex ::ffff:)
    const mkReq = (xff: string) => new Request("http://localhost/", { headers: { "x-forwarded-for": xff } });
    expect(addressFrom(mkReq("203.0.113.7, ::ffff:0a0a:0005"), "::ffff:0a0a:0009", front)).toBe("203.0.113.7");
    expect(addressFrom(mkReq("203.0.113.7"), "10.10.1.9", front)).toBeNull();

    // CL16 direct-peer loopback anti-spoofing (A39/OW3): a request without a loopback direct peer is refused
    // even if `Host: localhost:4280` and `X-Forwarded-For: 127.0.0.1` are sent.
    const spoofed = new Request("http://localhost:4280/api/v1/welcome/tok", {
      headers: { host: "localhost:4280", "x-forwarded-for": "127.0.0.1" },
    });
    expect(refused(() => requireLoopbackHost(spoofed)).code).toBe("setup.refused");
  });

  test("CL16: A39 and OW3 refuse forwarded remote clients through an AVIOOS_FRONT CIDR even with Host: localhost:<port>", async () => {
    const db = join(folder, "a39-cidr.db");
    const fixtures = join(import.meta.dir, "fixtures");
    const atom = await start(
      readSettings({
        AVIOOS_STORE: db,
        AVIOOS_PORT: "0",
        AVIOOS_FRONT: "127.0.0.0/8",
        AVIOOS_CERT: join(fixtures, "localhost.cert.pem"),
        AVIOOS_CERT_KEY: join(fixtures, "localhost.key.pem"),
      }),
      silentLog,
      { terminal: false },
    );
    try {
      const setupRes = await fetch(`https://127.0.0.1:${atom.port}/api/v1/setup`, {
        method: "POST",
        headers: { host: `localhost:${atom.port}`, "content-type": "application/json", "x-forwarded-for": "198.51.100.12" },
        body: JSON.stringify({ code: "123456", name: "root", password: "long-enough-password-123" }),
        tls: { rejectUnauthorized: false },
      });
      expect(setupRes.status).toBe(403);
      expect(((await setupRes.json()) as { error: string }).error).toBe("setup.refused");

      const welcomeRes = await fetch(`https://127.0.0.1:${atom.port}/api/v1/welcome/check`, {
        method: "POST",
        headers: { host: `localhost:${atom.port}`, "content-type": "application/json", "x-forwarded-for": "198.51.100.12" },
        body: JSON.stringify({ token: "nonexistent" }),
        tls: { rejectUnauthorized: false },
      });
      expect(welcomeRes.status).toBe(403);
      expect(((await welcomeRes.json()) as { error: string }).error).toBe("setup.refused");
    } finally {
      await atom.stop();
    }

    // CL16 direct-peer anti-spoofing: a NON-LOOPBACK peer inside AVIOOS_FRONT (`10.10.0.5` in `10.10.0.0/24`)
    // spoofing `X-Forwarded-For: 127.0.0.1` + `Host: localhost:<port>` resolves `addressOf(req) === "127.0.0.1"`
    // while `peerAddressOf(req) === "10.10.0.5"`. BOTH A39 (`/api/v1/setup`) and OW3 (`/api/v1/welcome/check`)
    // MUST refuse it (fails immediately if `!isLoopback(peerAddressOf(req))` is ever removed).
    const spoofDb = join(folder, "a39-spoof.db");
    let seenPeer = "";
    let seenResolved = "";
    const spoofAtom = await start(
      readSettings({
        AVIOOS_STORE: spoofDb,
        AVIOOS_PORT: "0",
        AVIOOS_FRONT: "10.10.0.0/24",
        AVIOOS_CERT: join(fixtures, "localhost.cert.pem"),
        AVIOOS_CERT_KEY: join(fixtures, "localhost.key.pem"),
      }),
      silentLog,
      {
        terminal: false,
        testPeerIp: () => "10.10.0.5",
        routes: {
          "/api/v1/test-peer-split": {
            GET: req => {
              seenPeer = peerAddressOf(req);
              seenResolved = addressOf(req);
              return Response.json({ peer: seenPeer, resolved: seenResolved });
            },
          },
        },
      },
    );
    try {
      const checkRes = await fetch(`https://127.0.0.1:${spoofAtom.port}/api/v1/test-peer-split`, {
        headers: { host: `localhost:${spoofAtom.port}`, "x-forwarded-for": "127.0.0.1" },
        tls: { rejectUnauthorized: false },
      });
      expect(checkRes.status).toBe(200);
      expect(seenPeer).toBe("10.10.0.5");
      expect(seenResolved).toBe("127.0.0.1");

      const setupSpoof = await fetch(`https://127.0.0.1:${spoofAtom.port}/api/v1/setup`, {
        method: "POST",
        headers: { host: `localhost:${spoofAtom.port}`, "content-type": "application/json", "x-forwarded-for": "127.0.0.1" },
        body: JSON.stringify({ code: "123456", name: "root", password: "long-enough-password-123" }),
        tls: { rejectUnauthorized: false },
      });
      expect(setupSpoof.status).toBe(403);
      expect(((await setupSpoof.json()) as { error: string }).error).toBe("setup.refused");

      const welcomeSpoof = await fetch(`https://127.0.0.1:${spoofAtom.port}/api/v1/welcome/check`, {
        method: "POST",
        headers: { host: `localhost:${spoofAtom.port}`, "content-type": "application/json", "x-forwarded-for": "127.0.0.1" },
        body: JSON.stringify({ token: "nonexistent" }),
        tls: { rejectUnauthorized: false },
      });
      expect(welcomeSpoof.status).toBe(403);
      expect(((await welcomeSpoof.json()) as { error: string }).error).toBe("setup.refused");
    } finally {
      await spoofAtom.stop();
    }
  });

  test("CL14, ST13: stop() handles active kernel reading past drain timeout and rejects new WS upgrades during drain", async () => {
    let releaseReading!: () => void;
    let enteredReading!: () => void;
    const readingEntered = new Promise<void>(r => {
      enteredReading = r;
    });
    const readingGate = new Promise<void>(r => {
      releaseReading = r;
    });
    const atom = await start(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_SHUTDOWN_SECONDS: "1" }), silentLog, {
      routes: {
        "/api/v1/test-tx-hang": {
          GET: async () => {
            await atom.kernel.reading(async () => {
              enteredReading();
              await readingGate;
            });
            return Response.json({ ok: true });
          },
        },
      },
    });
    const reqP = fetch(`http://127.0.0.1:${atom.port}/api/v1/test-tx-hang`, {
      headers: { host: `localhost:${atom.port}` },
    }).catch(() => null);
    await readingEntered;

    const stopP = atom.stop();
    // During drain, a new WebSocket upgrade attempt MUST be rejected with 503 store.closed (never running kernel.reading).
    await new Promise(r => setTimeout(r, 40));
    const wsDuringDrain = await fetch(`http://127.0.0.1:${atom.port}/api/v1/watch`, {
      headers: {
        host: `localhost:${atom.port}`,
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
      },
    });
    expect(wsDuringDrain.status).toBe(503);
    // Unwind the reading shortly after drain timeout expires; stop() MUST resolve cleanly without ST13 throw!
    setTimeout(() => releaseReading(), 1_150);
    await expect(stopP).resolves.toBeUndefined();
    await reqP;
  });

  test("CL16: split secret (0400/0600, symlink ok, 0444/0644 refused) vs AVIOOS_SETTINGS (0644/0444/symlink ok, 0664 refused) + inline S3 secret refusal", () => {
    const dir = join(folder, "mounts");
    mkdirSync(dir, { recursive: true, mode: 0o700 });

    // Non-secret AVIOOS_SETTINGS: 0644 + K8s ..data symlink accepted; 0664 refused.
    const realDataDir = join(dir, "..2026_06_01");
    mkdirSync(realDataDir, { mode: 0o755 });
    const cfgTarget = join(realDataDir, "settings.json");
    writeFileSync(cfgTarget, JSON.stringify({ store: ":memory:", shutdown_seconds: 15 }), { mode: 0o644 });
    chmodSync(cfgTarget, 0o644);
    const dotData = join(dir, "..data");
    symlinkSync(realDataDir, dotData);
    const cfgLink = join(dir, "settings.json");
    symlinkSync(join(dotData, "settings.json"), cfgLink);

    const loaded = readSettings({ AVIOOS_SETTINGS: cfgLink });
    expect(loaded.shutdownSeconds).toBe(15);

    const groupWritableCfg = join(dir, "gw-settings.json");
    writeFileSync(groupWritableCfg, JSON.stringify({ store: ":memory:" }), { mode: 0o664 });
    chmodSync(groupWritableCfg, 0o664);
    expect(refused(() => readSettings({ AVIOOS_SETTINGS: groupWritableCfg })).code).toBe("settings.invalid");

    // Secret key_file: 0400 via K8s symlink accepted; 0444 refused with store.key.
    const keyTarget = join(realDataDir, "atom.key");
    writeFileSync(keyTarget, `${"ab".repeat(32)}\n`, { mode: 0o400 });
    chmodSync(keyTarget, 0o400);
    const keyLink = join(dir, "atom.key");
    symlinkSync(join(dotData, "atom.key"), keyLink);
    const found = findKey(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_KEY_FILE: keyLink }));
    expect(found?.from).toBe("file");

    const openKey = join(dir, "open.key");
    writeFileSync(openKey, `${"ab".repeat(32)}\n`, { mode: 0o444 });
    chmodSync(openKey, 0o444);
    expect(refused(() => findKey(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_KEY_FILE: openKey }))).code).toBe("store.key");

    // Secret s3_credentials_file: 0400 accepted, 0444 refused; AVIOOS_CACHE required for s3://; AVIOOS_KEY_IN_ENVIRONMENT=no refuses inline S3 secret.
    const cacheDir = join(dir, "cache");
    mkdirSync(cacheDir, { mode: 0o700 });
    chmodSync(cacheDir, 0o700);
    const openS3Creds = join(dir, "open-s3.json");
    writeFileSync(openS3Creds, JSON.stringify({ access_key_id: "k", secret_access_key: "s" }), { mode: 0o444 });
    chmodSync(openS3Creds, 0o444);

    expect(
      refused(() =>
        readSettings({
          AVIOOS_STORE: ":memory:",
          AVIOOS_FILES: "s3://my-bucket",
          AVIOOS_S3_ENDPOINT: "https://s3.example",
          AVIOOS_S3_REGION: "us-east-1",
          AVIOOS_S3_CREDENTIALS_FILE: openS3Creds,
          AVIOOS_CACHE: cacheDir,
        }),
      ).code,
    ).toBe("settings.invalid");

    // Missing AVIOOS_CACHE refused when AVIOOS_FILES is s3:// or https://
    const okS3Creds = join(dir, "ok-s3.json");
    writeFileSync(okS3Creds, JSON.stringify({ access_key_id: "k", secret_access_key: "s" }), { mode: 0o400 });
    chmodSync(okS3Creds, 0o400);
    expect(
      refused(() =>
        readSettings({
          AVIOOS_STORE: ":memory:",
          AVIOOS_FILES: "s3://my-bucket",
          AVIOOS_S3_ENDPOINT: "https://s3.example",
          AVIOOS_S3_REGION: "us-east-1",
          AVIOOS_S3_CREDENTIALS_FILE: okS3Creds,
        }),
      ).code,
    ).toBe("settings.invalid");

    expect(
      refused(() =>
        readSettings({
          AVIOOS_STORE: ":memory:",
          AVIOOS_FILES: "https://objects.example/my-bucket",
          AVIOOS_FILES_AUTH: "workload-identity",
          AVIOOS_FILES_TOKEN_URL: "https://idp.internal/token",
        }),
      ).code,
    ).toBe("settings.invalid");

    // AVIOOS_SETTINGS JSON must refuse raw `s3_secret_access_key` (CL16, A47).
    const secretInSettings = join(dir, "secret-settings.json");
    writeFileSync(secretInSettings, JSON.stringify({ store: ":memory:", s3_secret_access_key: "nope" }), { mode: 0o600 });
    chmodSync(secretInSettings, 0o600);
    expect(refused(() => readSettings({ AVIOOS_SETTINGS: secretInSettings })).code).toBe("settings.invalid");

    // Inline AVIOOS_S3_SECRET_ACCESS_KEY refused when AVIOOS_KEY_IN_ENVIRONMENT=no and always stripped from env!
    const envWithS3: Record<string, string | undefined> = {
      AVIOOS_STORE: ":memory:",
      AVIOOS_KEY_IN_ENVIRONMENT: "no",
      AVIOOS_S3_ACCESS_KEY_ID: "ak",
      AVIOOS_S3_SECRET_ACCESS_KEY: "super-secret-s3-key",
    };
    const s3EnvErr = refused(() => readSettings(envWithS3));
    expect(s3EnvErr.code).toBe("settings.invalid");
    expect(s3EnvErr.message).not.toContain("super-secret-s3-key");
    expect("AVIOOS_S3_SECRET_ACCESS_KEY" in envWithS3).toBe(false);

    // Shutdown seconds bounds (1..300)
    expect(readSettings({ AVIOOS_STORE: ":memory:" }).shutdownSeconds).toBe(25);
    expect(refused(() => readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_SHUTDOWN_SECONDS: "0" })).code).toBe("settings.invalid");
    expect(refused(() => readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_SHUTDOWN_SECONDS: "301" })).code).toBe("settings.invalid");
  });

  test("CL14: stop timeout log emits route patterns or fixed words (never raw paths or frame keys) and caps at 20", async () => {
    const errors: string[] = [];
    const capLog = { info: () => {}, error: (line: string) => { errors.push(line); } };
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const secretKey = "frame-secret-key-xyz987";
    const kernel = await Kernel.open(":memory:");
    const serving = serve(
      kernel,
      readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_SHUTDOWN_SECONDS: "1" }),
      capLog,
      {
        routes: {
          "/api/v1/test-slow/:id": {
            GET: async () => {
              await gate;
              return Response.json({ ok: true });
            },
          },
        },
        frames: async (_req, p) => {
          if (p.includes("/frames/")) {
            await gate;
            return new Response("frame");
          }
          return null;
        },
      },
    );
    try {
      const reqs: Promise<unknown>[] = [];
      reqs.push(
        fetch(`http://127.0.0.1:${serving.port}/api/v1/apps/my-app/frames/${secretKey}/index.html`, {
          headers: { host: `localhost:${serving.port}` },
        }).catch(() => null),
      );
      for (let i = 0; i < 21; i++) {
        reqs.push(
          fetch(`http://127.0.0.1:${serving.port}/api/v1/test-slow/item-secret-${i}`, {
            headers: { host: `localhost:${serving.port}` },
          }).catch(() => null),
        );
      }
      await new Promise(r => setTimeout(r, 80));
      await serving.stop(1_000);
      release();
      await Promise.allSettled(reqs);
    } finally {
      await kernel.close();
    }

    const stopLine = errors.find(l => l.startsWith("stop gave up with "));
    expect(stopLine).toBeDefined();
    expect(stopLine).toContain("stop gave up with 22 request(s) in flight:");
    expect(stopLine).toContain("GET /api/v1/apps/:id/frames/:key");
    expect(stopLine).toContain("GET /api/v1/test-slow/:id");
    expect(stopLine).toContain(", and 2 more");
    expect(stopLine).not.toContain(secretKey);
    expect(stopLine).not.toContain("item-secret-");
    const listPart = stopLine!.slice(stopLine!.indexOf(": ") + 2).replace(/, and \d+ more$/, "");
    expect(listPart.split(", ")).toHaveLength(20);
  });
});
