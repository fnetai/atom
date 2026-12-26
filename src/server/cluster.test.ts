// CL5, CL9, CL10, CL14, CL16: Multi-replica PostgreSQL cluster tests.
// Covers: starting-mode probes, 3-process concurrent startup upgrades + shared cluster setup code,
// `store.too_new` readiness flip, cross-replica sealed `ephemeral` (Passkey, 2FA, OIDC, A27 proof,
// OW9 recovery, OW13 concurrent allow/wrongCodes/poll races, tamper rejection, A45 wipe, MCP
// cross-replica sessions/subscriptions), and `CL10` `process_state` cluster Activity & AC6 nudges.
// Strictly gated on `AVIOOS_TEST_POSTGRES` (reports as skipped in CI, never as passed).

import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePostgresUrl } from "../kernel/pg-url";
import { FORMAT } from "../kernel/store";
import { sanitizeProcessSnapshot } from "./activity/process-state";
import { keyOfStore } from "./key";
import { digestOf } from "./secrets";
import type { Log } from "./serve";
import { readSettings } from "./settings";
import { testSettings } from "./testing/settings";
import { newChallenge, takeChallenge } from "./signin/passkey";
import { newProof } from "./signin/proof";
import { start, type Started } from "./start";
import { codeAt, stepOf } from "./steps";
import { hashOf, keepPassword } from "./store/passwords";
import { makeToken } from "./store/tokens";

const PG_URL = process.env.AVIOOS_TEST_POSTGRES?.trim() ?? "";

const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "atom-cluster-test-")));
afterAll(() => rmSync(tempDir, { recursive: true, force: true }));

function dbUrlFor(baseUrl: string, dbName: string): string {
  const u = new URL(baseUrl);
  u.pathname = `/${dbName}`;
  return u.toString();
}

