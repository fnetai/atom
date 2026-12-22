// CL5, CL8–CL16: End-to-end 3-replica local cluster rehearsal fixture.
// Strictly gated on `AVIOOS_TEST_CLUSTER=1` and `AVIOOS_TEST_POSTGRES` (skips visibly when unset;
// never runs on GitHub Actions; pulls nothing from any cloud; strictly a local test rehearsal).
//
// Exercises:
// 1. Concurrent 3-replica boot against an empty PostgreSQL 17 DB (single startup upgrade, CL5).
// 2. `AVIOOS_FRONT` CIDR trust + `A41` (`421` wrong Host), `A43` (Origin refusal), `A39` (loopback
//    anti-spoofing via proxied `X-Forwarded-For`), and Host-exempt `/health/live` & `/health/ready`.
// 3. Cross-replica `ephemeral` state (`CL9`): setup on replica-1, sign-in on replica-2, `A27` proof
//    minted on replica-2 & consumed on replica-3, and `OW13` login approval across all 3 replicas.
// 4. `C5` gap-free change ordering under 30 concurrent writers spread across all 3 replicas.
// 5. Isolated `avioos runner` with Vault secret callback (`CL11`/`CL12`/`VT6`/`VT7`) served across
//    all 3 replicas through the local front proxy, plus `CL10` `scope: "cluster"` `process_state`
//    reporting under `runner:<runnerId>`.
// 6. Graceful `CL14` readiness drain on replica-1 while finishing an in-flight flow request and
//    keeping replicas 2 & 3 serving through the front proxy.

import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import { parsePostgresUrl } from "../../src/kernel/pg-url";
import { archive } from "../../src/server/registry/files/testing";
import { startRunner, type StartedRunner } from "../../src/server/runner/server";
import { readRunnerSettings } from "../../src/server/runner/settings";
import { digestOf } from "../../src/server/secrets";
import type { Log } from "../../src/server/serve";
import { readSettings } from "../../src/server/settings";
import { newProof } from "../../src/server/signin/proof";
import { start, type Started } from "../../src/server/start";
import { startLocalFront, type StartedFront } from "./front";

const PG_URL = process.env.AVIOOS_TEST_POSTGRES?.trim() ?? "";
const HAS_CLUSTER = process.env.AVIOOS_TEST_CLUSTER === "1" && PG_URL !== "";

const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "atom-rehearsal-")));
afterAll(() => rmSync(tempDir, { recursive: true, force: true }));

const PASSWORD = "rehearsal-admin-password-1234";
const PKG = "@acme/rehearsal-flow";
const FILE = "package/dist/host/esm/index.js";
const FLOW_HOST = "flows.cluster.test";
const PUBLIC_HOST = "atom.cluster.test";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const REHEARSAL_ENGINE = `
import { createHash } from "node:crypto";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hash = s => createHash("sha256").update(s).digest("hex");
export default class Engine {
  constructor(context) {
    this.context = context;
  }
  flow(name) {
    const ctx = this.context;
    const flows = {
      secret_check: async params => {
        const val = await ctx.secret(params.name);
        return {
          present: val !== undefined,
          digest: val === undefined ? null : hash(val),
          pid: process.pid,
          hasAvioosEnv: Object.keys(process.env).some(k => k.startsWith("AVIOOS_")),
        };
      },
      slow: async params => {
        await sleep(params.ms ?? 300);
        return { drained: true, pid: process.pid };
      },
    };
    if (!Object.hasOwn(flows, name)) throw new Error("No flow named " + name);
    return { run: flows[name] };
  }
}
`;

