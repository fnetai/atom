// DI5: daily profile logs roll over at UTC midnight on a long-running Atom without restart,
// record metadata-only operational events (IDs / versions / reasons only), and never leak
// secrets, keys, request bodies, or user-authored names.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import { openFlows, POOL_LOG_MAX_PER_WINDOW, POOL_LOG_WINDOW_MS } from "./flows/pool";
import { openUnpacked } from "./gateway/unpacked";
import { dailyLogger, readDailyLogs } from "./logs";
import { openFiles } from "./registry/files/folder";
import { archive } from "./registry/files/testing";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";

const ADMIN_PASS = "SECRET-ADMIN-PASS-0001-long-enough";
const HOST_FILE = "package/dist/index.js";
const FLOW_CODE = `export default class Engine { flow() { return { run: async params => ({ ok: true, echo: params?.secret ?? null }) }; } }\n`;

interface Session {
  cookie: string;
  guard: string;
}

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

async function ask(
  atom: Started,
  method: string,
  path: string,
  options: { body?: unknown; session?: Session; host?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any; headers: Headers }> {
  const headers: Record<string, string> = {
    host: options.host === undefined ? `localhost:${atom.port}` : `${options.host}:${atom.port}`,
    ...options.headers,
  };
  const raw = options.body instanceof Uint8Array;
  if (options.body !== undefined && !raw) headers["content-type"] = "application/json";
  if (options.session) {
    headers.origin = atom.origin;
    headers.cookie = options.session.cookie;
    if (method !== "GET" && headers["x-atom-guard"] === undefined) headers["x-atom-guard"] = options.session.guard;
  }
  const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : raw ? (options.body as never) : JSON.stringify(options.body),
  });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers };
}