async function createTempDatabase(baseUrl: string): Promise<{ dbName: string; url: string; drop: () => Promise<void> }> {
  const dbName = `atom_c_${randomBytes(6).toString("hex")}`;
  const admin = new SQL(parsePostgresUrl(baseUrl));
  try {
    await admin.unsafe(`CREATE DATABASE "${dbName}" ENCODING 'UTF8'`);
  } finally {
    await admin.close();
  }
  return {
    dbName,
    url: dbUrlFor(baseUrl, dbName),
    async drop() {
      const cleanup = new SQL(parsePostgresUrl(baseUrl));
      try {
        await cleanup.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}' AND pid <> pg_backend_pid()`);
        await cleanup.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`);
      } finally {
        await cleanup.close();
      }
    },
  };
}

async function withFreshDb<T>(fn: (url: string, dbName: string) => Promise<T>): Promise<T> {
  const db = await createTempDatabase(PG_URL);
  try {
    return await fn(db.url, db.dbName);
  } finally {
    await db.drop();
  }
}

function makeKeyFile(dir: string, hex = randomBytes(32).toString("hex")): string {
  const p = join(dir, `key-${randomBytes(4).toString("hex")}.key`);
  writeFileSync(p, `${hex}\n`, { mode: 0o600 });
  chmodSync(p, 0o600);
  return p;
}

function makeStoreFile(dir: string, pgUrl: string): string {
  const p = join(dir, `store-${randomBytes(4).toString("hex")}.url`);
  writeFileSync(p, `${pgUrl}\n`, { mode: 0o600 });
  chmodSync(p, 0o600);
  return p;
}

function makeLog(): { log: Log; info: string[]; error: string[] } {
  const info: string[] = [];
  const error: string[] = [];
  return {
    info,
    error,
    log: {
      info: line => info.push(line),
      error: line => error.push(line),
    },
  };
}

async function startReplica(
  pgUrl: string,
  keyFile: string,
  extraEnv: Record<string, string> = {},
  options: Parameters<typeof start>[2] = {},
): Promise<{ atom: Started; logs: { info: string[]; error: string[] } }> {
  const logs = makeLog();
  const storeFile = makeStoreFile(tempDir, pgUrl);
  const settings = testSettings({
    AVIOOS_STORE_FILE: storeFile,
    AVIOOS_KEY_FILE: keyFile,
    AVIOOS_PORT: "0",
    AVIOOS_UPDATES: "no",
    ...extraEnv,
  });
  const atom = await start(settings, logs.log, { terminal: false, ...options });
  return { atom, logs };
}

function parseSetCookies(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of res.headers.getSetCookie()) {
    const first = raw.split(";")[0] ?? "";
    const eq = first.indexOf("=");
    if (eq > 0) out[first.slice(0, eq)] = first.slice(eq + 1);
  }
  return out;
}

async function reqJson(
  atom: Started,
  method: string,
  path: string,
  opts: { body?: unknown; headers?: Record<string, string>; host?: string } = {},
): Promise<{ status: number; body: Record<string, unknown>; headers: Headers; res: Response }> {
  const headers: Record<string, string> = {
    host: opts.host ?? `localhost:${atom.port}`,
    ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
    ...opts.headers,
  };
  const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = text === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body, headers: res.headers, res };
}

describe.skipIf(!PG_URL)("CL5, CL9, CL10, CL14: multi-replica PostgreSQL cluster", () => {
  test("CL5, CL14: starting mode serves /health/live 200 and /health/ready 503; Host-exempt probes; store.too_new flips /health/ready to 503", async () => {
    await withFreshDb(async url => {
      const keyFile = makeKeyFile(tempDir);
      let startingLiveStatus = 0;
      let startingReadyStatus = 0;
      let startingHealthStatus = 0;
      let startingApiStatus = 0;
      let startingLiveAcao: string | null = "unset";

      const { atom } = await startReplica(url, keyFile, {}, {
        onStarting: async serving => {
          const live = await fetch(`http://127.0.0.1:${serving.port}/health/live`, {
            headers: { host: "10.0.0.5:4280", origin: "https://evil.test" },
          });
          startingLiveStatus = live.status;
          startingLiveAcao = live.headers.get("access-control-allow-origin");
          const ready = await fetch(`http://127.0.0.1:${serving.port}/health/ready`, {
            headers: { host: "10.0.0.5:4280" },
          });
          startingReadyStatus = ready.status;
          const health = await fetch(`http://127.0.0.1:${serving.port}/health`, {
            headers: { host: `localhost:${serving.port}` },
          });
          startingHealthStatus = health.status;
          const api = await fetch(`http://127.0.0.1:${serving.port}/api/v1/roots`, {
            headers: { host: `localhost:${serving.port}` },
          });
          startingApiStatus = api.status;
        },
      });

      try {
        expect(startingLiveStatus).toBe(200);
        expect(startingLiveAcao).toBeNull();
        expect(startingReadyStatus).toBe(503);
        expect(startingHealthStatus).toBe(503);
        expect(startingApiStatus).toBe(503);

        // Once active: Host-exempt `/health/live` & `/health/ready` answer 200 with zero CORS,
        // while `/api/v1/atoms` with pod-IP Host still returns 421 request.misdirected.
        const live = await reqJson(atom, "GET", "/health/live", { host: "10.0.0.5:4280", headers: { origin: "https://other.test" } });
        expect(live.status).toBe(200);
        expect(live.body).toEqual({ up: true });
        expect(live.headers.get("access-control-allow-origin")).toBeNull();

        const ready = await reqJson(atom, "GET", "/health/ready", { host: "10.0.0.5:4280" });
        expect(ready.status).toBe(200);
        expect(ready.body).toEqual({ ready: true, store: true });
        expect(ready.headers.get("access-control-allow-origin")).toBeNull();

        const misdirected = await reqJson(atom, "GET", "/api/v1/roots", { host: "10.0.0.5:4280" });
        expect(misdirected.status).toBe(421);
        expect(misdirected.body.error).toBe("request.misdirected");

        // Rolling deploy: bump store format to FORMAT + 1 -> API fails `503 store.too_new`
        // and `/health/ready` IMMEDIATELY flips to `503 { ready: false, store: false }` (even within cache window!).
        const raw = new SQL(parsePostgresUrl(url));
        try {
          await raw`UPDATE store SET value = ${String(FORMAT + 1)} WHERE name = 'format'`;
        } finally {
          await raw.close();
        }
        const failApi = await reqJson(atom, "GET", "/api/v1/roots");
        expect(failApi.status).toBe(503);
        expect(failApi.body.error).toBe("store.too_new");

        const readyAfter = await reqJson(atom, "GET", "/health/ready", { host: "10.0.0.5:4280" });
        expect(readyAfter.status).toBe(503);
        expect(readyAfter.body).toEqual({ ready: false, store: false });

        // `/health/live` STILL stays 200 (never triggers container kill loops on DB issues).
        const liveAfter = await reqJson(atom, "GET", "/health/live", { host: "10.0.0.5:4280" });
        expect(liveAfter.status).toBe(200);
      } finally {
        await atom.stop();
      }
    });
  });

  test("CL5, CL9: 3 concurrent booting processes run a single upgrade/seed, share one cluster setup code in 0600 AVIOOS_CACHE, and never log the code to non-TTY", async () => {
    await withFreshDb(async url => {
      const workDir = mkdtempSync(join(tempDir, "boot3-"));
      const keyFile = makeKeyFile(workDir);
      const storeFile = makeStoreFile(workDir, url);
      const workerPath = join(workDir, "boot-replica.ts");
      const startMod = join(import.meta.dir, "start.ts");
      const settingsMod = join(import.meta.dir, "settings.ts");

      writeFileSync(
        workerPath,
        `import { readSettings } from ${JSON.stringify(settingsMod)};
import { start } from ${JSON.stringify(startMod)};
const info: string[] = [];
const error: string[] = [];
const settings = testSettings({
  AVIOOS_STORE_FILE: process.env.TEST_STORE_FILE!,
  AVIOOS_KEY_FILE: process.env.TEST_KEY_FILE!,
  AVIOOS_CACHE: process.env.TEST_CACHE_DIR!,
  AVIOOS_REPLICA_ID: process.env.TEST_REPLICA_ID!,
  AVIOOS_PORT: "0",
  AVIOOS_UPDATES: "no",
});
const atom = await start(settings, { info: l => info.push(l), error: l => error.push(l) }, { terminal: false });
const code = atom.gate.setup?.code ?? null;
const seedRev = await atom.kernel.seedRevision();
await atom.stop();
console.log(JSON.stringify({ replica: process.env.TEST_REPLICA_ID, code, seedRev, info, error }));
`,
      );

      const caches = [0, 1, 2].map(i => {
        const d = join(workDir, `cache-${i}`);
        mkdirSync(d, { mode: 0o700 });
        return d;
      });

      const procs = caches.map((cacheDir, idx) =>
        Bun.spawn(["bun", workerPath], {
          stdout: "pipe",
          stderr: "pipe",
          env: {
            ...process.env,
            TEST_STORE_FILE: storeFile,
            TEST_KEY_FILE: keyFile,
            TEST_CACHE_DIR: cacheDir,
            TEST_REPLICA_ID: `boot-${idx}`,
          },
        }),
      );

      const results = await Promise.all(
        procs.map(async proc => {
          const [stdout, stderr, code] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited,
          ]);
          return { code, stdout: stdout.trim(), stderr: stderr.trim() };
        }),
      );

      for (const r of results) {
        if (r.code !== 0) throw new Error(`replica boot failed: ${r.stderr}`);
      }
      const parsed = results.map(r => JSON.parse(r.stdout) as { replica: string; code: string | null; seedRev: number; info: string[]; error: string[] });

      // All 3 replicas started cleanly and saw the EXACT SAME cluster setup code!
      expect(parsed[0]!.code).not.toBeNull();
      expect(parsed[1]!.code).toBe(parsed[0]!.code);
      expect(parsed[2]!.code).toBe(parsed[0]!.code);
      const sharedCode = parsed[0]!.code!;

      // Non-TTY logs NEVER echo the setup code, and each cache dir wrote `0600` `setup.code`.
      for (let i = 0; i < 3; i++) {
        expect(parsed[i]!.info.join("\n")).not.toContain(sharedCode);
        expect(parsed[i]!.error).toEqual([]);
        const setupFile = join(caches[i]!, "setup.code");
        expect(readFileSync(setupFile, "utf8").trim()).toBe(sharedCode);
        expect(statSync(setupFile).mode & 0o777).toBe(0o600);
      }

      // Start two live replicas: redeem the shared cluster setup code on Replica B -> 201; replay on Replica A -> 403 setup.refused!
      const { atom: repA } = await startReplica(url, keyFile, { AVIOOS_REPLICA_ID: "rep-a" });
      const { atom: repB } = await startReplica(url, keyFile, { AVIOOS_REPLICA_ID: "rep-b" });
      try {
        const ok = await reqJson(repB, "POST", "/api/v1/setup", {
          headers: { origin: repB.origin },
          body: { code: sharedCode, name: "admin", password: "correct-horse-battery-staple" },
        });
        expect(ok.status).toBe(201);

        const replay = await reqJson(repA, "POST", "/api/v1/setup", {
          headers: { origin: repA.origin },
          body: { code: sharedCode, name: "admin2", password: "correct-horse-battery-staple" },
        });
        expect(replay.status).toBe(403);
        expect(replay.body.error).toBe("setup.refused");
      } finally {
        await repB.stop();
        await repA.stop();
      }
    });
  }, 30_000);

  test("CL9: cross-replica Passkey, 2FA, OIDC, A27 proof, OW9 recovery, OW13 concurrent races, tamper rejection, A45 wipe, and MCP sessions", async () => {
    await withFreshDb(async url => {
      const keyFile = makeKeyFile(tempDir);
      // Use a single shared origin header check via `AVIOOS_ORIGINS` isn't needed for loopback;
      // each replica has its own port/origin, and requests to Replica A/B send their respective Origin + Host.
      const { atom: repA } = await startReplica(url, keyFile, { AVIOOS_REPLICA_ID: "rep-a" });
      const { atom: repB } = await startReplica(url, keyFile, { AVIOOS_REPLICA_ID: "rep-b" });

      try {
        // Set up admin on Replica A.
        const setupCode = repA.gate.setup!.code;
        const setupRes = await reqJson(repA, "POST", "/api/v1/setup", {
          headers: { origin: repA.origin },
          body: { code: setupCode, name: "owner", password: "correct-horse-battery-staple" },
        });
        expect(setupRes.status).toBe(201);
        const adminId = (setupRes.body.user as { id: string }).id;
        const guard = String(setupRes.body.guard);
        const setupCookies = parseSetCookies(setupRes.res);
        const sessionToken = setupCookies[repA.gate.cookie]!;
        const sessionDigest = digestOf(sessionToken);

        const sessionHeadersA = {
          origin: repA.origin,
          cookie: `${repA.gate.cookie}=${sessionToken}`,
          "x-atom-guard": guard,
        };
        const sessionHeadersB = {
          origin: repB.origin,
          cookie: `${repB.gate.cookie}=${sessionToken}`,
          "x-atom-guard": guard,
        };

        // 1. A18 Passkey challenge minted on Replica A, consumed atomically on Replica B (single-use).
        const ch = await newChallenge(repA.gate, { purpose: "sign-in", until: 0, browser: "b-digest", address: "127.0.0.1" });
        const clientData = new TextEncoder().encode(JSON.stringify({ challenge: ch }));
        const taken = await takeChallenge(repB.gate, clientData);
        expect(taken.purpose).toBe("sign-in");
        expect(taken.browser).toBe("b-digest");
        // Replay on Replica A fails!
        await expect(takeChallenge(repA.gate, clientData)).rejects.toThrow();

        // 2. A27 Proof ticket minted on Replica A, spent on Replica B (single-use).
        const givenProof = await newProof(repA.gate, adminId, sessionDigest);
        const addAppRes = await reqJson(repB, "POST", "/api/v1/me/ways/app", {
          headers: sessionHeadersB,
          body: { proof: givenProof.proof },
        });
        expect(addAppRes.status).toBe(201);
        const totpSecretBase32 = String(addAppRes.body.secret);
        // Replaying the same proof ticket on Replica A fails with 401 sign_in.again!
        const replayProof = await reqJson(repA, "POST", "/api/v1/me/ways/app", {
          headers: sessionHeadersA,
          body: { proof: givenProof.proof },
        });
        expect(replayProof.status).toBe(401);
        expect(replayProof.body.error).toBe("sign_in.again");

        // Confirm TOTP app on Replica A so 2FA is active.
        const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
        const decodeBase32 = (s: string): Uint8Array => {
          let bits = 0;
          let value = 0;
          const out: number[] = [];
          for (const c of s.replace(/=+$/, "").toUpperCase()) {
            value = (value << 5) | alphabet.indexOf(c);
            bits += 5;
            if (bits >= 8) {
              bits -= 8;
              out.push((value >>> bits) & 0xff);
            }
          }
          return new Uint8Array(out);
        };
        const totpSecret = decodeBase32(totpSecretBase32);
        const confirmCode = codeAt(totpSecret, stepOf(Date.now()));
        const confirmRes = await reqJson(repA, "POST", "/api/v1/me/ways/app/confirm", {
          headers: sessionHeadersA,
          body: { code: confirmCode },
        });
        expect(confirmRes.status).toBe(200);
        const recoveryCodes = confirmRes.body.recovery as string[];
        expect(recoveryCodes.length).toBe(10);

        // 3. A21 2FA step handle: sign-in password on Replica A -> complete step on Replica B using a recovery code!
        const pwRes = await reqJson(repA, "POST", "/api/v1/sign-in/password", {
          headers: { origin: repA.origin },
          body: { name: "owner", password: "correct-horse-battery-staple" },
        });
        expect(pwRes.status).toBe(401);
        expect(pwRes.body.error).toBe("sign_in.step_required");
        const stepHandle = String(pwRes.body.handle);
        const stepCookies = parseSetCookies(pwRes.res);
        const stepCookieVal = stepCookies[repA.gate.cookie.replace("session", "step")]!;

        const stepRes = await reqJson(repB, "POST", "/api/v1/sign-in/step", {
          headers: {
            origin: repB.origin,
            cookie: `${repB.gate.cookie.replace("session", "step")}=${stepCookieVal}`,
          },
          body: { handle: stepHandle, code: recoveryCodes[0]! },
        });
        expect(stepRes.status).toBe(200);
        // Replay of the same step handle on Replica A fails!
        const stepReplay = await reqJson(repA, "POST", "/api/v1/sign-in/step", {
          headers: {
            origin: repA.origin,
            cookie: `${repA.gate.cookie.replace("session", "step")}=${stepCookieVal}`,
          },
          body: { handle: stepHandle, code: recoveryCodes[1]! },
        });
        expect(stepReplay.status).toBe(401);

        // 4. A23 OIDC flow stored via Replica A's ephemeral, consumed atomically once on Replica B.
        const flowDigest = digestOf("oidc-state-test");
        await repA.gate.ephemeral!.put("oidc_flow", flowDigest, { provider: "p1", nonce: "n1" }, Date.now() + 60_000, 10_000);
        const gotFlow = await repB.gate.ephemeral!.consume<{ provider: string; nonce: string }>("oidc_flow", flowDigest);
        expect(gotFlow?.data).toEqual({ provider: "p1", nonce: "n1" });
        expect(await repA.gate.ephemeral!.consume("oidc_flow", flowDigest)).toBeNull();

        // 5. CL9 tamper resistance: extending `expires_at` directly in PostgreSQL fails AAD/inner check!
        const tamperDigest = digestOf("tamper-key");
        await repA.gate.ephemeral!.put("proof", tamperDigest, { user: adminId, session: sessionDigest, until: Date.now() + 60_000 }, Date.now() + 60_000, 10_000);
        const raw = new SQL(parsePostgresUrl(url));
        try {
          await raw`UPDATE ephemeral SET expires_at = expires_at + 3600000 WHERE kind = 'proof' AND key_digest = ${tamperDigest}`;
        } finally {
          await raw.close();
        }
        expect(await repB.gate.ephemeral!.get("proof", tamperDigest)).toBeNull();

        // 6. OW9 60-second recovery window stored on Replica A, honored on Replica B (removing TOTP app without A27 proof).
        const waysList = await reqJson(repA, "GET", "/api/v1/me/ways", { headers: sessionHeadersA });
        const appWay = (waysList.body.ways as Array<{ id: string; kind: string }>).find(w => w.kind === "app")!;
        expect(appWay).toBeDefined();
        await repA.gate.ephemeral!.put(
          "recovery_session",
          sessionDigest,
          { user: adminId, until: Date.now() + 60_000, staysWays: [appWay.id] },
          Date.now() + 60_000,
          10_000,
        );
        const rmWayRes = await reqJson(repB, "DELETE", `/api/v1/me/ways/${appWay.id}`, {
          headers: sessionHeadersB,
          body: { recovery: true },
        });
        expect(rmWayRes.status).toBe(200);
        expect(rmWayRes.body.removed).toBe(true);

        // 7. OW13 program approval cross-replica + poll slow_down + concurrent allow race + concurrent poll race + concurrent wrongCodes race!
        // 7a. Poll interval (`429 approval.slow_down`) enforced across Replica A -> Replica B,
        // concurrent `allow` across A & B mints strictly ONE bearer token,
        // and concurrent `poll` across A & B delivers the bearer token strictly ONCE!
        const ap2 = await reqJson(repA, "POST", "/api/v1/approvals", {
          body: { kind: "login", name: "cli-race-test", permissions: ["atom.get", "atom.list", "atom.create", "atom.edit"] },
        });
        expect(ap2.status).toBe(201);
        const ap2Id = String(ap2.body.id);
        const ap2Secret = String(ap2.body.secret);
        const ap2Code = String(ap2.body.code);

        const inspect2 = await reqJson(repB, "GET", `/api/v1/approvals/${ap2Id}`, { headers: sessionHeadersB });
        expect(inspect2.status).toBe(200);
        expect(inspect2.body.state).toBe("pending");

        const poll1 = await reqJson(repA, "POST", `/api/v1/approvals/${ap2Id}/poll`, { body: { secret: ap2Secret } });
        expect(poll1.status).toBe(202);
        const pollTooFast = await reqJson(repB, "POST", `/api/v1/approvals/${ap2Id}/poll`, { body: { secret: ap2Secret } });
        expect(pollTooFast.status).toBe(429);
        expect(pollTooFast.body.error).toBe("approval.slow_down");

        const [allowA, allowB] = await Promise.all([
          reqJson(repA, "POST", `/api/v1/approvals/${ap2Id}/allow`, {
            headers: sessionHeadersA,
            body: { verify: ap2Code, current: "correct-horse-battery-staple" },
          }),
          reqJson(repB, "POST", `/api/v1/approvals/${ap2Id}/allow`, {
            headers: sessionHeadersB,
            body: { verify: ap2Code, current: "correct-horse-battery-staple" },
          }),
        ]);
        const allowStatuses = [allowA.status, allowB.status].sort((x, y) => x - y);
        expect(allowStatuses).toEqual([200, 410]);

        // Verify strictly ONE token was minted for `cli-race-test`!
        const tokensRes = await reqJson(repA, "GET", "/api/v1/me/tokens", { headers: sessionHeadersA });
        const minted = (tokensRes.body.tokens as Array<{ name: string }>).filter(t => t.name === "cli-race-test");
        expect(minted.length).toBe(1);

        // Two concurrent polls across A and B: strictly ONE gets 200 + bearer token, the other gets 404!
        const [collectA, collectB] = await Promise.all([
          reqJson(repA, "POST", `/api/v1/approvals/${ap2Id}/poll`, { body: { secret: ap2Secret } }),
          reqJson(repB, "POST", `/api/v1/approvals/${ap2Id}/poll`, { body: { secret: ap2Secret } }),
        ]);
        const winners = [collectA, collectB].filter(r => r.status === 200);
        const losers = [collectA, collectB].filter(r => r.status === 404);
        expect(winners.length).toBe(1);
        expect(losers.length).toBe(1);
        const mcpToken = String(winners[0]!.body.token);
        expect(mcpToken.startsWith("atom_")).toBe(true);

        // 7b. Concurrent wrong confirmation codes across A and B end strictly at 5.
        const ap1 = await reqJson(repA, "POST", "/api/v1/approvals", {
          body: { kind: "login", name: "cli-wrong-test", permissions: ["atom.get"] },
        });
        expect(ap1.status).toBe(201);
        const ap1Id = String(ap1.body.id);

        const wrongResults = await Promise.all(
          Array.from({ length: 6 }, (_, i) =>
            reqJson(i % 2 === 0 ? repA : repB, "POST", `/api/v1/approvals/${ap1Id}/allow`, {
              headers: i % 2 === 0 ? sessionHeadersA : sessionHeadersB,
              body: { verify: "AAAA-AAAA", current: "correct-horse-battery-staple" },
            }),
          ),
        );
        expect(wrongResults.filter(r => r.status === 400 && r.body.error === "approval.wrong_code").length).toBe(4);
        expect(wrongResults.filter(r => r.status === 410 && r.body.error === "approval.ended").length).toBe(2);

        // 8. MC2 / MC7 / MC12: Cross-replica MCP session + cross-replica resources/subscribe + SSE delivery + DELETE /mcp!
        const mcpHeaders = {
          authorization: `Bearer ${mcpToken}`,
          "content-type": "application/json",
          accept: "application/json",
          "mcp-protocol-version": "2025-11-25",
        };
        const initRes = await reqJson(repA, "POST", "/mcp", {
          headers: mcpHeaders,
          body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
        });
        expect(initRes.status).toBe(200);
        const mcpSessionId = initRes.headers.get("mcp-session-id")!;
        expect(mcpSessionId.length).toBeGreaterThan(10);

        // Use the session created on Replica A directly on Replica B to create an atom under admin's userdir!
        const userDirs = (await repA.kernel.byUrn("userdirs"))!;
        const userDir = (await repA.kernel.child(userDirs.id, adminId))!;
        const createRes = await reqJson(repB, "POST", "/mcp", {
          headers: { ...mcpHeaders, "mcp-session-id": mcpSessionId },
          body: {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "atom_create", arguments: { parent_id: userDir.id, doc: { name: "mcp-cross-atom", type: "atom" } } },
          },
        });
        expect(createRes.status).toBe(200);
        const createResult = createRes.body.result as { isError: boolean; structuredContent: { trusted: { id: string } } };
        expect(createResult.isError).toBe(false);
        const watchedAtomId = createResult.structuredContent.trusted.id;

        // Open SSE stream on Replica A, subscribe via Replica B, mutate on Replica B, and receive notification on Replica A!
        const sseAbort = new AbortController();
        const sseRes = await fetch(`http://127.0.0.1:${repA.port}/mcp`, {
          method: "GET",
          headers: {
            host: `localhost:${repA.port}`,
            authorization: `Bearer ${mcpToken}`,
            accept: "text/event-stream",
            "mcp-protocol-version": "2025-11-25",
            "mcp-session-id": mcpSessionId,
          },
          signal: sseAbort.signal,
        });
        expect(sseRes.status).toBe(200);
        const sseReader = sseRes.body!.getReader();
        const decoder = new TextDecoder();
        let sseBuf = "";
        const readUntil = async (needle: string, timeoutMs = 5_000): Promise<string> => {
          const deadline = Date.now() + timeoutMs;
          while (!sseBuf.includes(needle)) {
            if (Date.now() > deadline) throw new Error(`SSE did not receive ${needle}; got: ${sseBuf}`);
            const { value, done } = await Promise.race([
              sseReader.read(),
              Bun.sleep(150).then(() => ({ value: undefined, done: false })),
            ]);
            if (done) break;
            if (value) sseBuf += decoder.decode(value, { stream: true });
          }
          return sseBuf;
        };

        await readUntil(": ok");

        // Subscribe on Replica B!
        const subRes = await reqJson(repB, "POST", "/mcp", {
          headers: { ...mcpHeaders, "mcp-session-id": mcpSessionId },
          body: { jsonrpc: "2.0", id: 3, method: "resources/subscribe", params: { uri: `atom://${watchedAtomId}` } },
        });
        expect(subRes.status).toBe(200);

        // Let Replica A's MCP tick sync the subscription from `ephemeral`, then update atom on Replica B!
        await repA.mcp.tickNow();
        await repB.kernel.update(watchedAtomId, { doc: { name: "mcp-cross-atom-v2", type: "atom" } });
        await repA.mcp.tickNow();
        const received = await readUntil(`atom://${watchedAtomId}`);
        expect(received).toContain("notifications/resources/updated");

        // DELETE /mcp on Replica B -> invalidates session on Replica A!
        const delRes = await reqJson(repB, "DELETE", "/mcp", {
          headers: {
            authorization: `Bearer ${mcpToken}`,
            "mcp-protocol-version": "2025-11-25",
            "mcp-session-id": mcpSessionId,
          },
        });
        expect(delRes.status).toBe(204);
        await repA.mcp.tickNow();
        const afterDel = await reqJson(repA, "POST", "/mcp", {
          headers: { ...mcpHeaders, "mcp-session-id": mcpSessionId },
          body: { jsonrpc: "2.0", id: 4, method: "ping" },
        });
        expect(afterDel.status).toBe(404);
        expect(afterDel.body.error).toBe("mcp.session_unknown");
        sseAbort.abort();

        // 8b. AG2 / AG11 / CL9: Cross-replica agent MCP session handoff & agentRevision staleness refusal!
        // Step 7b's intentional wrong codes bring repA to A15's 5-try threshold (1s cooldown); wait for it if Step 8 finished under 1s.
        await Bun.sleep(1_050);
        const agentProof = await newProof(repA.gate, adminId, sessionDigest);
        const createdAgent = await reqJson(repA, "POST", "/api/v1/me/agents", {
          headers: sessionHeadersA,
          body: {
            name: "cluster-agent",
            permissions: ["atom.get", "atom.list"],
            atoms: [userDir.id],
            proof: agentProof.proof,
          },
        });
        expect(createdAgent.status).toBe(201);
        const agentId = String(createdAgent.body.id);

        // `proven()` updates `last` while decrementing `tries` 6 -> 5 when repA's address counter is at A15's threshold;
        // wait out the 1s address cooldown before the second proof on repA so CL9 is deterministic.
        await Bun.sleep(1_050);
        const keyProof = await newProof(repA.gate, adminId, sessionDigest);
        const createdAgentKey = await reqJson(repA, "POST", `/api/v1/me/agents/${agentId}/keys`, {
          headers: sessionHeadersA,
          body: { name: "cluster-key", proof: keyProof.proof },
        });
        expect(createdAgentKey.status).toBe(201);
        const agentToken = String(createdAgentKey.body.token);
        const agentMcpHeaders = {
          authorization: `Bearer ${agentToken}`,
          "content-type": "application/json",
          accept: "application/json",
          "mcp-protocol-version": "2025-11-25",
        };

        // Initialize agent session on Replica A, verify handoff to Replica B succeeds while revision matches.
        const agInit1 = await reqJson(repA, "POST", "/mcp", {
          headers: agentMcpHeaders,
          body: { jsonrpc: "2.0", id: 10, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "ag", version: "1" } } },
        });
        expect(agInit1.status).toBe(200);
        const agSid1 = agInit1.headers.get("mcp-session-id")!;
        const agPingB = await reqJson(repB, "POST", "/mcp", {
          headers: { ...agentMcpHeaders, "mcp-session-id": agSid1 },
          body: { jsonrpc: "2.0", id: 11, method: "ping" },
        });
        expect(agPingB.status).toBe(200);

        // Initialize a second session on Replica A (never seen locally on Replica B!).
        const agInit2 = await reqJson(repA, "POST", "/mcp", {
          headers: agentMcpHeaders,
          body: { jsonrpc: "2.0", id: 12, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "ag", version: "1" } } },
        });
        expect(agInit2.status).toBe(200);
        const agSid2 = agInit2.headers.get("mcp-session-id")!;

        // Edit the agent on Replica A (bumping its revision).
        const editAgent = await reqJson(repA, "PATCH", `/api/v1/me/agents/${agentId}`, {
          headers: sessionHeadersA,
          body: { name: "cluster-agent-narrowed" },
        });
        expect(editAgent.status).toBe(200);

        // Handoff of agSid2 to Replica B (fresh hydration) MUST refuse stale revision with 404 (not silently refresh)!
        const stalePostB = await reqJson(repB, "POST", "/mcp", {
          headers: { ...agentMcpHeaders, "mcp-session-id": agSid2 },
          body: { jsonrpc: "2.0", id: 13, method: "ping" },
        });
        expect(stalePostB.status).toBe(404);
        expect(stalePostB.body.error).toBe("mcp.session_unknown");

        // Replica A must ALSO refuse agSid2 (stale row deleted from ephemeral, never kept).
        const stalePostA = await reqJson(repA, "POST", "/mcp", {
          headers: { ...agentMcpHeaders, "mcp-session-id": agSid2 },
          body: { jsonrpc: "2.0", id: 14, method: "ping" },
        });
        expect(stalePostA.status).toBe(404);
        expect(stalePostA.body.error).toBe("mcp.session_unknown");

        // Stale GET /mcp SSE handoff on Replica B for agSid1 MUST also refuse with 404!
        const staleSseB = await fetch(`http://127.0.0.1:${repB.port}/mcp`, {
          method: "GET",
          headers: {
            host: `localhost:${repB.port}`,
            authorization: `Bearer ${agentToken}`,
            accept: "text/event-stream",
            "mcp-protocol-version": "2025-11-25",
            "mcp-session-id": agSid1,
          },
        });
        expect(staleSseB.status).toBe(404);
        expect((await staleSseB.json() as { error: string }).error).toBe("mcp.session_unknown");

        // Fresh session after edit works on both replicas, then stopping the agent refuses cross-replica with 401 token.ended!
        const agInit3 = await reqJson(repA, "POST", "/mcp", {
          headers: agentMcpHeaders,
          body: { jsonrpc: "2.0", id: 15, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "ag", version: "1" } } },
        });
        expect(agInit3.status).toBe(200);
        const agSid3 = agInit3.headers.get("mcp-session-id")!;
        const stopAgent = await reqJson(repA, "POST", `/api/v1/me/agents/${agentId}/stop`, {
          headers: sessionHeadersA,
        });
        expect(stopAgent.status).toBe(200);
        const stoppedB = await reqJson(repB, "POST", "/mcp", {
          headers: { ...agentMcpHeaders, "mcp-session-id": agSid3 },
          body: { jsonrpc: "2.0", id: 16, method: "ping" },
        });
        expect(stoppedB.status).toBe(401);
        expect(stoppedB.body.error).toBe("token.ended");

        // 9. A45 key replacement atomically wipes all rows in `ephemeral`!
        await repA.gate.ephemeral!.put("proof", digestOf("before-a45"), { x: 1 }, Date.now() + 60_000, 100);
        const keptFp = await repA.kernel.keyFingerprint();
        const newKeyFile = makeKeyFile(tempDir);
        const replaceSettings = testSettings({
          AVIOOS_STORE_FILE: makeStoreFile(tempDir, url),
          AVIOOS_KEY_FILE: newKeyFile,
          AVIOOS_KEY_REPLACED: keptFp!.slice(0, 16),
          AVIOOS_PORT: "0",
        });
        await keyOfStore(repA.kernel, replaceSettings);

        const verifySql = new SQL(parsePostgresUrl(url));
        try {
          const [cnt] = await verifySql<{ c: string }[]>`SELECT count(*)::text AS c FROM ephemeral`;
          expect(Number(cnt!.c)).toBe(0);
        } finally {
          await verifySql.close();
        }
      } finally {
        await repB.stop();
        await repA.stop();
      }
    });
  }, 30_000);

  test("CL10, AC5, AC6, DI14: process_state cluster aggregation, allowlist sanitization, active-admin WatchHub nudges, and zero idle writes/timers", async () => {
    await withFreshDb(async url => {
      const keyFile = makeKeyFile(tempDir);
      const { atom: repA } = await startReplica(url, keyFile, { AVIOOS_REPLICA_ID: "rep-a" }, { watch: { lookMs: 100, batchMs: 25, activityThrottleMs: 50 } });
      const { atom: repB } = await startReplica(url, keyFile, { AVIOOS_REPLICA_ID: "rep-b" }, { watch: { lookMs: 100, batchMs: 25, activityThrottleMs: 50 } });

      try {
        // DI14: zero idle writes and zero idle timers on `processStateSync`.
        expect(repA.processStateSync.writeCount).toBe(0);
        expect(repA.processStateSync.timerCount).toBe(0);
        expect(repB.processStateSync.writeCount).toBe(0);
        expect(repB.processStateSync.timerCount).toBe(0);

        // Set up admin + non-admin users.
        const setupRes = await reqJson(repA, "POST", "/api/v1/setup", {
          headers: { origin: repA.origin },
          body: { code: repA.gate.setup!.code, name: "admin", password: "correct-horse-battery-staple" },
        });
        expect(setupRes.status).toBe(201);
        const adminId = (setupRes.body.user as { id: string }).id;
        const adminGuard = String(setupRes.body.guard);
        const adminCookieVal = parseSetCookies(setupRes.res)[repA.gate.cookie]!;
        const adminHeadersB = {
          origin: repB.origin,
          cookie: `${repB.gate.cookie}=${adminCookieVal}`,
          "x-atom-guard": adminGuard,
        };

        // Create a non-admin user & token.
        const memberUser = await repA.kernel.create({
          parent_id: (await repA.kernel.byUrn("users"))!.id,
          doc: { name: "member", type: "atom.user" },
        });
        const memberTok = await repA.kernel.transaction(tx =>
          makeToken(tx, memberUser.id, { label: "m-tok", permissions: ["atom.get", "system.get"], atoms: null, days: 7 }),
        );

        // Non-admin is refused `GET /api/v1/activity/processes`.
        const denied = await reqJson(repB, "GET", "/api/v1/activity/processes", {
          headers: { authorization: `Bearer ${memberTok.token}` },
        });
        expect(denied.status).toBe(403);

        // Idle cluster view answers `scope: "cluster"` with empty arrays.
        const idleView = await reqJson(repB, "GET", "/api/v1/activity/processes", { headers: adminHeadersB });
        expect(idleView.status).toBe(200);
        expect(idleView.body.scope).toBe("cluster");
        expect(idleView.body.processes).toEqual([]);
        expect(idleView.body.held).toEqual([]);

        // Sanitizer strips unknown fields (e.g., OS pid/env/allowedBy/endedBy) and rejects oversized snapshots.
        const sampleProcId = crypto.randomUUID();
        const sanitized = sanitizeProcessSnapshot({
          limits: { processes: 8, runsPerProcess: 16, changeRunsPerProcess: 8, idleSeconds: 300, runSeconds: 30 },
          processes: [
            {
              id: sampleProcId,
              kind: "flow",
              state: "ready",
              sources: [{ entry: "e1", version: "1.0.0", allowedBy: "u-spoof" }],
              file: "flow.js",
              first: { kind: "address", id: "a1" },
              running: 2,
              waiting: 0,
              byChange: 1,
              started: Date.now() - 5000,
              asked: Date.now(),
              descendants: { count: 1, names: ["/usr/bin/sleep"] },
              memoryBytes: 12_345_678,
              pid: 99999,
              env: { SECRET: "leaked" },
              endedBy: "u-spoof",
            },
          ],
          held: [],
        });
        expect(sanitized).not.toBeNull();
        expect(sanitized!.processes[0]!.id).toBe(sampleProcId);
        expect(sanitized!.processes[0]!.descendants.names).toEqual(["sleep"]);
        expect(sanitized!.processes[0]!.sources[0]!.allowedBy).toBeUndefined();
        expect("pid" in (sanitized!.processes[0] as unknown as Record<string, unknown>)).toBe(false);
        expect("env" in (sanitized!.processes[0] as unknown as Record<string, unknown>)).toBe(false);
        expect("endedBy" in (sanitized!.processes[0] as unknown as Record<string, unknown>)).toBe(false);

        // Open admin `watch: { activity: true }` WebSocket on Replica B!
        const ws = new WebSocket(`ws://127.0.0.1:${repB.port}/api/v1/watch`, {
          headers: {
            host: `localhost:${repB.port}`,
            origin: repB.origin,
            cookie: `${repB.gate.cookie}=${adminCookieVal}`,
          },
        } as unknown as string[]);

        const messages: Record<string, unknown>[] = [];
        await new Promise<void>((resolve, reject) => {
          ws.addEventListener("open", () => {
            ws.send(JSON.stringify({ guard: adminGuard, watch: { activity: true } }));
          });
          ws.addEventListener("message", ev => {
            const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
            messages.push(msg);
            if (msg.kind === "ready") resolve();
          });
          ws.addEventListener("error", () => reject(new Error("ws error")));
          setTimeout(() => reject(new Error("ws open timeout")), 5_000);
        });

        // Create a registry scope/entry so `resolveEntry` resolves `demo/tool`.
        const reg = (await repA.kernel.byUrn("registry"))!;
        const scopeAtom = await repA.kernel.create({ parent_id: reg.id, doc: { name: "demo", type: "registry.scope" } });
        const entryAtom = await repA.kernel.create({ parent_id: scopeAtom.id, doc: { name: "tool", type: "registry.entry" } });

        // Publish a live process snapshot from Replica A into PostgreSQL `process_state`!
        const nowMs = Date.now();
        const repAProcId = crypto.randomUUID();
        await repA.kernel.processState!.upsert(
          "rep-a",
          nowMs,
          nowMs + 45_000,
          JSON.stringify({
            limits: { processes: 8, runsPerProcess: 16, changeRunsPerProcess: 8, idleSeconds: 300, runSeconds: 30 },
            processes: [
              {
                id: repAProcId,
                kind: "flow",
                state: "ready",
                sources: [{ entry: entryAtom.id, version: "1.0.0" }],
                file: "flow.js",
                first: { kind: "run", id: "r1" },
                running: 1,
                waiting: 0,
                byChange: 0,
                started: nowMs - 1000,
                asked: nowMs,
                descendants: { count: 0, names: [] },
                memoryBytes: 8_388_608,
              },
            ],
            held: [],
          }),
        );

        // Query Replica B's `GET /api/v1/activity/processes` -> sees Replica A's process with `scope: "cluster"`, `ended: []`, and `can_end: false`!
        const clusterView = await reqJson(repB, "GET", "/api/v1/activity/processes", { headers: adminHeadersB });
        expect(clusterView.status).toBe(200);
        expect(clusterView.body.scope).toBe("cluster");
        expect(clusterView.body.ended).toEqual([]);
        const procs = clusterView.body.processes as Array<Record<string, unknown>>;
        expect(procs.length).toBe(1);
        expect(procs[0]!.id).toBe(repAProcId);
        expect(procs[0]!.replica).toBe("rep-a");
        expect(procs[0]!.can_end).toBe(false);
        expect(procs[0]!.output).toBe("remote");
        expect(procs[0]!.file).toBe("flow.js");
        expect(procs[0]!.sources).toEqual([{ entry: "demo/tool", version: "1.0.0" }]);
        expect("pid" in procs[0]!).toBe(false);

        // Replica B's WatchHub tick detects `MAX(updated_at)` change and nudges the admin `activity: true` watcher!
        await repB.watch.tickNow();
        const deadline = Date.now() + 3_000;
        while (!messages.some(m => m.kind === "changed" && m.activity === true)) {
          if (Date.now() > deadline) throw new Error(`expected activity nudge; got ${JSON.stringify(messages)}`);
          await Bun.sleep(40);
        }
        expect(messages.some(m => m.kind === "changed" && m.activity === true)).toBe(true);
        ws.close();

        // Removing Replica A's row clears it immediately from cluster view!
        await repA.kernel.processState!.remove("rep-a");
        const clearedView = await reqJson(repB, "GET", "/api/v1/activity/processes", { headers: adminHeadersB });
        expect(clearedView.body.processes).toEqual([]);
        expect(adminId.length).toBeGreaterThan(0);
      } finally {
        await repB.stop();
        await repA.stop();
      }
    });
  }, 30_000);

  test("AG17: two PostgreSQL replicas share one atomic agent and owner-agents rate count in agent_rate", async () => {
    await withFreshDb(async url => {
      const dir = mkdtempSync(join(tmpdir(), "atom-cl-ag17-"));
      const keyFile = makeKeyFile(dir);
      const logA = makeLog().log;
      const logB = makeLog().log;
      // Aligned minute boundary (`1_700_000_040_000 % 60_000 === 0`).
      const base = 1_700_000_040_000;
      let clock = base;
      const now = () => clock;
      const repA = await start(
        testSettings({
          AVIOOS_STORE: url,
          AVIOOS_FILES: join(dir, "files-a"),
          AVIOOS_KEY_FILE: keyFile,
          AVIOOS_PORT: "0",
        }),
        logA,
        { agents: { now }, mcp: { now } },
      );
      const repB = await start(
        testSettings({
          AVIOOS_STORE: url,
          AVIOOS_FILES: join(dir, "files-b"),
          AVIOOS_KEY_FILE: keyFile,
          AVIOOS_PORT: "0",
        }),
        logB,
        { agents: { now }, mcp: { now } },
      );

      try {
        // Set up an owner with password + personal token + three agents.
        const users = (await repA.kernel.byUrn("users"))!;
        const pw = "cluster-agent-rate-password-123";
        const hash = await hashOf(repA.key, pw);
        const ownerId = await repA.kernel.transaction(async tx => {
          const user = await tx.create({ parent_id: users.id, doc: { name: "owner-rate", type: "atom.user" } });
          await keepPassword(tx, user.id, hash);
          return user.id;
        });
        const ownTok = await repA.kernel.transaction(async tx =>
          (await makeToken(tx, ownerId, { label: "owner-own", permissions: ["atom.get", "atom.list"], atoms: null, days: 30 })).token,
        );

        const login = await reqJson(repA, "POST", "/api/v1/sign-in/password", { body: { name: "owner-rate", password: pw } });
        expect(login.status).toBe(200);
        const cookieVal = login.headers.getSetCookie()[0]!.split(";")[0]!.split("=").slice(1).join("=");
        const guard = String(login.body.guard);
        const sessionHeaders = {
          cookie: `${repA.gate.cookie}=${cookieVal}`,
          origin: repA.origin,
          "x-atom-guard": guard,
        };

        const makeAgentKey = async (name: string): Promise<{ id: string; token: string }> => {
          const a = await reqJson(repA, "POST", "/api/v1/me/agents", {
            headers: sessionHeaders,
            body: { name, permissions: ["atom.get", "atom.list"], current: pw },
          });
          expect(a.status).toBe(201);
          const k = await reqJson(repA, "POST", `/api/v1/me/agents/${a.body.id}/keys`, {
            headers: sessionHeaders,
            body: { name: `${name}-k`, current: pw },
          });
          expect(k.status).toBe(201);
          return { id: String(a.body.id), token: String(k.body.token) };
        };

        const ag1 = await makeAgentKey("cl-agent-1");
        const ag2 = await makeAgentKey("cl-agent-2");
        const ag3 = await makeAgentKey("cl-agent-3");
        const key1 = ag1.token;
        const key2 = ag2.token;
        const key3 = ag3.token;

        // Agent 1 splits 120 calls across Replica A (60) and Replica B (60) -> all 120 succeed!
        for (let i = 0; i < 60; i++) {
          expect((await reqJson(repA, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key1}` } })).status).toBe(200);
          expect((await reqJson(repB, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key1}` } })).status).toBe(200);
        }
        // Call #121 on Replica B -> `429 agent.too_fast` with Retry-After guaranteeing retry success (`wait: 61`).
        const over1 = await reqJson(repB, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key1}` } });
        expect(over1.status).toBe(429);
        expect(over1.body).toEqual({ error: "agent.too_fast", wait: 61 });
        expect(over1.headers.get("retry-after")).toBe("61");

        // Agent 2 (same owner) still gets all 120 calls split across A & B (owner total reaches 240)!
        for (let i = 0; i < 60; i++) {
          expect((await reqJson(repA, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key2}` } })).status).toBe(200);
          expect((await reqJson(repB, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key2}` } })).status).toBe(200);
        }

        // Agent 3 (0 calls of its own) hits Replica A -> immediately `429 agent.too_fast` (shared 240/min owner cap)!
        const over3 = await reqJson(repA, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key3}` } });
        expect(over3.status).toBe(429);
        expect(over3.body).toEqual({ error: "agent.too_fast", wait: 61 });
        expect(over3.headers.get("retry-after")).toBe("61");

        // Owner's own token succeeds on both replicas!
        expect((await reqJson(repA, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${ownTok}` } })).status).toBe(200);
        expect((await reqJson(repB, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${ownTok}` } })).status).toBe(200);

        // Retrying after the returned Retry-After (`61s`) immediately succeeds on both replicas!
        clock = base + 61_000;
        expect((await reqJson(repA, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key3}` } })).status).toBe(200);
        expect((await reqJson(repB, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key1}` } })).status).toBe(200);

        // Advance two full windows so `prev_count` resets to 0 for the exact concurrent race check.
        clock = base + 3 * 60_000;

        // Concurrent race across Replica A and Replica B at exact `ownerLimit - 1` (239):
        // Bring owner total to 239 (key1: 120, key2: 119).
        for (let i = 0; i < 120; i++) {
          expect((await reqJson(repA, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key1}` } })).status).toBe(200);
        }
        for (let i = 0; i < 119; i++) {
          expect((await reqJson(repB, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key2}` } })).status).toBe(200);
        }
        // Race 4 concurrent requests across both replicas (key2 on A, key3 on B, key2 on B, key3 on A) for the 1 remaining owner slot!
        const [r2a, r3b, r2b, r3a] = await Promise.all([
          reqJson(repA, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key2}` } }),
          reqJson(repB, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key3}` } }),
          reqJson(repB, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key2}` } }),
          reqJson(repA, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key3}` } }),
        ]);
        const race = [r2a, r3b, r2b, r3a];
        const allowedCount = race.filter(r => r.status === 200).length;
        const rejectedCount = race.filter(r => r.status === 429 && r.body.error === "agent.too_fast").length;
        expect(allowedCount).toBe(1);
        expect(rejectedCount).toBe(3);

        // Immediately verify rollback on rejection directly in `agent_rate` (before advancing the clock):
        // rejected race calls must NOT have burned `o:<ownerId>`, `a:<agent2>`, or `a:<agent3>`!
        const key2Wins = [r2a, r2b].filter(r => r.status === 200).length;
        const key3Wins = [r3a, r3b].filter(r => r.status === 200).length;
        expect(key2Wins + key3Wins).toBe(1);
        const inspectSql = new SQL(parsePostgresUrl(url));
        try {
          const rows = await inspectSql<{ bucket: string; count: number; prev_count: number; expires_at: string | number }[]>`
            SELECT bucket, count, prev_count, expires_at
            FROM agent_rate
            WHERE bucket IN (${`o:${ownerId}`}, ${`a:${ag2.id}`}, ${`a:${ag3.id}`})
          `;
          const byBucket = new Map(rows.map(r => [r.bucket, r]));
          expect(byBucket.get(`o:${ownerId}`)?.count).toBe(240);
          expect(byBucket.get(`a:${ag2.id}`)?.count).toBe(119 + key2Wins);
          const ag3Row = byBucket.get(`a:${ag3.id}`);
          if (key3Wins === 0) {
            // Prior window (`base + 61_000`) row was already expired (>2 windows old) or rolled back cleanly:
            // `a:<agent3>` must NOT have been advanced into the current window (`base + 4 * 60_000`).
            expect(Number(ag3Row?.expires_at ?? 0)).toBeLessThan(base + 4 * 60_000);
          } else {
            expect(ag3Row?.count).toBe(1);
            expect(Number(ag3Row?.expires_at)).toBe(base + 4 * 60_000);
          }
        } finally {
          await inspectSql.close();
        }

        // Also verify at HTTP level in the immediately following window (`+30s` past the race window, 50% weight):
        // owner previous weight is `240 * 0.5 = 120`, leaving 120 owner slots; key3 gets `120 - ceil(key3Wins * 0.5)` slots!
        clock = base + 4 * 60_000 + 30_000;
        const expectedKey3Slots = key3Wins === 0 ? 120 : 119;
        for (let i = 0; i < expectedKey3Slots; i++) {
          expect((await reqJson(i % 2 === 0 ? repA : repB, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key3}` } })).status).toBe(200);
        }
        const k3Over = await reqJson(repA, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key3}` } });
        expect(k3Over.status).toBe(429);
        expect(k3Over.body.error).toBe("agent.too_fast");
      } finally {
        await repB.stop();
        await repA.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }, 60_000);

  test("AG17: PostgreSQL approximate sliding window blocks window-edge bursts across replicas and upgrades pre-prev_count tables", async () => {
    await withFreshDb(async url => {
      const dir = mkdtempSync(join(tmpdir(), "atom-cl-ag17-edge-"));
      const keyFile = makeKeyFile(dir);
      const logA = makeLog().log;
      const logB = makeLog().log;
      // Aligned minute boundary (`1_700_000_040_000 % 60_000 === 0`).
      const base = 1_700_000_040_000;
      let clock = base + 59_000; // 1 second before the minute boundary (:59)
      const now = () => clock;

      // Bootstrap a real format-10 PostgreSQL database, then drop `prev_count` to simulate
      // an existing pre-sliding-window format-10 store and prove startup `PG_OPERATIONAL_DDL`
      // idempotently adds `prev_count` without requiring a format bump.
      const boot = await start(
        testSettings({
          AVIOOS_STORE: url,
          AVIOOS_FILES: join(dir, "files-a"),
          AVIOOS_KEY_FILE: keyFile,
          AVIOOS_PORT: "0",
        }),
        logA,
        { agents: { now }, mcp: { now } },
      );
      await boot.stop();
      const preSql = new SQL(parsePostgresUrl(url));
      try {
        await preSql.unsafe(`ALTER TABLE agent_rate DROP COLUMN prev_count`);
      } finally {
        await preSql.close();
      }

      const repA = await start(
        testSettings({
          AVIOOS_STORE: url,
          AVIOOS_FILES: join(dir, "files-a"),
          AVIOOS_KEY_FILE: keyFile,
          AVIOOS_PORT: "0",
        }),
        logA,
        { agents: { now }, mcp: { now } },
      );
      const repB = await start(
        testSettings({
          AVIOOS_STORE: url,
          AVIOOS_FILES: join(dir, "files-b"),
          AVIOOS_KEY_FILE: keyFile,
          AVIOOS_PORT: "0",
        }),
        logB,
        { agents: { now }, mcp: { now } },
      );

      try {
        const users = (await repA.kernel.byUrn("users"))!;
        const pw = "cluster-edge-rate-password-123";
        const hash = await hashOf(repA.key, pw);
        await repA.kernel.transaction(async tx => {
          const user = await tx.create({ parent_id: users.id, doc: { name: "owner-edge", type: "atom.user" } });
          await keepPassword(tx, user.id, hash);
        });

        const login = await reqJson(repA, "POST", "/api/v1/sign-in/password", { body: { name: "owner-edge", password: pw } });
        expect(login.status).toBe(200);
        const cookieVal = login.headers.getSetCookie()[0]!.split(";")[0]!.split("=").slice(1).join("=");
        const guard = String(login.body.guard);
        const sessionHeaders = {
          cookie: `${repA.gate.cookie}=${cookieVal}`,
          origin: repA.origin,
          "x-atom-guard": guard,
        };

        const makeAgentKey = async (name: string): Promise<string> => {
          const a = await reqJson(repA, "POST", "/api/v1/me/agents", {
            headers: sessionHeaders,
            body: { name, permissions: ["atom.get", "atom.list"], current: pw },
          });
          expect(a.status).toBe(201);
          const k = await reqJson(repA, "POST", `/api/v1/me/agents/${a.body.id}/keys`, {
            headers: sessionHeaders,
            body: { name: `${name}-k`, current: pw },
          });
          expect(k.status).toBe(201);
          return String(k.body.token);
        };

        const key1 = await makeAgentKey("edge-agent-1");
        const key2 = await makeAgentKey("edge-agent-2");
        const key3 = await makeAgentKey("edge-agent-3");

        // --- 1) Per-agent window-edge burst across Replica A & B ---
        // At :59 (1s before boundary), Agent 1 spends its full 120 calls across A & B.
        for (let i = 0; i < 60; i++) {
          expect((await reqJson(repA, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key1}` } })).status).toBe(200);
          expect((await reqJson(repB, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key1}` } })).status).toBe(200);
        }
        // Call #121 at :59 -> 429 with `wait: 2` (`remMs=1000 + 500ms -> ceil = 2s`).
        const at59 = await reqJson(repB, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key1}` } });
        expect(at59.status).toBe(429);
        expect(at59.body).toEqual({ error: "agent.too_fast", wait: 2 });
        expect(at59.headers.get("retry-after")).toBe("2");

        // Cross into the new minute at exact :60 (1s later): previous window has weight 60/60 = 1.0,
        // so 0 extra calls are allowed (fixed-window would have allowed a 2x 240-call burst here!).
        clock = base + 60_000;
        const at60 = await reqJson(repA, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key1}` } });
        expect(at60.status).toBe(429);
        expect(at60.body).toEqual({ error: "agent.too_fast", wait: 1 });
        expect(at60.headers.get("retry-after")).toBe("1");

        // Advance 1s to :61 (matching the `Retry-After: 2` from :59): previous window weight is 59/60,
        // so `120 * 59/60 = 118` -> ONLY 2 calls succeed across A & B, and call #3 is refused!
        clock = base + 61_000;
        expect((await reqJson(repA, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key1}` } })).status).toBe(200);
        expect((await reqJson(repB, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key1}` } })).status).toBe(200);
        const at61Over = await reqJson(repA, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key1}` } });
        expect(at61Over.status).toBe(429);
        expect(at61Over.body).toEqual({ error: "agent.too_fast", wait: 1 });
        expect(at61Over.headers.get("retry-after")).toBe("1");

        // Retrying after `Retry-After: 1` at :62 immediately succeeds!
        clock = base + 62_000;
        expect((await reqJson(repB, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key1}` } })).status).toBe(200);

        // --- 2) Per-owner-agents window-edge burst across Replica A & B ---
        // Move cleanly past two full windows to `:59` of a fresh minute.
        const base2 = base + 5 * 60_000;
        clock = base2 + 59_000;
        // Agent 1 spends 120 and Agent 2 spends 120 across A & B (owner total = 240 at :59).
        for (let i = 0; i < 60; i++) {
          expect((await reqJson(repA, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key1}` } })).status).toBe(200);
          expect((await reqJson(repB, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key1}` } })).status).toBe(200);
          expect((await reqJson(repA, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key2}` } })).status).toBe(200);
          expect((await reqJson(repB, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key2}` } })).status).toBe(200);
        }

        // Cross into the next minute at :60 -> Agent 3 (0 calls of its own) is still blocked by the shared owner cap!
        clock = base2 + 60_000;
        const ownerAt60 = await reqJson(repA, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key3}` } });
        expect(ownerAt60.status).toBe(429);
        expect(ownerAt60.body).toEqual({ error: "agent.too_fast", wait: 1 });
        expect(ownerAt60.headers.get("retry-after")).toBe("1");

        // At :61 (`remMs = 59_000`): owner weighted previous count is `240 * 59/60 = 236`,
        // so Agent 3 gets ONLY 4 calls across A & B (never a 2x 480-call burst!), and call #5 is refused!
        clock = base2 + 61_000;
        for (let i = 0; i < 4; i++) {
          expect((await reqJson(i % 2 === 0 ? repA : repB, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key3}` } })).status).toBe(200);
        }
        const ownerAt61Over = await reqJson(repB, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key3}` } });
        expect(ownerAt61Over.status).toBe(429);
        expect(ownerAt61Over.body).toEqual({ error: "agent.too_fast", wait: 1 });
        expect(ownerAt61Over.headers.get("retry-after")).toBe("1");

        // Advance 1s to :62: owner weight drops to `240 * 58/60 = 232`, so Agent 3 gets 4 more calls (total 8) and #5 is refused!
        clock = base2 + 62_000;
        for (let i = 0; i < 4; i++) {
          expect((await reqJson(i % 2 === 0 ? repA : repB, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key3}` } })).status).toBe(200);
        }
        expect((await reqJson(repA, "GET", "/api/v1/me", { headers: { authorization: `Bearer ${key3}` } })).status).toBe(429);
      } finally {
        await repB.stop();
        await repA.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }, 60_000);

  test("AG9, AG10: two PostgreSQL replicas serialize held-call allow vs refuse, concurrent allows, and concurrent expiry looks via CAS", async () => {
    await withFreshDb(async url => {
      const dir = mkdtempSync(join(tmpdir(), "atom-cl-held-"));
      const keyFile = makeKeyFile(dir);
      const logA = makeLog().log;
      const logB = makeLog().log;
      let clock = Date.now();
      const now = () => clock;
      const repA = await start(
        testSettings({ AVIOOS_STORE: url, AVIOOS_FILES: join(dir, "files-a"), AVIOOS_KEY_FILE: keyFile, AVIOOS_PORT: "0" }),
        logA,
        { flows: { now }, agents: { now }, mcp: { now } },
      );
      const repB = await start(
        testSettings({ AVIOOS_STORE: url, AVIOOS_FILES: join(dir, "files-b"), AVIOOS_KEY_FILE: keyFile, AVIOOS_PORT: "0" }),
        logB,
        { flows: { now }, agents: { now }, mcp: { now } },
      );

      try {
        const users = (await repA.kernel.byUrn("users"))!;
        const pw = "cluster-held-password-123";
        const hash = await hashOf(repA.key, pw);
        const ownerId = await repA.kernel.transaction(async tx => {
          const user = await tx.create({ parent_id: users.id, doc: { name: "owner-held-cl", type: "atom.user" } });
          await keepPassword(tx, user.id, hash);
          const userdirs = (await tx.byUrn("userdirs"))!;
          const udir = await tx.create({ parent_id: userdirs.id, doc: { name: user.id, type: "atom.user.directory" } });
          const rbac = (await tx.byUrn("rbac"))!;
          const list = await tx.create({ parent_id: rbac.id, doc: { name: udir.id, type: "atom.rbac" } });
          const ownerRole = (await tx.byUrn("role/owner"))!;
          const adminGroup = (await tx.byUrn("group/administrators"))!;
          await tx.create({ parent_id: list.id, doc: { name: user.id, type: "atom.rbac.user", role_id: ownerRole.id } });
          await tx.create({ parent_id: list.id, doc: { name: adminGroup.id, type: "atom.rbac.group", role_id: ownerRole.id } });
          return user.id;
        });

        const loginA = await reqJson(repA, "POST", "/api/v1/sign-in/password", { body: { name: "owner-held-cl", password: pw } });
        expect(loginA.status).toBe(200);
        const cookieA = loginA.headers.getSetCookie()[0]!.split(";")[0]!.split("=").slice(1).join("=");
        const headersA = { cookie: `${repA.gate.cookie}=${cookieA}`, origin: repA.origin, "x-atom-guard": String(loginA.body.guard) };

        const loginB = await reqJson(repB, "POST", "/api/v1/sign-in/password", { body: { name: "owner-held-cl", password: pw } });
        expect(loginB.status).toBe(200);
        const cookieB = loginB.headers.getSetCookie()[0]!.split(";")[0]!.split("=").slice(1).join("=");
        const headersB = { cookie: `${repB.gate.cookie}=${cookieB}`, origin: repB.origin, "x-atom-guard": String(loginB.body.guard) };

        const agRes = await reqJson(repA, "POST", "/api/v1/me/agents", {
          headers: headersA,
          body: { name: "cl-held-agent", permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"], current: pw },
        });
        expect(agRes.status).toBe(201);
        const keyRes = await reqJson(repA, "POST", `/api/v1/me/agents/${agRes.body.id}/keys`, {
          headers: headersA,
          body: { name: "cl-held-key", current: pw },
        });
        expect(keyRes.status).toBe(201);
        const agentToken = String(keyRes.body.token);

        const userdirs = (await repA.kernel.byUrn("userdirs"))!;
        const ownerDir = (await repA.kernel.child(userdirs.id, ownerId))!.id;
        const folderA = String((await reqJson(repA, "POST", "/api/v1/atoms", { headers: headersA, body: { parent_id: ownerDir, doc: { name: "cl-folder-a", type: "atom.folder" } } })).body.id);
        const folderB = String((await reqJson(repA, "POST", "/api/v1/atoms", { headers: headersA, body: { parent_id: ownerDir, doc: { name: "cl-folder-b", type: "atom.folder" } } })).body.id);

        // 1) Allow on Replica A racing with Refuse on Replica B (for a held move):
        const item1 = String((await reqJson(repA, "POST", "/api/v1/atoms", { headers: headersA, body: { parent_id: folderA, doc: { name: "cl-item-1", type: "atom" } } })).body.id);
        const hc1 = String(((await reqJson(repA, "POST", `/api/v1/atoms/${item1}/move`, { headers: { authorization: `Bearer ${agentToken}` }, body: { parent_id: folderB } })).body.held_call as { id: string }).id);
        const [allowA, refuseB] = await Promise.all([
          reqJson(repA, "POST", `/api/v1/held-calls/${hc1}/answer`, { headers: headersA, body: { answer: "allow" } }),
          reqJson(repB, "POST", `/api/v1/held-calls/${hc1}/answer`, { headers: headersB, body: { answer: "refuse" } }),
        ]);
        expect([allowA.status, refuseB.status].sort()).toEqual([200, 410]);
        const finalAtom1 = (await repB.kernel.get(item1))!;
        const finalHc1 = (await reqJson(repB, "GET", `/api/v1/held-calls/${hc1}`, { headers: { authorization: `Bearer ${agentToken}` } })).body;
        if (allowA.status === 200) {
          expect(finalAtom1.parent_id).toBe(folderB);
          expect(finalHc1).toMatchObject({ state: "ended", outcome: "done" });
        } else {
          expect(finalAtom1.parent_id).toBe(folderA);
          expect(finalHc1).toMatchObject({ state: "ended", outcome: "not_allowed" });
        }

        // 2) Two concurrent allows across Replica A and Replica B (for a held delete with proof):
        const item2 = String((await reqJson(repA, "POST", "/api/v1/atoms", { headers: headersA, body: { parent_id: folderA, doc: { name: "cl-item-2", type: "atom" } } })).body.id);
        const hc2 = String(((await reqJson(repB, "DELETE", `/api/v1/atoms/${item2}`, { headers: { authorization: `Bearer ${agentToken}` } })).body.held_call as { id: string }).id);
        const [delA, delB] = await Promise.all([
          reqJson(repA, "POST", `/api/v1/held-calls/${hc2}/answer`, { headers: headersA, body: { answer: "allow", current: pw } }),
          reqJson(repB, "POST", `/api/v1/held-calls/${hc2}/answer`, { headers: headersB, body: { answer: "allow", current: pw } }),
        ]);
        expect([delA.status, delB.status].sort()).toEqual([200, 410]);
        expect(await repA.kernel.get(item2)).toBeNull();

        // 3) Concurrent expiry `look()` across Replica A and Replica B -> CAS ends the call exactly once!
        const item3 = String((await reqJson(repA, "POST", "/api/v1/atoms", { headers: headersA, body: { parent_id: folderA, doc: { name: "cl-item-3", type: "atom" } } })).body.id);
        const hc3 = String(((await reqJson(repA, "DELETE", `/api/v1/atoms/${item3}`, {
          headers: { authorization: `Bearer ${agentToken}`, "x-atom-until": new Date(clock + 10 * 60_000).toISOString() },
        })).body.held_call as { id: string }).id);
        clock += 11 * 60_000;
        const [lookA, lookB] = await Promise.all([repA.heldCalls.look(), repB.heldCalls.look()]);
        expect(lookA.expired + lookB.expired).toBe(1);
        expect((await reqJson(repA, "GET", `/api/v1/held-calls/${hc3}`, { headers: { authorization: `Bearer ${agentToken}` } })).body).toMatchObject({
          state: "ended",
          outcome: "expired",
        });
      } finally {
        await repB.stop();
        await repA.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }, 60_000);
});
