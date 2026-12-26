// DI9, DI10, DI14 (.justai/expert/contract/the-distribution.md):
// Daily installation-wide update check (once per day across profiles, User-Agent: avioos,
// cache re-verification, off by AVIOOS_UPDATES=no or `avioos updates off`),
// GET/POST /api/v1/system/update auth/proof/deployment guards (403, 401, 409 update.remote /
// update.homebrew / update.managed, 202 with async restart), /health omitting version,
// and DI14 idle timer/process bounds.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { unregisterTestBundlesUnder } from "../../scripts/release/build-macos-bundle";
import { buildReleaseMetadata } from "../../scripts/release/build-release";
import { generateTestKeyPair, type TrustRoots } from "../cli/keys";
import { profileDir, systemdUnitName, updateCachePath } from "../cli/paths";
import { expectedAssetForTarget, isBundleTarget, RELEASE_EXPIRED_MESSAGE, RELEASE_TARGETS } from "../cli/release";
import type { CommandRunner } from "../cli/service";
import { buildTestMacBundleZip } from "../cli/testing-zip";
import { checkForUpdate, writeFeedUrl, writeUpdatesEnabled } from "../cli/updates";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";

const repoRoot = realpathSync(join(dirname(import.meta.path), "../.."));
const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "av-srv-upd-")));
afterAll(() => {
  unregisterTestBundlesUnder(tmpRoot);
  rmSync(tmpRoot, { recursive: true, force: true });
});

const silentLog = { info: () => {}, error: () => {} };

function makeFeed(label: string, version: string, rk: { privateHex: string }, fk: { privateHex: string }, feedBase: string) {
  const dir = join(tmpRoot, label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const target of RELEASE_TARGETS) {
    const raw = new TextEncoder().encode(`#!/bin/sh\necho "avioos-${version}-${target}"\n`);
    const asset = expectedAssetForTarget(target);
    if (isBundleTarget(target)) {
      writeFileSync(join(dir, asset), buildTestMacBundleZip(raw, version));
    } else {
      writeFileSync(join(dir, asset), Bun.gzipSync(raw));
    }
  }
  const built = buildReleaseMetadata({
    dir,
    version,
    channel: "stable",
    baseUrl: `${feedBase}/v${version}`,
    changes: `What changed in ${version}`,
    releasePrivateKey: rk.privateHex,
    freshnessPrivateKey: fk.privateHex,
  });
  writeFileSync(join(dir, "release.json"), built.releaseBytes);
  writeFileSync(join(dir, "release.json.sig"), built.releaseSig);
  writeFileSync(join(dir, "fresh.json"), built.freshBytes);
  writeFileSync(join(dir, "fresh.json.sig"), built.freshSig);
  return { dir, built };
}

