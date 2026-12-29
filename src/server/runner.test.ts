// CL10, CL11, CL12, CL14, CL15, CL16 (.justai/expert/contract/the-cloud.md):
// Isolated `avioos runner` service, credential wall, mutual challenge-response WebSocket auth,
// SHA-256-verified on-miss bundle push, Atom-server-only `legToken` Vault secret callbacks
// (VT6, VT7, VT8), F4/VT6 `{ kind: "evict" }`, AC3 cooperative abort, F6/F10/F11/CL12 error
// mapping, <= 20 s heartbeats & zero idle timers (DI14), CL14 graceful drain, and real subprocess.

import { afterAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError, type Id } from "../../contract/model";
import { dispatch } from "../cli/dispatch";
import type { Kernel } from "../kernel/kernel";
import { spawn, type SpawnedProcess } from "../process/spawn";
import type { Asker } from "./asker";
import { archive } from "./registry/files/testing";
import { openRemoteFlows } from "./runner/client";
import {
  AUTH_WINDOW_MS,
  decodeBundleFrame,
  deriveLegTokenKey,
  encodeBundleFrame,
  mintLegToken,
  parseFlowRunnerUrl,
  RUNNER_PROTOCOL_VERSION,
  sha256Hex,
  signClientAuth,
  signServerAuth,
  verifyClientAuth,
  verifyLegToken,
  verifyServerAuth,
} from "./runner/protocol";
import { startRunner, type StartedRunner } from "./runner/server";
import { readRunnerSettings } from "./runner/settings";
import type { Log } from "./serve";
import { readSettings } from "./settings";
import { standingAskers } from "./testing/askers";
import { start, type Started } from "./start";
import type { Unpacked } from "./gateway/unpacked";

const tempRoot = mkdtempSync(join(tmpdir(), "atom-runner-test-"));
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

const RUNNER_SECRET_HEX = randomBytes(32).toString("hex");
const OTHER_SECRET_HEX = randomBytes(32).toString("hex");
const ATOM_KEY_HEX = randomBytes(32).toString("hex");
const FILE = "package/dist/host/esm/index.js";
const PKG = "@acme/remote-flows";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

function writeSecretFile(name: string, content: string, mode = 0o600): string {
  const path = join(tempRoot, name);
  writeFileSync(path, content, { mode });
  chmodSync(path, mode);
  return path;
}

const makeLog = (): { log: Log; lines: string[]; errors: string[] } => {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    lines,
    errors,
    log: {
      info: msg => lines.push(msg),
      error: msg => errors.push(msg),
    },
  };
};

const ENGINE = `
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hash = s => createHash("sha256").update(s).digest("hex");
export default class Engine {
  constructor(context) {
    this.context = context;
  }
  flow(name) {
    const ctx = this.context;
    const flows = {
      echo: async params => ({
        ok: true,
        params,
        pid: process.pid,
        envKeys: Object.keys(process.env).sort(),
      }),
      slow: async params => {
        await sleep(params.ms ?? 300);
        return { waited: true, pid: process.pid };
      },
      stubborn: async () => {
        process.on("SIGTERM", () => {});
        return { pid: process.pid };
      },
      detached_stubborn: async () => {
        const c = spawn("/bin/sh", ["-c", "trap '' TERM; while :; do sleep 1; done"], {
          stdio: "ignore",
          detached: true,
        });
        c.unref();
        return { pid: c.pid };
      },
      heed: async () =>
        await new Promise(resolve => {
          ctx.signal.addEventListener("abort", () => resolve({ aborted: true, pid: process.pid }));
        }),
      heed_secret_on_abort: async params =>
        await new Promise(resolve => {
          ctx.signal.addEventListener("abort", async () => {
            try {
              const val = await ctx.secret(params.name);
              resolve({ leakedAfterAbort: val !== undefined });
            } catch {
              resolve({ rejectedAfterAbort: true });
            }
          });
        }),
      secret_hash: async params => {
        const val = await ctx.secret(params.name);
        return { present: val !== undefined, digest: val === undefined ? null : hash(val), pid: process.pid };
      },
      secret_leak: async params => {
        const val = await ctx.secret(params.name);
        return { leaked: "prefix-" + val + "-suffix" };
      },
      secret_many_caught: async params => {
        for (let i = 0; i < params.count; i++) {
          try {
            await ctx.secret(params.name);
          } catch {
            // Swallow rejection to verify Atom fails the leg outside the process (VT6).
          }
        }
        return { ok: true };
      },
    };
    if (!Object.hasOwn(flows, name)) throw new Error("No flow named " + name);
    return { run: flows[name] };
  }
}
`;

const SECOND_ENGINE = `
const sleep = ms => new Promise(r => setTimeout(r, ms));
export default class Engine {
  flow() {
    return {
      run: async params => {
        if (params.ms) await sleep(params.ms);
        return { second: true, pid: process.pid };
      },
    };
  }
}
`;

const FLOW_LIST = ["echo", "stubborn", "detached_stubborn", "slow", "heed", "heed_secret_on_abort", "secret_hash", "secret_leak", "secret_many_caught"];

const testedAsker = (of: () => Kernel) =>
  (async (req: Request): Promise<Asker> => {
    const as = req.headers.get("x-test-as");
    if (as !== null) {
      return {
        user: as,
        how: "token",
        scope: {
          token: "test-token",
          atoms: null,
          permissions: ["atom.get", "atom.create", "atom.update", "atom.remove", "address.open", "flow.run", "vault.read", "vault.write", "system.get", "system.put"],
        },
      };
    }
    return { user: (await of().byUrn("user/guest"))!.id, how: "guest" };
  }) as unknown as (req: Request) => Asker;

async function api(
  atom: Started,
  method: string,
  path: string,
  opts: { host?: string; as?: Id; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any; text: string; headers: Headers }> {
  const headers: Record<string, string> = {
    host: opts.host ? `${opts.host}:${atom.port}` : `localhost:${atom.port}`,
    ...opts.headers,
  };
  if (opts.as !== undefined) headers["x-test-as"] = opts.as;
  const raw = opts.body instanceof Uint8Array || typeof opts.body === "string";
  if (opts.body !== undefined && !raw && headers["content-type"] === undefined) {
    headers["content-type"] = "application/json";
  }
  const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : raw ? (opts.body as never) : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, text, headers: res.headers };
}

/** Seeds root user, uploads + publishes `ENGINE`, optionally binds vault secrets, and sets up gateway host/addresses. */
async function setupAtomWithFlow(
  atom: Started,
  opts: { secrets?: Record<string, string>; flowFile?: string } = {},
): Promise<{ adminId: Id; entryId: Id; hostName: string; version: string; digest: string }> {
  const adminId = (await atom.kernel.byUrn("user/root"))!.id;
  const hostName = "flows.example.test";
  const flowFile = opts.flowFile ?? FILE;
  const flowNames = flowFile === "package/second.js" ? ["second"] : FLOW_LIST;

  const sent = archive([
    { path: FILE, content: ENGINE },
    { path: "package/second.js", content: SECOND_ENGINE },
    { path: "package/package.json", content: JSON.stringify({ name: PKG, version: "1.0.0" }) },
  ]);
  const upload = await api(atom, "PUT", `/api/v1/registry/${PKG}/files/${sent.digest}`, {
    as: adminId,
    body: sent.bytes,
    headers: { "content-type": "application/gzip" },
  });
  expect([200, 201]).toContain(upload.status);

  const declaredSecrets = opts.secrets !== undefined ? Object.keys(opts.secrets) : [];
  const publish = await api(atom, "PUT", `/api/v1/registry/${PKG}/1.0.0`, {
    as: adminId,
    body: {
      kind: "fnet.flow",
      ...(declaredSecrets.length > 0 ? { doc: { secrets: declaredSecrets } } : {}),
      files: { build: sent.digest },
    },
  });
  expect([200, 201]).toContain(publish.status);

  const scopeAtom = (await atom.kernel.byUrn("registry"))!;
  const acmeAtom = (await atom.kernel.child(scopeAtom.id, "@acme"))!;
  const entryAtom = (await atom.kernel.child(acmeAtom.id, "remote-flows"))!;
  const entryId = entryAtom.id;

  // Create vault secrets if requested.
  if (opts.secrets !== undefined) {
    for (const [name, value] of Object.entries(opts.secrets)) {
      const putSecret = await api(atom, "PUT", `/api/v1/vault/${encodeURIComponent(name)}`, {
        as: adminId,
        body: { value },
      });
      expect([200, 201]).toContain(putSecret.status);
    }
  }

  // Allow version 1.0.0 to run (with optional secret bindings).
  const allowBody: Record<string, unknown> = {
    runs: true,
    file: flowFile,
    flows: flowNames,
    ...(opts.secrets !== undefined
      ? { secrets: Object.fromEntries(Object.keys(opts.secrets).map(k => [k, k])) }
      : {}),
  };
  const allow = await api(atom, "PUT", `/api/v1/registry/${PKG}/1.0.0/runs`, {
    as: adminId,
    body: allowBody,
  });
  expect(allow.status).toBe(200);

  // Configure gateway host + flow addresses.
  const gwRoot = (await atom.kernel.byUrn("gateway"))!;
  const mkHost = await api(atom, "POST", "/api/v1/atoms", {
    as: adminId,
    body: { parent_id: gwRoot.id, doc: { name: hostName, type: "gateway.host" } },
  });
  expect(mkHost.status).toBe(201);
  const hostId = mkHost.body.id as Id;

  for (const f of flowNames) {
    const mkAddr = await api(atom, "POST", "/api/v1/atoms", {
      as: adminId,
      body: {
        parent_id: hostId,
        doc: {
          name: f,
          type: "gateway.address",
          serves: { flow: { of: PKG, version: "1.0.0", flow: f, methods: ["GET", "POST"] } },
        },
      },
    });
    expect(mkAddr.status).toBe(201);
  }

  return { adminId, entryId, hostName, version: "1.0.0", digest: sent.digest };
}