describe("DI5: daily profile logs UTC-midnight rollover & metadata-only operational events", () => {
  test("rolls over across UTC midnight without restart and logs only metadata-only IDs/versions/reasons", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atom-daily-logs-"));
    dirs.push(dir);
    const logsDir = join(dir, "logs");

    let currentDay = new Date("2026-12-20T23:59:50.000Z");
    let setupCode = "";
    const fileLog = dailyLogger(logsDir, { now: () => currentDay, echo: false });
    const log = {
      info(line: string) {
        if (line.startsWith("the setup code: ")) setupCode = line.slice("the setup code: ".length).trim();
        fileLog.info(line);
      },
      error(line: string, error?: unknown) {
        fileLog.error(line, error);
      },
    };

    const settings = testSettings({
      AVIOOS_STORE: join(dir, "atom.db"),
      AVIOOS_FILES: join(dir, "files"),
      AVIOOS_KEY_FILE: join(dir, "atom.key"),
      AVIOOS_LOGS: logsDir,
      AVIOOS_PORT: "0",
      AVIOOS_GATEWAY_HOSTS: "site.example.test",
    });

    const atom = await start(settings, log, { terminal: true });
    try {
      expect(setupCode.length).toBeGreaterThan(0);

      // Day 1 file exists with owner-only 0600 mode inside 0700 logs/ dir and never stores the setup code.
      const day1Files = readdirSync(logsDir).filter(f => f.endsWith(".log")).sort();
      expect(day1Files).toEqual(["2026-12-20.log"]);
      expect(statSync(logsDir).mode & 0o777).toBe(0o700);
      expect(statSync(join(logsDir, "2026-12-20.log")).mode & 0o777).toBe(0o600);
      expect(readFileSync(join(logsDir, "2026-12-20.log"), "utf8")).not.toContain(setupCode);

      // Set up admin on Day 1.
      const setupRes = await ask(atom, "POST", "/api/v1/setup", {
        body: { code: setupCode, name: "owner", password: ADMIN_PASS },
      });
      expect(setupRes.status).toBe(201);
      const cookie = setupRes.headers
        .getSetCookie()
        .find(set => !/^(__Host-)?avioos-known/.test(set))!
        .split(";")[0]!;
      const session: Session = { cookie, guard: setupRes.body.guard };

      // Advance clock across UTC midnight WITHOUT restarting Atom.
      currentDay = new Date("2026-12-21T00:00:05.000Z");

      // 1. Registry: publish 1.0.0 & 2.0.0, let 1.0.0 run, yank/unyank 1.0.0, withdraw 2.0.0.
      const { bytes: tgz, digest } = archive([{ path: HOST_FILE, content: FLOW_CODE }]);
      const up1 = await ask(atom, "PUT", `/api/v1/registry/@secretscope/secretpkg/files/${digest}`, {
        session,
        body: tgz,
        headers: { "content-type": "application/gzip" },
      });
      expect(up1.status).toBe(201);

      const pub1 = await ask(atom, "PUT", "/api/v1/registry/@secretscope/secretpkg/1.0.0", {
        session,
        body: { kind: "fnet.flow", doc: {}, files: { build: digest } },
      });
      expect(pub1.status).toBe(201);
      const entryId: Id = pub1.body.entry.id;

      const let1 = await ask(atom, "PUT", "/api/v1/registry/@secretscope/secretpkg/1.0.0/runs", {
        session,
        body: { runs: true, file: HOST_FILE, flows: ["echo"], current: ADMIN_PASS },
      });
      expect(let1.status).toBe(200);

      const yank1 = await ask(atom, "PUT", "/api/v1/registry/@secretscope/secretpkg/1.0.0/yanked", {
        session,
        body: { yanked: true },
      });
      expect(yank1.status).toBe(200);

      const unyank1 = await ask(atom, "PUT", "/api/v1/registry/@secretscope/secretpkg/1.0.0/yanked", {
        session,
        body: { yanked: false },
      });
      expect(unyank1.status).toBe(200);

      const up2 = await ask(atom, "PUT", `/api/v1/registry/@secretscope/secretpkg/files/${digest}`, {
        session,
        body: tgz,
        headers: { "content-type": "application/gzip" },
      });
      expect(up2.status).toBe(200);
      const pub2 = await ask(atom, "PUT", "/api/v1/registry/@secretscope/secretpkg/2.0.0", {
        session,
        body: { kind: "fnet.flow", doc: {}, files: { build: digest } },
      });
      expect(pub2.status).toBe(201);
      const withdraw2 = await ask(atom, "PUT", "/api/v1/registry/@secretscope/secretpkg/2.0.0/withdrawn", {
        session,
        body: { withdrawn: true },
      });
      expect(withdraw2.status).toBe(200);

      // 2. Flow process started & stopped (changed when runs: false is applied).
      const gatewayRoot = (await atom.kernel.byUrn("gateway"))!.id;
      const hostAtom = await ask(atom, "POST", "/api/v1/atoms", {
        session,
        body: { parent_id: gatewayRoot, doc: { name: "site.example.test", type: "gateway.host" } },
      });
      expect(hostAtom.status).toBe(201);
      const addrAtom = await ask(atom, "POST", "/api/v1/atoms", {
        session,
        body: {
          parent_id: hostAtom.body.id,
          doc: {
            name: "run",
            type: "gateway.address",
            serves: { flow: { of: "@secretscope/secretpkg", version: "1.0.0", flow: "echo", methods: ["POST"] } },
          },
        },
      });
      expect(addrAtom.status).toBe(201);

      const flowTok = await ask(atom, "POST", "/api/v1/me/tokens", {
        session,
        body: { current: ADMIN_PASS, name: "SECRET-FLOW-KEY-333", permissions: ["address.open"], atoms: null },
      });
      expect(flowTok.status).toBe(201);
      const flowTokToken: string = flowTok.body.token;

      const flowRes = await ask(atom, "POST", "/run", {
        host: "site.example.test",
        headers: { authorization: `Bearer ${flowTokToken}` },
        body: { secret: "SECRET-REQUEST-BODY-444" },
      });
      expect(flowRes.status).toBe(200);

      const stopRun = await ask(atom, "PUT", "/api/v1/registry/@secretscope/secretpkg/1.0.0/runs", {
        session,
        body: { runs: false },
      });
      expect(stopRun.status).toBe(200);
      await atom.flows.look();

      // Re-enable runs briefly so trigger validation passes cleanly.
      const letAgain = await ask(atom, "PUT", "/api/v1/registry/@secretscope/secretpkg/1.0.0/runs", {
        session,
        body: { runs: true, file: HOST_FILE, flows: ["echo"], current: ADMIN_PASS },
      });
      expect(letAgain.status).toBe(200);

      // 3. Trigger created / updated / removed (ID only — never name or params).
      const triggersRoot = (await atom.kernel.byUrn("triggers"))!.id;
      const trigCreated = await ask(atom, "POST", "/api/v1/atoms", {
        session,
        body: {
          parent_id: triggersRoot,
          doc: {
            name: "SECRET-TRIGGER-NAME-999",
            type: "trigger",
            every: 60,
            runs: {
              of: "@secretscope/secretpkg",
              version: "1.0.0",
              flow: "echo",
              params: { apiKey: "SECRET-TRIGGER-PARAM-888" },
            },
            off: true,
          },
        },
      });
      expect(trigCreated.status).toBe(201);
      const triggerId: Id = trigCreated.body.id;

      const trigUpdated = await ask(atom, "PATCH", `/api/v1/atoms/${triggerId}`, {
        session,
        body: {
          doc: {
            ...trigCreated.body.doc,
            off: false,
          },
        },
      });
      expect(trigUpdated.status).toBe(200);

      const trigRemoved = await ask(atom, "DELETE", `/api/v1/atoms/${triggerId}`, { session });
      expect(trigRemoved.status).toBe(200);

      // 4. Agent created / stopped / started / key created & revoked / removed (IDs only).
      const agCreated = await ask(atom, "POST", "/api/v1/me/agents", {
        session,
        body: {
          current: ADMIN_PASS,
          name: "SECRET-AGENT-NAME-777",
          permissions: ["atom.get"],
          atoms: null,
          key_name: "SECRET-AGENT-KEY-LABEL-666",
        },
      });
      expect(agCreated.status).toBe(201);
      const agentId: Id = agCreated.body.id;
      const agentKeyId1: Id = agCreated.body.key.id;
      const agentKeyToken1: string = agCreated.body.key.token;

      const agStopped = await ask(atom, "POST", `/api/v1/me/agents/${agentId}/stop`, { session });
      expect(agStopped.status).toBe(200);
      // Idempotent second stop emits no duplicate log line.
      const agStoppedAgain = await ask(atom, "POST", `/api/v1/me/agents/${agentId}/stop`, { session });
      expect(agStoppedAgain.status).toBe(200);

      const agStarted = await ask(atom, "POST", `/api/v1/me/agents/${agentId}/start`, {
        session,
        body: { current: ADMIN_PASS },
      });
      expect(agStarted.status).toBe(200);
      // Idempotent second start emits no duplicate log line.
      const agStartedAgain = await ask(atom, "POST", `/api/v1/me/agents/${agentId}/start`, {
        session,
        body: { current: ADMIN_PASS },
      });
      expect(agStartedAgain.status).toBe(200);

      const agKey2 = await ask(atom, "POST", `/api/v1/me/agents/${agentId}/keys`, {
        session,
        body: { current: ADMIN_PASS, name: "SECRET-AGENT-KEY-2-667" },
      });
      expect(agKey2.status).toBe(201);
      const agentKeyId2: Id = agKey2.body.id;
      const agentKeyToken2: string = agKey2.body.token;

      const agKeyRevoked = await ask(atom, "DELETE", `/api/v1/me/agents/${agentId}/keys/${agentKeyId2}`, { session });
      expect(agKeyRevoked.status).toBe(200);

      const agRemoved = await ask(atom, "DELETE", `/api/v1/me/agents/${agentId}`, { session });
      expect(agRemoved.status).toBe(200);

      // 5. Program key created & revoked (IDs only).
      const progKey = await ask(atom, "POST", "/api/v1/me/tokens", {
        session,
        body: { current: ADMIN_PASS, name: "SECRET-PROGRAM-KEY-LABEL-555", permissions: ["atom.get"], atoms: null },
      });
      expect(progKey.status).toBe(201);
      const progKeyId: Id = progKey.body.id;
      const progKeyToken: string = progKey.body.token;

      const progKeyRevoked = await ask(atom, "DELETE", `/api/v1/me/tokens/${progKeyId}`, { session });
      expect(progKeyRevoked.status).toBe(200);

      // Verify Day 2 file rolled over automatically with 0600 mode WITHOUT restarting Atom.
      const allFiles = readdirSync(logsDir).filter(f => f.endsWith(".log")).sort();
      expect(allFiles).toEqual(["2026-12-20.log", "2026-12-21.log"]);
      expect(statSync(join(logsDir, "2026-12-21.log")).mode & 0o777).toBe(0o600);

      const day2Raw = readFileSync(join(logsDir, "2026-12-21.log"), "utf8");
      const day2Entries = readDailyLogs(logsDir, 500).filter(e => e.at?.startsWith("2026-12-21"));
      const msgs = day2Entries.map(e => e.message);

      expect(msgs).toContain(`registry: published ${entryId}@1.0.0`);
      expect(msgs).toContain(`registry: let run ${entryId}@1.0.0`);
      expect(msgs).toContain(`registry: yanked ${entryId}@1.0.0`);
      expect(msgs).toContain(`registry: unyanked ${entryId}@1.0.0`);
      expect(msgs).toContain(`registry: published ${entryId}@2.0.0`);
      expect(msgs).toContain(`registry: withdrawn ${entryId}@2.0.0`);
      expect(msgs).toContain(`flow process started: ${entryId}@1.0.0`);
      expect(msgs).toContain(`flow process stopped: ${entryId}@1.0.0 reason=changed`);
      expect(msgs).toContain(`registry: stopped running ${entryId}@1.0.0`);
      expect(msgs).toContain(`trigger created: id=${triggerId}`);
      expect(msgs).toContain(`trigger updated: id=${triggerId}`);
      expect(msgs).toContain(`trigger removed: id=${triggerId}`);
      expect(msgs).toContain(`agent created: id=${agentId}`);
      expect(msgs).toContain(`agent key created: agent=${agentId} id=${agentKeyId1}`);
      expect(msgs).toContain(`agent stopped: id=${agentId}`);
      expect(msgs.filter(m => m === `agent stopped: id=${agentId}`).length).toBe(1);
      expect(msgs).toContain(`agent started: id=${agentId}`);
      expect(msgs.filter(m => m === `agent started: id=${agentId}`).length).toBe(1);
      expect(msgs).toContain(`agent key created: agent=${agentId} id=${agentKeyId2}`);
      expect(msgs).toContain(`agent key revoked: agent=${agentId} id=${agentKeyId2}`);
      expect(msgs).toContain(`agent removed: id=${agentId}`);
      expect(msgs).toContain(`key created: id=${progKeyId}`);
      expect(msgs).toContain(`key revoked: id=${progKeyId}`);

      // Strict metadata-only hygiene: ZERO secrets, keys, passwords, bodies, or user-authored names in any log file!
      const combinedLogs = readFileSync(join(logsDir, "2026-12-20.log"), "utf8") + "\n" + day2Raw;
      for (const forbidden of [
        setupCode,
        ADMIN_PASS,
        flowTokToken,
        agentKeyToken1,
        agentKeyToken2,
        progKeyToken,
        "SECRET-FLOW-KEY-333",
        "SECRET-TRIGGER-NAME-999",
        "SECRET-TRIGGER-PARAM-888",
        "SECRET-AGENT-NAME-777",
        "SECRET-AGENT-KEY-LABEL-666",
        "SECRET-AGENT-KEY-2-667",
        "SECRET-PROGRAM-KEY-LABEL-555",
        "SECRET-REQUEST-BODY-444",
        "secretscope",
        "secretpkg",
      ]) {
        expect(combinedLogs).not.toContain(forbidden);
      }
    } finally {
      await atom.stop();
    }
  }, 30_000);

  test("dailyLogger strips ANSI/control chars and Unicode line separators and refuses symlinked log directories", () => {
    const dir = mkdtempSync(join(tmpdir(), "atom-log-sanitize-"));
    dirs.push(dir);
    const logsDir = join(dir, "logs");
    const fixed = new Date("2026-12-21T01:02:03.000Z");
    const logger = dailyLogger(logsDir, { now: () => fixed, echo: false });
    logger.info("hello\x1b[31mRED\x07\r\nnext\u2028line\u2029end\x9b2J");
    const entries = readDailyLogs(logsDir);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.message).toBe("hello[31mRED next line end2J");

    // Symlinked logs dir is refused by dailyLogger (never followed).
    const realTarget = join(dir, "real-target");
    mkdirSync(realTarget, { mode: 0o700 });
    const symLogs = join(dir, "sym-logs");
    symlinkSync(realTarget, symLogs);
    expect(() => dailyLogger(symLogs, { now: () => fixed, echo: false })).toThrow("log directory is not a directory");
  });

  test("flow pool lifecycle logging is non-fatal on a throwing logger and rate-limits eviction thrashing", async () => {
    const files = openFiles(null);
    const putArchive = async (digest: string, bytes: Uint8Array) => {
      const inc = files.begin();
      inc.write(bytes);
      inc.finish();
      await files.keep(inc, digest);
    };
    const { bytes: tgzA, digest: digA } = archive([{ path: HOST_FILE, content: FLOW_CODE }]);
    const { bytes: tgzB, digest: digB } = archive([{ path: HOST_FILE, content: `${FLOW_CODE}// b\n` }]);
    await putArchive(digA, tgzA);
    await putArchive(digB, tgzB);
    const unpacked = openUnpacked(files, null, { all: 16 * 1024 * 1024, one: 4 * 1024 * 1024, free: 0, keepMs: 60_000, atOnce: 4, now: () => Date.now() });

    // 1. Throwing logger never breaks flow runs or leaks processes.
    const throwingPool = openFlows({
      most: 2,
      readyMs: 10_000,
      seconds: 10,
      folder: null,
      unpacked,
      still: () => true,
      now: () => Date.now(),
      log: {
        info() {
          throw new Error("EPIPE");
        },
        error() {
          throw new Error("EPIPE");
        },
      },
    });
    try {
      const out = await throwingPool.run(
        { digest: digA, file: HOST_FILE, scope: "@acme", entry: "entryA" as Id, version: "1.0.0", still: () => true },
        { flow: "echo", params: {}, request: { method: "POST", path: [], query: {} }, run: { id: "r1", key: "k1", leg: 1, again: 0 }, ends: Date.now() + 60_000 },
      );
      expect(out.kind).toBe("value");
    } finally {
      await throwingPool.stop();
    }

    // 2. Eviction thrashing is capped at POOL_LOG_MAX_PER_WINDOW per minute and emits a suppression summary after the window resets.
    let fakeNow = 1_700_000_000_000;
    const poolLines: string[] = [];
    const cappedPool = openFlows({
      most: 1,
      readyMs: 10_000,
      seconds: 10,
      folder: null,
      unpacked,
      still: () => true,
      now: () => fakeNow,
      log: {
        info(line) {
          poolLines.push(line);
        },
        error(line) {
          poolLines.push(line);
        },
      },
    });
    try {
      // Alternate A and B enough times to exceed POOL_LOG_MAX_PER_WINDOW (each switch emits evicted + started = 2 lines).
      const iterations = Math.ceil(POOL_LOG_MAX_PER_WINDOW / 2) + 4;
      for (let i = 0; i < iterations; i++) {
        const useA = i % 2 === 0;
        const res = await cappedPool.run(
          { digest: useA ? digA : digB, file: HOST_FILE, scope: "@acme", entry: (useA ? "entryA" : "entryB") as Id, version: "1.0.0", still: () => true },
          { flow: "echo", params: {}, request: { method: "POST", path: [], query: {} }, run: { id: `r-${i}`, key: `k-${i}`, leg: 1, again: 0 }, ends: fakeNow + 60_000 },
        );
        expect(res.kind).toBe("value");
      }
      expect(poolLines.length).toBe(POOL_LOG_MAX_PER_WINDOW);
      // Advance past the 1-minute window and trigger one more eviction: suppression count is reported once.
      fakeNow += POOL_LOG_WINDOW_MS + 1;
      const afterWindow = await cappedPool.run(
        { digest: iterations % 2 === 0 ? digA : digB, file: HOST_FILE, scope: "@acme", entry: (iterations % 2 === 0 ? "entryA" : "entryB") as Id, version: "1.0.0", still: () => true },
        { flow: "echo", params: {}, request: { method: "POST", path: [], query: {} }, run: { id: "r-after", key: "k-after", leg: 1, again: 0 }, ends: fakeNow + 60_000 },
      );
      expect(afterWindow.kind).toBe("value");
      expect(poolLines.some(l => /^flow process log suppressed: count=\d+$/.test(l))).toBe(true);
    } finally {
      await cappedPool.stop();
    }
  }, 30_000);
});