describe("DI9 & DI10: daily update check and /api/v1/system/update", () => {
  test("DI9 daily check fetches once per installation with User-Agent: avioos, re-verifies cache, and stops when off", async () => {
    const home = join(tmpRoot, "daily-home");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const env = { HOME: home, XDG_DATA_HOME: join(home, "d"), XDG_CONFIG_HOME: join(home, "c") };

    const rk = generateTestKeyPair();
    const fk = generateTestKeyPair();
    const ok = generateTestKeyPair();
    const roots: TrustRoots = { release: rk.publicHex, freshness: fk.publicHex, offline: ok.publicHex };

    const fixturesDir = join(repoRoot, "src/server/fixtures");
    const certPath = join(fixturesDir, "localhost.cert.pem");
    const keyPath = join(fixturesDir, "localhost.key.pem");
    const caPem = readFileSync(certPath, "utf8");

    let fetchCount = 0;
    const seenHeaders: Array<Record<string, string>> = [];
    let relDir = "";
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: Bun.file(certPath), key: Bun.file(keyPath) },
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname.endsWith("/release.json")) fetchCount++;
        seenHeaders.push({ ua: req.headers.get("user-agent") ?? "" });
        const file = u.pathname.split("/").pop()!;
        return new Response(Bun.file(join(relDir, file)));
      },
    });

    try {
      const feedBase = `https://127.0.0.1:${srv.port}`;
      relDir = makeFeed("daily-2-0-0", "2.0.0", rk, fk, feedBase).dir;
      writeFeedUrl(env, "linux", feedBase);

      const now = new Date("2026-12-16T10:00:00.000Z");
      // First profile checks -> hits network once with strict `User-Agent: avioos`.
      const r1 = await checkForUpdate({
        env,
        platform: "linux",
        currentVersion: "1.0.0",
        binaryChannel: "stable",
        roots,
        ca: caPem,
        now: () => now,
      });
      expect(r1.fromCache).toBe(false);
      expect(r1.available).toEqual({ version: "2.0.0", channel: "stable", changes: "What changed in 2.0.0" });
      expect(fetchCount).toBe(1);
      expect(seenHeaders.every(h => h.ua === "avioos")).toBe(true);

      // Second profile 1 hour later -> reads shared cache without hitting network!
      const later = new Date(now.getTime() + 3600_000);
      const r2 = await checkForUpdate({
        env,
        platform: "linux",
        currentVersion: "1.0.0",
        binaryChannel: "stable",
        roots,
        ca: caPem,
        now: () => later,
      });
      expect(r2.fromCache).toBe(true);
      expect(r2.available?.version).toBe("2.0.0");
      expect(fetchCount).toBe(1);

      // Tampering with cached release.json is caught because every reader re-verifies the signature!
      const cacheFile = updateCachePath(env, "linux");
      const tampered = JSON.parse(readFileSync(cacheFile, "utf8")) as Record<string, string>;
      tampered.release_raw = tampered.release_raw!.replace("2.0.0", "9.9.9");
      writeFileSync(cacheFile, JSON.stringify(tampered), { mode: 0o600 });
      await expect(
        checkForUpdate({
          env,
          platform: "linux",
          currentVersion: "1.0.0",
          binaryChannel: "stable",
          roots,
          ca: caPem,
          now: () => later,
        }),
      ).rejects.toMatchObject({ code: "release.unsigned" });

      // Turning updates off (`AVIOOS_UPDATES=no` or `avioos updates off`) makes ZERO requests!
      const offBySetting = await checkForUpdate({
        env,
        platform: "linux",
        currentVersion: "1.0.0",
        binaryChannel: "stable",
        settingEnabled: false,
        roots,
        ca: caPem,
        now: () => new Date(now.getTime() + 48 * 3600_000),
      });
      expect(offBySetting.available).toBeNull();
      expect(fetchCount).toBe(1);

      writeUpdatesEnabled(env, "linux", false);
      const offByFile = await checkForUpdate({
        env,
        platform: "linux",
        currentVersion: "1.0.0",
        binaryChannel: "stable",
        roots,
        ca: caPem,
        now: () => new Date(now.getTime() + 48 * 3600_000),
      });
      expect(offByFile.available).toBeNull();
      expect(fetchCount).toBe(1);
    } finally {
      srv.stop(true);
    }
  });

  test("DI9 DI10 DI14 /api/v1/system/update enforces admin/token/proof/deployment guards, /health omits version, and idle Atom holds no flow processes or update timers when off", async () => {
    const home = join(tmpRoot, "srv-home");
    const binDir = join(home, "bin");
    mkdirSync(binDir, { recursive: true, mode: 0o755 });
    const execPath = join(binDir, "avioos");
    writeFileSync(execPath, "#!/bin/sh\necho v1\n", { mode: 0o755 });
    const env = { HOME: home, XDG_DATA_HOME: join(home, "d"), XDG_CONFIG_HOME: join(home, "c"), USER: "tester" };

    const rk = generateTestKeyPair();
    const fk = generateTestKeyPair();
    const ok = generateTestKeyPair();
    const roots: TrustRoots = { release: rk.publicHex, freshness: fk.publicHex, offline: ok.publicHex };
    const feedBase = "https://updates.avioos.test";
    const { dir: relDir } = makeFeed("srv-2-0-0", "2.0.0", rk, fk, feedBase);
    writeFeedUrl(env, "linux", feedBase);

    let fetchCalls = 0;
    const fetchBytes = async (url: string): Promise<Uint8Array> => {
      fetchCalls++;
      if (url.endsWith("/release.json")) return new Uint8Array(readFileSync(join(relDir, "release.json")));
      if (url.endsWith("/release.json.sig")) return new Uint8Array(readFileSync(join(relDir, "release.json.sig")));
      if (url.endsWith("/fresh.json")) return new Uint8Array(readFileSync(join(relDir, "fresh.json")));
      if (url.endsWith("/fresh.json.sig")) return new Uint8Array(readFileSync(join(relDir, "fresh.json.sig")));
      return new Uint8Array(readFileSync(join(relDir, url.split("/").pop()!)));
    };

    const logs: string[] = [];
    const capLog = { info: (m: string) => logs.push(m), error: (m: string) => logs.push(m) };

    let restarted = false;
    const settings = testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_UPDATES: "yes" });
    const atom: Started = await start(settings, capLog, {
      terminal: true,
      updates: {
        env,
        platform: "linux",
        target: "linux-x64",
        execPath,
        version: { version: "1.0.0", channel: "stable", commit: "abc1234" },
        roots,
        fetchBytes,
        isHomebrew: false,
        isManaged: false,
        scheduleMs: 3_600_000,
        onRestart: () => {
          restarted = true;
        },
      },
    });

    try {
      const base = atom.origin;
      // 1. `/health` NEVER exposes version or update status (W19, DI9).
      const healthRes = await fetch(`${base}/health`);
      expect(healthRes.status).toBe(200);
      const healthBody = (await healthRes.json()) as Record<string, unknown>;
      expect(healthBody).toEqual({ up: true, store: true });
      expect("version" in healthBody).toBe(false);
      expect("available" in healthBody).toBe(false);

      // Idle Atom holds 0 flow processes (DI14).
      expect(atom.flows.size()).toBe(0);

      // Extract setup code and create admin user.
      const setupLine = logs.find(l => l.startsWith("the setup code: "))!;
      const setupCode = setupLine.slice("the setup code: ".length).trim();
      const adminPass = "admin-password-1234";
      const setupRes = await fetch(`${base}/api/v1/setup`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify({ code: setupCode, name: "admin@test.local", password: adminPass }),
      });
      expect(setupRes.status).toBe(201);
      const adminCookie = setupRes.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
      const { guard: adminGuard, user: adminUser } = (await setupRes.json()) as { guard: string; user: { id: string } };

      // 2. Guest & `Origin: null` refused on GET, OPTIONS, and POST /api/v1/system/update (never emitting ACAO: null).
      expect((await fetch(`${base}/api/v1/system/update`)).status).toBe(403);
      for (const method of ["GET", "OPTIONS", "POST"] as const) {
        const nullRes = await fetch(`${base}/api/v1/system/update`, {
          method,
          headers: { origin: "null", cookie: adminCookie, "x-atom-guard": adminGuard },
        });
        expect(nullRes.status).toBe(403);
        expect(nullRes.headers.get("access-control-allow-origin")).toBeNull();
      }
      // Passive GET honored for active admin session.
      const passiveGet = await fetch(`${base}/api/v1/system/update`, {
        headers: { cookie: adminCookie, "x-atom-passive": "1" },
      });
      expect(passiveGet.status).toBe(200);
      const passiveBody = (await passiveGet.json()) as Record<string, unknown>;
      expect(typeof passiveBody.checked_at).toBe("string");
      expect(passiveBody).toMatchObject({
        current: "1.0.0",
        can_update: true,
        available: { version: "2.0.0", channel: "stable", changes: "What changed in 2.0.0" },
      });
      expect("updates_off" in passiveBody).toBe(false);

      // 3. Create a non-admin user -> GET /api/v1/system/update returns ONLY `{ current, can_update: false }`
      //    without triggering a feed check or revealing `available`, `notice`, `message`, or `managed` (DI9).
      const usersAtom = (await (await fetch(`${base}/api/v1/urn/users`, { headers: { cookie: adminCookie } })).json()) as { id: string };
      const bobRes = await fetch(`${base}/api/v1/atoms`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base, cookie: adminCookie, "x-atom-guard": adminGuard },
        body: JSON.stringify({ parent_id: usersAtom.id, doc: { name: "bob@test.local", type: "atom.user" } }),
      });
      expect(bobRes.status).toBe(201);
      const bobAtom = (await bobRes.json()) as { id: string };
      await fetch(`${base}/api/v1/users/${bobAtom.id}/password`, {
        method: "PUT",
        headers: { "content-type": "application/json", origin: base, cookie: adminCookie, "x-atom-guard": adminGuard },
        body: JSON.stringify({ password: "bob-password-1234", current: adminPass }),
      });
      const bobSignIn = await fetch(`${base}/api/v1/sign-in/password`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify({ name: "bob@test.local", password: "bob-password-1234" }),
      });
      const bobCookie = bobSignIn.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
      const callsBeforeBob = fetchCalls;
      const bobGet = await fetch(`${base}/api/v1/system/update`, { headers: { cookie: bobCookie } });
      expect(bobGet.status).toBe(200);
      const bobBody = (await bobGet.json()) as Record<string, unknown>;
      expect(Object.keys(bobBody).sort()).toEqual(["can_update", "current"]);
      expect(bobBody).toEqual({ current: "1.0.0", can_update: false });
      expect(fetchCalls).toBe(callsBeforeBob);

      // 4. Create an atom-bound admin token naming `system.get` -> refused 403; unbound `system.get` token -> allowed 200 with can_update: false!
      const boundTokRes = await fetch(`${base}/api/v1/me/tokens`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base, cookie: adminCookie, "x-atom-guard": adminGuard },
        body: JSON.stringify({ name: "bound", permissions: ["system.get"], atoms: [usersAtom.id], current: adminPass }),
      });
      const { token: boundTok } = (await boundTokRes.json()) as { token: string };
      expect((await fetch(`${base}/api/v1/system/update`, { headers: { authorization: `Bearer ${boundTok}` } })).status).toBe(403);

      const unboundTokRes = await fetch(`${base}/api/v1/me/tokens`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base, cookie: adminCookie, "x-atom-guard": adminGuard },
        body: JSON.stringify({ name: "unbound", permissions: ["system.get"], current: adminPass }),
      });
      const { token: unboundTok } = (await unboundTokRes.json()) as { token: string };
      const tokGet = await fetch(`${base}/api/v1/system/update`, { headers: { authorization: `Bearer ${unboundTok}` } });
      expect(tokGet.status).toBe(200);
      const tokBody = (await tokGet.json()) as Record<string, unknown>;
      expect(typeof tokBody.checked_at).toBe("string");
      expect(tokBody).toMatchObject({
        current: "1.0.0",
        can_update: false,
        available: { version: "2.0.0", channel: "stable", changes: "What changed in 2.0.0" },
      });

      // 5. POST /api/v1/system/update:
      // - Token refused (`401 session.unknown`).
      const postTok = await fetch(`${base}/api/v1/system/update`, {
        method: "POST",
        headers: { authorization: `Bearer ${unboundTok}`, "content-type": "application/json" },
        body: JSON.stringify({ current: adminPass }),
      });
      expect(postTok.status).toBe(401);
      expect(((await postTok.json()) as { error: string }).error).toBe("session.unknown");

      // - Without A27 proof refused (`401 sign_in.again`).
      const postNoProof = await fetch(`${base}/api/v1/system/update`, {
        method: "POST",
        headers: { cookie: adminCookie, origin: base, "x-atom-guard": adminGuard, "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(postNoProof.status).toBe(401);
      expect(((await postNoProof.json()) as { error: string }).error).toBe("sign_in.again");

      // - With A27 proof on local-only profile -> 202 + binary updated + async restart triggered!
      const postOk = await fetch(`${base}/api/v1/system/update`, {
        method: "POST",
        headers: { cookie: adminCookie, origin: base, "x-atom-guard": adminGuard, "content-type": "application/json" },
        body: JSON.stringify({ current: adminPass }),
      });
      expect(postOk.status).toBe(202);
      expect(await postOk.json()).toEqual({ updated: true, from: "1.0.0", to: "2.0.0" });
      expect(logs).toContain("system update: 1.0.0 -> 2.0.0");
      expect(readFileSync(execPath, "utf8")).toContain("avioos-2.0.0-linux-x64");
      await Bun.sleep(100);
      expect(restarted).toBe(true);
      void adminUser;
    } finally {
      await atom.stop();
    }

    // 6. Deployment refusals on POST /api/v1/system/update: remote (`409 update.remote`), Homebrew (`409 update.homebrew`), container (`409 update.managed`), unbundled macOS binary (`409 update.reinstall`, checked pre-proof!).
    for (const scenario of [
      {
        name: "remote",
        envVars: { AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_HOSTS: "remote.example.com", AVIOOS_UPDATES: "no" },
        opts: { platform: "linux" as const, isHomebrew: false, isManaged: false },
        expected: "update.remote",
      },
      {
        name: "homebrew",
        envVars: { AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_UPDATES: "no" },
        opts: { platform: "linux" as const, isHomebrew: true, isManaged: false },
        expected: "update.homebrew",
      },
      {
        name: "managed",
        envVars: { AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_UPDATES: "no" },
        opts: { platform: "linux" as const, isHomebrew: false, isManaged: true },
        expected: "update.managed",
      },
      {
        name: "reinstall",
        envVars: { AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_UPDATES: "no" },
        opts: { platform: "darwin" as const, isHomebrew: false, isManaged: false },
        expected: "update.reinstall",
      },
    ]) {
      const sLogs: string[] = [];
      const a = await start(testSettings(scenario.envVars), { info: m => sLogs.push(m), error: m => sLogs.push(m) }, {
        terminal: true,
        updates: { env, execPath, ...scenario.opts },
      });
      try {
        // AVIOOS_UPDATES=no holds ZERO update timer (DI9, DI14).
        expect(a.updates.hasTimer()).toBe(false);
        const code = sLogs.find(l => l.startsWith("the setup code: "))!.slice("the setup code: ".length).trim();
        const su = await fetch(`${a.origin}/api/v1/setup`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: a.origin },
          body: JSON.stringify({ code, name: "admin@test.local", password: "admin-password-1234" }),
        });
        const cookie = su.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
        const { guard } = (await su.json()) as { guard: string };
        const getScenario = await fetch(`${a.origin}/api/v1/system/update`, { headers: { cookie } });
        expect(getScenario.status).toBe(200);
        const scenarioBody = (await getScenario.json()) as { can_update: boolean; checked_at: string | null; updates_off?: boolean; managed?: string };
        expect(scenarioBody.can_update).toBe(false);
        expect(scenarioBody.checked_at).toBeNull();
        expect(scenarioBody.updates_off).toBe(true);
        if (scenario.name === "homebrew") {
          expect(scenarioBody.managed).toBe("homebrew");
        }
        const res = await fetch(`${a.origin}/api/v1/system/update`, {
          method: "POST",
          headers: { cookie, origin: a.origin, "x-atom-guard": guard, "content-type": "application/json" },
          body: JSON.stringify({ current: "admin-password-1234" }),
        });
        expect(res.status).toBe(409);
        expect(((await res.json()) as { error: string }).error).toBe(scenario.expected);
      } finally {
        await a.stop();
      }
    }
  });

  test("DI7 (#122): GET /api/v1/system/update surfaces release.expired when feed serves an older signed release without fresh.json", async () => {
    const home = join(tmpRoot, "srv-older-home");
    const binDir = join(home, "bin");
    mkdirSync(binDir, { recursive: true, mode: 0o755 });
    const execPath = join(binDir, "avioos");
    writeFileSync(execPath, "#!/bin/sh\necho v2\n", { mode: 0o755 });
    const env = { HOME: home, XDG_DATA_HOME: join(home, "d"), XDG_CONFIG_HOME: join(home, "c"), USER: "tester" };

    const rk = generateTestKeyPair();
    const fk = generateTestKeyPair();
    const ok = generateTestKeyPair();
    const roots: TrustRoots = { release: rk.publicHex, freshness: fk.publicHex, offline: ok.publicHex };
    const feedBase = "https://updates.avioos.test";
    const { dir: relDir } = makeFeed("srv-older-1-0-0", "1.0.0", rk, fk, feedBase);
    writeFeedUrl(env, "linux", feedBase);

    let fetchCalls = 0;
    const fetchBytes = async (url: string): Promise<Uint8Array> => {
      fetchCalls++;
      if (url.endsWith("/release.json")) return new Uint8Array(readFileSync(join(relDir, "release.json")));
      if (url.endsWith("/release.json.sig")) return new Uint8Array(readFileSync(join(relDir, "release.json.sig")));
      throw new Error(`404 ${url}`);
    };

    const logs: string[] = [];
    const atom = await start(
      testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_UPDATES: "yes" }),
      { info: m => logs.push(m), error: m => logs.push(m) },
      {
        terminal: true,
        updates: {
          env,
          platform: "linux",
          target: "linux-x64",
          execPath,
          version: { version: "2.0.0", channel: "stable", commit: "def5678" },
          roots,
          fetchBytes,
          isHomebrew: false,
          isManaged: false,
          scheduleMs: 3_600_000,
        },
      },
    );
    try {
      const code = logs.find(l => l.startsWith("the setup code: "))!.slice("the setup code: ".length).trim();
      const su = await fetch(`${atom.origin}/api/v1/setup`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: atom.origin },
        body: JSON.stringify({ code, name: "admin@test.local", password: "admin-password-1234" }),
      });
      const cookie = su.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
      const res = await fetch(`${atom.origin}/api/v1/system/update`, { headers: { cookie } });
      expect(res.status).toBe(200);
      const resBody = (await res.json()) as Record<string, unknown>;
      expect(typeof resBody.checked_at).toBe("string");
      expect(resBody).toMatchObject({
        current: "2.0.0",
        can_update: true,
        available: null,
        notice: "release.expired",
        message: RELEASE_EXPIRED_MESSAGE,
      });
    } finally {
      await atom.stop();
    }
  });

  test("A56, DI6, DI9, DI10: GET returns system.too_old notice and POST returns 409 system.unsupported without restart when min_os is unmet", async () => {
    const home = join(tmpRoot, "min-os-srv-home");
    const appBin = join(home, "Applications", "avioos.app", "Contents", "MacOS", "avioos");
    mkdirSync(join(home, "Applications", "avioos.app", "Contents", "MacOS"), { recursive: true, mode: 0o755 });
    writeFileSync(appBin, "v1-binary", { mode: 0o755 });

    const rk = generateTestKeyPair();
    const fk = generateTestKeyPair();
    const ok = generateTestKeyPair();
    const roots: TrustRoots = { release: rk.publicHex, freshness: fk.publicHex, offline: ok.publicHex };
    const feedBase = "https://releases.avioos.test";
    const { dir: relDir } = makeFeed("min-os-srv-rel", "2.0.0", rk, fk, feedBase);

    const fetched: string[] = [];
    const fetchBytes = async (url: string): Promise<Uint8Array> => {
      fetched.push(url);
      if (url.endsWith("/stable/release.json")) return new Uint8Array(readFileSync(join(relDir, "release.json")));
      if (url.endsWith("/stable/release.json.sig")) return new Uint8Array(readFileSync(join(relDir, "release.json.sig")));
      if (url.endsWith("/stable/fresh.json")) return new Uint8Array(readFileSync(join(relDir, "fresh.json")));
      if (url.endsWith("/stable/fresh.json.sig")) return new Uint8Array(readFileSync(join(relDir, "fresh.json.sig")));
      throw new Error(`unexpected archive fetch: ${url}`);
    };

    const env = { HOME: home, USER: "alice" };
    let restarted = false;
    const logs: string[] = [];
    const atom = await start(
      testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_UPDATES: "yes" }),
      { info: m => logs.push(m), error: m => logs.push(m) },
      {
        terminal: true,
        updates: {
          env,
          platform: "darwin",
          arch: "arm64",
          target: "darwin-arm64",
          osVersion: "15.4",
          execPath: appBin,
          version: { version: "1.0.0", channel: "stable", commit: "abc1234" },
          roots,
          fetchBytes,
          isHomebrew: false,
          isManaged: false,
          scheduleMs: 3_600_000,
          onRestart: () => {
            restarted = true;
          },
        },
      },
    );
    try {
      const code = logs.find(l => l.startsWith("the setup code: "))!.slice("the setup code: ".length).trim();
      const su = await fetch(`${atom.origin}/api/v1/setup`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: atom.origin },
        body: JSON.stringify({ code, name: "admin@test.local", password: "admin-password-1234" }),
      });
      const cookie = su.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
      const { guard } = (await su.json()) as { guard: string };
      const expectedMsg = "avioos 2.0.0 needs macOS 26 or later. This Mac has macOS 15.4, so avioos stays at 1.0.0.";

      const getRes = await fetch(`${atom.origin}/api/v1/system/update`, { headers: { cookie } });
      expect(getRes.status).toBe(200);
      const getBody = (await getRes.json()) as Record<string, unknown>;
      expect(typeof getBody.checked_at).toBe("string");
      expect(getBody).toMatchObject({
        current: "1.0.0",
        can_update: true,
        available: null,
        notice: "system.too_old",
        message: expectedMsg,
      });

      const postRes = await fetch(`${atom.origin}/api/v1/system/update`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
          origin: atom.origin,
          "x-atom-guard": guard,
        },
        body: JSON.stringify({ current: "admin-password-1234" }),
      });
      expect(postRes.status).toBe(409);
      expect(await postRes.json()).toEqual({
        error: "system.unsupported",
        message: expectedMsg,
      });
      expect(restarted).toBe(false);
      expect(fetched.some(u => u.endsWith(".zip"))).toBe(false);
    } finally {
      await atom.stop();
    }
  });

  test("DI10 (#262): POST /api/v1/system/update invokes restartProfiles without onRestart, restarting sibling profiles before self", async () => {
    const home = join(tmpRoot, "restart-real-home");
    const binDir = join(home, "bin");
    const dataDir = join(home, "d");
    const configDir = join(home, "c");
    const runDir = join(home, "r");
    for (const d of [binDir, dataDir, configDir, runDir]) mkdirSync(d, { recursive: true, mode: 0o700 });
    const execPath = join(binDir, "avioos");
    writeFileSync(execPath, "#!/bin/sh\necho v1\n", { mode: 0o755 });
    const env = { HOME: home, XDG_DATA_HOME: dataDir, XDG_CONFIG_HOME: configDir, XDG_RUNTIME_DIR: runDir, USER: "tester" };

    // Create two local profiles: `default` (this running Atom) and `work` (a running sibling profile).
    const selfDir = profileDir("default", env, "linux");
    const siblingDir = profileDir("work", env, "linux");
    mkdirSync(selfDir, { recursive: true, mode: 0o700 });
    mkdirSync(siblingDir, { recursive: true, mode: 0o700 });
    const selfStore = join(selfDir, "atom.db");
    const siblingStore = join(siblingDir, "atom.db");
    writeFileSync(
      join(selfDir, "settings.json"),
      JSON.stringify({ port: 4280, store: selfStore, socket: join(runDir, "default.sock") }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(siblingDir, "settings.json"),
      JSON.stringify({ port: 4281, store: siblingStore, socket: join(runDir, "work.sock") }),
      { mode: 0o600 },
    );

    const rk = generateTestKeyPair();
    const fk = generateTestKeyPair();
    const ok = generateTestKeyPair();
    const roots: TrustRoots = { release: rk.publicHex, freshness: fk.publicHex, offline: ok.publicHex };
    const feedBase = "https://updates.avioos.test";
    const { dir: relDir } = makeFeed("srv-restart-2-0-0", "2.0.0", rk, fk, feedBase);
    writeFeedUrl(env, "linux", feedBase);

    let fetchCalls = 0;
    const fetchBytes = async (url: string): Promise<Uint8Array> => {
      fetchCalls++;
      if (url.endsWith("/release.json")) return new Uint8Array(readFileSync(join(relDir, "release.json")));
      if (url.endsWith("/release.json.sig")) return new Uint8Array(readFileSync(join(relDir, "release.json.sig")));
      if (url.endsWith("/fresh.json")) return new Uint8Array(readFileSync(join(relDir, "fresh.json")));
      if (url.endsWith("/fresh.json.sig")) return new Uint8Array(readFileSync(join(relDir, "fresh.json.sig")));
      return new Uint8Array(readFileSync(join(relDir, url.split("/").pop()!)));
    };

    const restartedUnits: string[] = [];
    const runner: CommandRunner = (cmd, args) => {
      if (cmd === "systemctl" && args[1] === "show") {
        return { exitCode: 0, stdout: "ActiveState=active\nMainPID=4242\n", stderr: "" };
      }
      if (cmd === "systemctl" && args[1] === "restart") {
        restartedUnits.push(args[args.length - 1]!);
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const logs: string[] = [];
    const atom = await start(
      testSettings({ AVIOOS_STORE: selfStore, AVIOOS_KEY_FILE: join(home, "atom.key"), AVIOOS_PORT: "0", AVIOOS_UPDATES: "yes" }),
      { info: m => logs.push(m), error: m => logs.push(m) },
      {
        terminal: true,
        updates: {
          env,
          platform: "linux",
          target: "linux-x64",
          execPath,
          version: { version: "1.0.0", channel: "stable", commit: "abc1234" },
          roots,
          fetchBytes,
          runner,
          isHomebrew: false,
          isManaged: false,
          scheduleMs: 3_600_000,
        },
      },
    );
    try {
      const code = logs.find(l => l.startsWith("the setup code: "))!.slice("the setup code: ".length).trim();
      const su = await fetch(`${atom.origin}/api/v1/setup`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: atom.origin },
        body: JSON.stringify({ code, name: "admin@test.local", password: "admin-password-1234" }),
      });
      const cookie = su.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
      const { guard } = (await su.json()) as { guard: string };

      const res = await fetch(`${atom.origin}/api/v1/system/update`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie, origin: atom.origin, "x-atom-guard": guard },
        body: JSON.stringify({ current: "admin-password-1234" }),
      });
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ updated: true, from: "1.0.0", to: "2.0.0" });

      const deadline = Date.now() + 2000;
      while (restartedUnits.length < 2 && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 20));
      }
      // Sibling profile (`work`) restarts first, asking Atom's own profile (`default`) last.
      expect(restartedUnits).toEqual([systemdUnitName("work"), systemdUnitName("default")]);
    } finally {
      await atom.stop();
    }
  });

  test("DI9 (#297): GET /api/v1/system/update distinguishes checked, off, and offline (failed) states for admins", async () => {
    const home = join(tmpRoot, "srv-offline-home");
    const binDir = join(home, "bin");
    mkdirSync(binDir, { recursive: true, mode: 0o755 });
    const execPath = join(binDir, "avioos");
    writeFileSync(execPath, "#!/bin/sh\necho v1\n", { mode: 0o755 });
    const env = { HOME: home, XDG_DATA_HOME: join(home, "d"), XDG_CONFIG_HOME: join(home, "c"), USER: "tester" };

    const rk = generateTestKeyPair();
    const fk = generateTestKeyPair();
    const ok = generateTestKeyPair();
    const roots: TrustRoots = { release: rk.publicHex, freshness: fk.publicHex, offline: ok.publicHex };
    writeFeedUrl(env, "linux", "https://updates.avioos.test");

    const logs: string[] = [];
    const atom = await start(
      testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_UPDATES: "yes" }),
      { info: m => logs.push(m), error: m => logs.push(m) },
      {
        terminal: true,
        updates: {
          env,
          platform: "linux",
          target: "linux-x64",
          execPath,
          version: { version: "1.0.0", channel: "stable", commit: "abc1234" },
          roots,
          fetchBytes: async () => {
            throw new Error("network unreachable");
          },
          isHomebrew: false,
          isManaged: false,
          scheduleMs: 3_600_000,
        },
      },
    );
    try {
      const code = logs.find(l => l.startsWith("the setup code: "))!.slice("the setup code: ".length).trim();
      const su = await fetch(`${atom.origin}/api/v1/setup`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: atom.origin },
        body: JSON.stringify({ code, name: "admin@test.local", password: "admin-password-1234" }),
      });
      const cookie = su.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
      const res = await fetch(`${atom.origin}/api/v1/system/update`, { headers: { cookie } });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toEqual({
        current: "1.0.0",
        can_update: true,
        available: null,
        checked_at: null,
      });
      expect("updates_off" in body).toBe(false);
    } finally {
      await atom.stop();
    }
  });
});