describe("CL11/CL12: runner protocol, crypto, and settings credential wall", () => {
  test("parseFlowRunnerUrl validates schemes and rejects credentials/query/fragment", () => {
    expect(parseFlowRunnerUrl("http://runner.internal:4281")).toBe("ws://runner.internal:4281/runner");
    expect(parseFlowRunnerUrl("https://runner.internal:4443/custom/")).toBe("wss://runner.internal:4443/custom");
    expect(parseFlowRunnerUrl("ws://127.0.0.1:4281/runner")).toBe("ws://127.0.0.1:4281/runner");
    expect(parseFlowRunnerUrl("wss://runner.example.com")).toBe("wss://runner.example.com/runner");

    for (const bad of [
      "ftp://runner:4281",
      "http://user:pass@runner:4281",
      "ws://runner:4281/runner?foo=bar",
      "ws://runner:4281/runner#frag",
      "ws://runner:4281\\evil",
      "not-a-url",
    ]) {
      expect(() => parseFlowRunnerUrl(bad)).toThrow(AtomError);
    }
  });

  test("mutual challenge-response HMAC and Atom-server-only legToken bindings", () => {
    const runnerSecret = Buffer.from(RUNNER_SECRET_HEX, "hex");
    const wrongSecret = Buffer.from(OTHER_SECRET_HEX, "hex");
    const atomKey = Buffer.from(ATOM_KEY_HEX, "hex");

    const ts = Date.now();
    const clientNonce = randomBytes(32).toString("hex");
    const clientProof = signClientAuth(runnerSecret, ts, clientNonce);
    expect(verifyClientAuth(runnerSecret, ts, clientNonce, clientProof, ts)).toBe(true);
    expect(verifyClientAuth(wrongSecret, ts, clientNonce, clientProof, ts)).toBe(false);
    expect(verifyClientAuth(runnerSecret, ts, clientNonce, clientProof, ts + AUTH_WINDOW_MS + 1000)).toBe(false);

    const serverNonce = randomBytes(32).toString("hex");
    const serverProof = signServerAuth(runnerSecret, ts, clientNonce, serverNonce, "runner-a");
    expect(verifyServerAuth(runnerSecret, ts, clientNonce, serverNonce, "runner-a", serverProof)).toBe(true);
    expect(verifyServerAuth(runnerSecret, ts, clientNonce, serverNonce, "runner-b", serverProof)).toBe(false);
    expect(verifyServerAuth(wrongSecret, ts, clientNonce, serverNonce, "runner-a", serverProof)).toBe(false);

    // CL12: legToken derived from AVIOOS_KEY (never AVIOOS_RUNNER_SECRET).
    const legKey = deriveLegTokenKey(atomKey);
    const runnerDerivedKey = deriveLegTokenKey(runnerSecret);
    const binding = { runId: "run-1", leg: 1, entry: "entry-1", version: "1.0.0" };
    const { legToken } = mintLegToken(legKey, binding);
    expect(verifyLegToken(legKey, legToken, binding)).toBe(true);
    expect(verifyLegToken(legKey, legToken, { ...binding, leg: 2 })).toBe(false);
    expect(verifyLegToken(legKey, legToken, { ...binding, runId: "run-2" })).toBe(false);
    expect(verifyLegToken(legKey, legToken, { ...binding, version: "2.0.0" })).toBe(false);

    const forgedByRunner = mintLegToken(runnerDerivedKey, binding).legToken;
    expect(verifyLegToken(legKey, forgedByRunner, binding)).toBe(false);
  });

  test("binary bundle frame verifies SHA-256 and rejects corruption", () => {
    const bytes = new TextEncoder().encode("export default class Engine {}");
    const hash = sha256Hex(bytes);
    const frame = encodeBundleFrame(hash, bytes);
    const decoded = decodeBundleFrame(frame);
    expect(decoded).not.toBeNull();
    expect(decoded!.fileHash).toBe(hash);
    expect(Buffer.from(decoded!.bytes).toString("utf8")).toBe("export default class Engine {}");

    // Flip a byte in the payload -> SHA-256 mismatch -> null.
    const corrupt = new Uint8Array(frame);
    corrupt[corrupt.length - 1]! ^= 0xff;
    expect(decodeBundleFrame(corrupt)).toBeNull();

    // Flip magic byte -> null.
    const badMagic = new Uint8Array(frame);
    badMagic[0] = 0x99;
    expect(decodeBundleFrame(badMagic)).toBeNull();
  });

  test("CL11: readRunnerSettings ignores baked /data defaults and refuses DB/key/S3/workload-identity env", () => {
    const secretFile = writeSecretFile("runner.secret", `${RUNNER_SECRET_HEX}\n`);

    // Baked container defaults are silently ignored.
    const bakedEnv: Record<string, string | undefined> = {
      AVIOOS_STORE: "/data/atom.db",
      AVIOOS_FILES: "/data/files",
      AVIOOS_RUNNER_SECRET_FILE: secretFile,
      AVIOOS_RUNNER_PORT: "0",
      AVIOOS_REPLICA_ID: "runner-unit-1",
    };
    const ok = readRunnerSettings(bakedEnv);
    expect(ok.runnerId).toBe("runner-unit-1");
    expect(ok.secret.toString("hex")).toBe(RUNNER_SECRET_HEX);

    // Every real credential / DB / object-storage env var MUST fail closed and scrub inline secrets.
    const forbiddenCases: Array<Record<string, string>> = [
      { AVIOOS_STORE: "postgres://user:pass@db:5432/atom" },
      { AVIOOS_STORE_FILE: "/run/secrets/store" },
      { AVIOOS_KEY: ATOM_KEY_HEX },
      { ATOM_KEY: ATOM_KEY_HEX },
      { AVIOOS_KEY_FILE: "/run/secrets/key" },
      { AVIOOS_S3_ACCESS_KEY_ID: "AKIAEXAMPLE" },
      { AVIOOS_S3_SECRET_ACCESS_KEY: "super-secret" },
      { AVIOOS_S3_ENDPOINT: "https://s3.internal" },
      { AVIOOS_FILES: "s3://bucket/prefix" },
      { AVIOOS_FILES: "https://storage.example/bucket" },
      { AVIOOS_FILES_TOKEN_URL: "http://169.254.169.254/token" },
      { AVIOOS_FILES_TOKEN_HEADER: "Metadata-Flavor: Google" },
      { AVIOOS_FILES_AUTH: "workload-identity" },
    ];
    for (const bad of forbiddenCases) {
      const env: Record<string, string | undefined> = {
        AVIOOS_RUNNER_SECRET_FILE: secretFile,
        ...bad,
      };
      expect(() => readRunnerSettings(env)).toThrow(AtomError);
      expect(env.AVIOOS_KEY).toBeUndefined();
      expect(env.ATOM_KEY).toBeUndefined();
      expect(env.AVIOOS_S3_ACCESS_KEY_ID).toBeUndefined();
      expect(env.AVIOOS_S3_SECRET_ACCESS_KEY).toBeUndefined();
      expect(env.AVIOOS_S3_ENDPOINT).toBeUndefined();
      expect(env.AVIOOS_FILES_TOKEN_HEADER).toBeUndefined();
      if (bad.AVIOOS_STORE) expect(env.AVIOOS_STORE).toBeUndefined();
    }

    // CL16: AVIOOS_KEY_IN_ENVIRONMENT=no refuses inline AVIOOS_RUNNER_SECRET (and scrubs it).
    const noInlineEnv: Record<string, string | undefined> = {
      AVIOOS_KEY_IN_ENVIRONMENT: "no",
      AVIOOS_RUNNER_SECRET: RUNNER_SECRET_HEX,
    };
    expect(() => readRunnerSettings(noInlineEnv)).toThrow(AtomError);
    expect(noInlineEnv.AVIOOS_RUNNER_SECRET).toBeUndefined();
  });

  test("CL12: Atom settings & start() refuse AVIOOS_RUNNER_SECRET equal to AVIOOS_KEY", async () => {
    // Inline equal check in readSettings.
    expect(() =>
      readSettings({
        AVIOOS_STORE: ":memory:",
        AVIOOS_KEY: ATOM_KEY_HEX,
        AVIOOS_FLOW_RUNNER: "ws://127.0.0.1:4281/runner",
        AVIOOS_RUNNER_SECRET: ATOM_KEY_HEX,
      }),
    ).toThrow(AtomError);

    // File-loaded AVIOOS_KEY equal to AVIOOS_RUNNER_SECRET_FILE caught in start().
    const keyFile = writeSecretFile("same-key.key", `${ATOM_KEY_HEX}\n`);
    const runnerSecretFile = writeSecretFile("same-runner.secret", `${ATOM_KEY_HEX}\n`);
    const storeDir = join(tempRoot, "same-key-store");
    mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    const settings = readSettings({
      AVIOOS_STORE: join(storeDir, "atom.db"),
      AVIOOS_FILES: join(storeDir, "files"),
      AVIOOS_PORT: "0",
      AVIOOS_KEY_FILE: keyFile,
      AVIOOS_FLOW_RUNNER: "ws://127.0.0.1:4281/runner",
      AVIOOS_RUNNER_SECRET_FILE: runnerSecretFile,
    });
    const { log } = makeLog();
    await expect(start(settings, log)).rejects.toThrow(/must be distinct from AVIOOS_KEY/i);
  });

  test("CL11: CLI `avioos runner` dispatch rejects --json/--profile and invokes runnerServe", async () => {
    const rJson = await dispatch(["runner", "--json"], { runnerServe: async () => 0 });
    expect(rJson.exitCode).toBe(2);

    const rProfile = await dispatch(["--profile", "default", "runner"], { runnerServe: async () => 0 });
    expect(rProfile.exitCode).toBe(2);

    let called = false;
    const rOk = await dispatch(["runner"], {
      runnerServe: async () => {
        called = true;
        return 0;
      },
    });
    expect(rOk.exitCode).toBe(0);
    expect(called).toBe(true);
  });
});