function writeSecret(name: string, content: string): string {
  const path = join(tempDir, name);
  writeFileSync(path, `${content}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

function makeLog(): { log: Log; info: string[]; error: string[] } {
  const info: string[] = [];
  const error: string[] = [];
  return {
    info,
    error,
    log: {
      info: msg => info.push(msg),
      error: msg => error.push(msg),
    },
  };
}

async function createTempDb(baseUrl: string): Promise<{ dbName: string; url: string; drop: () => Promise<void> }> {
  const dbName = `atom_reh_${randomBytes(6).toString("hex")}`;
  const admin = new SQL(parsePostgresUrl(baseUrl));
  try {
    await admin.unsafe(`CREATE DATABASE "${dbName}" ENCODING 'UTF8'`);
  } finally {
    await admin.close();
  }
  const u = new URL(baseUrl);
  u.pathname = `/${dbName}`;
  return {
    dbName,
    url: u.toString(),
    async drop() {
      const cleanup = new SQL(parsePostgresUrl(baseUrl));
      try {
        await cleanup.unsafe(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}' AND pid <> pg_backend_pid()`,
        );
        await cleanup.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`);
      } finally {
        await cleanup.close();
      }
    },
  };
}

interface Session {
  cookie: string;
  sessionToken: string;
  guard: string;
}

async function sendReq(
  baseUrl: string,
  method: string,
  path: string,
  opts: {
    host?: string;
    origin?: string;
    session?: Session;
    body?: unknown;
    rawBody?: Uint8Array;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; headers: Headers; body: any; text: string }> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.host !== undefined) headers.host = opts.host;
  if (opts.origin !== undefined) headers.origin = opts.origin;
  if (opts.session !== undefined) {
    headers.cookie = opts.session.cookie;
    if (method !== "GET" && method !== "HEAD") headers["x-atom-guard"] = opts.session.guard;
  }
  let body: string | Uint8Array | undefined;
  if (opts.rawBody !== undefined) {
    body = opts.rawBody;
  } else if (opts.body !== undefined) {
    if (headers["content-type"] === undefined) headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(`${baseUrl}${path}`, { method, headers, body: body as never, redirect: "manual" });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = text === "" ? null : JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: res.status, headers: res.headers, body: parsed, text };
}

function parseSessionCookies(headers: Headers, cookieName: string, guard: string): Session {
  const cookies = headers.getSetCookie?.() ?? [];
  const pairs: string[] = [];
  let sessionToken = "";
  for (const raw of cookies) {
    const first = raw.split(";")[0] ?? "";
    if (!first) continue;
    pairs.push(first);
    const eq = first.indexOf("=");
    if (eq !== -1 && first.slice(0, eq) === cookieName) {
      sessionToken = first.slice(eq + 1);
    }
  }
  return { cookie: pairs.join("; "), sessionToken, guard };
}

describe.skipIf(!HAS_CLUSTER)("CL5/CL8–CL16: 3-replica local cluster rehearsal", () => {
  test(
    "boots 3 replicas + isolated runner + local front proxy and verifies upgrade, CIDR/Host/Origin/A39, C5, ephemeral, runner Vault+CL10, and CL14 drain",
    async () => {
      const db = await createTempDb(PG_URL);
      let runner: StartedRunner | null = null;
      const replicas: Started[] = [];
      let front: StartedFront | null = null;

      try {
        const atomKeyHex = randomBytes(32).toString("hex");
        const runnerSecretHex = randomBytes(32).toString("hex");
        const storeFile = writeSecret("rehearsal.pg.url", db.url);
        const keyFile = writeSecret("rehearsal.atom.key", atomKeyHex);
        const runnerSecretFile = writeSecret("rehearsal.runner.secret", runnerSecretHex);
        const sharedFilesDir = join(tempDir, "shared-files");
        mkdirSync(sharedFilesDir, { recursive: true, mode: 0o700 });

        // 1. Start isolated `avioos runner` (zero DB/key/S3 env, distinct secret).
        const runnerLog = makeLog();
        const runnerCache = join(tempDir, "runner-cache");
        mkdirSync(runnerCache, { recursive: true, mode: 0o700 });
        runner = await startRunner(
          readRunnerSettings({
            AVIOOS_RUNNER_LISTEN: "127.0.0.1",
            AVIOOS_RUNNER_PORT: "0",
            AVIOOS_RUNNER_SECRET_FILE: runnerSecretFile,
            AVIOOS_CACHE: runnerCache,
            AVIOOS_FLOWS: "4",
            AVIOOS_FLOW_SECONDS: "10",
            AVIOOS_SHUTDOWN_SECONDS: "5",
            AVIOOS_REPLICA_ID: "runner-rehearsal-1",
          }),
          runnerLog.log,
        );

        // 2. Boot 3 Atom replicas CONCURRENTLY against the fresh PostgreSQL DB (CL5 single startup upgrade!).
        const replicaIds = ["replica-1", "replica-2", "replica-3"] as const;
        const started = await Promise.all(
          replicaIds.map(id => {
            const cacheDir = join(tempDir, `cache-${id}`);
            mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
            const settings = readSettings({
              AVIOOS_STORE_FILE: storeFile,
              AVIOOS_KEY_FILE: keyFile,
              AVIOOS_FILES: sharedFilesDir,
              AVIOOS_CACHE: cacheDir,
              AVIOOS_PORT: "0",
              AVIOOS_ORIGIN: `https://${PUBLIC_HOST}`,
              AVIOOS_HOSTS: PUBLIC_HOST,
              AVIOOS_FRONT: "127.0.0.0/8,::1/128",
              AVIOOS_GATEWAY_HOSTS: FLOW_HOST,
              AVIOOS_FLOW_RUNNER: runner!.wsUrl,
              AVIOOS_RUNNER_SECRET_FILE: runnerSecretFile,
              AVIOOS_SHUTDOWN_SECONDS: "5",
              AVIOOS_REPLICA_ID: id,
            });
            const rLog = makeLog();
            return start(settings, rLog.log, {
              flows: { lookMs: 60_000 },
              fires: { readMs: 60_000, lookMs: 60_000 },
            }).then(instance => {
              replicas.push(instance);
              return instance;
            });
          }),
        );
        const [r1, r2, r3] = started as [Started, Started, Started];

        // Start local front proxy round-robining across all 3 replicas.
        front = startLocalFront(
          started.map((r, i) => ({ id: replicaIds[i]!, port: r.port })),
          { defaultClientIp: "203.0.113.42", forwardedProto: "https" },
        );

        // --- A. CL5 & CL14: All 3 replicas + runner report live & ready even with arbitrary Host headers ---
        for (const r of replicas) {
          const live = await sendReq(`http://127.0.0.1:${r.port}`, "GET", "/health/live", { host: "10.0.0.7:4280" });
          expect(live.status).toBe(200);
          const ready = await sendReq(`http://127.0.0.1:${r.port}`, "GET", "/health/ready", { host: "10.0.0.7:4280" });
          expect(ready.status).toBe(200);
        }
        const runnerReady = await sendReq(`http://127.0.0.1:${runner.port}`, "GET", "/health/ready", {
          host: "10.0.0.9:4281",
        });
        expect(runnerReady.status).toBe(200);

        // --- B. AVIOOS_FRONT CIDR + A41 / A43 / A39 fail-closed checks ---
        // A41: non-matching Host on `/api/v1/*` returns 421.
        const badHost = await sendReq(`http://127.0.0.1:${r1.port}`, "GET", "/api/v1/health", {
          host: "evil.example:4280",
        });
        expect(badHost.status).toBe(421);

        // A39 + AVIOOS_FRONT CIDR: proxied request through trusted AVIOOS_FRONT with external
        // X-Forwarded-For (203.0.113.42) is NOT treated as loopback -> `403` on `/api/v1/setup`!
        const setupCode = r1.gate.setup?.code ?? r2.gate.setup?.code ?? r3.gate.setup?.code;
        expect(setupCode).toBeTruthy();

        const setupViaFront = await sendReq(front.url, "POST", "/api/v1/setup", {
          host: PUBLIC_HOST,
          origin: `https://${PUBLIC_HOST}`,
          body: { code: setupCode, name: "root", password: PASSWORD },
        });
        expect(setupViaFront.status).toBe(403);

        // Even with loopback Host, a trusted front's external X-Forwarded-For fails A39!
        const setupSpoofedXff = await sendReq(`http://127.0.0.1:${r1.port}`, "POST", "/api/v1/setup", {
          host: `localhost:${r1.port}`,
          headers: { "x-forwarded-for": "203.0.113.42" },
          body: { code: setupCode, name: "root", password: PASSWORD },
        });
        expect(setupSpoofedXff.status).toBe(403);

        // Complete initial setup directly on Replica 1 from loopback with loopback Host -> 201!
        const setupRes = await sendReq(`http://127.0.0.1:${r1.port}`, "POST", "/api/v1/setup", {
          host: `localhost:${r1.port}`,
          body: { code: setupCode, name: "root", password: PASSWORD },
        });
        expect(setupRes.status).toBe(201);

        // A43: mutating request with a mismatched Origin is refused (403).
        const badOrigin = await sendReq(front.url, "POST", "/api/v1/sign-in/password", {
          host: PUBLIC_HOST,
          origin: "https://attacker.example",
          body: { name: "root", password: PASSWORD },
        });
        expect(badOrigin.status).toBe(403);

        // --- C. CL9: Cross-replica `ephemeral` (sign-in on r2, A27 proof r2->r3, OW13 approval r1->r2->r3) ---
        const signInRes = await sendReq(`http://127.0.0.1:${r2.port}`, "POST", "/api/v1/sign-in/password", {
          host: PUBLIC_HOST,
          origin: `https://${PUBLIC_HOST}`,
          headers: { "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "https" },
          body: { name: "root", password: PASSWORD },
        });
        expect(signInRes.status).toBe(200);
        const adminSession = parseSessionCookies(signInRes.headers, r2.gate.cookie, String(signInRes.body.guard ?? ""));
        expect(adminSession.sessionToken).toBeTruthy();
        expect(adminSession.guard).toBeTruthy();

        // A27 proof minted on Replica 2, consumed on Replica 3 to create a vault secret!
        const rootAtom = (await r2.kernel.byUrn("user/root"))!;
        const sessionDigest = digestOf(adminSession.sessionToken);
        const proofTicket = await newProof(r2.gate, rootAtom.id, sessionDigest);
        const secretValue = "cluster-vault-secret-value-abcdef987654";
        const putVault = await sendReq(`http://127.0.0.1:${r3.port}`, "PUT", "/api/v1/vault/cluster_key", {
          host: PUBLIC_HOST,
          origin: `https://${PUBLIC_HOST}`,
          headers: { "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "https" },
          session: adminSession,
          body: { value: secretValue, proof: proofTicket.proof },
        });
        expect(putVault.status).toBe(201);

        // OW13 CLI login approval across all 3 replicas: start on r1, approve on r2, poll on r3!
        const startLogin = await sendReq(`http://127.0.0.1:${r1.port}`, "POST", "/api/v1/approvals", {
          host: PUBLIC_HOST,
          origin: `https://${PUBLIC_HOST}`,
          headers: { "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "https" },
          body: { kind: "login", name: "rehearsal-cli", permissions: ["atom.get"] },
        });
        expect(startLogin.status).toBe(201);
        const { id: approvalId, code: approvalCode, secret: pollSecret } = startLogin.body;

        const proofApprove = await newProof(r2.gate, rootAtom.id, sessionDigest);
        const approveLogin = await sendReq(
          `http://127.0.0.1:${r2.port}`,
          "POST",
          `/api/v1/approvals/${approvalId}/allow`,
          {
            host: PUBLIC_HOST,
            origin: `https://${PUBLIC_HOST}`,
            headers: { "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "https" },
            session: adminSession,
            body: { verify: approvalCode, proof: proofApprove.proof },
          },
        );
        expect(approveLogin.status).toBe(200);

        const pollLogin = await sendReq(
          `http://127.0.0.1:${r3.port}`,
          "POST",
          `/api/v1/approvals/${approvalId}/poll`,
          {
            host: PUBLIC_HOST,
            origin: `https://${PUBLIC_HOST}`,
            headers: { "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "https" },
            body: { secret: pollSecret },
          },
        );
        expect(pollLogin.status).toBe(200);
        expect(typeof pollLogin.body.token).toBe("string");
        expect((pollLogin.body.token as string).startsWith("atom_")).toBe(true);

        // --- D. C5: Gap-free change ordering under 30 concurrent writers across all 3 replicas ---
        const userDirs = (await r1.kernel.byUrn("userdirs"))!;
        const userDir = (await r1.kernel.child(userDirs.id, rootAtom.id))!;
        const folderRes = await sendReq(front.url, "POST", "/api/v1/atoms", {
          host: PUBLIC_HOST,
          origin: `https://${PUBLIC_HOST}`,
          session: adminSession,
          body: { parent_id: userDir.id, doc: { name: "c5-rehearsal-folder", type: "atom.folder" } },
        });
        expect(folderRes.status).toBe(201);
        const folderId = folderRes.body.id as Id;

        const beforeChanges = await sendReq(`http://127.0.0.1:${r1.port}`, "GET", "/api/v1/changes?after=0&limit=1000", {
          host: PUBLIC_HOST,
          headers: { "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "https" },
          session: adminSession,
        });
        expect(beforeChanges.status).toBe(200);
        const startCursor = beforeChanges.body.last as number;

        const writeTasks: Array<Promise<{ status: number; body: any }>> = [];
        for (let i = 0; i < 30; i++) {
          const targetReplica = replicas[i % 3]!;
          writeTasks.push(
            sendReq(`http://127.0.0.1:${targetReplica.port}`, "POST", "/api/v1/atoms", {
              host: PUBLIC_HOST,
              origin: `https://${PUBLIC_HOST}`,
              headers: { "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "https" },
              session: adminSession,
              body: { parent_id: folderId, doc: { name: `item-${i}`, type: "atom.folder" } },
            }),
          );
        }
        const writeResults = await Promise.all(writeTasks);
        const badWrites = writeResults.filter(res => res.status !== 201);
        expect(badWrites.map(r => ({ status: r.status, body: r.body }))).toEqual([]);
        const createdIds = new Set(writeResults.map(res => res.body.id as string));
        expect(createdIds.size).toBe(30);

        const afterChanges = await sendReq(
          `http://127.0.0.1:${r3.port}`,
          "GET",
          `/api/v1/changes?after=${startCursor}&limit=100`,
          {
            host: PUBLIC_HOST,
            headers: { "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "https" },
            session: adminSession,
          },
        );
        expect(afterChanges.status).toBe(200);
        const nums = (afterChanges.body.changes as Array<{ number: number; id: string }>).map(c => c.number);
        expect(nums.length).toBeGreaterThanOrEqual(30);
        // Strictly contiguous, gap-free C5 sequence!
        for (let i = 0; i < nums.length; i++) {
          expect(nums[i]).toBe(startCursor + 1 + i);
        }
        const changeIds = new Set((afterChanges.body.changes as Array<{ id: string }>).map(c => c.id));
        for (const id of createdIds) expect(changeIds.has(id)).toBe(true);

        // --- E. CL11/CL12/CL10: Isolated `avioos runner` + Vault secret + cluster `process_state` ---
        const sent = archive([
          { path: FILE, content: REHEARSAL_ENGINE },
          { path: "package/package.json", content: JSON.stringify({ name: PKG, version: "1.0.0" }) },
        ]);
        // Upload archive on Replica 1, publish & allow with Vault secret on Replica 2!
        const up = await sendReq(`http://127.0.0.1:${r1.port}`, "PUT", `/api/v1/registry/${PKG}/files/${sent.digest}`, {
          host: PUBLIC_HOST,
          origin: `https://${PUBLIC_HOST}`,
          headers: {
            "content-type": "application/gzip",
            "x-forwarded-for": "203.0.113.42",
            "x-forwarded-proto": "https",
          },
          session: adminSession,
          rawBody: sent.bytes,
        });
        expect([200, 201]).toContain(up.status);

        const pub = await sendReq(`http://127.0.0.1:${r2.port}`, "PUT", `/api/v1/registry/${PKG}/1.0.0`, {
          host: PUBLIC_HOST,
          origin: `https://${PUBLIC_HOST}`,
          headers: { "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "https" },
          session: adminSession,
          body: {
            kind: "fnet.flow",
            doc: { secrets: ["cluster_key"] },
            files: { build: sent.digest },
          },
        });
        expect([200, 201]).toContain(pub.status);

        const proofAllow = await newProof(r2.gate, rootAtom.id, sessionDigest);
        const allow = await sendReq(`http://127.0.0.1:${r2.port}`, "PUT", `/api/v1/registry/${PKG}/1.0.0/runs`, {
          host: PUBLIC_HOST,
          origin: `https://${PUBLIC_HOST}`,
          headers: { "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "https" },
          session: adminSession,
          body: {
            runs: true,
            file: FILE,
            flows: ["secret_check", "slow"],
            secrets: { cluster_key: "cluster_key" },
            proof: proofAllow.proof,
          },
        });
        expect(allow.status).toBe(200);

        // Configure gateway host + flow addresses on Replica 3.
        const gwRoot = (await r3.kernel.byUrn("gateway"))!;
        const mkHost = await sendReq(`http://127.0.0.1:${r3.port}`, "POST", "/api/v1/atoms", {
          host: PUBLIC_HOST,
          origin: `https://${PUBLIC_HOST}`,
          headers: { "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "https" },
          session: adminSession,
          body: { parent_id: gwRoot.id, doc: { name: FLOW_HOST, type: "gateway.host" } },
        });
        expect(mkHost.status).toBe(201);
        const hostId = mkHost.body.id as Id;
        for (const f of ["secret_check", "slow"]) {
          const mkAddr = await sendReq(`http://127.0.0.1:${r3.port}`, "POST", "/api/v1/atoms", {
            host: PUBLIC_HOST,
            origin: `https://${PUBLIC_HOST}`,
            headers: { "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "https" },
            session: adminSession,
            body: {
              parent_id: hostId,
              doc: {
                name: f,
                type: "gateway.address",
                serves: { flow: { of: PKG, version: "1.0.0", flow: f, methods: ["POST"] } },
              },
            },
          });
          expect(mkAddr.status).toBe(201);
        }

        // Invoke `/secret_check` 3 times through the front proxy so ALL 3 replicas dispatch to the shared isolated runner!
        const seenReplicas = new Set<string>();
        for (let i = 0; i < 3; i++) {
          const flowRes = await sendReq(front.url, "POST", "/secret_check", {
            host: FLOW_HOST,
            origin: `https://${FLOW_HOST}`,
            body: { name: "cluster_key" },
          });
          expect(flowRes.status).toBe(200);
          expect(flowRes.body.present).toBe(true);
          expect(flowRes.body.digest).toBe(sha256(secretValue));
          expect(flowRes.body.hasAvioosEnv).toBe(false);
          const rep = flowRes.headers.get("x-rehearsal-replica");
          if (rep) seenReplicas.add(rep);
        }
        expect(seenReplicas.size).toBe(3);

        // Flush cluster `process_state` and verify `GET /api/v1/activity/processes` reports `runner:runner-rehearsal-1`!
        await Promise.all(replicas.map(r => r.processStateSync.flushNow()));
        const actProc = await sendReq(`http://127.0.0.1:${r3.port}`, "GET", "/api/v1/activity/processes", {
          host: PUBLIC_HOST,
          headers: { "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "https" },
          session: adminSession,
        });
        expect(actProc.status).toBe(200);
        expect(actProc.body.scope).toBe("cluster");
        const runnerRow = (actProc.body.replicas as Array<{ replica: string }>).find(
          row => row.replica === "runner:runner-rehearsal-1",
        );
        expect(runnerRow).toBeDefined();
        const runnerProcs = (actProc.body.processes as Array<{ replica: string; file: string }>).filter(
          p => p.replica === "runner:runner-rehearsal-1",
        );
        expect(runnerProcs.length).toBeGreaterThanOrEqual(1);
        expect(runnerProcs[0]!.file).toBe(FILE);
        expect("pid" in runnerProcs[0]!).toBe(false);

        // --- F. CL14: Graceful readiness drain on Replica 1 while Replicas 2 & 3 continue serving ---
        const slowInFlight = sendReq(`http://127.0.0.1:${r1.port}`, "POST", "/slow", {
          host: FLOW_HOST,
          origin: `https://${FLOW_HOST}`,
          headers: { "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "https" },
          body: { ms: 350 },
        });
        await new Promise(r => setTimeout(r, 80));

        // Begin stopping Replica 1 and remove it from front rotation.
        front.targets[0]!.active = false;
        const stopR1 = r1.stop();

        // Replica 1's `/health/ready` flips to `503` IMMEDIATELY while the in-flight flow finishes cleanly!
        const r1ReadyDraining = await sendReq(`http://127.0.0.1:${r1.port}`, "GET", "/health/ready", {
          host: "10.0.0.7:4280",
        });
        expect(r1ReadyDraining.status).toBe(503);

        const slowDone = await slowInFlight;
        expect(slowDone.status).toBe(200);
        expect(slowDone.body.drained).toBe(true);
        await stopR1;

        // Replicas 2 & 3 continue serving through the front proxy without interruption!
        for (let i = 0; i < 2; i++) {
          const stillUp = await sendReq(front.url, "POST", "/secret_check", {
            host: FLOW_HOST,
            origin: `https://${FLOW_HOST}`,
            body: { name: "cluster_key" },
          });
          expect(stillUp.status).toBe(200);
          expect(stillUp.body.digest).toBe(sha256(secretValue));
          expect(stillUp.headers.get("x-rehearsal-replica")).not.toBe("replica-1");
        }
      } finally {
        await Promise.allSettled([
          ...(front !== null ? [front.stop()] : []),
          ...replicas.map(r => r.stop()),
          ...(runner !== null ? [runner.stop(0)] : []),
        ]);
        try {
          await db.drop();
        } catch {
          // Best-effort cleanup of temp PostgreSQL database.
        }
      }
    },
    60_000,
  );
});