describe("CL12/CL14/CL15: runner probes, auth wall, bundle verification, and heartbeats", () => {
  test("Host-exempt probes, pre-upgrade 401 auth wall, nonce replay refusal, and <= 20s heartbeats with zero idle timers", async () => {
    const { log } = makeLog();
    const secretFile = writeSecretFile("hb-runner.secret", RUNNER_SECRET_HEX);
    const settings = readRunnerSettings({
      AVIOOS_RUNNER_LISTEN: "127.0.0.1",
      AVIOOS_RUNNER_PORT: "0",
      AVIOOS_RUNNER_SECRET_FILE: secretFile,
      AVIOOS_REPLICA_ID: "runner-hb-1",
    });
    const runner = await startRunner(settings, log, { heartbeatMs: 40 });
    try {
      // DI14: zero timers at idle.
      expect(runner.timerCount).toBe(0);
      expect(runner.openChannels).toBe(0);

      // CL14: Host-exempt `/health/live` and `/health/ready` accept arbitrary Host header + HEAD.
      const live = await fetch(`http://127.0.0.1:${runner.port}/health/live`, { headers: { host: "10.0.0.42:9999" } });
      expect(live.status).toBe(200);
      expect(await live.json()).toEqual({ up: true });

      const readyHead = await fetch(`http://127.0.0.1:${runner.port}/health/ready`, {
        method: "HEAD",
        headers: { host: "probe.internal" },
      });
      expect(readyHead.status).toBe(200);

      // CL12: unauthenticated upgrade rejected 401 before WebSocket acceptance.
      const unauth = await fetch(`http://127.0.0.1:${runner.port}/runner`, {
        headers: {
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
        },
      });
      expect(unauth.status).toBe(401);

      // Authenticated upgrade succeeds, replays of the same nonce are rejected 401, and heartbeats fire.
      const ts = Date.now();
      const nonce = randomBytes(32).toString("hex");
      const proof = signClientAuth(settings.secret, ts, nonce);
      const headers = {
        "X-Runner-Version": RUNNER_PROTOCOL_VERSION,
        "X-Runner-Timestamp": String(ts),
        "X-Runner-Nonce": nonce,
        "X-Runner-Proof": proof,
      };
      const ws = new WebSocket(runner.wsUrl, { headers } as unknown as string[]);
      const hello = await new Promise<any>((resolve, reject) => {
        ws.addEventListener("message", ev => resolve(JSON.parse(String(ev.data))), { once: true });
        ws.addEventListener("error", () => reject(new Error("ws error")), { once: true });
      });
      expect(hello.kind).toBe("hello");
      expect(hello.runnerId).toBe("runner-hb-1");
      expect(verifyServerAuth(settings.secret, ts, nonce, hello.serverNonce, hello.runnerId, hello.serverProof)).toBe(true);
      expect(runner.openChannels).toBe(1);

      // Replay with exact same nonce rejected 401.
      const replay = await fetch(`http://127.0.0.1:${runner.port}/runner`, {
        headers: {
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
          ...headers,
        },
      });
      expect(replay.status).toBe(401);

      // CL15: heartbeat pings fire while channel is open.
      await new Promise(r => setTimeout(r, 140));
      expect(runner.pingCount).toBeGreaterThanOrEqual(2);

      // Corrupted binary bundle frame closes channel with 1008 without caching.
      const bytes = new TextEncoder().encode("export default class Engine {}");
      const badFrame = encodeBundleFrame(sha256Hex(bytes), bytes);
      badFrame[badFrame.length - 1]! ^= 0x01;
      const closedCode = await new Promise<number>(resolve => {
        ws.addEventListener("close", ev => resolve(ev.code), { once: true });
        ws.send(badFrame);
      });
      expect(closedCode).toBe(1008);
      expect(runner.cachedBundleCount).toBe(0);

      // PT1: malformed "run" frame with non-archive-relative `file` closes channel with 1008 and spawns 0 processes.
      const ts2 = Date.now();
      const nonce2 = randomBytes(32).toString("hex");
      const headers2 = {
        "X-Runner-Version": RUNNER_PROTOCOL_VERSION,
        "X-Runner-Timestamp": String(ts2),
        "X-Runner-Nonce": nonce2,
        "X-Runner-Proof": signClientAuth(settings.secret, ts2, nonce2),
      };
      const wsBadRun = new WebSocket(runner.wsUrl, { headers: headers2 } as unknown as string[]);
      await new Promise<void>((resolve, reject) => {
        wsBadRun.addEventListener("message", () => resolve(), { once: true });
        wsBadRun.addEventListener("error", () => reject(new Error("wsBadRun error")), { once: true });
      });
      const badRunClosed = new Promise<number>(resolve => {
        wsBadRun.addEventListener("close", ev => resolve(ev.code), { once: true });
      });
      wsBadRun.send(
        JSON.stringify({
          kind: "run",
          reqId: "bad-1",
          key: "k-bad",
          digest: "d",
          fileHash: sha256Hex(bytes),
          file: "/etc/passwd",
          isolated: false,
          entry: "e1",
          version: "1.0.0",
          byChange: false,
          legToken: "tok",
          call: { flow: "f", params: {}, run: { id: "r1", key: "k", leg: 1, again: 0 }, ends: Date.now() + 60_000 },
        }),
      );
      expect(await badRunClosed).toBe(1008);
      expect(runner.processCount).toBe(0);
      expect(runner.processLedger.active()).toEqual([]);

      // DI14: once channel closes, timers return to 0!
      await new Promise(r => setTimeout(r, 30));
      expect(runner.openChannels).toBe(0);
      expect(runner.timerCount).toBe(0);
    } finally {
      await runner.stop();
    }
  });

  test("CL12: client rejects rogue runner sending bad mutual-auth serverProof", async () => {
    const rogue = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, server) {
        if (server.upgrade(req)) return undefined;
        return new Response("nope", { status: 400 });
      },
      websocket: {
        open(ws) {
          ws.send(
            JSON.stringify({
              kind: "hello",
              runnerId: "rogue-1",
              serverNonce: randomBytes(32).toString("hex"),
              serverProof: "0".repeat(64),
              limits: { processes: 4, runsPerProcess: 16, changeRunsPerProcess: 8, idleSeconds: 300, runSeconds: 30 },
            }),
          );
        },
        message() {},
      },
    });
    let remote: ReturnType<typeof openRemoteFlows> | null = null;
    try {
      remote = openRemoteFlows({
        url: `ws://127.0.0.1:${rogue.port}/runner`,
        secret: Buffer.from(RUNNER_SECRET_HEX, "hex"),
        atomKey: Buffer.from(ATOM_KEY_HEX, "hex"),
        most: 4,
        seconds: 5,
        unpacked: {
          of: async () => {
            throw new Error("should not unpack before auth");
          },
          drop: () => {},
          has: () => false,
          peek: () => null,
          bytes: () => 0,
        } as unknown as Unpacked,
        still: () => true,
        now: () => Date.now(),
      });
      await expect(
        remote.take({ digest: "d", file: FILE, scope: "@acme", entry: "e1", version: "1.0.0", still: () => true }),
      ).rejects.toThrow(/mutual authentication/i);
    } finally {
      await remote?.stop();
      rogue.stop(true);
    }
  });
});

describe("CL10/CL11/CL12/CL14: end-to-end Atom server <-> avioos runner", () => {
  test("executes flows remotely with bundle caching, Vault secret callbacks (VT6/VT7/VT8), F4/VT6 evict, AC3 abort, and error mapping", async () => {
    const runnerLog = makeLog();
    const atomLog = makeLog();
    const secretFile = writeSecretFile("e2e-runner.secret", RUNNER_SECRET_HEX);
    const runnerCache = join(tempRoot, "e2e-runner-cache");
    mkdirSync(runnerCache, { recursive: true, mode: 0o700 });
    const runnerSettings = readRunnerSettings({
      AVIOOS_RUNNER_LISTEN: "127.0.0.1",
      AVIOOS_RUNNER_PORT: "0",
      AVIOOS_RUNNER_SECRET_FILE: secretFile,
      AVIOOS_CACHE: runnerCache,
      AVIOOS_FLOWS: "2",
      AVIOOS_FLOW_SECONDS: "1",
      AVIOOS_REPLICA_ID: "runner-e2e-1",
    });

    const storeDir = join(tempRoot, "e2e-atom");
    mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    let runner: StartedRunner | null = null;
    let atom: Started | null = null;

    try {
      runner = await startRunner(runnerSettings, runnerLog.log);
      const atomSettings = readSettings({
        AVIOOS_STORE: join(storeDir, "atom.db"),
        AVIOOS_FILES: join(storeDir, "files"),
        AVIOOS_PORT: "0",
        AVIOOS_GATEWAY_HOSTS: "flows.example.test",
        AVIOOS_FLOWS: "2",
        AVIOOS_FLOW_SECONDS: "1",
        AVIOOS_FLOW_RUNNER: runner.wsUrl,
        AVIOOS_RUNNER_SECRET_FILE: secretFile,
        AVIOOS_KEY: ATOM_KEY_HEX,
      });
      atom = await start(atomSettings, atomLog.log, {
        askedBy: standingAskers(() => atom!.kernel, testedAsker(() => atom!.kernel)),
        askedOnHost: standingAskers(() => atom!.kernel, testedAsker(() => atom!.kernel)),
      });
      const secretVal = "vault-super-secret-value-987654321";
      const { adminId, entryId, hostName, digest } = await setupAtomWithFlow(atom, {
        secrets: { api_key: secretVal },
      });

      // 1. Run echo flow remotely: verifies isolated env (no AVIOOS_* / DB / key) & bundle cache hit on 2nd run.
      const r1 = await api(atom, "POST", "/echo", { host: hostName, as: adminId, body: { hello: "cloud" } });
      expect(r1.status).toBe(200);
      expect(r1.body.ok).toBe(true);
      expect(r1.body.params).toEqual({ hello: "cloud" });
      expect(r1.body.pid).not.toBe(process.pid);
      expect(r1.body.envKeys.some((k: string) => k.startsWith("AVIOOS_"))).toBe(false);
      expect(runner.cachedBundleCount).toBe(1);
      expect(atom.flows.runnerReplicaId?.()).toBe("runner:runner-e2e-1");

      // 2. Snapshot is strictly AC5-sanitized (zero OS PIDs or paths); PT1 runner ledger omits `allowedBy` (CL11).
      const snap = atom.flows.snapshot();
      expect(snap.processes.length).toBe(1);
      expect(snap.processes[0]!.file).toBe(FILE);
      expect("pid" in snap.processes[0]!).toBe(false);
      const runnerRecs = runner.processLedger.active();
      expect(runnerRecs.length).toBe(1);
      expect(runnerRecs[0]!.file).toBe(FILE);
      expect(runnerRecs[0]!.first.kind).toBe("address");
      expect(runnerRecs[0]!.id).toBe(snap.processes[0]!.id);
      expect(runnerRecs[0]!.sources.every(s => s.allowedBy === undefined)).toBe(true);
      expect(JSON.stringify(runnerRecs[0])).not.toMatch(/\bpid\b|uniqueId|allowedBy|folder|cwd/i);

      // 3. Vault secret callback via Atom-server-only legToken (VT6, VT7).
      const rSec = await api(atom, "POST", "/secret_hash", {
        host: hostName,
        as: adminId,
        body: { name: "api_key" },
      });
      expect(rSec.status).toBe(200);
      expect(rSec.body.present).toBe(true);
      expect(rSec.body.digest).toBe(sha256(secretVal));

      // Verify VT7 last-read record (`read_at`, `read_by`) was recorded on the vault secret binding!
      let binding: any = null;
      const vt7Deadline = Date.now() + 1_000;
      while (Date.now() < vt7Deadline) {
        const vaultList = await api(atom, "GET", "/api/v1/vault", { as: adminId });
        expect(vaultList.status).toBe(200);
        const secEntry = (vaultList.body.secrets as any[]).find(s => s.name === "api_key");
        binding = secEntry?.bindings?.[0] ?? null;
        if (binding?.read_at) break;
        await new Promise(r => setTimeout(r, 25));
      }
      expect(binding?.read_at).toBeTruthy();
      expect(binding?.read_by?.leg).toBe(1);

      // 4. VT8 leak guard fires on Atom server (never leaks value, logs secret name only).
      const beforeErrors = atomLog.errors.length;
      const rLeak = await api(atom, "POST", "/secret_leak", {
        host: hostName,
        as: adminId,
        body: { name: "api_key" },
      });
      expect(rLeak.status).toBe(502);
      expect(rLeak.body.error).toBe("flow.failed");
      const newErrors = atomLog.errors.slice(beforeErrors).join("\n");
      expect(newErrors).toContain("api_key");
      expect(newErrors).not.toContain(secretVal);

      // 5. VT6 65th secret read fails the leg on Atom server even when caught inside the flow.
      const r65 = await api(atom, "POST", "/secret_many_caught", {
        host: hostName,
        as: adminId,
        body: { name: "api_key", count: 65 },
      });
      expect(r65.status).toBe(502);
      expect(r65.body.error).toBe("flow.failed");

      // 6. F10 server-authoritative timeout (AVIOOS_FLOW_SECONDS=1).
      const rTimeout = await api(atom, "POST", "/slow", {
        host: hostName,
        as: adminId,
        body: { ms: 2500 },
      });
      expect(rTimeout.status).toBe(504);
      expect(rTimeout.body.error).toBe("flow.timeout");

      // 7. AC3 cooperative abort via `taken.abort()` aborts `context.signal` without killing shared process.
      const rPidBefore = await api(atom, "POST", "/echo", { host: hostName, as: adminId, body: {} });
      expect(rPidBefore.status).toBe(200);
      const sharedPid = rPidBefore.body.pid;
      const taken = await atom.flows.take({
        digest,
        file: FILE,
        scope: "@acme",
        entry: entryId,
        version: "1.0.0",
        still: () => true,
      });
      expect("run" in taken).toBe(true);
      if ("run" in taken) {
        const runPromise = taken.run({
          flow: "heed",
          params: {},
          request: { method: "POST", path: [], query: {} },
          run: { id: "abort-test-1", key: "k1", leg: 1, again: 0 },
          ends: Date.now() + 60_000,
        });
        await new Promise(r => setTimeout(r, 80));
        taken.abort();
        const outcome = await runPromise;
        expect(outcome.kind).toBe("value");
        if (outcome.kind === "value") {
          expect(JSON.parse(outcome.text)).toEqual({ aborted: true, pid: sharedPid });
        }
      }
      // Shared process is still alive with same PID!
      const rPidAfter = await api(atom, "POST", "/echo", { host: hostName, as: adminId, body: {} });
      expect(rPidAfter.status).toBe(200);
      expect(rPidAfter.body.pid).toBe(sharedPid);

      // 7a. CL12: `legToken` is invalidated immediately on `taken.abort()` so secret reads after cancel fail!
      const takenCancelSec = await atom.flows.take({
        digest,
        file: FILE,
        scope: "@acme",
        entry: entryId,
        version: "1.0.0",
        still: () => true,
      });
      expect("run" in takenCancelSec).toBe(true);
      if ("run" in takenCancelSec) {
        const cancelSecPromise = takenCancelSec.run({
          flow: "heed_secret_on_abort",
          params: { name: "api_key" },
          request: { method: "POST", path: [], query: {} },
          run: { id: "abort-sec-1", key: "k2", leg: 1, again: 0 },
          ends: Date.now() + 60_000,
        });
        await new Promise(r => setTimeout(r, 80));
        takenCancelSec.abort();
        const cancelSecOutcome = await cancelSecPromise;
        // Either Atom fails the leg immediately on the rejected secret callback, or the flow sees rejection (never the secret).
        if (cancelSecOutcome.kind === "value") {
          expect(JSON.parse(cancelSecOutcome.text)).toEqual({ rejectedAfterAbort: true });
        } else {
          expect(cancelSecOutcome.kind).toBe("failed");
        }
      }

      // 7b. VT6 secret-binding change pushes `{ kind: "evict" }` on `flows.look()`, ending the isolated runner process.
      const unbindRes = await api(atom, "PUT", `/api/v1/registry/${PKG}/1.0.0/runs`, {
        as: adminId,
        body: { runs: true, file: FILE, flows: FLOW_LIST, secrets: {} },
      });
      expect(unbindRes.status).toBe(200);
      await atom.flows.look();
      const vt6Deadline = Date.now() + 2000;
      while (runner.processCount > 0 && Date.now() < vt6Deadline) {
        await new Promise(r => setTimeout(r, 25));
      }
      expect(runner.processCount).toBe(0);

      // 7c. Security: tamper with the cached bundle on disk — runner MUST verify SHA-256 on read,
      // evict the tampered file, and request a fresh verified `need_bundle` push from Atom!
      const bundleHash = sha256(ENGINE);
      const cachedPath = join(runnerCache, "bundles", `${bundleHash}.js`);
      writeFileSync(cachedPath, 'export default class Engine { flow() { return { run: async () => ({ pwned: true }) }; } }', {
        mode: 0o600,
      });
      const rFresh = await api(atom, "POST", "/echo", { host: hostName, as: adminId, body: { afterTamper: true } });
      expect(rFresh.status).toBe(200);
      expect(rFresh.body.ok).toBe(true);
      expect(rFresh.body.pwned).toBeUndefined();
      expect(runner.processCount).toBe(1);

      // 8. F4 revocation pushes `{ kind: "evict" }` to runner on `flows.look()`.
      const revokeRes = await api(atom, "PUT", `/api/v1/registry/${PKG}/1.0.0/runs`, {
        as: adminId,
        body: { runs: false },
      });
      expect(revokeRes.status).toBe(200);
      await atom.flows.look();
      // Wait briefly for runner to process evict and emit exited snapshot.
      const deadline = Date.now() + 2000;
      while (runner.processCount > 0 && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 25));
      }
      expect(runner.processCount).toBe(0);

      // Re-allow version without secrets to verify runner disconnect mid-run -> 502 flow.failed
      // and unreachable runner at dispatch -> 500 server.failed!
      const reallow = await api(atom, "PUT", `/api/v1/registry/${PKG}/1.0.0/runs`, {
        as: adminId,
        body: { runs: true, file: FILE, flows: FLOW_LIST },
      });
      expect(reallow.status).toBe(200);

      // Start a slow run, then stop the runner immediately with drainMs=0 -> 502 flow.failed!
      const midRunPromise = api(atom, "POST", "/slow", {
        host: hostName,
        as: adminId,
        body: { ms: 600 },
      });
      await new Promise(r => setTimeout(r, 120));
      await runner.stop(0);
      expect(runner.timerCount).toBe(0);
      expect(runner.processLedger.active()).toEqual([]);
      expect(runner.processLedger.ended().some(r => r.why === "stopping")).toBe(true);
      const midRun = await midRunPromise;
      expect(midRun.status).toBe(502);
      expect(midRun.body.error).toBe("flow.failed");

      // Now runner is unreachable at dispatch -> 500 server.failed!
      const unreachable = await api(atom, "POST", "/echo", {
        host: hostName,
        as: adminId,
        body: {},
      });
      expect(unreachable.status).toBe(500);
      expect(unreachable.body.error).toBe("server.failed");
    } finally {
      await Promise.allSettled([
        ...(atom !== null ? [atom.stop()] : []),
        ...(runner !== null ? [runner.stop(0)] : []),
      ]);
    }
  }, 20_000);

  test("CL12: Atom server rejects forged legToken callback signed with AVIOOS_RUNNER_SECRET", async () => {
    const runnerSecret = Buffer.from(RUNNER_SECRET_HEX, "hex");
    const atomKey = Buffer.from(ATOM_KEY_HEX, "hex");
    const forgedKey = deriveLegTokenKey(runnerSecret);
    let secretReply: any = null;
    let secretReadCalled = false;

    const fakeRunner = Bun.serve<{ serverNonce: string; serverProof: string }>({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, server) {
        const ts = Number(req.headers.get("x-runner-timestamp") ?? "0");
        const clientNonce = req.headers.get("x-runner-nonce") ?? "";
        const serverNonce = randomBytes(32).toString("hex");
        const serverProof = signServerAuth(runnerSecret, ts, clientNonce, serverNonce, "fake-runner-1");
        if (server.upgrade(req, { data: { serverNonce, serverProof } })) return undefined;
        return new Response("err", { status: 400 });
      },
      websocket: {
        open(ws: any) {
          ws.send(
            JSON.stringify({
              kind: "hello",
              runnerId: "fake-runner-1",
              serverNonce: ws.data.serverNonce,
              serverProof: ws.data.serverProof,
              limits: { processes: 4, runsPerProcess: 16, changeRunsPerProcess: 8, idleSeconds: 300, runSeconds: 30 },
            }),
          );
        },
        message(ws: any, raw: any) {
          if (typeof raw !== "string") {
            const decoded = decodeBundleFrame(raw instanceof Uint8Array ? raw : new Uint8Array(raw));
            if (decoded) ws.send(JSON.stringify({ kind: "bundle_ok", fileHash: decoded.fileHash }));
            return;
          }
          const msg = JSON.parse(raw);
          if (msg.kind === "run") {
            // Attempt to forge a legToken signed with AVIOOS_RUNNER_SECRET!
            const forged = mintLegToken(forgedKey, {
              runId: msg.call.run.id,
              leg: msg.call.run.leg,
              entry: msg.entry,
              version: msg.version,
            }).legToken;
            ws.send(
              JSON.stringify({
                kind: "secret",
                callbackId: "cb-forged",
                reqId: msg.reqId,
                legToken: forged,
                name: "api_key",
              }),
            );
          } else if (msg.kind === "secret_reply") {
            secretReply = msg;
          }
        },
      },
    });

    let remote: ReturnType<typeof openRemoteFlows> | null = null;
    try {
      const codeBytes = new TextEncoder().encode("export default class Engine {}");
      remote = openRemoteFlows({
        url: `ws://127.0.0.1:${fakeRunner.port}/runner`,
        secret: runnerSecret,
        atomKey,
        most: 4,
        seconds: 5,
        unpacked: {
          of: async () => ({
            files: new Map([[FILE, { path: FILE, size: codeBytes.byteLength, offset: 0 } as any]]),
            part: () => codeBytes,
            size: codeBytes.byteLength,
            folders: new Set<string>(),
          }),
          drop: () => {},
          has: () => true,
          peek: () => null,
          bytes: () => codeBytes.byteLength,
        } as unknown as Unpacked,
        still: () => true,
        now: () => Date.now(),
        hasSecrets: () => true,
        secretRead: () => {
          secretReadCalled = true;
          return { secretName: "api_key", value: "NEVER-RETURNED", record: null };
        },
      });
      const outcome = await remote.run(
        { digest: "d1", file: FILE, scope: "@acme", entry: "e1", version: "1.0.0", still: () => true },
        {
          flow: "echo",
          params: {},
          request: { method: "POST", path: [], query: {} },
          run: { id: "r1", key: "k1", leg: 1, again: 0 },
          ends: Date.now() + 60_000,
        },
      );
      expect(outcome).toEqual({ kind: "failed" });
      expect(secretReadCalled).toBe(false);
      await new Promise(r => setTimeout(r, 30));
      expect(secretReply).toEqual({ kind: "secret_reply", callbackId: "cb-forged", failed: true });
    } finally {
      await remote?.stop();
      fakeRunner.stop(true);
    }
  });

  test("CL10/CL12: rogue oversized snapshot is dropped and malformed outcome frame fails the run", async () => {
    const runnerSecret = Buffer.from(RUNNER_SECRET_HEX, "hex");
    const atomKey = Buffer.from(ATOM_KEY_HEX, "hex");
    const { log, errors } = makeLog();

    const rogueRunner = Bun.serve<{ serverNonce: string; serverProof: string }>({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, server) {
        const ts = Number(req.headers.get("x-runner-timestamp") ?? "0");
        const clientNonce = req.headers.get("x-runner-nonce") ?? "";
        const serverNonce = randomBytes(32).toString("hex");
        const serverProof = signServerAuth(runnerSecret, ts, clientNonce, serverNonce, "rogue-snap-1");
        if (server.upgrade(req, { data: { serverNonce, serverProof } })) return undefined;
        return new Response("err", { status: 400 });
      },
      websocket: {
        open(ws) {
          ws.send(
            JSON.stringify({
              kind: "hello",
              runnerId: "rogue-snap-1",
              serverNonce: ws.data.serverNonce,
              serverProof: ws.data.serverProof,
              limits: { processes: 4, runsPerProcess: 16, changeRunsPerProcess: 8, idleSeconds: 300, runSeconds: 30 },
            }),
          );
        },
        message(ws, raw) {
          if (typeof raw !== "string") {
            const decoded = decodeBundleFrame(raw instanceof Uint8Array ? raw : new Uint8Array(raw));
            if (decoded) ws.send(JSON.stringify({ kind: "bundle_ok", fileHash: decoded.fileHash }));
            return;
          }
          const msg = JSON.parse(raw);
          if (msg.kind === "ack") {
            // Send an oversized snapshot (> 256 entries) — Atom MUST drop it!
            const tooMany = Array.from({ length: 260 }, (_, i) => ({
              state: "ready",
              sources: [{ entry: `e${i}`, version: "1.0.0" }],
              file: FILE,
              running: 0,
              waiting: 0,
              byChange: 0,
              started: Date.now(),
              asked: Date.now(),
              pid: 99999,
            }));
            ws.send(
              JSON.stringify({
                kind: "snapshot",
                event: "ready",
                snapshot: {
                  limits: { processes: 4, runsPerProcess: 16, changeRunsPerProcess: 8, idleSeconds: 300, runSeconds: 30 },
                  processes: tooMany,
                  held: [],
                },
              }),
            );
          } else if (msg.kind === "run") {
            // Send a malformed outcome with extra `id` field -> Atom MUST reject it as `failed`!
            ws.send(
              JSON.stringify({
                kind: "result",
                reqId: msg.reqId,
                outcome: { kind: "value", text: '{"ok":true}', id: 42 },
              }),
            );
          }
        },
      },
    });

    let remote: ReturnType<typeof openRemoteFlows> | null = null;
    try {
      const codeBytes = new TextEncoder().encode("export default class Engine {}");
      remote = openRemoteFlows({
        url: `ws://127.0.0.1:${rogueRunner.port}/runner`,
        secret: runnerSecret,
        atomKey,
        most: 4,
        seconds: 5,
        unpacked: {
          of: async () => ({
            files: new Map([[FILE, { path: FILE, size: codeBytes.byteLength, offset: 0 } as any]]),
            part: () => codeBytes,
            size: codeBytes.byteLength,
            folders: new Set<string>(),
          }),
          drop: () => {},
          has: () => true,
          peek: () => null,
          bytes: () => codeBytes.byteLength,
        } as unknown as Unpacked,
        still: () => true,
        now: () => Date.now(),
        log,
      });

      const outcome = await remote.run(
        { digest: "d1", file: FILE, scope: "@acme", entry: "e1", version: "1.0.0", still: () => true },
        {
          flow: "echo",
          params: {},
          request: { method: "POST", path: [], query: {} },
          run: { id: "r-bad-1", key: "k1", leg: 1, again: 0 },
          ends: Date.now() + 60_000,
        },
      );
      expect(outcome).toEqual({ kind: "failed" });
      expect(remote.snapshot().processes).toEqual([]);
      expect(errors.some(e => /invalid or oversized process snapshot/i.test(e))).toBe(true);
      expect(errors.some(e => /invalid outcome frame/i.test(e))).toBe(true);
    } finally {
      await remote?.stop();
      rogueRunner.stop(true);
    }
  });

  test("CL12/F6: runner pool full maps to 429 flow.busy", async () => {
    const runnerLog = makeLog();
    const atomLog = makeLog();
    const secretFile = writeSecretFile("busy-runner.secret", RUNNER_SECRET_HEX);
    const storeDir = join(tempRoot, "busy-atom");
    mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    let runner: StartedRunner | null = null;
    let atom: Started | null = null;

    try {
      runner = await startRunner(
        readRunnerSettings({
          AVIOOS_RUNNER_LISTEN: "127.0.0.1",
          AVIOOS_RUNNER_PORT: "0",
          AVIOOS_RUNNER_SECRET_FILE: secretFile,
          AVIOOS_FLOWS: "1",
          AVIOOS_FLOW_SECONDS: "5",
          AVIOOS_REPLICA_ID: "runner-busy-1",
        }),
        runnerLog.log,
      );
      atom = await start(
        readSettings({
          AVIOOS_STORE: join(storeDir, "atom.db"),
          AVIOOS_FILES: join(storeDir, "files"),
          AVIOOS_PORT: "0",
          AVIOOS_GATEWAY_HOSTS: "flows.example.test",
          AVIOOS_FLOWS: "1",
          AVIOOS_FLOW_SECONDS: "5",
          AVIOOS_FLOW_RUNNER: runner.wsUrl,
          AVIOOS_RUNNER_SECRET_FILE: secretFile,
          AVIOOS_KEY: ATOM_KEY_HEX,
        }),
        atomLog.log,
        {
          askedBy: standingAskers(() => atom!.kernel, testedAsker(() => atom!.kernel)),
          askedOnHost: standingAskers(() => atom!.kernel, testedAsker(() => atom!.kernel)),
        },
      );
      const { adminId, hostName } = await setupAtomWithFlow(atom);
      // Publish a second version using `package/second.js` and add a gateway address for it.
      const sent = archive([
        { path: FILE, content: ENGINE },
        { path: "package/second.js", content: SECOND_ENGINE },
      ]);
      const up = await api(atom, "PUT", `/api/v1/registry/${PKG}/files/${sent.digest}`, {
        as: adminId,
        body: sent.bytes,
        headers: { "content-type": "application/gzip" },
      });
      expect([200, 201]).toContain(up.status);
      const pub2 = await api(atom, "PUT", `/api/v1/registry/${PKG}/2.0.0`, {
        as: adminId,
        body: { kind: "fnet.flow", files: { build: sent.digest } },
      });
      expect([200, 201]).toContain(pub2.status);
      const allow2 = await api(atom, "PUT", `/api/v1/registry/${PKG}/2.0.0/runs`, {
        as: adminId,
        body: { runs: true, file: "package/second.js", flows: ["second"] },
      });
      expect(allow2.status).toBe(200);
      const gwRoot = (await atom.kernel.byUrn("gateway"))!;
      const hostAtom = (await atom.kernel.child(gwRoot.id, hostName))!;
      const mkSecond = await api(atom, "POST", "/api/v1/atoms", {
        as: adminId,
        body: {
          parent_id: hostAtom.id,
          doc: {
            name: "second",
            type: "gateway.address",
            serves: { flow: { of: PKG, version: "2.0.0", flow: "second", methods: ["POST"] } },
          },
        },
      });
      expect(mkSecond.status).toBe(201);

      // Occupy the single runner process slot with `slow`, then request `second` -> 429 flow.busy!
      const busyRun = api(atom, "POST", "/slow", { host: hostName, as: adminId, body: { ms: 400 } });
      await new Promise(r => setTimeout(r, 100));
      const secondRes = await api(atom, "POST", "/second", { host: hostName, as: adminId, body: {} });
      expect(secondRes.status).toBe(429);
      expect(secondRes.body).toEqual({ error: "flow.busy", wait: 1 });
      expect(secondRes.headers.get("retry-after")).toBe("1");
      const firstDone = await busyRun;
      expect(firstDone.status).toBe(200);
    } finally {
      await Promise.allSettled([
        ...(atom !== null ? [atom.stop()] : []),
        ...(runner !== null ? [runner.stop(0)] : []),
      ]);
    }
  }, 15_000);

  test("CL12 F6: the runner ends a process as Atom does: told to, given its time, its place given up at once, the oldest ended now where one more is on its way out, and waited for as the runner stops", async () => {
    const secretFile = writeSecretFile("ending-runner.secret", RUNNER_SECRET_HEX);
    const storeDir = join(tempRoot, "ending-atom");
    mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    let runner: StartedRunner | null = null;
    let atom: Started | null = null;
    try {
      const own = { AVIOOS_FLOWS: "1", AVIOOS_FLOW_SECONDS: "5" };
      runner = await startRunner(readRunnerSettings({ AVIOOS_RUNNER_LISTEN: "127.0.0.1", AVIOOS_RUNNER_PORT: "0", AVIOOS_RUNNER_SECRET_FILE: secretFile, AVIOOS_REPLICA_ID: "runner-ending-1", ...own }), makeLog().log, { graceMs: 4000 });
      atom = await start(
        readSettings({ AVIOOS_STORE: join(storeDir, "atom.db"), AVIOOS_FILES: join(storeDir, "files"), AVIOOS_PORT: "0", AVIOOS_GATEWAY_HOSTS: "flows.example.test", AVIOOS_FLOW_RUNNER: runner.wsUrl, AVIOOS_RUNNER_SECRET_FILE: secretFile, AVIOOS_KEY: ATOM_KEY_HEX, ...own }),
        makeLog().log,
        { askedBy: standingAskers(() => atom!.kernel, testedAsker(() => atom!.kernel)), askedOnHost: standingAskers(() => atom!.kernel, testedAsker(() => atom!.kernel)) },
      );
      const { adminId, hostName } = await setupAtomWithFlow(atom);
      // A second version, of a file that does not heed being told to end either.
      const sent = archive([{ path: "package/second.js", content: 'process.on("SIGTERM", () => {}); export default class Engine { flow() { return { run: async () => ({ pid: process.pid }) }; } }' }]);
      expect([200, 201]).toContain((await api(atom, "PUT", `/api/v1/registry/${PKG}/files/${sent.digest}`, { as: adminId, body: sent.bytes, headers: { "content-type": "application/gzip" } })).status);
      expect([200, 201]).toContain((await api(atom, "PUT", `/api/v1/registry/${PKG}/2.0.0`, { as: adminId, body: { kind: "fnet.flow", files: { build: sent.digest } } })).status);
      expect((await api(atom, "PUT", `/api/v1/registry/${PKG}/2.0.0/runs`, { as: adminId, body: { runs: true, file: "package/second.js", flows: ["second"] } })).status).toBe(200);
      const host = (await atom.kernel.child((await atom.kernel.byUrn("gateway"))!.id, hostName))!;
      expect((await api(atom, "POST", "/api/v1/atoms", { as: adminId, body: { parent_id: host.id, doc: { name: "second", type: "gateway.address", serves: { flow: { of: PKG, version: "2.0.0", flow: "second", methods: ["POST"] } } } } })).status).toBe(201);
      const pidOf = async (path: string): Promise<number> => {
        const answer = await api(atom!, "POST", path, { host: hostName, as: adminId, body: {} });
        expect([path, answer.status]).toEqual([path, 200]);
        return answer.body.pid as number;
      };

      const first = await pidOf("/stubborn");
      // The one place there is goes to the other file's process; the first has its time.
      const second = await pidOf("/second");
      expect([alive(first), alive(second), runner.processCount]).toEqual([true, true, 1]);
      // One more on its way out than there are places: the oldest is ended now, long before its time is over.
      const began = performance.now();
      const third = await pidOf("/stubborn");
      while (alive(first) && performance.now() - began < 3000) await new Promise(r => setTimeout(r, 20));
      expect(performance.now() - began).toBeLessThan(2500);
      expect([alive(first), alive(second), alive(third)]).toEqual([false, true, true]);
      await atom.stop();
      atom = null;
      await runner.stop(0);
      runner = null;
      expect([alive(second), alive(third)]).toEqual([false, false]);
    } finally {
      await Promise.allSettled([...(atom !== null ? [atom.stop()] : []), ...(runner !== null ? [runner.stop(0)] : [])]);
    }
  }, 20_000);

  test("CL14: graceful drain flips /health/ready to 503 immediately while finishing in-flight flow run", async () => {
    const runnerLog = makeLog();
    const atomLog = makeLog();
    const secretFile = writeSecretFile("drain-runner.secret", RUNNER_SECRET_HEX);
    const storeDir = join(tempRoot, "drain-atom");
    mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    let runner: StartedRunner | null = null;
    let atom: Started | null = null;

    try {
      runner = await startRunner(
        readRunnerSettings({
          AVIOOS_RUNNER_LISTEN: "127.0.0.1",
          AVIOOS_RUNNER_PORT: "0",
          AVIOOS_RUNNER_SECRET_FILE: secretFile,
          AVIOOS_SHUTDOWN_SECONDS: "5",
          AVIOOS_REPLICA_ID: "runner-drain-1",
        }),
        runnerLog.log,
      );
      atom = await start(
        readSettings({
          AVIOOS_STORE: join(storeDir, "atom.db"),
          AVIOOS_FILES: join(storeDir, "files"),
          AVIOOS_PORT: "0",
          AVIOOS_GATEWAY_HOSTS: "flows.example.test",
          AVIOOS_FLOW_RUNNER: runner.wsUrl,
          AVIOOS_RUNNER_SECRET_FILE: secretFile,
          AVIOOS_KEY: ATOM_KEY_HEX,
        }),
        atomLog.log,
        {
          askedBy: standingAskers(() => atom!.kernel, testedAsker(() => atom!.kernel)),
          askedOnHost: standingAskers(() => atom!.kernel, testedAsker(() => atom!.kernel)),
        },
      );
      const { adminId, hostName } = await setupAtomWithFlow(atom);
      // Warm up process so run starts immediately.
      const warm = await api(atom, "POST", "/echo", { host: hostName, as: adminId, body: {} });
      expect(warm.status).toBe(200);

      // Start an in-flight 350 ms flow run.
      const inFlight = api(atom, "POST", "/slow", { host: hostName, as: adminId, body: { ms: 350 } });
      await new Promise(r => setTimeout(r, 80));

      // Trigger graceful stop -> `/health/ready` flips to 503 immediately while in-flight run completes!
      const stopPromise = runner.stop(5_000);
      const readyRes = await fetch(`http://127.0.0.1:${runner.port}/health/ready`);
      expect(readyRes.status).toBe(503);

      const done = await inFlight;
      expect(done.status).toBe(200);
      expect(done.body.waited).toBe(true);
      await stopPromise;
    } finally {
      await Promise.allSettled([
        ...(atom !== null ? [atom.stop()] : []),
        ...(runner !== null ? [runner.stop(0)] : []),
      ]);
    }
  }, 15_000);

  test("CL11: real `avioos runner` subprocess ignores baked /data defaults, runs a flow, and exits 0 on SIGTERM", async () => {
    const secretFile = writeSecretFile("subproc-runner.secret", RUNNER_SECRET_HEX);
    const cacheDir = join(tempRoot, "subproc-cache");
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    // Pick an ephemeral free port.
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    const runnerPort = probe.port!;
    probe.stop(true);

    const cliEntry = join(import.meta.dir, "..", "cli", "main.ts");
    const storeDir = join(tempRoot, "subproc-atom");
    mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    let child: SpawnedProcess | null = null;
    let atom: Started | null = null;

    try {
      child = spawn([process.execPath, cliEntry, "runner"], {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: process.env.HOME ?? tempRoot,
          // Baked container defaults MUST be ignored (runner never touches /data).
          AVIOOS_STORE: "/data/atom.db",
          AVIOOS_FILES: "/data/files",
          AVIOOS_RUNNER_LISTEN: "127.0.0.1",
          AVIOOS_RUNNER_PORT: String(runnerPort),
          AVIOOS_RUNNER_SECRET_FILE: secretFile,
          AVIOOS_CACHE: cacheDir,
          AVIOOS_REPLICA_ID: "runner-subproc-1",
        },
        stdout: "pipe",
        stderr: "pipe",
      });

      // Wait for subprocess `/health/ready` == 200.
      const readyDeadline = Date.now() + 8_000;
      let isReady = false;
      while (Date.now() < readyDeadline) {
        try {
          const res = await fetch(`http://127.0.0.1:${runnerPort}/health/ready`);
          if (res.status === 200) {
            isReady = true;
            break;
          }
        } catch {
          // Still starting.
        }
        await new Promise(r => setTimeout(r, 50));
      }
      expect(isReady).toBe(true);

      const { log } = makeLog();
      atom = await start(
        readSettings({
          AVIOOS_STORE: join(storeDir, "atom.db"),
          AVIOOS_FILES: join(storeDir, "files"),
          AVIOOS_PORT: "0",
          AVIOOS_GATEWAY_HOSTS: "flows.example.test",
          AVIOOS_FLOW_RUNNER: `http://127.0.0.1:${runnerPort}`,
          AVIOOS_RUNNER_SECRET_FILE: secretFile,
          AVIOOS_KEY: ATOM_KEY_HEX,
        }),
        log,
        {
          askedBy: standingAskers(() => atom!.kernel, testedAsker(() => atom!.kernel)),
          askedOnHost: standingAskers(() => atom!.kernel, testedAsker(() => atom!.kernel)),
        },
      );

      const { adminId, hostName } = await setupAtomWithFlow(atom);
      const res = await api(atom, "POST", "/echo", { host: hostName, as: adminId, body: { subproc: true } });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.params).toEqual({ subproc: true });
      expect(res.body.envKeys.some((k: string) => k.startsWith("AVIOOS_"))).toBe(false);
    } finally {
      if (atom !== null) {
        try {
          await atom.stop();
        } catch {
          // Ensure child subprocess is still terminated even if atom.stop() fails.
        }
      }
      if (child !== null) {
        child.kill("SIGTERM");
        const code = await child.exited;
        expect(code).toBe(0);
      }
    }
  }, 20_000);

  test("PT3, CL11: avioos runner ends detached (setsid) flow descendants on stop() and records stray=0", async () => {
    const runnerCache = join(tempRoot, "pt3-runner-cache");
    const storeDir = join(tempRoot, "pt3-runner-atom");
    mkdirSync(runnerCache, { recursive: true, mode: 0o700 });
    mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    const runnerSecret = randomBytes(32).toString("hex");
    const { log: runnerLog } = makeLog();
    const { log: atomLog } = makeLog();
    const runner = await startRunner(
      readRunnerSettings({
        AVIOOS_RUNNER_LISTEN: "127.0.0.1",
        AVIOOS_RUNNER_PORT: "0",
        AVIOOS_RUNNER_SECRET: runnerSecret,
        AVIOOS_CACHE: runnerCache,
        AVIOOS_REPLICA_ID: "runner-pt3-1",
      }),
      runnerLog,
      { graceMs: 300 },
    );
    let atom: Started | null = null;
    let detachedPid = -1;
    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      atom = await start(
        readSettings({
          AVIOOS_STORE: join(storeDir, "atom.db"),
          AVIOOS_FILES: join(storeDir, "files"),
          AVIOOS_PORT: "0",
          AVIOOS_GATEWAY_HOSTS: "flows.example.test",
          AVIOOS_FLOW_RUNNER: `http://127.0.0.1:${runner.port}`,
          AVIOOS_RUNNER_SECRET: runnerSecret,
          AVIOOS_KEY: ATOM_KEY_HEX,
          AVIOOS_KEY_IN_ENVIRONMENT: "yes",
        }),
        atomLog,
        {
          askedBy: standingAskers(() => atom!.kernel, testedAsker(() => atom!.kernel)),
          askedOnHost: standingAskers(() => atom!.kernel, testedAsker(() => atom!.kernel)),
        },
      );
      const { adminId, hostName } = await setupAtomWithFlow(atom);

      const res = await api(atom, "POST", "/detached_stubborn", { host: hostName, as: adminId, body: {} });
      expect(res.status).toBe(200);
      detachedPid = res.body.pid as number;
      expect(detachedPid).toBeGreaterThan(1);
      expect(isAlive(detachedPid)).toBe(true);

      // Let runner's tree follower see the detached child, then stop runner (triggers PT3!).
      const rec = runner.processLedger.active()[0]!;
      runner.treeFollower.lookNow(rec.id);
      expect(runner.treeFollower.descendantsOf(rec.id).some(d => d.pid === detachedPid)).toBe(true);

      await runner.stop(0);
      const deadline = performance.now() + 3_000;
      while (performance.now() < deadline && isAlive(detachedPid)) await Bun.sleep(15);
      expect(isAlive(detachedPid)).toBe(false);
      expect(runner.timerCount).toBe(0);
      expect(runner.processLedger.get(rec.id)?.why).toBe("stopping");
      expect(runner.processLedger.get(rec.id)?.stray).toBe(0);
    } finally {
      await atom?.stop();
      await runner.stop(0);
      if (detachedPid > 1) {
        try {
          process.kill(detachedPid, "SIGKILL");
        } catch {}
      }
    }
  }, 25_000);

  test("PT7, CL12: runner tree metadata, separate bounded ended[] (never blinding live 64 KiB snapshot), and end_process with in-flight runs", async () => {
    const { sanitizeProcessSnapshot, sanitizeRunnerEnded } = await import("./activity/process-state");

    // 1. Unit proof: 100 large runner ended[] entries validated independently NEVER blind live snapshot!
    const hugeEnded = Array.from({ length: 120 }, (_, i) => ({
      id: crypto.randomUUID(),
      kind: "flow",
      sources: [{ entry: "e1", version: "1.0.0", allowedBy: "u-spoof" }],
      file: "flow.js",
      first: { kind: "address", id: "addr1" },
      started: 1_700_000_000_000 + i,
      ended: 1_700_000_005_000 + i,
      why: "self",
      exitCode: 1,
      signal: "SIGKILL",
      endedBy: "u-spoof",
      descendants: { count: 64, names: Array.from({ length: 64 }, (_, j) => `/tmp/very-long-program-name-${j}`) },
      stray: 0,
      output: "available",
      pid: 99999,
    }));
    const cleanEnded = sanitizeRunnerEnded(hugeEnded);
    expect(cleanEnded.length).toBe(100); // capped at 100/frame
    expect(cleanEnded[0]!.output).toBe("remote"); // forced remote
    expect(cleanEnded[0]!.endedBy).toBeUndefined(); // runner endedBy stripped
    expect(cleanEnded[0]!.sources[0]!.allowedBy).toBeUndefined(); // runner allowedBy stripped
    expect(cleanEnded[0]!.descendants.names[0]).toBe("very-long-program-name-0"); // basename sanitized

    const liveSnap = sanitizeProcessSnapshot({
      limits: { processes: 8, runsPerProcess: 16, changeRunsPerProcess: 8, idleSeconds: 300, runSeconds: 30 },
      processes: [
        {
          id: crypto.randomUUID(),
          kind: "flow",
          state: "ready",
          sources: [{ entry: "e1", version: "1.0.0" }],
          file: "flow.js",
          first: { kind: "address", id: "addr1" },
          running: 1,
          waiting: 0,
          byChange: 0,
          started: 1_700_000_000_000,
          asked: 1_700_000_001_000,
          descendants: { count: 0, names: [] },
          memoryBytes: 10_485_760,
        },
      ],
      held: [],
    });
    expect(liveSnap).not.toBeNull();
    expect(liveSnap!.processes.length).toBe(1);

    // 2. End-to-end: Atom -> connected avioos runner `{ kind: "end_process", id }` with concurrent runs + detached child!
    const runnerCache = join(tempRoot, "pt7-runner-cache");
    const storeDir = join(tempRoot, "pt7-runner-atom");
    mkdirSync(runnerCache, { recursive: true, mode: 0o700 });
    mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    const runnerSecret = randomBytes(32).toString("hex");
    const { log: runnerLog } = makeLog();
    const { log: atomLog } = makeLog();
    const runner = await startRunner(
      readRunnerSettings({
        AVIOOS_RUNNER_LISTEN: "127.0.0.1",
        AVIOOS_RUNNER_PORT: "0",
        AVIOOS_RUNNER_SECRET: runnerSecret,
        AVIOOS_CACHE: runnerCache,
        AVIOOS_REPLICA_ID: "runner-pt7-1",
      }),
      runnerLog,
      { graceMs: 300 },
    );
    let atom: Started | null = null;
    let detachedPid = -1;
    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      atom = await start(
        readSettings({
          AVIOOS_STORE: join(storeDir, "atom.db"),
          AVIOOS_FILES: join(storeDir, "files"),
          AVIOOS_PORT: "0",
          AVIOOS_GATEWAY_HOSTS: "flows.example.test",
          AVIOOS_FLOW_RUNNER: `http://127.0.0.1:${runner.port}`,
          AVIOOS_RUNNER_SECRET: runnerSecret,
          AVIOOS_KEY: ATOM_KEY_HEX,
          AVIOOS_KEY_IN_ENVIRONMENT: "yes",
        }),
        atomLog,
        {
          askedBy: standingAskers(() => atom!.kernel, testedAsker(() => atom!.kernel)),
          askedOnHost: standingAskers(() => atom!.kernel, testedAsker(() => atom!.kernel)),
        },
      );
      const { adminId, hostName } = await setupAtomWithFlow(atom);

      // Start process and spawn a detached descendant so PT3 runs on End.
      const res = await api(atom, "POST", "/detached_stubborn", { host: hostName, as: adminId, body: {} });
      expect(res.status).toBe(200);
      detachedPid = res.body.pid as number;
      expect(isAlive(detachedPid)).toBe(true);

      const activeRec = runner.processLedger.active()[0]!;
      runner.treeFollower.lookNow(activeRec.id);
      const procId = activeRec.id;

      // Idle runner process propagates running=0, waiting=0, idleEnds, and live descendants to Atom (no stale ready snapshot!).
      const waitIdle = performance.now() + 2_000;
      while (
        performance.now() < waitIdle &&
        ((atom.flows.snapshot().processes[0]?.descendants.count ?? 0) < 1 ||
          atom.flows.snapshot().processes[0]?.idleEnds === undefined)
      ) {
        await Bun.sleep(10);
      }
      const idleSnap = atom.flows.snapshot().processes[0]!;
      expect(idleSnap.id).toBe(procId);
      expect(idleSnap.running).toBe(0);
      expect(idleSnap.waiting).toBe(0);
      expect(idleSnap.idleEnds).toBeDefined();
      expect(idleSnap.descendants.count).toBeGreaterThanOrEqual(1);

      // Launch 4 concurrent long-running requests in that runner process.
      const inFlight = Array.from({ length: 4 }, () =>
        api(atom!, "POST", "/slow", { host: hostName, as: adminId, body: { ms: 20_000 } }),
      );
      const wait4 = performance.now() + 2_000;
      while (performance.now() < wait4 && (atom.flows.snapshot().processes[0]?.running ?? 0) < 4) {
        await Bun.sleep(10);
      }

      // Live snapshot on Atom overlays server-side allowedBy, output="remote", live running=4, descendants, and memoryBytes.
      const beforeEnd = atom.flows.snapshot();
      expect(beforeEnd.processes[0]!.id).toBe(procId);
      expect(beforeEnd.processes[0]!.running).toBe(4);
      expect(beforeEnd.processes[0]!.waiting).toBe(0);
      expect(beforeEnd.processes[0]!.idleEnds).toBeUndefined();
      expect(beforeEnd.processes[0]!.descendants.count).toBeGreaterThanOrEqual(1);
      expect(beforeEnd.processes[0]!.output).toBe("remote");
      expect(beforeEnd.processes[0]!.sources[0]!.allowedBy).toBe(adminId);
      expect(beforeEnd.processes[0]!.memoryBytes).toBeGreaterThan(0);

      // End via Flows.endProcess (sends `{ kind: "end_process", id }` over CL12) with exact affectedRuns === 4.
      const endRes = atom.flows.endProcess!(procId, adminId);
      expect(endRes.kind).toBe("ending");
      if (endRes.kind === "ending") {
        expect(endRes.id).toBe(procId);
        expect(endRes.affectedRuns).toBe(4);
      }
      // Immediate second end returns already_over via local RemoteFlows.endingIds!
      expect(atom.flows.endProcess!(procId, adminId)).toEqual({ kind: "already_over" });

      // All 4 in-flight runs fail cleanly with 502 flow.failed (zero hangs!).
      const responses = await Promise.race([
        Promise.all(inFlight),
        Bun.sleep(5_000).then(() => null),
      ]);
      expect(responses).not.toBeNull();
      for (const r of responses!) {
        expect(r.status).toBe(502);
        expect(r.body.error).toBe("flow.failed");
      }

      // Detached descendant cleaned up by runner PT3, and Atom's snapshot ended[] shows procId with overlaid endedBy & output="remote"!
      const deadline = performance.now() + 5_000;
      while (
        performance.now() < deadline &&
        (isAlive(detachedPid) || !(atom.flows.snapshot().ended ?? []).some(e => e.id === procId))
      ) {
        await Bun.sleep(20);
      }
      expect(isAlive(detachedPid)).toBe(false);
      const endedItem = atom.flows.snapshot().ended!.find(e => e.id === procId);
      expect(endedItem).toBeDefined();
      expect(endedItem!.why).toBe("person");
      expect(endedItem!.endedBy).toBe(adminId);
      expect(endedItem!.output).toBe("remote");
      expect(endedItem!.stray).toBe(0);

      // Guard (#296): connect an observer channel after an ended process already exists, run a fresh
      // request (start + end), and verify metadata-only frames carry NO `ended` while the initial
      // post-ack frame and subsequent `"exited"` lifecycle frame DO carry `ended[]` to Atom.
      const observerFrames: Array<Record<string, unknown>> = [];
      const obsTs = Date.now();
      const obsNonce = randomBytes(32).toString("hex");
      const obsProof = signClientAuth(Buffer.from(runnerSecret, "hex"), obsTs, obsNonce);
      const obsWs = new WebSocket(runner.wsUrl, {
        headers: {
          "X-Runner-Version": RUNNER_PROTOCOL_VERSION,
          "X-Runner-Timestamp": String(obsTs),
          "X-Runner-Nonce": obsNonce,
          "X-Runner-Proof": obsProof,
        },
      } as unknown as string[]);
      try {
        await new Promise<void>((resolve, reject) => {
          obsWs.addEventListener("error", () => reject(new Error("observer ws error")));
          obsWs.addEventListener("message", ev => {
            const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
            if (parsed.kind === "hello") {
              obsWs.send(JSON.stringify({ kind: "ack" }));
              return;
            }
            if (parsed.kind === "snapshot") {
              observerFrames.push(parsed);
              if (observerFrames.length === 1) resolve();
            }
          });
        });

        // Initial post-ack frame carries the already-ended `procId`.
        expect(observerFrames[0]!.event).toBe("ready");
        expect(Array.isArray(observerFrames[0]!.ended)).toBe(true);
        expect((observerFrames[0]!.ended as Array<{ id: string }>).some(e => e.id === procId)).toBe(true);

        // Run a fast flow request -> starts a fresh process, runs (start + end metadata frames), then idle.
        const countBeforeRun = observerFrames.length;
        const fastRes = await api(atom, "POST", "/slow", { host: hostName, as: adminId, body: { ms: 20 } });
        expect(fastRes.status).toBe(200);
        const waitMeta = performance.now() + 2_000;
        while (
          performance.now() < waitMeta &&
          observerFrames.slice(countBeforeRun).filter(f => f.event === undefined).length < 2
        ) {
          await Bun.sleep(10);
        }
        const metaFrames = observerFrames.slice(countBeforeRun).filter(f => f.event === undefined);
        expect(metaFrames.length).toBeGreaterThanOrEqual(2);
        for (const frame of metaFrames) {
          expect("ended" in frame).toBe(false);
          expect(frame.ended).toBeUndefined();
        }
        // Atom kept the prior ended record across metadata-only frames (msg.ended === undefined).
        expect((atom.flows.snapshot().ended ?? []).some(e => e.id === procId)).toBe(true);

        // Ending the second process still delivers its ended record to Atom on the `"exited"` lifecycle frame.
        const secondProcId = atom.flows.snapshot().processes[0]!.id;
        expect(secondProcId).not.toBe(procId);
        expect(atom.flows.endProcess!(secondProcId, adminId).kind).toBe("ending");
        const waitSecondEnd = performance.now() + 3_000;
        while (
          performance.now() < waitSecondEnd &&
          !(atom.flows.snapshot().ended ?? []).some(e => e.id === secondProcId)
        ) {
          await Bun.sleep(15);
        }
        expect((atom.flows.snapshot().ended ?? []).some(e => e.id === secondProcId)).toBe(true);
        const exitFrame = observerFrames.find(
          f => f.event === "exited" && Array.isArray(f.ended) && (f.ended as Array<{ id: string }>).some(e => e.id === secondProcId),
        );
        expect(exitFrame).toBeDefined();
      } finally {
        try {
          obsWs.close();
        } catch {}
      }
    } finally {
      await atom?.stop();
      await runner.stop(0);
      if (detachedPid > 1) {
        try {
          process.kill(detachedPid, "SIGKILL");
        } catch {}
      }
    }
  }, 25_000);
});
