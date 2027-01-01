// VT1 to VT10, VT12, VT13 (.justai/expert/contract/the-vault.md):
// Vault sealing, versions, rotation, admin + proof & token authorization, secret bindings on
// `PUT .../runs` (`secrets:<version>`), `context.secret(name)` IPC, process isolation, last-read
// records, leak guard, key replacement (A45), and format 6 -> 7 upgrade.
// Never prints any secret value anywhere.

import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError, type Id } from "../../contract/model";
import { Kernel } from "../kernel/kernel";
import { FORMAT, formatOf, STEPS } from "../kernel/store";
import { archive } from "./registry/files/testing";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { newProof } from "./signin/proof";
import { digestOf } from "./secrets";
import { RevealRate } from "./vault/rate";
import { sealVault, unsealVault } from "./vault/seal";
import { vaultRoutes } from "./vault/routes";
import { serve } from "./serve";
import { askerOf } from "./signin/who";
import { guarded, overPlainHttp } from "./signin/gate";

const tempRoot = mkdtempSync(join(tmpdir(), "atom-vault-test-"));
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

const PASSWORD = "vault-test-admin-password-1234";
const OTHER_PASS = "vault-test-other-password-5678";
const FILE = "package/dist/host/esm/index.js";
const PKG = "@acme/vaulted";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const ENGINE = `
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
      // Reads a secret and returns only its SHA-256 digest + pid (never echoing the secret).
      read: async params => {
        const val = await ctx.secret(params.name);
        return { present: val !== undefined, digest: val === undefined ? null : hash(val), len: val === undefined ? 0 : val.length, pid: process.pid };
      },
      // Delays, then reads a secret (used to test mid-flight binding while sharing a process).
      delayed_read: async params => {
        await sleep(params.ms ?? 200);
        const val = await ctx.secret(params.name);
        return { present: val !== undefined, digest: val === undefined ? null : hash(val), pid: process.pid };
      },
      // Reads a secret N times in one leg (to test the 64-read limit and 65th-read failure).
      many: async params => {
        let last = null;
        for (let i = 0; i < params.count; i++) {
          const val = await ctx.secret(params.name);
          last = val === undefined ? null : hash(val);
        }
        return { count: params.count, digest: last };
      },
      // Catches the 65th-read rejection and tries to return success: Atom still enforces 502 flow.failed.
      many_caught: async params => {
        for (let i = 0; i < params.count; i++) {
          try {
            await ctx.secret(params.name);
          } catch {
            // Swallow rejection on purpose to verify Atom fails the leg outside the process.
          }
        }
        return { ok: true };
      },
      // Sends a raw IPC secret message with a custom id or name (F12 / VT6).
      raw_ipc: async params => {
        if (params.awaitReply) {
          const reply = await new Promise(resolve => {
            const onMsg = msg => {
              if (msg && typeof msg === "object" && msg.secret === params.msg.id) {
                process.off("message", onMsg);
                resolve(msg);
              }
            };
            process.on("message", onMsg);
            process.send(params.msg);
          });
          return { hasValue: typeof reply.value === "string", pid: process.pid };
        }
        process.send(params.msg);
        await sleep(100);
        return { sent: true };
      },
      // Two-leg waiting run that reads a secret in each leg (tests rotation between legs).
      rotate_wait: async params => {
        const val = await ctx.secret(params.name);
        const d = val === undefined ? null : hash(val);
        if (ctx.run.leg === 1) {
          return ctx.wait({ for: "next", keep: { leg1: d }, tell: { key: ctx.run.key } });
        }
        return { leg1: ctx.run.kept?.leg1 ?? null, leg2: d };
      },
      // Leak-guard tests (VT8): reads a secret and tries to leak it through various channels.
      leak: async params => {
        const val = await ctx.secret(params.name);
        const out = params.trim ? val.trim() : val;
        if (params.where === "answer") return { echoed: out };
        if (params.where === "refused") {
          const err = new Error("refused");
          err.status = 400;
          err.name = out;
          throw err;
        }
        if (params.where === "for") return ctx.wait({ for: out });
        if (params.where === "keep") return ctx.wait({ for: "done", keep: { k: out } });
        if (params.where === "tell") return ctx.wait({ for: "done", tell: { t: out } });
        if (params.where === "ask") return ctx.wait({ for: "approve", ask: { of: "reviewer", say: "Check " + out } });
        return { ok: true };
      },
    };
    if (!Object.hasOwn(flows, name)) throw new Error("No flow " + name);
    return { run: flows[name] };
  }
}
`;

const ALL_FLOWS = ["read", "delayed_read", "many", "many_caught", "raw_ipc", "rotate_wait", "leak"];

interface Session {
  cookie: string;
  guard: string;
  userId: Id;
}

interface Answer {
  status: number;
  headers: Headers;
  text: string;
  body: any;
}

interface Env {
  atom: Started;
  kernel: Kernel;
  logs: string[];
  errors: string[];
  admin: Session;
  other: Session;
  host: string;
  storeFile: string;
  keyFile: string;
  filesDir: string;
  advance(ms: number): void;
  setNow(ms: number): void;
  ask(method: string, path: string, opts?: { session?: Session; token?: string; host?: string; body?: unknown; headers?: Record<string, string>; rawBody?: string | Uint8Array; skipGuard?: boolean }): Promise<Answer>;
  publish(version: string, declaredSecrets?: string[], secretsSaid?: Record<string, string>, pkg?: string): Promise<{ entryId: Id; versionId: Id; digest: string }>;
  letRun(version: string, opts?: { secrets?: Record<string, unknown>; roles?: Record<string, string[]>; runs?: boolean; token?: string; session?: Session; skipProof?: boolean; pkg?: string }): Promise<Answer>;
  makeToken(session: Session, permissions: string[], atoms?: Id[] | null, name?: string): Promise<string>;
}

let seq = 0;

async function createEnv(opts: { storeFile?: string; keyFile?: string; filesDir?: string; env?: Record<string, string>; initialNow?: number } = {}): Promise<Env> {
  const dir = mkdtempSync(join(tempRoot, `run-${++seq}-`));
  const storeFile = opts.storeFile ?? join(dir, "store.sqlite");
  const keyFile = opts.keyFile ?? join(dir, "atom.key");
  const filesDir = opts.filesDir ?? join(dir, "files");
  const logs: string[] = [];
  const errors: string[] = [];
  const log: Log = {
    info: line => logs.push(line),
    error: line => errors.push(line),
  };
  let clockMs = opts.initialNow ?? Date.now();
  const host = "app.test.local";
  const atom = await start(
    testSettings({
      AVIOOS_STORE: storeFile,
      AVIOOS_KEY_FILE: keyFile,
      AVIOOS_FILES: filesDir,
      AVIOOS_PORT: "0",
      AVIOOS_GATEWAY_HOSTS: host,
      AVIOOS_FLOW_SECONDS: "5",
      ...opts.env,
    }),
    log,
    { flows: { now: () => clockMs, readyMs: 3000, lookMs: 60_000 }, fires: { lookMs: 60_000, readMs: 60_000 } },
  );
  const kernel = atom.kernel;

  async function ask(
    method: string,
    path: string,
    more: { session?: Session; token?: string; host?: string; body?: unknown; headers?: Record<string, string>; rawBody?: string | Uint8Array; skipGuard?: boolean } = {},
  ): Promise<Answer> {
    const headers: Record<string, string> = {
      host: more.host !== undefined ? `${more.host}:${atom.port}` : `localhost:${atom.port}`,
      ...more.headers,
    };
    if (more.token !== undefined) {
      headers.authorization = `Bearer ${more.token}`;
    } else if (more.session !== undefined) {
      headers.cookie = more.session.cookie;
      if (method !== "GET" && method !== "HEAD" && !more.skipGuard && headers["x-atom-guard"] === undefined) {
        headers["x-atom-guard"] = more.session.guard;
      }
    }
    let payload: string | Uint8Array | undefined;
    if (more.rawBody !== undefined) {
      payload = more.rawBody;
    } else if (more.body !== undefined) {
      if (headers["content-type"] === undefined) headers["content-type"] = "application/json";
      payload = JSON.stringify(more.body);
    }
    const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers, body: payload });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text === "" ? null : JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: res.status, headers: res.headers, text, body };
  }

  async function signIn(name: string, password: string): Promise<Session> {
    const res = await ask("POST", "/api/v1/sign-in/password", { body: { name, password } });
    expect(res.status).toBe(200);
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
    const me = await ask("GET", "/api/v1/me", { headers: { cookie } });
    expect(me.status).toBe(200);
    return { cookie, guard: me.body.guard as string, userId: me.body.user.id as Id };
  }

  // First-time setup (when signing in on a fresh store).
  let admin: Session;
  let other: Session;
  if (atom.gate.setup !== null) {
    const setupRes = await ask("POST", "/api/v1/setup", { body: { code: atom.gate.setup.code, name: "root", password: PASSWORD } });
    expect(setupRes.status).toBe(201);
    admin = await signIn("root", PASSWORD);
    // Create non-admin user "alice" with password.
    const usersFolder = (await kernel.byUrn("users"))!.id;
    const mkUser = await ask("POST", "/api/v1/atoms", { session: admin, body: { parent_id: usersFolder, doc: { name: "alice", type: "atom.user" } } });
    expect(mkUser.status).toBe(201);
    const aliceId = mkUser.body.id as Id;
    const setPw = await ask("PUT", `/api/v1/users/${aliceId}/password`, { session: admin, body: { password: OTHER_PASS, current: PASSWORD } });
    expect(setPw.status).toBe(200);
    other = await signIn("alice", OTHER_PASS);
    // Create gateway host atom so flow requests work on `host`.
    const gwRoot = (await kernel.byUrn("gateway"))!.id;
    const mkHost = await ask("POST", "/api/v1/atoms", { session: admin, body: { parent_id: gwRoot, doc: { name: host, type: "gateway.host", host } } });
    expect(mkHost.status).toBe(201);
  } else {
    admin = await signIn("root", PASSWORD);
    other = await signIn("alice", OTHER_PASS);
  }

  const { bytes: tar, digest } = archive([{ path: FILE, content: ENGINE }]);

  async function publish(
    version: string,
    declaredSecrets: string[] = ["api_key", "second_key", "constructor"],
    secretsSaid?: Record<string, string>,
    pkg: string = PKG,
  ): Promise<{ entryId: Id; versionId: Id; digest: string }> {
    const up = await ask("PUT", `/api/v1/registry/${pkg}/files/${digest}`, {
      session: admin,
      rawBody: tar,
      headers: { "content-type": "application/gzip" },
    });
    expect([200, 201]).toContain(up.status);
    const pub = await ask("PUT", `/api/v1/registry/${pkg}/${version}`, {
      session: admin,
      body: {
        kind: "fnet.flow",
        doc: { secrets: declaredSecrets, ...(secretsSaid !== undefined ? { secretsSaid } : {}) },
        files: { build: digest },
      },
    });
    expect([200, 201]).toContain(pub.status);
    return { entryId: pub.body.entry.id as Id, versionId: pub.body.version.id as Id, digest };
  }

  async function letRun(
    version: string,
    more: { secrets?: Record<string, unknown>; roles?: Record<string, string[]>; runs?: boolean; token?: string; session?: Session; skipProof?: boolean; pkg?: string } = {},
  ): Promise<Answer> {
    const session = more.token === undefined ? (more.session ?? admin) : undefined;
    const runs = more.runs ?? true;
    const body: Record<string, unknown> = runs
      ? {
          runs: true,
          file: FILE,
          flows: ALL_FLOWS,
          ...(more.secrets !== undefined ? { secrets: more.secrets } : {}),
          ...(more.roles !== undefined ? { roles: more.roles } : {}),
          ...(session !== undefined && !more.skipProof ? { current: session === admin ? PASSWORD : OTHER_PASS } : {}),
        }
      : { runs: false };
    return ask("PUT", `/api/v1/registry/${more.pkg ?? PKG}/${version}/runs`, { session, token: more.token, body });
  }

  async function makeToken(session: Session, permissions: string[], atoms: Id[] | null = null, name = "test-tok"): Promise<string> {
    const res = await ask("POST", "/api/v1/me/tokens", {
      session,
      body: {
        name,
        permissions,
        ...(atoms !== null ? { atoms } : {}),
        current: session === admin ? PASSWORD : OTHER_PASS,
      },
    });
    expect(res.status).toBe(201);
    return res.body.token as string;
  }

  return {
    atom,
    kernel,
    logs,
    errors,
    admin,
    other,
    host,
    storeFile,
    keyFile,
    filesDir,
    advance: ms => {
      clockMs += ms;
    },
    setNow: ms => {
      clockMs = ms;
    },
    ask,
    publish,
    letRun,
    makeToken,
  };
}

async function addFlowAddress(env: Env, pathName: string, version: string, flow: string): Promise<Id> {
  const gwRoot = (await env.kernel.byUrn("gateway"))!.id;
  const hostAtom = (await env.kernel.child(gwRoot, env.host))!;
  const res = await env.ask("POST", "/api/v1/atoms", {
    session: env.admin,
    body: {
      parent_id: hostAtom.id,
      doc: {
        name: pathName,
        type: "gateway.address",
        serves: { flow: { of: PKG, version, flow, methods: ["POST"] } },
      },
    },
  });
  expect(res.status).toBe(201);
  return res.body.id as Id;
}

describe("Vault (VT1 to VT10, VT12, VT13)", () => {
  test("VT1: vault hidden from atom requests, lists, subtrees, and search; name & description validation", async () => {
    const env = await createEnv();
    try {
      const val = "dummy-vt1-secret-value-0001";
      const created = await env.ask("PUT", "/api/v1/vault/service_key.prod-1", {
        session: env.admin,
        body: { value: val, description: "Primary key", current: PASSWORD },
      });
      expect(created.status).toBe(201);
      expect(created.body.name).toBe("service_key.prod-1");
      expect(created.body.version).toBe(1);
      expect(created.body.kind).toBe("text");
      expect(created.text).not.toContain(val);

      const vaultAtom = (await env.kernel.byUrn("vault"))!;
      const secretAtom = (await env.kernel.child(vaultAtom.id, "service_key.prod-1"))!;
      const versionAtom = (await env.kernel.child(secretAtom.id, "1"))!;
      const systemAtom = (await env.kernel.byUrn("system"))!;

      // Hidden from every atom endpoint.
      expect((await env.ask("GET", "/api/v1/urn/vault", { session: env.admin })).status).toBe(404);
      expect((await env.ask("GET", `/api/v1/atoms/${vaultAtom.id}`, { session: env.admin })).status).toBe(404);
      expect((await env.ask("GET", `/api/v1/atoms/${secretAtom.id}`, { session: env.admin })).status).toBe(404);
      expect((await env.ask("GET", `/api/v1/atoms/${versionAtom.id}`, { session: env.admin })).status).toBe(404);
      expect((await env.ask("GET", `/api/v1/atoms/${vaultAtom.id}/children`, { session: env.admin })).status).toBe(404);
      expect((await env.ask("DELETE", `/api/v1/atoms/${vaultAtom.id}`, { session: env.admin })).status).toBe(404);

      // Subtree of system shows `vault` closed (nothing below it).
      const sub = await env.ask("GET", `/api/v1/atoms/${systemAtom.id}/subtree?limit=1000`, { session: env.admin });
      expect(sub.status).toBe(200);
      const ids = (sub.body.atoms as Array<{ id: Id }>).map(a => a.id);
      expect(ids).not.toContain(secretAtom.id);
      expect(ids).not.toContain(versionAtom.id);

      // Search never finds secrets under vault.
      const search = await env.ask("POST", "/api/v1/search", { session: env.admin, body: { q: "service_key" } });
      expect(search.status).toBe(200);
      expect((search.body.atoms as Array<{ id: Id }>).map(a => a.id)).not.toContain(secretAtom.id);

      // Name validation: refused & accepted.
      for (const bad of ["1bad", "BadName", "_under", "-dash", "a".repeat(65), "space name"]) {
        const res = await env.ask("PUT", `/api/v1/vault/${encodeURIComponent(bad)}`, {
          session: env.admin,
          body: { value: val, current: PASSWORD },
        });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe("input.invalid");
        expect(res.text).not.toContain(val);
      }
      const maxName = "a" + "b".repeat(63);
      expect(
        (await env.ask("PUT", `/api/v1/vault/${maxName}`, { session: env.admin, body: { value: val, current: PASSWORD } })).status,
      ).toBe(201);

      // Description validation: 200 chars accepted, 201 chars and control chars refused.
      const d200 = "x".repeat(200);
      expect(
        (await env.ask("PUT", "/api/v1/vault/desc_ok", { session: env.admin, body: { value: val, description: d200, current: PASSWORD } })).status,
      ).toBe(201);
      const d201 = "x".repeat(201);
      const badDesc = await env.ask("PUT", "/api/v1/vault/desc_bad", {
        session: env.admin,
        body: { value: val, description: d201, current: PASSWORD },
      });
      expect(badDesc.status).toBe(400);
      expect(badDesc.text).not.toContain(val);
      expect(badDesc.text).not.toContain(d201);

      const ctrlDesc = await env.ask("PUT", "/api/v1/vault/desc_ctrl", {
        session: env.admin,
        body: { value: val, description: "bad\nline", current: PASSWORD },
      });
      expect(ctrlDesc.status).toBe(400);
    } finally {
      await env.atom.stop();
    }
  }, 20_000);

  test("VT2: value bounds, 413 on 32768 quotes, sealing & AAD binding, 10-version eviction & vault.full, A45 key replacement", async () => {
    const env = await createEnv();
    try {
      // 0 bytes refused, 32769 bytes refused, 32768 bytes accepted, 32768 `"` -> 413 request.too_large.
      expect(
        (await env.ask("PUT", "/api/v1/vault/size_test", { session: env.admin, body: { value: "", current: PASSWORD } })).status,
      ).toBe(400);
      expect(
        (await env.ask("PUT", "/api/v1/vault/size_test", { session: env.admin, body: { value: "a".repeat(32769), current: PASSWORD } })).status,
      ).toBe(400);
      // Multibyte UTF-8 > 32,768 bytes and unpaired surrogate are rejected.
      expect(
        (await env.ask("PUT", "/api/v1/vault/size_test", { session: env.admin, body: { value: "é".repeat(16385), current: PASSWORD } })).status,
      ).toBe(400);
      expect(
        (
          await env.ask("PUT", "/api/v1/vault/size_test", {
            session: env.admin,
            headers: { "content-type": "application/json" },
            rawBody: `{"value":"bad\\ud800surrogate","current":${JSON.stringify(PASSWORD)}}`,
          })
        ).status,
      ).toBe(400);
      const exact = "k".repeat(32768);
      const ok = await env.ask("PUT", "/api/v1/vault/size_test", {
        session: env.admin,
        body: { value: exact, current: PASSWORD },
      });
      expect(ok.status).toBe(201);
      expect(ok.text).not.toContain("kkkk");

      const quotes = '"'.repeat(32768);
      const tooBig = await env.ask("PUT", "/api/v1/vault/size_quotes", {
        session: env.admin,
        body: { value: quotes, current: PASSWORD },
      });
      expect(tooBig.status).toBe(413);
      expect(tooBig.body.error).toBe("request.too_large");

      // Sealing: plaintext not in store, AAD bound to secretId and version.
      const plain = "dummy-sealed-plaintext-9911";
      const s1 = await env.ask("PUT", "/api/v1/vault/sealed_one", { session: env.admin, body: { value: plain, current: PASSWORD } });
      expect(s1.status).toBe(201);
      const vaultRoot = (await env.kernel.byUrn("vault"))!;
      const secretAtom = (await env.kernel.child(vaultRoot.id, "sealed_one"))!;
      const verAtom = (await env.kernel.child(secretAtom.id, "1"))!;
      const sealedText = verAtom.doc.sealed as string;
      expect(typeof sealedText).toBe("string");
      expect(JSON.stringify(verAtom.doc)).not.toContain(plain);
      expect(unsealVault(env.atom.key, secretAtom.id, 1, sealedText)).toBe(plain);
      // Copied to another secret or another version fails to open!
      expect(unsealVault(env.atom.key, "other-secret-id", 1, sealedText)).toBeNull();
      expect(unsealVault(env.atom.key, secretAtom.id, 2, sealedText)).toBeNull();
      // Freshly sealed ciphertext is unique (random IV).
      expect(sealVault(env.atom.key, secretAtom.id, 1, plain)).not.toBe(sealedText);

      // 10 versions kept; 11th drops oldest unheld; all 10 held -> 409 vault.full.
      for (let v = 1; v <= 10; v++) {
        const res = await env.ask("PUT", "/api/v1/vault/rotating", {
          session: env.admin,
          body: { value: `dummy-rot-val-${v}-xxxxxxxx`, current: PASSWORD },
        });
        expect(res.status).toBe(v === 1 ? 201 : 200);
        expect(res.body.version).toBe(v);
      }
      // Pin version 1 via a flow version so version 2 (oldest unheld) gets evicted on 11th write!
      await env.publish("1.0.0", ["api_key"]);
      const bindV1 = await env.letRun("1.0.0", { secrets: { api_key: { secret: "rotating", version: 1 } } });
      expect(bindV1.status).toBe(200);

      const v11 = await env.ask("PUT", "/api/v1/vault/rotating", {
        session: env.admin,
        body: { value: "dummy-rot-val-11-xxxxxxxx", current: PASSWORD },
      });
      expect(v11.status).toBe(200);
      expect(v11.body.version).toBe(11);
      // Rotation answer names bindings holding older versions (VT3, VT9).
      expect(v11.body.holding_older).toEqual([
        expect.objectContaining({ entry: PKG, version: "1.0.0", name: "api_key", bound_version: 1 }),
      ]);
      const list1 = await env.ask("GET", "/api/v1/vault", { session: env.admin });
      const rotEntry = (list1.body.secrets as any[]).find(s => s.name === "rotating");
      const nums = (rotEntry.versions as any[]).map(v => v.version).sort((a: number, b: number) => a - b);
      // v1 held, v2 evicted, v3..v11 kept (10 total).
      expect(nums).toEqual([1, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

      // Now hold all 10 versions across 10 flow versions -> 12th write fails 409 vault.full!
      const pinnedNums = [1, 3, 4, 5, 6, 7, 8, 9, 10, 11];
      for (let i = 1; i < pinnedNums.length; i++) {
        const fv = `1.0.${i}`;
        await env.publish(fv, ["api_key"]);
        const r = await env.letRun(fv, { secrets: { api_key: { secret: "rotating", version: pinnedNums[i] } } });
        expect(r.status).toBe(200);
      }
      const fullRes = await env.ask("PUT", "/api/v1/vault/rotating", {
        session: env.admin,
        body: { value: "dummy-rot-val-12-xxxxxxxx", current: PASSWORD },
      });
      expect(fullRes.status).toBe(409);
      expect(fullRes.body.error).toBe("vault.full");
      expect(fullRes.text).not.toContain("dummy-rot-val-12");

      // A45 key replacement: stop, replace key, restart -> vault versions counted in log & read as undefined.
      const addrFlow = await addFlowAddress(env, "rot-check", "1.0.0", "read");
      expect(addrFlow).toBeTruthy();
      const beforeReplace = await env.ask("POST", "/rot-check", { host: env.host, body: { name: "api_key" } });
      expect(beforeReplace.status).toBe(200);
      expect(beforeReplace.body.present).toBe(true);
      expect(beforeReplace.body.digest).toBe(sha256("dummy-rot-val-1-xxxxxxxx"));

      const fp = (await env.kernel.keyFingerprint())!;
      const storeFile = env.storeFile;
      const keyFile = env.keyFile;
      const filesDir = env.filesDir;
      await env.atom.stop();

      const newKey = "ab".repeat(32);
      const logs2: string[] = [];
      const atom2 = await start(
        testSettings({
          AVIOOS_STORE: storeFile,
          AVIOOS_KEY: newKey,
          AVIOOS_KEY_REPLACED: fp.slice(0, 16),
          AVIOOS_FILES: filesDir,
          AVIOOS_PORT: "0",
          AVIOOS_GATEWAY_HOSTS: env.host,
          AVIOOS_FLOW_SECONDS: "5",
        }),
        { info: line => logs2.push(line), error: line => logs2.push(line) },
        { flows: { readyMs: 3000, lookMs: 60_000 }, fires: { lookMs: 60_000, readMs: 60_000 } },
      );
      try {
        // Counted in the start log (10 versions of rotating + 1 of sealed_one + 1 of size_test + 2 passwords).
        expect(logs2.some(l => l.includes("the key was replaced:") && l.includes("vault versions"))).toBe(true);
        // Bound flow now reads as undefined!
        const afterReplace = await fetch(`http://127.0.0.1:${atom2.port}/rot-check`, {
          method: "POST",
          headers: { host: `${env.host}:${atom2.port}`, "content-type": "application/json" },
          body: JSON.stringify({ name: "api_key" }),
        });
        expect(afterReplace.status).toBe(200);
        const body2 = (await afterReplace.json()) as any;
        expect(body2.present).toBe(false);
      } finally {
        await atom2.stop();
        void keyFile;
      }
    } finally {
      await env.atom.stop();
    }
  }, 20_000);

  test("VT3, VT4, VT9, VT12: auth order, proof, tokens, Origin:null, pagination, C8 exclusion, delete semantics", async () => {
    const env = await createEnv();
    try {
      const secretVal = "dummy-vt3-secret-val-8822";

      // Origin: null refused pre-auth on every method including OPTIONS across all vault paths (never ACAO: null).
      for (const path of ["/api/v1/vault", "/api/v1/vault/alpha", "/api/v1/vault/alpha/versions/1"]) {
        for (const method of ["OPTIONS", "GET", "PUT", "DELETE"]) {
          const res = await env.ask(method, path, {
            session: env.admin,
            headers: { origin: "null" },
          });
          expect(res.status).toBe(403);
          expect(res.body.error).toBe("request.forged");
          expect(res.headers.get("access-control-allow-origin")).toBeNull();
        }
      }

      // W11: missing X-Atom-Guard on vault mutations with session -> 403 request.forged.
      expect((await env.ask("PUT", "/api/v1/vault/alpha", { session: env.admin, skipGuard: true, body: { value: secretVal, current: PASSWORD } })).status).toBe(403);
      expect((await env.ask("DELETE", "/api/v1/vault/alpha", { session: env.admin, skipGuard: true })).status).toBe(403);
      expect((await env.ask("DELETE", "/api/v1/vault/alpha/versions/1", { session: env.admin, skipGuard: true })).status).toBe(403);

      // Guest & non-admin get 403 permission.denied BEFORE `:name` is validated!
      for (const who of [{}, { session: env.other }]) {
        const rGet = await env.ask("GET", "/api/v1/vault?limit=notanumber", who);
        expect(rGet.status).toBe(403);
        expect(rGet.body).toEqual({ error: "permission.denied", permission: "vault.read" });

        const rPut = await env.ask("PUT", "/api/v1/vault/INVALID_NAME!", { ...who, body: { value: secretVal } });
        expect(rPut.status).toBe(403);
        expect(rPut.body).toEqual({ error: "permission.denied", permission: "vault.write" });

        const rDel = await env.ask("DELETE", "/api/v1/vault/INVALID_NAME!", who);
        expect(rDel.status).toBe(403);
        expect(rDel.body).toEqual({ error: "permission.denied", permission: "vault.write" });

        const rDelV = await env.ask("DELETE", "/api/v1/vault/INVALID_NAME!/versions/notnum", who);
        expect(rDelV.status).toBe(403);
        expect(rDelV.body).toEqual({ error: "permission.denied", permission: "vault.write" });
      }

      // Admin session without proof -> 401 sign_in.again.
      const noProofPut = await env.ask("PUT", "/api/v1/vault/alpha", {
        session: env.admin,
        body: { value: secretVal },
      });
      expect(noProofPut.status).toBe(401);
      expect(noProofPut.body.error).toBe("sign_in.again");
      expect(noProofPut.text).not.toContain(secretVal);

      // Admin session with proof -> 201 making, 200 rotating.
      const mk = await env.ask("PUT", "/api/v1/vault/alpha", {
        session: env.admin,
        body: { value: secretVal, description: "Alpha key", current: PASSWORD },
      });
      expect(mk.status).toBe(201);
      expect(mk.text).not.toContain(secretVal);

      const rot = await env.ask("PUT", "/api/v1/vault/alpha", {
        session: env.admin,
        body: { value: "dummy-vt3-secret-val-8823", current: PASSWORD },
      });
      expect(rot.status).toBe(200);
      expect(rot.body.version).toBe(2);
      expect(rot.body.description).toBe("Alpha key"); // Preserved on rotation!

      // Admin session delete without proof -> 401 sign_in.again (even without body), both secret and version.
      const noProofDel = await env.ask("DELETE", "/api/v1/vault/alpha", { session: env.admin });
      expect(noProofDel.status).toBe(401);
      expect(noProofDel.body.error).toBe("sign_in.again");
      const noProofDelVer = await env.ask("DELETE", "/api/v1/vault/alpha/versions/1", { session: env.admin });
      expect(noProofDelVer.status).toBe(401);
      expect(noProofDelVer.body.error).toBe("sign_in.again");

      // Genuine app token (SH10): refused on every vault route (403) and pre-auth on Origin: null (403, no ACAO).
      const appArc = archive([{ path: "package/app/index.js", content: "export default {};" }]);
      const appUp = await env.ask("PUT", `/api/v1/registry/@acme/viewer/files/${appArc.digest}`, {
        session: env.admin,
        rawBody: appArc.bytes,
        headers: { "content-type": "application/gzip" },
      });
      expect([200, 201]).toContain(appUp.status);
      const appPub = await env.ask("PUT", "/api/v1/registry/@acme/viewer/1.0.0", {
        session: env.admin,
        body: {
          kind: "fnet.flow",
          doc: { app: { entry: "app/index.js", opens: ["atom.folder"], asks: ["atom.get"] } },
          files: { build: appArc.digest },
        },
      });
      expect([200, 201]).toContain(appPub.status);
      const appGrant = await env.ask("PUT", "/api/v1/registry/@acme/viewer/1.0.0/app", {
        session: env.admin,
        body: { app: true, opens: ["atom.folder"], grants: ["atom.get"], current: PASSWORD },
      });
      expect(appGrant.status).toBe(200);
      const appsList = await env.ask("GET", "/api/v1/apps", { session: env.admin });
      const appId = (appsList.body.apps as Array<{ id: Id; scope: string; name: string }>).find(a => a.scope === "@acme" && a.name === "viewer")!.id;
      const rootDir = (await env.kernel.child((await env.kernel.byUrn("userdirs"))!.id, env.admin.userId))!.id;
      const appFolder = (await env.kernel.create({ parent_id: rootDir, doc: { name: "app-doc", type: "atom.folder" } })).id;
      const openApp = await env.ask("POST", `/api/v1/apps/${appId}/open`, {
        session: env.admin,
        body: { atom: appFolder, consent: appFolder, grants: ["atom.get", "atom.list", "atom.edit"] },
      });
      expect(openApp.status).toBe(200);
      const appTok = openApp.body.token as string;
      expect((await env.ask("GET", "/api/v1/vault", { token: appTok })).status).toBe(403);
      expect((await env.ask("PUT", "/api/v1/vault/app_try", { token: appTok, body: { value: "dummy-app-0001" } })).status).toBe(403);
      expect((await env.ask("DELETE", "/api/v1/vault/alpha", { token: appTok })).status).toBe(403);
      expect((await env.ask("DELETE", "/api/v1/vault/alpha/versions/1", { token: appTok })).status).toBe(403);
      const appOriginNull = await env.ask("GET", "/api/v1/vault", { token: appTok, headers: { origin: "null" } });
      expect(appOriginNull.status).toBe(403);
      expect(appOriginNull.body.error).toBe("request.forged");
      expect(appOriginNull.headers.get("access-control-allow-origin")).toBeNull();

      // Tokens: unbound vault.read, unbound vault.write, atom-bound token, unrelated token.
      const readTok = await env.makeToken(env.admin, ["vault.read"], null, "v-read");
      const writeTok = await env.makeToken(env.admin, ["vault.write"], null, "v-write");
      const plainTok = await env.makeToken(env.admin, ["atom.get"], null, "v-none");
      const userDirs = (await env.kernel.byUrn("userdirs"))!.id;
      const boundTok = await env.makeToken(env.admin, ["vault.read", "vault.write"], [userDirs], "v-bound");
      const otherTok = await env.makeToken(env.other, ["vault.read", "vault.write"], null, "other-tok");

      expect((await env.ask("GET", "/api/v1/vault", { token: readTok })).status).toBe(200);
      expect((await env.ask("GET", "/api/v1/vault", { token: writeTok })).status).toBe(403);
      expect((await env.ask("GET", "/api/v1/vault", { token: plainTok })).status).toBe(403);
      expect((await env.ask("GET", "/api/v1/vault", { token: boundTok })).status).toBe(403);
      expect((await env.ask("GET", "/api/v1/vault", { token: otherTok })).status).toBe(403);

      expect((await env.ask("PUT", "/api/v1/vault/beta", { token: readTok, body: { value: "dummy-beta-0001" } })).status).toBe(403);
      expect((await env.ask("PUT", "/api/v1/vault/beta", { token: boundTok, body: { value: "dummy-beta-0001" } })).status).toBe(403);
      expect((await env.ask("PUT", "/api/v1/vault/beta", { token: otherTok, body: { value: "dummy-beta-0001" } })).status).toBe(403);
      expect((await env.ask("PUT", "/api/v1/vault/beta", { token: writeTok, body: { value: "dummy-beta-0001" } })).status).toBe(201);
      expect((await env.ask("PUT", "/api/v1/vault/gamma", { token: writeTok, body: { value: "dummy-gamma-0001" } })).status).toBe(201);

      // Pagination (H14, H15) & kind: "text" (VT12) & never any value.
      const p1 = await env.ask("GET", "/api/v1/vault?limit=2", { token: readTok });
      expect(p1.status).toBe(200);
      expect(p1.body.secrets).toHaveLength(2);
      expect(p1.body.secrets.map((s: any) => s.name)).toEqual(["alpha", "beta"]);
      expect(p1.body.secrets[0].kind).toBe("text");
      expect(p1.body.next).toBeTruthy();
      expect(p1.text).not.toContain(secretVal);
      const p2 = await env.ask("GET", `/api/v1/vault?limit=2&after=${encodeURIComponent(p1.body.next)}`, { token: readTok });
      expect(p2.status).toBe(200);
      expect(p2.body.secrets.map((s: any) => s.name)).toEqual(["gamma"]);
      expect(p2.body.next).toBeNull();

      // C8 record of changes excludes every change under `vault`, and raw kernel changes hold no value.
      const c8 = await env.ask("GET", "/api/v1/changes?after=0&limit=1000", { session: env.admin });
      expect(c8.status).toBe(200);
      expect(c8.body.changes.some((c: any) => c.type === "vault.secret" || c.type === "vault.version")).toBe(false);
      const rawChanges = await env.kernel.changes(0, 1000);
      expect(JSON.stringify(rawChanges)).not.toContain(secretVal);
      expect(env.logs.join("\n")).not.toContain(secretVal);
      expect(env.errors.join("\n")).not.toContain(secretVal);

      // Current version cannot be removed while an unpinned binding follows it; older version CAN be removed.
      await env.publish("1.0.0", ["api_key"]);
      expect((await env.letRun("1.0.0", { secrets: { api_key: "alpha" } })).status).toBe(200);
      const delCur = await env.ask("DELETE", "/api/v1/vault/alpha/versions/2", { token: writeTok });
      expect(delCur.status).toBe(409);
      expect(delCur.body).toEqual({ error: "vault.bound", secret: "alpha" });
      expect(delCur.text).not.toContain(PKG); // Never reveals who binds it!

      const delOld = await env.ask("DELETE", "/api/v1/vault/alpha/versions/1", { token: writeTok });
      expect(delOld.status).toBe(200);
      expect(delOld.body.secret_removed).toBe(false);

      // Removing a secret's only version is refused while bound, and removes the secret when unbound!
      const delOnlyBound = await env.ask("DELETE", "/api/v1/vault/alpha/versions/2", { token: writeTok });
      expect(delOnlyBound.status).toBe(409);
      expect(delOnlyBound.body).toEqual({ error: "vault.bound", secret: "alpha" });

      expect((await env.letRun("1.0.0", { secrets: {} })).status).toBe(200);
      const delOnly = await env.ask("DELETE", "/api/v1/vault/alpha/versions/2", { token: writeTok });
      expect(delOnly.status).toBe(200);
      expect(delOnly.body.secret_removed).toBe(true);

      // Secret is gone now; deleting current version when NO unpinned binding follows it succeeds!
      expect((await env.ask("DELETE", "/api/v1/vault/alpha", { token: writeTok })).status).toBe(404);
      expect((await env.ask("PUT", "/api/v1/vault/beta", { token: writeTok, body: { value: "dummy-beta-0002" } })).status).toBe(200);
      const delBetaCur = await env.ask("DELETE", "/api/v1/vault/beta/versions/2", { token: writeTok });
      expect(delBetaCur.status).toBe(200);
      expect(delBetaCur.body).toEqual({ removed: "beta", version: 2, secret_removed: false });

      // Removing beta whole with token works too.
      const delBeta = await env.ask("DELETE", "/api/v1/vault/beta", { token: writeTok });
      expect(delBeta.status).toBe(200);
      expect(delBeta.body).toEqual({ removed: "beta" });

      // VT3, A27: exhausting wrong proof tries on a vault write triggers 429 sign_in.too_many with Retry-After and wait.
      let tooMany: Answer | null = null;
      for (let i = 0; i < 12; i++) {
        const res = await env.ask("PUT", "/api/v1/vault/gamma", {
          session: env.admin,
          body: { value: "dummy-gamma-0002", current: "wrong-password" },
        });
        if (res.status === 429) {
          tooMany = res;
          break;
        }
        expect(res.status).toBe(401);
        expect(res.body.error).toBe("sign_in.again");
      }
      expect(tooMany).not.toBeNull();
      expect(tooMany!.body.error).toBe("sign_in.too_many");
      expect(typeof tooMany!.body.wait).toBe("number");
      expect(tooMany!.headers.get("retry-after")).toBeTruthy();
    } finally {
      await env.atom.stop();
    }
  }, 20_000);

  test("VT5: bindings on PUT .../runs, H2 coexistence with run.roles, check order, G12 visibility, yank/withdraw/recreate", async () => {
    const env = await createEnv();
    try {
      const val1 = "dummy-vt5-secret-one-1111";
      const val2 = "dummy-vt5-secret-two-2222";
      expect((await env.ask("PUT", "/api/v1/vault/s_one", { session: env.admin, body: { value: val1, current: PASSWORD } })).status).toBe(201);
      expect((await env.ask("PUT", "/api/v1/vault/s_two", { session: env.admin, body: { value: val2, current: PASSWORD } })).status).toBe(201);

      const { entryId } = await env.publish("1.0.0", ["api_key", "second_key"]);

      // 65 names -> 400.
      const tooMany: Record<string, string> = {};
      for (let i = 0; i < 65; i++) tooMany[`k_${i}`] = "s_one";
      expect((await env.letRun("1.0.0", { secrets: tooMany })).status).toBe(400);

      // Name not of Flownet's form -> 400 (never echoes arbitrary unvalidated key).
      const badForm = await env.letRun("1.0.0", { secrets: { "Bad-Name": "s_one" } });
      expect(badForm.status).toBe(400);
      expect(badForm.body).toEqual({ error: "input.invalid" });

      // Undeclared name -> 400 naming it (post-proof).
      const undeclared = await env.letRun("1.0.0", { secrets: { not_declared: "s_one" } });
      expect(undeclared.status).toBe(400);
      expect(undeclared.body).toEqual({ error: "input.invalid", name: "not_declared" });

      // Missing secret or missing held version -> 401 BEFORE proof, 400 AFTER proof!
      const missingNoProof = await env.letRun("1.0.0", { secrets: { api_key: "does_not_exist" }, skipProof: true });
      expect(missingNoProof.status).toBe(401);
      expect(missingNoProof.body.error).toBe("sign_in.again");

      const missingAfterProof = await env.letRun("1.0.0", { secrets: { api_key: "does_not_exist" } });
      expect(missingAfterProof.status).toBe(400);
      expect(missingAfterProof.body).toEqual({ error: "input.invalid", name: "does_not_exist" });

      const missingVer = await env.letRun("1.0.0", { secrets: { api_key: { secret: "s_one", version: 9 } } });
      expect(missingVer.status).toBe(400);
      expect(missingVer.body).toEqual({ error: "input.invalid", name: "s_one" });

      // Non-admin gets 403 flow.run with zero word of vault (even if secret missing).
      // Grant alice owner on `@acme` scope (which has its own grant list per G9) so she sees the version.
      const rbacRoot = (await env.kernel.byUrn("rbac"))!.id;
      const scopeAtom = (await env.kernel.child((await env.kernel.byUrn("registry"))!.id, "@acme"))!;
      const scopeList = (await env.kernel.child(rbacRoot, scopeAtom.id))!;
      const ownerRole = (await env.kernel.byUrn("role/owner"))!.id;
      await env.kernel.create({ parent_id: scopeList.id, doc: { name: env.other.userId, type: "atom.rbac.user", role_id: ownerRole } });
      const nonAdmin = await env.letRun("1.0.0", { session: env.other, secrets: { api_key: "does_not_exist" } });
      expect(nonAdmin.status).toBe(403);
      expect(nonAdmin.body).toEqual({ error: "permission.denied", permission: "flow.run" });

      // Admin token with `flow.run` alone, or atom-bound token with `vault.write`, -> 403 permission.denied naming `vault.write`.
      const flowOnlyTok = await env.makeToken(env.admin, ["atom.get", "flow.run"], null, "flow-only");
      const flowAndVaultTok = await env.makeToken(env.admin, ["atom.get", "flow.run", "vault.write"], null, "flow-vault");
      const boundFlowVaultTok = await env.makeToken(env.admin, ["atom.get", "flow.run", "vault.write"], [entryId], "bound-flow-vault");
      const boundVaultReadTok = await env.makeToken(env.admin, ["atom.get", "vault.read"], [entryId], "bound-v-read");
      const vaultReadTok = await env.makeToken(env.admin, ["atom.get", "vault.read"], null, "v-read-reg");
      const regReadTok = await env.makeToken(env.admin, ["atom.get"], null, "reg-only");

      const noVaultWrite = await env.letRun("1.0.0", { token: flowOnlyTok, secrets: { api_key: "s_one" } });
      expect(noVaultWrite.status).toBe(403);
      expect(noVaultWrite.body).toEqual({ error: "permission.denied", permission: "vault.write" });
      const boundNoVaultWrite = await env.letRun("1.0.0", { token: boundFlowVaultTok, secrets: { api_key: "s_one" } });
      expect(boundNoVaultWrite.status).toBe(403);
      expect(boundNoVaultWrite.body).toEqual({ error: "permission.denied", permission: "vault.write" });

      // Bind secrets AND ask roles together (proves `secrets:1.0.0` coexists with `run.roles` named `1.0.0`!).
      const bound = await env.letRun("1.0.0", {
        token: flowAndVaultTok,
        roles: { reviewer: [`user:${env.admin.userId}`] },
        secrets: { api_key: "s_one", second_key: { secret: "s_two", version: 1 } },
      });
      expect(bound.status).toBe(200);
      // Token had vault.write (not vault.read), so G12 omits runs.secrets here; admin session sees it!
      expect(bound.body.version.runs.secrets).toBeUndefined();

      // Bindings are NOT in the `runs:1.0.0` mark atom.
      const mark = (await env.kernel.child(entryId, "runs:1.0.0"))!;
      expect(mark.doc.secrets).toBeUndefined();

      // G12 visibility: admin session and unbound vault.read token see `runs.secrets`; alice & plain token do NOT.
      const g12Admin = await env.ask("GET", `/api/v1/registry/${PKG}/1.0.0`, { session: env.admin });
      expect(g12Admin.status).toBe(200);
      expect(g12Admin.body.version.runs.secrets).toEqual({ api_key: "s_one", second_key: { secret: "s_two", version: 1 } });
      expect(g12Admin.body.version.runs.roles).toEqual({ reviewer: [`user:${env.admin.userId}`] });

      const g12List = await env.ask("GET", `/api/v1/registry/${PKG}`, { token: vaultReadTok });
      expect(g12List.status).toBe(200);
      expect(g12List.body.versions[0].runs.secrets).toEqual({ api_key: "s_one", second_key: { secret: "s_two", version: 1 } });

      const g12Other = await env.ask("GET", `/api/v1/registry/${PKG}/1.0.0`, { session: env.other });
      expect(g12Other.status).toBe(200);
      expect(g12Other.body.version.runs.secrets).toBeUndefined();

      const g12Plain = await env.ask("GET", `/api/v1/registry/${PKG}/1.0.0`, { token: regReadTok });
      expect(g12Plain.status).toBe(200);
      expect(g12Plain.body.version.runs.secrets).toBeUndefined();
      // Atom-bound token with `vault.read` is also denied `runs.secrets` in G12 (VT5).
      const g12BoundRead = await env.ask("GET", `/api/v1/registry/${PKG}/1.0.0`, { token: boundVaultReadTok });
      expect(g12BoundRead.status).toBe(200);
      expect(g12BoundRead.body.version.runs.secrets).toBeUndefined();

      // `runs: true` WITHOUT `secrets` or `roles` keeps BOTH existing `roles` (AS3) and `secrets` bindings (VT5) untouched!
      const keepRes = await env.letRun("1.0.0", { token: flowOnlyTok });
      expect(keepRes.status).toBe(200);
      const afterKeep = await env.ask("GET", `/api/v1/registry/${PKG}/1.0.0`, { session: env.admin });
      expect(afterKeep.body.version.runs.roles).toEqual({ reviewer: [`user:${env.admin.userId}`] });
      expect(afterKeep.body.version.runs.secrets).toEqual({ api_key: "s_one", second_key: { secret: "s_two", version: 1 } });

      // Explicit `roles: {}` with a `flow.run`-only token clears `roles` while keeping existing `secrets` untouched!
      const clearRolesRes = await env.letRun("1.0.0", { token: flowOnlyTok, roles: {} });
      expect(clearRolesRes.status).toBe(200);
      const afterClearRoles = await env.ask("GET", `/api/v1/registry/${PKG}/1.0.0`, { session: env.admin });
      expect(afterClearRoles.body.version.runs.roles).toBeUndefined();
      expect(afterClearRoles.body.version.runs.secrets).toEqual({ api_key: "s_one", second_key: { secret: "s_two", version: 1 } });

      // Bound secret & pinned version on a multi-version secret cannot be deleted (`409 vault.bound`).
      expect((await env.ask("PUT", "/api/v1/vault/s_two", { session: env.admin, body: { value: "dummy-vt5-secret-two-v2", current: PASSWORD } })).status).toBe(200);
      expect((await env.ask("DELETE", "/api/v1/vault/s_one", { session: env.admin, body: { current: PASSWORD } })).status).toBe(409);
      expect((await env.ask("DELETE", "/api/v1/vault/s_two/versions/1", { session: env.admin, body: { current: PASSWORD } })).status).toBe(409);

      // Replacing bindings: drop `s_one` and bind `s_three` -> `s_one` can now be deleted while `s_three` is held!
      expect((await env.ask("PUT", "/api/v1/vault/s_three", { session: env.admin, body: { value: "dummy-vt5-secret-three-33", current: PASSWORD } })).status).toBe(201);
      expect((await env.letRun("1.0.0", { secrets: { api_key: "s_three", second_key: { secret: "s_two", version: 1 } } })).status).toBe(200);
      expect((await env.ask("DELETE", "/api/v1/vault/s_three", { session: env.admin, body: { current: PASSWORD } })).status).toBe(409);
      expect((await env.ask("DELETE", "/api/v1/vault/s_one", { session: env.admin, body: { current: PASSWORD } })).status).toBe(200);
      // Re-create `s_one` and re-bind for the rest of the test.
      expect((await env.ask("PUT", "/api/v1/vault/s_one", { session: env.admin, body: { value: val1, current: PASSWORD } })).status).toBe(201);
      expect((await env.letRun("1.0.0", { secrets: { api_key: "s_one", second_key: { secret: "s_two", version: 1 } } })).status).toBe(200);
      expect((await env.ask("DELETE", "/api/v1/vault/s_three", { session: env.admin, body: { current: PASSWORD } })).status).toBe(200);

      // Yanked version STILL holds its secret, refuses read while yanked, un-yanked reads again!
      await addFlowAddress(env, "yank-check", "1.0.0", "read");
      expect((await env.ask("PUT", `/api/v1/registry/${PKG}/1.0.0/yanked`, { session: env.admin, body: { yanked: true } })).status).toBe(200);
      expect((await env.ask("DELETE", "/api/v1/vault/s_one", { session: env.admin, body: { current: PASSWORD } })).status).toBe(409);
      expect((await env.ask("POST", "/yank-check", { host: env.host, body: { name: "api_key" } })).status).toBe(404);
      expect((await env.ask("PUT", `/api/v1/registry/${PKG}/1.0.0/yanked`, { session: env.admin, body: { yanked: false } })).status).toBe(200);
      const afterUnyank = await env.ask("POST", "/yank-check", { host: env.host, body: { name: "api_key" } });
      expect(afterUnyank.status).toBe(200);
      expect(afterUnyank.body.digest).toBe(sha256(val1));

      // Secret removed (directly) and recreated under the same name is NOT bound to the old binding (ID binding).
      const vaultRoot = (await env.kernel.byUrn("vault"))!;
      const oldS1 = (await env.kernel.child(vaultRoot.id, "s_one"))!;
      await env.kernel.remove(oldS1.id);
      const recreated = await env.ask("PUT", "/api/v1/vault/s_one", {
        session: env.admin,
        body: { value: "dummy-vt5-recreated-9999", current: PASSWORD },
      });
      expect(recreated.status).toBe(201);
      const afterRecreate = await env.ask("POST", "/yank-check", { host: env.host, body: { name: "api_key" } });
      expect(afterRecreate.status).toBe(200);
      expect(afterRecreate.body.present).toBe(false);

      // Withdrawing the version takes its bindings back in the same transaction -> s_two can now be deleted!
      expect((await env.ask("PUT", `/api/v1/registry/${PKG}/1.0.0/withdrawn`, { session: env.admin, body: { withdrawn: true } })).status).toBe(200);
      const delAfterWithdraw = await env.ask("DELETE", "/api/v1/vault/s_two", { session: env.admin, body: { current: PASSWORD } });
      expect(delAfterWithdraw.status).toBe(200);

      // `runs: false` removes bindings and prunes empty `run.entry`; `folders(runs)` sweeps orphaned `run.entry`.
      await env.publish("2.0.0", ["api_key"]);
      expect((await env.letRun("2.0.0", { secrets: { api_key: "s_one" } })).status).toBe(200);
      // Idempotency: saying the same `runs` + `secrets` again leaves revision unchanged.
      const markBefore = (await env.kernel.child(entryId, "runs:2.0.0"))!.revision;
      expect((await env.letRun("2.0.0", { secrets: { api_key: "s_one" } })).status).toBe(200);
      expect((await env.kernel.child(entryId, "runs:2.0.0"))!.revision).toBe(markBefore);

      // `runs: false` clears bindings & prunes `run.entry`.
      expect((await env.letRun("2.0.0", { runs: false })).status).toBe(200);
      const runsRoot = (await env.kernel.byUrn("runs"))!;
      expect(await env.kernel.child(runsRoot.id, entryId)).toBeNull();

      // Re-bind, remove entry directly (simulating entry removal), verify `runs.look()` sweeps orphaned `run.entry`
      // and secret can be deleted immediately (and after sweep).
      expect((await env.letRun("2.0.0", { secrets: { api_key: "s_one" } })).status).toBe(200);
      expect((await env.kernel.child(runsRoot.id, entryId))?.type).toBe("run.entry");
      await env.kernel.remove(entryId);
      await env.atom.runs.look();
      expect(await env.kernel.child(runsRoot.id, entryId)).toBeNull();
      expect((await env.ask("DELETE", "/api/v1/vault/s_one", { session: env.admin, body: { current: PASSWORD } })).status).toBe(200);
    } finally {
      await env.atom.stop();
    }
  }, 20_000);

  test("VT6: reads, constructor safety, process isolation, mid-flight binding, foreign run id, malformed IPC, 65th read, rotation between legs", async () => {
    const env = await createEnv();
    try {
      const valA = "dummy-vt6-alpha-secret-01";
      const valB = "dummy-vt6-beta-secret-002";
      const valC = "dummy-vt6-ctor-secret-003";
      expect((await env.ask("PUT", "/api/v1/vault/sec_a", { session: env.admin, body: { value: valA, current: PASSWORD } })).status).toBe(201);
      expect((await env.ask("PUT", "/api/v1/vault/sec_b", { session: env.admin, body: { value: valB, current: PASSWORD } })).status).toBe(201);
      expect((await env.ask("PUT", "/api/v1/vault/sec_c", { session: env.admin, body: { value: valC, current: PASSWORD } })).status).toBe(201);

      // Publish 1.0.0 and 1.1.0 sharing the exact same archive!
      await env.publish("1.0.0", ["api_key", "second_key", "constructor"]);
      await env.publish("1.1.0", ["api_key"]);
      expect((await env.letRun("1.0.0", { secrets: { api_key: "sec_a" } })).status).toBe(200);
      expect((await env.letRun("1.1.0")).status).toBe(200);

      await addFlowAddress(env, "v1-read", "1.0.0", "read");
      await addFlowAddress(env, "v2-read", "1.1.0", "read");
      await addFlowAddress(env, "v2-delay", "1.1.0", "delayed_read");
      await addFlowAddress(env, "v1-many", "1.0.0", "many");
      await addFlowAddress(env, "v1-many-caught", "1.0.0", "many_caught");
      await addFlowAddress(env, "v1-raw", "1.0.0", "raw_ipc");
      await addFlowAddress(env, "v1-wait", "1.0.0", "rotate_wait");

      // Bound secret read; unbound returns undefined; unbound `constructor` returns undefined (not Object.prototype.constructor!).
      const r1 = await env.ask("POST", "/v1-read", { host: env.host, body: { name: "api_key" } });
      expect(r1.status).toBe(200);
      expect(r1.body.present).toBe(true);
      expect(r1.body.digest).toBe(sha256(valA));

      const rUnbound = await env.ask("POST", "/v1-read", { host: env.host, body: { name: "second_key" } });
      expect(rUnbound.status).toBe(200);
      expect(rUnbound.body.present).toBe(false);

      const rCtorUnbound = await env.ask("POST", "/v1-read", { host: env.host, body: { name: "constructor" } });
      expect(rCtorUnbound.status).toBe(200);
      expect(rCtorUnbound.body.present).toBe(false);

      // Two versions sharing one archive run in TWO different processes!
      const r2 = await env.ask("POST", "/v2-read", { host: env.host, body: { name: "api_key" } });
      expect(r2.status).toBe(200);
      expect(r2.body.present).toBe(false);
      expect(r2.body.pid).not.toBe(r1.body.pid);

      // Bind `constructor` to sec_c -> now reads `sec_c`!
      expect((await env.letRun("1.0.0", { secrets: { api_key: "sec_a", constructor: "sec_c" } })).status).toBe(200);
      const rCtorBound = await env.ask("POST", "/v1-read", { host: env.host, body: { name: "constructor" } });
      expect(rCtorBound.status).toBe(200);
      expect(rCtorBound.body.present).toBe(true);
      expect(rCtorBound.body.digest).toBe(sha256(valC));

      // Version 1.1.0 is currently in a shared process. Start a delayed leg, bind secrets mid-flight:
      // the in-flight leg in the shared process gets `undefined`, and `flows.look()` ends the shared process!
      const sharedPid = r2.body.pid as number;
      const inFlight = env.ask("POST", "/v2-delay", { host: env.host, body: { name: "api_key", ms: 250 } });
      await Bun.sleep(40);
      expect((await env.letRun("1.1.0", { secrets: { api_key: "sec_b" } })).status).toBe(200);
      const inFlightRes = await inFlight;
      expect(inFlightRes.status).toBe(200);
      expect(inFlightRes.body.present).toBe(false);
      expect(inFlightRes.body.pid).toBe(sharedPid);

      // Next look ends the old shared process; next request for 1.1.0 gets an isolated process & reads `sec_b`!
      const sizeBeforeLook = env.atom.flows.size();
      await env.atom.flows.look();
      expect(env.atom.flows.size()).toBeLessThan(sizeBeforeLook);
      const r2Isolated = await env.ask("POST", "/v2-read", { host: env.host, body: { name: "api_key" } });
      expect(r2Isolated.status).toBe(200);
      expect(r2Isolated.body.present).toBe(true);
      expect(r2Isolated.body.digest).toBe(sha256(valB));
      expect(r2Isolated.body.pid).not.toBe(sharedPid);
      expect(r2Isolated.body.pid).not.toBe(r1.body.pid);

      // 64 reads in one leg succeed; 65th read fails the leg (`502 flow.failed`)!
      const r64 = await env.ask("POST", "/v1-many", { host: env.host, body: { name: "api_key", count: 64 } });
      expect(r64.status).toBe(200);
      expect(r64.body.count).toBe(64);
      const r65 = await env.ask("POST", "/v1-many", { host: env.host, body: { name: "api_key", count: 65 } });
      expect(r65.status).toBe(502);
      expect(r65.body.error).toBe("flow.failed");
      // Even if the flow catches the 65th rejection and tries to return `{ ok: true }`, Atom still fails the leg!
      const r65Caught = await env.ask("POST", "/v1-many-caught", { host: env.host, body: { name: "api_key", count: 65 } });
      expect(r65Caught.status).toBe(502);
      expect(r65Caught.body.error).toBe("flow.failed");

      // Pool key isolation regression: a file name with spaces matching `"<file> <entryId> <version>"`
      // on the same archive never collides with an isolated process key!
      const regEntry = (await env.kernel.child((await env.kernel.child((await env.kernel.byUrn("registry"))!.id, "@acme"))!.id, "vaulted"))!;
      const trickyFile = `${FILE} ${regEntry.id} 2.0.0`;
      const dualArc = archive([
        { path: FILE, content: ENGINE },
        { path: trickyFile, content: ENGINE },
      ]);
      expect(
        (
          await env.ask("PUT", `/api/v1/registry/${PKG}/files/${dualArc.digest}`, {
            session: env.admin,
            rawBody: dualArc.bytes,
            headers: { "content-type": "application/gzip" },
          })
        ).status,
      ).toBeLessThan(202);
      for (const ver of ["2.0.0", "2.1.0"]) {
        expect(
          (
            await env.ask("PUT", `/api/v1/registry/${PKG}/${ver}`, {
              session: env.admin,
              body: { kind: "fnet.flow", doc: { secrets: ["api_key"] }, files: { build: dualArc.digest } },
            })
          ).status,
        ).toBe(201);
      }
      expect((await env.letRun("2.0.0", { secrets: { api_key: "sec_a" } })).status).toBe(200);
      expect(
        (
          await env.ask("PUT", `/api/v1/registry/${PKG}/2.1.0/runs`, {
            session: env.admin,
            body: { runs: true, file: trickyFile, flows: ["read"], current: PASSWORD },
          })
        ).status,
      ).toBe(200);
      await addFlowAddress(env, "v20-iso", "2.0.0", "read");
      await addFlowAddress(env, "v21-space", "2.1.0", "read");
      const isoRun = await env.ask("POST", "/v20-iso", { host: env.host, body: { name: "api_key" } });
      const spaceRun = await env.ask("POST", "/v21-space", { host: env.host, body: { name: "api_key" } });
      expect(isoRun.status).toBe(200);
      expect(isoRun.body.present).toBe(true);
      expect(isoRun.body.digest).toBe(sha256(valA));
      expect(spaceRun.status).toBe(200);
      expect(spaceRun.body.present).toBe(false);
      expect(spaceRun.body.pid).not.toBe(isoRun.body.pid);

      // Read for another/inactive run id -> undefined (no crash).
      const foreignId = await env.ask("POST", "/v1-raw", {
        host: env.host,
        body: { awaitReply: true, msg: { kind: "secret", id: 999999, name: "api_key" } },
      });
      expect(foreignId.status).toBe(200);
      expect(foreignId.body.hasValue).toBe(false);
      const pidBeforeMalformed = foreignId.body.pid as number;

      // Malformed secret IPC message ends the process (F12).
      const malformed = await env.ask("POST", "/v1-raw", {
        host: env.host,
        body: { awaitReply: false, msg: { kind: "secret", id: 1, name: "INVALID-NAME" } },
      });
      expect(malformed.status).toBe(502);
      expect(malformed.body.error).toBe("flow.failed");
      // Next call starts a fresh process (new PID).
      const afterMalformed = await env.ask("POST", "/v1-read", { host: env.host, body: { name: "api_key" } });
      expect(afterMalformed.status).toBe(200);
      expect(afterMalformed.body.pid).not.toBe(pidBeforeMalformed);

      // Rotation between two legs of a waiting run!
      const leg1 = await env.ask("POST", "/v1-wait", { host: env.host, body: { name: "api_key" } });
      expect(leg1.status).toBe(202);
      const runId = leg1.body.run.id as string;
      const runKey = leg1.body.tell.key as string;
      const valA2 = "dummy-vt6-alpha-rotated-02";
      expect((await env.ask("PUT", "/api/v1/vault/sec_a", { session: env.admin, body: { value: valA2, current: PASSWORD } })).status).toBe(200);
      const wake = await env.ask("POST", `/api/v1/runs/${runId}/message`, {
        session: env.admin,
        body: { name: "next", key: runKey },
      });
      expect(wake.status).toBe(202);
      await env.atom.runs.look();
      const done = await env.ask("GET", `/api/v1/runs/${runId}`, { session: env.admin });
      expect(done.status).toBe(200);
      expect(done.body.state).toBe("returned");
      expect(done.body.value).toEqual({ leg1: sha256(valA), leg2: sha256(valA2) });
    } finally {
      await env.atom.stop();
    }
  }, 20_000);

  test("VT7: last read recorded at most once a minute across two Atoms on one store; store.busy dropped without failing or delaying", async () => {
    const baseTime = Date.now();
    const env1 = await createEnv({ initialNow: baseTime });
    let atom2: Started | null = null;
    try {
      const val = "dummy-vt7-secret-value-5555";
      expect((await env1.ask("PUT", "/api/v1/vault/rec_sec", { session: env1.admin, body: { value: val, current: PASSWORD } })).status).toBe(201);
      await env1.publish("1.0.0", ["api_key"]);
      expect((await env1.letRun("1.0.0", { secrets: { api_key: "rec_sec" } })).status).toBe(200);
      await addFlowAddress(env1, "vt7-read", "1.0.0", "read");

      // Start second Atom on the same SQLite store & key!
      let clock2 = baseTime + 10_000; // 10s later (< 60s)
      atom2 = await start(
        testSettings({
          AVIOOS_STORE: env1.storeFile,
          AVIOOS_KEY_FILE: env1.keyFile,
          AVIOOS_FILES: env1.filesDir,
          AVIOOS_PORT: "0",
          AVIOOS_GATEWAY_HOSTS: env1.host,
          AVIOOS_FLOW_SECONDS: "5",
        }),
        { info: () => {}, error: () => {} },
        { flows: { now: () => clock2, readyMs: 3000, lookMs: 60_000 }, fires: { lookMs: 60_000, readMs: 60_000 } },
      );

      // First read on Atom 1 writes `read_at` and `read_by`.
      const first = await env1.ask("POST", "/vt7-read", { host: env1.host, body: { name: "api_key" } });
      expect(first.status).toBe(200);
      expect(first.body.digest).toBe(sha256(val));

      const list1 = await env1.ask("GET", "/api/v1/vault", { session: env1.admin });
      const b1 = (list1.body.secrets as any[]).find(s => s.name === "rec_sec").bindings[0];
      expect(b1.read_at).toBe(new Date(baseTime).toISOString());
      expect(typeof b1.read_by?.id).toBe("string");
      expect(b1.read_by?.leg).toBe(1);
      const firstRunId = b1.read_by.id as string;

      // Second read on Atom 2 at +10s (< 60s): does NOT overwrite `read_at` / `read_by`!
      const second = await fetch(`http://127.0.0.1:${atom2.port}/vt7-read`, {
        method: "POST",
        headers: { host: `${env1.host}:${atom2.port}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "api_key" }),
      });
      expect(second.status).toBe(200);
      const list2 = await env1.ask("GET", "/api/v1/vault", { session: env1.admin });
      const b2 = (list2.body.secrets as any[]).find(s => s.name === "rec_sec").bindings[0];
      expect(b2.read_at).toBe(new Date(baseTime).toISOString());
      expect(b2.read_by.id).toBe(firstRunId);

      // Advance Atom 2 clock past 60s (+65s): now overwrites `read_at` and `read_by`!
      clock2 = baseTime + 65_000;
      const third = await fetch(`http://127.0.0.1:${atom2.port}/vt7-read`, {
        method: "POST",
        headers: { host: `${env1.host}:${atom2.port}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "api_key" }),
      });
      expect(third.status).toBe(200);
      const list3 = await env1.ask("GET", "/api/v1/vault", { session: env1.admin });
      const b3 = (list3.body.secrets as any[]).find(s => s.name === "rec_sec").bindings[0];
      expect(b3.read_at).toBe(new Date(baseTime + 65_000).toISOString());
      expect(b3.read_by.id).not.toBe(firstRunId);

      // Store busy during read-record write: hold BEGIN IMMEDIATE on a third handle, advance Atom 1 past 60s ->
      // read still succeeds fast (< 1000ms) and drops the busy write!
      env1.setNow(baseTime + 130_000);
      const locker = new Database(env1.storeFile);
      locker.run("BEGIN IMMEDIATE");
      try {
        const t0 = Date.now();
        const busyRead = await env1.ask("POST", "/vt7-read", { host: env1.host, body: { name: "api_key" } });
        const elapsed = Date.now() - t0;
        expect(busyRead.status).toBe(200);
        expect(busyRead.body.digest).toBe(sha256(val));
        expect(elapsed).toBeLessThan(1500);
      } finally {
        locker.run("ROLLBACK");
        locker.close(true);
      }
      // `read_at` remained at +65s because the busy write was dropped, and `busy_timeout` was restored!
      expect(env1.kernel.pragma("busy_timeout")).toBe(5000);
      const list4 = await env1.ask("GET", "/api/v1/vault", { session: env1.admin });
      const b4 = (list4.body.secrets as any[]).find(s => s.name === "rec_sec").bindings[0];
      expect(b4.read_at).toBe(new Date(baseTime + 65_000).toISOString());

      // C3, C8: VT7 read-record change has `by: null` and is excluded from `GET /api/v1/changes`.
      const rawChanges = (await env1.kernel.changes(0, 1000)).changes;
      const readUpdates = rawChanges.filter(c => c.type === "run.secret" && c.kind === "updated");
      expect(readUpdates.length).toBeGreaterThanOrEqual(2);
      for (const ch of readUpdates) expect(ch.by).toBeNull();
      const c8 = await env1.ask("GET", "/api/v1/changes?after=0&limit=1000", { session: env1.admin });
      expect(c8.status).toBe(200);
      expect((c8.body.changes as Array<{ type: string }>).some(c => c.type === "run.secret" || c.type === "run.secrets")).toBe(false);

      // LV5, AC6: live watch over `system` subtree + `activity: true` receives zero notices for vault writes or VT7 reads.
      const systemId = (await env1.kernel.byUrn("system"))!.id;
      const notices: unknown[] = [];
      const ws = new WebSocket(`ws://127.0.0.1:${env1.atom.port}/api/v1/watch`, {
        headers: {
          host: `localhost:${env1.atom.port}`,
          origin: `http://localhost:${env1.atom.port}`,
          cookie: env1.admin.cookie,
        },
      } as unknown as string[]);
      let initialSeen = false;
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => {
          ws.send(JSON.stringify({ guard: env1.admin.guard, watch: { subtrees: [systemId], activity: true } }));
        });
        ws.addEventListener("message", ev => {
          const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
          if (!initialSeen) {
            initialSeen = true;
            resolve();
          } else {
            notices.push(msg);
          }
        });
        ws.addEventListener("error", () => reject(new Error("ws error")));
      });
      try {
        expect((await env1.ask("PUT", "/api/v1/vault/watch_silent", { session: env1.admin, body: { value: "dummy-watch-0001", current: PASSWORD } })).status).toBe(201);
        expect((await env1.ask("DELETE", "/api/v1/vault/watch_silent", { session: env1.admin, body: { current: PASSWORD } })).status).toBe(200);
        // Trigger a fresh VT7 read-record write (+200s).
        env1.setNow(baseTime + 200_000);
        expect((await env1.ask("POST", "/vt7-read", { host: env1.host, body: { name: "api_key" } })).status).toBe(200);
        await Bun.sleep(150);
        expect(notices).toEqual([]);
      } finally {
        ws.close();
      }
    } finally {
      if (atom2 !== null) await atom2.stop();
      await env1.atom.stop();
    }
  }, 20_000);

  test("VT8: leak guard across answer, refusal name, wait for/keep/tell/ask in all 4 forms (including trimmed PEM in JSON); 7-char value exempt", async () => {
    const env = await createEnv();
    try {
      const asciiKey = "sk-leak-guard-test-1234";
      const paddedKey = "  sk-padded-key-5678  ";
      const escapedKey = 'sk-"escaped"\\slash\nline';
      const pemKey = "-----BEGIN KEY-----\nABCDEF1234567890\n-----END KEY-----\n";
      const shortKey = "1234567"; // 7 chars (< 8): exempt from VT8!

      for (const [name, value] of [
        ["s_ascii", asciiKey],
        ["s_padded", paddedKey],
        ["s_escaped", escapedKey],
        ["s_pem", pemKey],
        ["s_short", shortKey],
      ] as const) {
        expect((await env.ask("PUT", `/api/v1/vault/${name}`, { session: env.admin, body: { value, current: PASSWORD } })).status).toBe(201);
      }

      await env.publish("1.0.0", ["s_ascii", "s_padded", "s_escaped", "s_pem", "s_short"]);
      expect(
        (
          await env.letRun("1.0.0", {
            roles: { reviewer: [`user:${env.admin.userId}`] },
            secrets: {
              s_ascii: "s_ascii",
              s_padded: "s_padded",
              s_escaped: "s_escaped",
              s_pem: "s_pem",
              s_short: "s_short",
            },
          })
        ).status,
      ).toBe(200);
      await addFlowAddress(env, "leak", "1.0.0", "leak");

      const cases: Array<{ name: string; where: string; trim?: boolean; forbidden: string }> = [
        { name: "s_ascii", where: "answer", forbidden: asciiKey },
        { name: "s_ascii", where: "refused", forbidden: asciiKey },
        { name: "s_ascii", where: "for", forbidden: asciiKey },
        { name: "s_ascii", where: "keep", forbidden: asciiKey },
        { name: "s_ascii", where: "tell", forbidden: asciiKey },
        { name: "s_ascii", where: "ask", forbidden: asciiKey },
        { name: "s_padded", where: "answer", trim: true, forbidden: paddedKey.trim() },
        { name: "s_padded", where: "refused", trim: true, forbidden: paddedKey.trim() },
        { name: "s_escaped", where: "answer", forbidden: "slash" },
        { name: "s_pem", where: "answer", trim: true, forbidden: "ABCDEF1234567890" },
        { name: "s_pem", where: "keep", trim: true, forbidden: "ABCDEF1234567890" },
      ];

      for (const tc of cases) {
        const errBefore = env.errors.length;
        const res = await env.ask("POST", "/leak", {
          host: env.host,
          body: { name: tc.name, where: tc.where, trim: tc.trim === true },
        });
        expect(res.status).toBe(502);
        expect(res.body).toEqual({ error: "flow.failed" });
        expect(res.text).not.toContain(tc.forbidden);
        // Only the secret's name is logged in Atom's log, NEVER its value!
        const newErrors = env.errors.slice(errBefore).join("\n");
        expect(newErrors).toContain(tc.name);
        expect(newErrors).not.toContain(tc.forbidden);
      }

      // No waiting runs were created by the leaked wait/ask legs!
      expect(env.atom.runs.known()).toBe(0);

      // 7-character value is NOT looked for (passes through).
      const shortRes = await env.ask("POST", "/leak", {
        host: env.host,
        body: { name: "s_short", where: "answer" },
      });
      expect(shortRes.status).toBe(200);
      expect(shortRes.body).toEqual({ echoed: shortKey });
    } finally {
      await env.atom.stop();
    }
  }, 20_000);

  test("VT13: store without vault root/permissions, format 6 -> 7 upgrade with ST6 copy & name-index rebuild, older Atom refused", async () => {
    // 1. Format 6 fixture -> upgraded to format 7 with ST6 copy and older Atom refused (`store.too_new`).
    const f6Fixture = Bun.fileURLToPath(new URL("../kernel/fixtures/format-6.sqlite", import.meta.url));
    const upgraded = join(tempRoot, "from-format-6.sqlite");
    copyFileSync(f6Fixture, upgraded);

    const k7 = await Kernel.open(upgraded, { unindexed: ["sign-in", "sessions", "tokens", "idps", "uploads", "archives", "firings", "runs", "vault"] });
    try {
      expect(k7.pragma("user_version")).toBe(FORMAT);
      expect(k7.copy).not.toBeNull();
      expect(existsSync(k7.copy!)).toBe(true);
      const copyDb = new Database(k7.copy!, { readonly: true });
      try {
        expect(formatOf(copyDb)).toBe(6);
      } finally {
        copyDb.close(true);
      }

      // Verify name index was rebuilt for format 7 with `"vault"` in `store.name_index` and search works.
      const rawDb = new Database(upgraded, { readonly: true });
      try {
        const meta = rawDb.query("select value from store where name = 'name_index'").get() as { value: string } | null;
        expect(meta).not.toBeNull();
        expect(meta!.value).toContain("vault");
      } finally {
        rawDb.close(true);
      }
      const rootId = (await k7.byUrn("user/root"))!.id;
      const foundTypes = await k7.findAs(rootId, "atom.get", "types");
      expect(foundTypes.atoms.some(a => a.name === "types")).toBe(true);
    } finally {
      await k7.close();
    }

    // Older Atom (format 6 plan) refuses the format 7 store with `store.too_new`!
    const oldSteps = Object.fromEntries(Object.entries(STEPS).filter(([k]) => Number(k) <= 6));
    let refusedCode: string | null = null;
    try {
      const k6 = await Kernel.open(upgraded, { plan: { format: 6, steps: oldSteps } });
      await k6.close();
    } catch (error) {
      if (error instanceof AtomError) refusedCode = error.code;
      else throw error;
    }
    expect(refusedCode).toBe("store.too_new");

    // 2. Store started before the seed had `vault` (remove `vault` root + `vault.read` / `vault.write` permissions).
    const env = await createEnv();
    try {
      await env.publish("1.0.0", ["api_key"]);
      expect((await env.letRun("1.0.0")).status).toBe(200);
      await addFlowAddress(env, "old-store-read", "1.0.0", "read");

      for (const urn of ["vault", "permission/vault.read", "permission/vault.write"]) {
        const atom = await env.kernel.byUrn(urn);
        if (atom !== null) await env.kernel.remove(atom.id);
      }

      // Vault routes answer 500 store.failed.
      expect((await env.ask("GET", "/api/v1/vault", { session: env.admin })).status).toBe(500);
      expect((await env.ask("PUT", "/api/v1/vault/foo", { session: env.admin, body: { value: "dummy-old-0001", current: PASSWORD } })).status).toBe(500);
      expect((await env.ask("DELETE", "/api/v1/vault/foo", { session: env.admin, body: { current: PASSWORD } })).status).toBe(500);
      expect((await env.ask("DELETE", "/api/v1/vault/foo/versions/1", { session: env.admin, body: { current: PASSWORD } })).status).toBe(500);

      // `secrets` in `PUT .../runs` is refused (500 store.failed), while `runs` without `secrets` and `runs: false` still succeed!
      const runsRes = await env.letRun("1.0.0", { secrets: { api_key: "foo" } });
      expect(runsRes.status).toBe(500);
      expect(runsRes.body.error).toBe("store.failed");
      expect((await env.letRun("1.0.0")).status).toBe(200);
      expect((await env.letRun("1.0.0", { runs: false })).status).toBe(200);
      expect((await env.letRun("1.0.0")).status).toBe(200);

      // `context.secret` returns undefined.
      const flowRes = await env.ask("POST", "/old-store-read", { host: env.host, body: { name: "api_key" } });
      expect(flowRes.status).toBe(200);
      expect(flowRes.body.present).toBe(false);

      // Token creation naming `vault.read` or `vault.write` fails 400 permission.unknown.
      for (const perm of ["vault.read", "vault.write"]) {
        const tokRes = await env.ask("POST", "/api/v1/me/tokens", {
          session: env.admin,
          body: { name: `bad-${perm}`, permissions: [perm], current: PASSWORD },
        });
        expect(tokRes.status).toBe(400);
        expect(tokRes.body.error).toBe("permission.unknown");
      }
    } finally {
      await env.atom.stop();
    }
  }, 20_000);

  test("VT14: session-only active-admin reveal with fresh A27 proof, exact check order, demoted creator, plain HTTP, post-proof revocation", async () => {
    const env = await createEnv();
    try {
      const pemValue = "-----BEGIN TEST KEY-----\nVT14-LINE-ONE\nVT14-LINE-TWO\n-----END TEST KEY-----\n";
      expect((await env.ask("PUT", "/api/v1/vault/reveal_sec", { session: env.admin, body: { value: pemValue, current: PASSWORD } })).status).toBe(201);

      // 1. Origin: null refused before auth on POST and OPTIONS with no ACAO (W13, VAULT_PATH).
      for (const method of ["POST", "OPTIONS"] as const) {
        const nullOrigin = await env.ask(method, "/api/v1/vault/reveal_sec/versions/1/reveal", {
          session: env.admin,
          headers: { origin: "null" },
          body: method === "POST" ? { current: PASSWORD } : undefined,
        });
        expect(nullOrigin.status).toBe(403);
        expect(nullOrigin.body.error).toBe("request.forged");
        expect(nullOrigin.headers.get("access-control-allow-origin")).toBeNull();
      }

      // 2. Guest -> 401 session.unknown (A34).
      const guest = await env.ask("POST", "/api/v1/vault/reveal_sec/versions/1/reveal", { body: { current: PASSWORD } });
      expect(guest.status).toBe(401);
      expect(guest.body.error).toBe("session.unknown");

      // 3. Invalid bearer token -> 401 token.unknown, ended bearer token -> 401 token.ended (W10).
      const badTok = await env.ask("POST", "/api/v1/vault/reveal_sec/versions/1/reveal", {
        token: "not-a-valid-token",
        body: { current: PASSWORD },
      });
      expect(badTok.status).toBe(401);
      expect(badTok.body.error).toBe("token.unknown");

      const revokableTok = await env.makeToken(env.admin, ["vault.read"], null, "to-end");
      const toksList = await env.ask("GET", "/api/v1/me/tokens", { session: env.admin });
      const tokId = (toksList.body.tokens as Array<{ id: string; name: string }>).find(t => t.name === "to-end")!.id;
      expect((await env.ask("DELETE", `/api/v1/me/tokens/${tokId}`, { session: env.admin })).status).toBe(200);
      const endedTokRes = await env.ask("POST", "/api/v1/vault/reveal_sec/versions/1/reveal", {
        token: revokableTok,
        body: { current: PASSWORD },
      });
      expect(endedTokRes.status).toBe(401);
      expect(endedTokRes.body.error).toBe("token.ended");

      // 4. Valid admin bearer tokens (even unbound vault.read + vault.write) -> 401 session.unknown (A34)!
      const readWriteTok = await env.makeToken(env.admin, ["vault.read", "vault.write"], null, "admin-rw");
      const tokRes = await env.ask("POST", "/api/v1/vault/reveal_sec/versions/1/reveal", {
        token: readWriteTok,
        body: { current: PASSWORD },
      });
      expect(tokRes.status).toBe(401);
      expect(tokRes.body.error).toBe("session.unknown");

      // 5. Missing CSRF guard -> 403 request.forged (W11).
      const noGuard = await env.ask("POST", "/api/v1/vault/reveal_sec/versions/1/reveal", {
        session: env.admin,
        skipGuard: true,
        body: { current: PASSWORD },
      });
      expect(noGuard.status).toBe(403);
      expect(noGuard.body.error).toBe("request.forged");

      // 6. Non-admin (alice) -> 403 permission.denied naming vault.read BEFORE reading :name or :n!
      const nonAdminBadName = await env.ask("POST", "/api/v1/vault/BAD-NAME!/versions/0/reveal", {
        session: env.other,
        body: { current: OTHER_PASS },
      });
      expect(nonAdminBadName.status).toBe(403);
      expect(nonAdminBadName.body).toEqual({ error: "permission.denied", permission: "vault.read" });

      // 7. Demoted former administrator who originally created the secret -> 403 permission.denied naming vault.read!
      const adminsMembers = (await env.kernel.byUrn("group/administrators/members"))!;
      const aliceMember = await env.kernel.create({
        parent_id: adminsMembers.id,
        doc: { name: env.other.userId, type: "atom.group.member", user_id: env.other.userId },
      });
      const alicePut = await env.ask("PUT", "/api/v1/vault/alice_own", {
        session: env.other,
        body: { value: "alice-created-secret-value-1111", current: OTHER_PASS },
      });
      expect(alicePut.status).toBe(201);
      // Demote alice.
      await env.kernel.remove(aliceMember.id);
      const demotedReveal = await env.ask("POST", "/api/v1/vault/alice_own/versions/1/reveal", {
        session: env.other,
        body: { current: OTHER_PASS },
      });
      expect(demotedReveal.status).toBe(403);
      expect(demotedReveal.body).toEqual({ error: "permission.denied", permission: "vault.read" });

      // 8. Input validation after admin check: invalid :name, :n, extra body key, missing Content-Type -> 400; > 64 KiB -> 413.
      expect((await env.ask("POST", "/api/v1/vault/BAD/versions/1/reveal", { session: env.admin, body: { current: PASSWORD } })).status).toBe(400);
      expect((await env.ask("POST", "/api/v1/vault/reveal_sec/versions/0/reveal", { session: env.admin, body: { current: PASSWORD } })).status).toBe(400);
      expect((await env.ask("POST", "/api/v1/vault/reveal_sec/versions/1/reveal", { session: env.admin, body: { current: PASSWORD, extra: 1 } })).status).toBe(400);
      const noCt = await env.ask("POST", "/api/v1/vault/reveal_sec/versions/1/reveal", {
        session: env.admin,
        rawBody: JSON.stringify({ current: PASSWORD }),
      });
      expect(noCt.status).toBe(400);
      expect(noCt.body.error).toBe("input.invalid");
      const tooLarge = await env.ask("POST", "/api/v1/vault/reveal_sec/versions/1/reveal", {
        session: env.admin,
        body: { current: "x".repeat(66_000) },
      });
      expect(tooLarge.status).toBe(413);
      expect(tooLarge.body.error).toBe("request.too_large");

      // 9. Missing secret/version: 401 sign_in.again BEFORE proof, 404 atom.not_found AFTER proof!
      const missingNoProof = await env.ask("POST", "/api/v1/vault/no_such_secret/versions/1/reveal", {
        session: env.admin,
        body: {},
      });
      expect(missingNoProof.status).toBe(401);
      expect(missingNoProof.body.error).toBe("sign_in.again");

      const missingAfterProof = await env.ask("POST", "/api/v1/vault/no_such_secret/versions/1/reveal", {
        session: env.admin,
        body: { current: PASSWORD },
      });
      expect(missingAfterProof.status).toBe(404);
      expect(missingAfterProof.body.error).toBe("atom.not_found");

      const missingVerAfterProof = await env.ask("POST", "/api/v1/vault/reveal_sec/versions/9/reveal", {
        session: env.admin,
        body: { current: PASSWORD },
      });
      expect(missingVerAfterProof.status).toBe(404);
      expect(missingVerAfterProof.body.error).toBe("atom.not_found");

      // 10. Successful reveal with fresh password proof (preserves multiline PEM, Cache-Control: no-store, nosniff).
      const logsBefore = env.logs.length;
      const ok1 = await env.ask("POST", "/api/v1/vault/reveal_sec/versions/1/reveal", {
        session: env.admin,
        body: { current: PASSWORD },
      });
      expect(ok1.status).toBe(200);
      expect(ok1.headers.get("cache-control")).toBe("no-store");
      expect(ok1.headers.get("x-content-type-options")).toBe("nosniff");
      expect(ok1.body.name).toBe("reveal_sec");
      expect(ok1.body.version).toBe(1);
      expect(ok1.body.value).toBe(pemValue);
      expect(typeof ok1.body.revealed_at).toBe("string");
      expect(ok1.body.revealed_by).toEqual({ id: env.admin.userId, name: "root" });
      expect(ok1.body.reveal_count).toBe(1);

      // 11. Single-use passkey proof ticket succeeds once, replay fails 401 sign_in.again!
      const adminSessionDigest = digestOf(env.admin.cookie.split("=")[1]!);
      const ticket = (await newProof(env.atom.gate, env.admin.userId, adminSessionDigest)).proof;
      const ok2 = await env.ask("POST", "/api/v1/vault/reveal_sec/versions/1/reveal", {
        session: env.admin,
        body: { proof: ticket },
      });
      expect(ok2.status).toBe(200);
      expect(ok2.body.value).toBe(pemValue);
      expect(ok2.body.reveal_count).toBe(2);

      const replay = await env.ask("POST", "/api/v1/vault/reveal_sec/versions/1/reveal", {
        session: env.admin,
        body: { proof: ticket },
      });
      expect(replay.status).toBe(401);
      expect(replay.body.error).toBe("sign_in.again");

      // 12. Metadata-only log line emitted; zero plaintext, ciphertext, or password in logs, GET /api/v1/vault, search, or C8!
      const vaultRootForLog = (await env.kernel.byUrn("vault"))!;
      const revSecAtom = (await env.kernel.child(vaultRootForLog.id, "reveal_sec"))!;
      const revVerAtom = (await env.kernel.child(revSecAtom.id, "1"))!;
      const sealedText = String(revVerAtom.doc.sealed ?? "");
      const newLogs = env.logs.slice(logsBefore).join("\n");
      expect(newLogs).toContain("vault secret revealed:");
      expect(newLogs).toContain("reveal_sec");
      expect(newLogs).toContain("version=1");
      expect(newLogs).toContain(`by=${env.admin.userId}`);
      expect(newLogs).not.toContain("VT14-LINE-ONE");
      expect(newLogs).not.toContain(PASSWORD);
      expect(newLogs).not.toContain(sealedText);
      expect(env.errors.join("\n")).not.toContain("VT14-LINE-ONE");

      const listed = await env.ask("GET", "/api/v1/vault", { session: env.admin });
      expect(listed.status).toBe(200);
      expect(listed.text).not.toContain("VT14-LINE-ONE");
      const searchRes = await env.ask("POST", "/api/v1/search", { session: env.admin, body: { q: "VT14-LINE-ONE" } });
      expect(searchRes.status).toBe(200);
      expect(searchRes.body.atoms).toEqual([]);
      const c8 = await env.ask("GET", "/api/v1/changes?after=0&limit=1000", { session: env.admin });
      expect(c8.status).toBe(200);
      expect(c8.text).not.toContain("VT14-LINE-ONE");
      expect((c8.body.changes as Array<{ type: string }>).some(c => c.type === "vault.version")).toBe(false);
    } finally {
      await env.atom.stop();
    }

    // 13. Plain HTTP from non-loopback refused BEFORE askerOf (403 sign_in.way_off) even without cookie or with bearer!
    const plainEnv = await createEnv({ env: { AVIOOS_FRONT: "127.0.0.1", AVIOOS_PLAIN_HTTP: "1" } });
    try {
      const noCookieRemote = await plainEnv.ask("POST", "/api/v1/vault/any/versions/1/reveal", {
        headers: { "x-forwarded-for": "203.0.113.10" },
        body: {},
      });
      expect(noCookieRemote.status).toBe(403);
      expect(noCookieRemote.body.error).toBe("sign_in.way_off");

      const bearerRemote = await plainEnv.ask("POST", "/api/v1/vault/any/versions/1/reveal", {
        token: "fake-bearer",
        headers: { "x-forwarded-for": "203.0.113.10" },
        body: {},
      });
      expect(bearerRemote.status).toBe(403);
      expect(bearerRemote.body.error).toBe("sign_in.way_off");
    } finally {
      await plainEnv.atom.stop();
    }

    // 14. Post-proof sign-out and demotion inside the BEGIN IMMEDIATE transaction (Set-Cookie clear + 403).
    const raceEnv = await createEnv();
    let customServer: ReturnType<typeof serve> | null = null;
    try {
      expect((await raceEnv.ask("PUT", "/api/v1/vault/race_sec", { session: raceEnv.admin, body: { value: "race-secret-val-1111", current: PASSWORD } })).status).toBe(201);
      // Create a second admin ("bob") so we can revoke bob's session and demote bob mid-proof.
      const usersFolder = (await raceEnv.kernel.byUrn("users"))!.id;
      const bobAtom = await raceEnv.kernel.create({ parent_id: usersFolder, doc: { name: "bob", type: "atom.user" } });
      expect((await raceEnv.ask("PUT", `/api/v1/users/${bobAtom.id}/password`, { session: raceEnv.admin, body: { password: OTHER_PASS, current: PASSWORD } })).status).toBe(200);
      const adminsMembers = (await raceEnv.kernel.byUrn("group/administrators/members"))!;
      const bobMember = await raceEnv.kernel.create({ parent_id: adminsMembers.id, doc: { name: bobAtom.id, type: "atom.group.member", user_id: bobAtom.id } });
      const bobSignIn = await raceEnv.ask("POST", "/api/v1/sign-in/password", { body: { name: "bob", password: OTHER_PASS } });
      const bobCookie = (bobSignIn.headers.get("set-cookie") ?? "").split(";")[0]!;
      const bobMe = await raceEnv.ask("GET", "/api/v1/me", { headers: { cookie: bobCookie } });
      const bobGuard = bobMe.body.guard as string;

      let midProofHook: () => Promise<void> = async () => {};
      const customRoutes = vaultRoutes({
        kernel: raceEnv.kernel,
        key: raceEnv.atom.key,
        askerOf: req => askerOf(raceEnv.atom.gate, req),
        guard: (req, asker) => guarded(raceEnv.atom.gate, req, asker),
        plainHttp: req => overPlainHttp(raceEnv.atom.gate, req),
        proof: async () => {
          await midProofHook();
        },
      });
      customServer = serve(
        raceEnv.kernel,
        testSettings({ AVIOOS_STORE: raceEnv.storeFile, AVIOOS_KEY_FILE: raceEnv.keyFile, AVIOOS_FILES: raceEnv.filesDir, AVIOOS_PORT: "0" }),
        { info: () => {}, error: () => {} },
        { routes: customRoutes, cookie: () => raceEnv.atom.gate.cookie },
      );

      // (a) Mid-proof demotion -> 403 permission.denied naming vault.read!
      midProofHook = async () => {
        await raceEnv.kernel.remove(bobMember.id);
      };
      const demotedRes = await fetch(`http://127.0.0.1:${customServer.port}/api/v1/vault/race_sec/versions/1/reveal`, {
        method: "POST",
        headers: {
          host: `localhost:${customServer.port}`,
          origin: raceEnv.atom.origin,
          cookie: bobCookie,
          "x-atom-guard": bobGuard,
          "content-type": "application/json",
        },
        body: JSON.stringify({ current: OTHER_PASS }),
      });
      expect(demotedRes.status).toBe(403);
      expect(await demotedRes.json()).toEqual({ error: "permission.denied", permission: "vault.read" });

      // Re-promote bob, then (b) mid-proof sign-out -> 401 session.ended WITH Set-Cookie clear!
      await raceEnv.kernel.create({ parent_id: adminsMembers.id, doc: { name: bobAtom.id, type: "atom.group.member", user_id: bobAtom.id } });
      midProofHook = async () => {
        const sessionsRoot = (await raceEnv.kernel.byUrn("sessions"))!;
        const bobSessFolder = (await raceEnv.kernel.child(sessionsRoot.id, bobAtom.id))!;
        for (const s of (await raceEnv.kernel.children(bobSessFolder.id)).atoms) {
          await raceEnv.kernel.update(s.id, { doc: { ...s.doc, ended: new Date().toISOString(), why: "test" } });
        }
      };
      const endedRes = await fetch(`http://127.0.0.1:${customServer.port}/api/v1/vault/race_sec/versions/1/reveal`, {
        method: "POST",
        headers: {
          host: `localhost:${customServer.port}`,
          origin: raceEnv.atom.origin,
          cookie: bobCookie,
          "x-atom-guard": bobGuard,
          "content-type": "application/json",
        },
        body: JSON.stringify({ current: OTHER_PASS }),
      });
      expect(endedRes.status).toBe(401);
      expect(await endedRes.json()).toEqual({ error: "session.ended" });
      expect(endedRes.headers.get("set-cookie")).toContain("Max-Age=0");

      // (c) Missing vault folder -> 500 store.failed (checked before reading params/body).
      const vaultRoot = await raceEnv.kernel.byUrn("vault");
      if (vaultRoot !== null) await raceEnv.kernel.remove(vaultRoot.id);
      const missingVaultRes = await raceEnv.ask("POST", "/api/v1/vault/race_sec/versions/1/reveal", {
        session: raceEnv.admin,
        body: { current: PASSWORD },
      });
      expect(missingVaultRes.status).toBe(500);
      expect(missingVaultRes.body.error).toBe("store.failed");
    } finally {
      if (customServer !== null) await customServer.stop();
      await raceEnv.atom.stop();
    }
  }, 30_000);

  test("VT15: atomic audit + reveal_count + removed admin name:null, 410 vault.gone on unopenable version vs A45 404, 503 store.busy fail-closed", async () => {
    const baseTime = Date.now();
    const env = await createEnv({ initialNow: baseTime });
    try {
      const secretVal = "vt15-audited-secret-value-9999";
      expect((await env.ask("PUT", "/api/v1/vault/audit_sec", { session: env.admin, body: { value: secretVal, current: PASSWORD } })).status).toBe(201);

      // Before reveal: revealed_at: null, revealed_by: null, reveal_count: 0.
      const before = await env.ask("GET", "/api/v1/vault", { session: env.admin });
      const verBefore = (before.body.secrets as any[]).find(s => s.name === "audit_sec").versions[0];
      expect(verBefore.revealed_at).toBeNull();
      expect(verBefore.revealed_by).toBeNull();
      expect(verBefore.reveal_count).toBe(0);

      // Promote a temporary admin ("carol"), have carol reveal once, verify audit, then remove carol -> name: null!
      const usersFolder = (await env.kernel.byUrn("users"))!.id;
      const carolAtom = await env.kernel.create({ parent_id: usersFolder, doc: { name: "carol", type: "atom.user" } });
      expect((await env.ask("PUT", `/api/v1/users/${carolAtom.id}/password`, { session: env.admin, body: { password: OTHER_PASS, current: PASSWORD } })).status).toBe(200);
      const adminsMembers = (await env.kernel.byUrn("group/administrators/members"))!;
      await env.kernel.create({ parent_id: adminsMembers.id, doc: { name: carolAtom.id, type: "atom.group.member", user_id: carolAtom.id } });
      const carolSign = await env.ask("POST", "/api/v1/sign-in/password", { body: { name: "carol", password: OTHER_PASS } });
      const carolCookie = (carolSign.headers.get("set-cookie") ?? "").split(";")[0]!;
      const carolMe = await env.ask("GET", "/api/v1/me", { headers: { cookie: carolCookie } });
      const carol: Session = { cookie: carolCookie, guard: carolMe.body.guard as string, userId: carolAtom.id };

      const rev1 = await env.ask("POST", "/api/v1/vault/audit_sec/versions/1/reveal", {
        session: carol,
        body: { current: OTHER_PASS },
      });
      expect(rev1.status).toBe(200);
      expect(rev1.body.value).toBe(secretVal);
      expect(rev1.body.revealed_at).toBe(new Date(baseTime).toISOString());
      expect(rev1.body.revealed_by).toEqual({ id: carolAtom.id, name: "carol" });
      expect(rev1.body.reveal_count).toBe(1);

      // Verify GET /api/v1/vault shows carol's name; after removing carol, shows name: null!
      const after1 = await env.ask("GET", "/api/v1/vault", { session: env.admin });
      const verAfter1 = (after1.body.secrets as any[]).find(s => s.name === "audit_sec").versions[0];
      expect(verAfter1.revealed_at).toBe(new Date(baseTime).toISOString());
      expect(verAfter1.revealed_by).toEqual({ id: carolAtom.id, name: "carol" });
      expect(verAfter1.reveal_count).toBe(1);

      await env.kernel.remove(carolAtom.id);
      const afterRemove = await env.ask("GET", "/api/v1/vault", { session: env.admin });
      const verRemoved = (afterRemove.body.secrets as any[]).find(s => s.name === "audit_sec").versions[0];
      expect(verRemoved.revealed_by).toEqual({ id: carolAtom.id, name: null });

      // Corrupt a surviving version's doc.sealed -> 410 vault.gone, zero error log, zero audit written!
      expect((await env.ask("PUT", "/api/v1/vault/gone_sec", { session: env.admin, body: { value: "will-be-corrupted-1111", current: PASSWORD } })).status).toBe(201);
      const vaultRoot = (await env.kernel.byUrn("vault"))!;
      const goneSec = (await env.kernel.child(vaultRoot.id, "gone_sec"))!;
      const goneVer = (await env.kernel.child(goneSec.id, "1"))!;
      await env.kernel.update(goneVer.id, { doc: { ...goneVer.doc, sealed: "corrupted-not-valid-ciphertext" } });

      const errBefore = env.errors.length;
      const goneRes = await env.ask("POST", "/api/v1/vault/gone_sec/versions/1/reveal", {
        session: env.admin,
        body: { current: PASSWORD },
      });
      expect(goneRes.status).toBe(410);
      expect(goneRes.body).toEqual({ error: "vault.gone" });
      expect(env.errors.length).toBe(errBefore);
      const goneListed = (await env.ask("GET", "/api/v1/vault", { session: env.admin })).body.secrets.find((s: any) => s.name === "gone_sec").versions[0];
      expect(goneListed.revealed_at).toBeNull();
      expect(goneListed.reveal_count).toBe(0);

      // Fail closed on busy store: hold BEGIN IMMEDIATE lock -> 503 store.busy and ZERO plaintext!
      const locker = new Database(env.storeFile);
      locker.run("BEGIN IMMEDIATE");
      try {
        const busyRes = await env.ask("POST", "/api/v1/vault/audit_sec/versions/1/reveal", {
          session: env.admin,
          body: { current: PASSWORD },
        });
        expect(busyRes.status).toBe(503);
        expect(busyRes.body).toEqual({ error: "store.busy" });
        expect(busyRes.text).not.toContain(secretVal);
      } finally {
        locker.run("ROLLBACK");
        locker.close(true);
      }

      // A45 startup key replacement deletes vault.version atoms -> 404 atom.not_found on reveal!
      const fp = (await env.kernel.keyFingerprint())!;
      const { storeFile, filesDir } = env;
      await env.atom.stop();
      const atomAfterA45 = await start(
        testSettings({
          AVIOOS_STORE: storeFile,
          AVIOOS_KEY: "cd".repeat(32),
          AVIOOS_KEY_REPLACED: fp.slice(0, 16),
          AVIOOS_FILES: filesDir,
          AVIOOS_PORT: "0",
          AVIOOS_GATEWAY_HOSTS: env.host,
          AVIOOS_FLOW_SECONDS: "5",
        }),
        { info: () => {}, error: () => {} },
        { flows: { readyMs: 3000, lookMs: 60_000 }, fires: { lookMs: 60_000, readMs: 60_000 } },
      );
      try {
        // Recover admin password via the A55 setup code printed on restart, sign in, and verify versions === [] and reveal === 404.
        const recoverRes = await fetch(`http://127.0.0.1:${atomAfterA45.port}/api/v1/setup`, {
          method: "POST",
          headers: { host: `localhost:${atomAfterA45.port}`, "content-type": "application/json" },
          body: JSON.stringify({ code: atomAfterA45.gate.setup!.code, name: "root", password: PASSWORD }),
        });
        expect(recoverRes.status).toBe(201);
        const signAfter = await fetch(`http://127.0.0.1:${atomAfterA45.port}/api/v1/sign-in/password`, {
          method: "POST",
          headers: { host: `localhost:${atomAfterA45.port}`, "content-type": "application/json" },
          body: JSON.stringify({ name: "root", password: PASSWORD }),
        });
        expect(signAfter.status).toBe(200);
        const cookieAfter = (signAfter.headers.get("set-cookie") ?? "").split(";")[0]!;
        const meAfter = (await (
          await fetch(`http://127.0.0.1:${atomAfterA45.port}/api/v1/me`, {
            headers: { host: `localhost:${atomAfterA45.port}`, cookie: cookieAfter },
          })
        ).json()) as { guard: string };
        const guardAfter = meAfter.guard;

        const listAfterA45 = (await (
          await fetch(`http://127.0.0.1:${atomAfterA45.port}/api/v1/vault`, {
            headers: { host: `localhost:${atomAfterA45.port}`, cookie: cookieAfter },
          })
        ).json()) as { secrets: Array<{ name: string; versions: unknown[] }> };
        const auditAfterA45 = listAfterA45.secrets.find(s => s.name === "audit_sec")!;
        expect(auditAfterA45.versions).toEqual([]);

        const revAfterA45 = await fetch(`http://127.0.0.1:${atomAfterA45.port}/api/v1/vault/audit_sec/versions/1/reveal`, {
          method: "POST",
          headers: {
            host: `localhost:${atomAfterA45.port}`,
            cookie: cookieAfter,
            "x-atom-guard": guardAfter,
            "content-type": "application/json",
          },
          body: JSON.stringify({ current: PASSWORD }),
        });
        expect(revAfterA45.status).toBe(404);
        expect(((await revAfterA45.json()) as { error: string }).error).toBe("atom.not_found");
      } finally {
        await atomAfterA45.stop();
      }
    } finally {
      try {
        await env.atom.stop();
      } catch {
        // already stopped before A45 restart
      }
    }
  }, 30_000);

  test("VT16: per-user 10/min sliding rate limit, one-shot reserve/commit/release handle, pre-proof ticket preservation, and window recovery", async () => {
    // 1. Unit tests for RevealRate one-shot handle, concurrency cap, idempotent release, and clock skew.
    let now = 1_000_000;
    const rate = new RevealRate(() => now);
    const slots = [];
    for (let i = 0; i < 10; i++) slots.push(rate.reserve("u1"));
    // 11th concurrent in-flight reservation is rejected with wait=1.
    let errCode = "";
    let errAbout = "";
    try {
      rate.reserve("u1");
    } catch (e) {
      if (e instanceof AtomError) {
        errCode = e.code;
        errAbout = e.about ?? "";
      }
    }
    expect(errCode).toBe("vault.too_many");
    expect(errAbout).toBe("1");

    // Releasing one slot twice is idempotent and frees exactly one slot.
    slots[0]!.release();
    slots[0]!.release();
    const tenth = rate.reserve("u1");
    expect(() => rate.reserve("u1")).toThrow();

    // Commit remaining 10 slots, calling release() afterward (like `finally`) never undercounts!
    tenth.commit();
    tenth.release();
    for (let i = 1; i < 10; i++) {
      slots[i]!.commit();
      slots[i]!.release();
    }
    // 11th rejected with 60s wait; advancing 60_001 ms allows again.
    try {
      rate.reserve("u1");
    } catch (e) {
      expect(e).toBeInstanceOf(AtomError);
      expect((e as AtomError).code).toBe("vault.too_many");
      expect(Number((e as AtomError).about)).toBe(60);
    }
    now += 60_001;
    const afterWindow = rate.reserve("u1");
    afterWindow.commit();
    afterWindow.release();

    // Backward clock skew drops future-skewed stamps cleanly.
    now -= 10_000;
    const afterSkew = rate.reserve("u1");
    afterSkew.commit();
    afterSkew.release();

    // Map pruning above maxUsers NEVER evicts an entry with inFlight > 0!
    const smallRate = new RevealRate(() => now, 4);
    const activeSlots = [];
    for (let i = 0; i < 10; i++) activeSlots.push(smallRate.reserve("active-admin"));
    // Insert > 4 completed users to force pruning while active-admin has inFlight === 10.
    for (let i = 0; i < 6; i++) {
      const s = smallRate.reserve(`other-${i}`);
      s.commit();
      s.release();
    }
    // active-admin was NOT evicted, so an 11th reservation is still refused with 429 vault.too_many!
    expect(() => smallRate.reserve("active-admin")).toThrow();
    for (const s of activeSlots) s.release();

    // 2. End-to-end HTTP test: 10 reveals (including post-proof 404/410) succeed, 11th returns 429 with Retry-After + wait,
    // concurrent requests racing past async proof never exceed 10/min,
    // single-use passkey proof ticket is preserved when rate-limited, and succeeds once window clears!
    const startMs = Date.now();
    const env = await createEnv({ initialNow: startMs });
    try {
      const val = "vt16-rate-limited-secret-7777";
      expect((await env.ask("PUT", "/api/v1/vault/rate_sec", { session: env.admin, body: { value: val, current: PASSWORD } })).status).toBe(201);

      // Failed proof (wrong password) releases its reservation and consumes ZERO reveal slots!
      const badProof = await env.ask("POST", "/api/v1/vault/rate_sec/versions/1/reveal", {
        session: env.admin,
        body: { current: "wrong-password" },
      });
      expect(badProof.status).toBe(401);
      expect(badProof.body.error).toBe("sign_in.again");

      // Post-proof 404 counts toward the 10/min cap (consumes slot #1), then 9 successful reveals consume slots #2..#10!
      const adminSessionDigest = digestOf(env.admin.cookie.split("=")[1]!);
      const t404 = (await newProof(env.atom.gate, env.admin.userId, adminSessionDigest)).proof;
      const missingCounted = await env.ask("POST", "/api/v1/vault/no_such_rate_sec/versions/1/reveal", {
        session: env.admin,
        body: { proof: t404 },
      });
      expect(missingCounted.status).toBe(404);

      for (let i = 0; i < 9; i++) {
        const ticket = (await newProof(env.atom.gate, env.admin.userId, adminSessionDigest)).proof;
        const ok = await env.ask("POST", "/api/v1/vault/rate_sec/versions/1/reveal", {
          session: env.admin,
          body: { proof: ticket },
        });
        expect(ok.status).toBe(200);
        expect(ok.body.reveal_count).toBe(i + 1);
      }

      // 11th with a fresh single-use ticket -> 429 vault.too_many BEFORE spending the ticket!
      const preservedTicket = (await newProof(env.atom.gate, env.admin.userId, adminSessionDigest)).proof;
      const errBefore429 = env.errors.length;
      const limited = await env.ask("POST", "/api/v1/vault/rate_sec/versions/1/reveal", {
        session: env.admin,
        body: { proof: preservedTicket },
      });
      expect(limited.status).toBe(429);
      expect(limited.body.error).toBe("vault.too_many");
      expect(typeof limited.body.wait).toBe("number");
      expect(limited.body.wait).toBeGreaterThanOrEqual(1);
      expect(limited.headers.get("retry-after")).toBe(String(limited.body.wait));
      expect(env.errors.length).toBe(errBefore429);

      // Advance clock past 60 s -> THE SAME preserved ticket succeeds (`200`)!
      env.advance(61_000);
      const recovered = await env.ask("POST", "/api/v1/vault/rate_sec/versions/1/reveal", {
        session: env.admin,
        body: { proof: preservedTicket },
      });
      expect(recovered.status).toBe(200);
      expect(recovered.body.value).toBe(val);
      expect(recovered.body.reveal_count).toBe(10);

      // Concurrent HTTP burst across an async proof delay (deterministic on any CPU core count):
      // 12 overlapping requests -> exactly 10 succeed (200) and 2 are refused with 429 vault.too_many!
      const burstRoutes = vaultRoutes({
        kernel: env.kernel,
        key: env.atom.key,
        askerOf: req => askerOf(env.atom.gate, req),
        guard: (req, asker) => guarded(env.atom.gate, req, asker),
        plainHttp: req => overPlainHttp(env.atom.gate, req),
        now: () => startMs + 200_000,
        proof: async () => {
          await Bun.sleep(30);
        },
      });
      const burstServer = serve(
        env.kernel,
        testSettings({ AVIOOS_STORE: env.storeFile, AVIOOS_KEY_FILE: env.keyFile, AVIOOS_FILES: env.filesDir, AVIOOS_PORT: "0" }),
        { info: () => {}, error: () => {} },
        { routes: burstRoutes, cookie: () => env.atom.gate.cookie },
      );
      try {
        const burst = await Promise.all(
          Array.from({ length: 12 }, async () => {
            const res = await fetch(`http://127.0.0.1:${burstServer.port}/api/v1/vault/rate_sec/versions/1/reveal`, {
              method: "POST",
              headers: {
                host: `localhost:${burstServer.port}`,
                origin: env.atom.origin,
                cookie: env.admin.cookie,
                "x-atom-guard": env.admin.guard,
                "content-type": "application/json",
              },
              body: JSON.stringify({ current: PASSWORD }),
            });
            return { status: res.status, body: (await res.json()) as { error?: string } };
          }),
        );
        expect(burst.filter(r => r.status === 200).length).toBe(10);
        expect(burst.filter(r => r.status === 429 && r.body.error === "vault.too_many").length).toBe(2);
      } finally {
        await burstServer.stop();
      }
    } finally {
      await env.atom.stop();
    }
  }, 30_000);

  test("VT5, VT11, AS3 (#207): GET /api/v1/vault/targets lists runnable secret-declaring versions with W3/authz gates; PUT .../runs with secrets preserves omitted roles/direct", async () => {
    const env = await createEnv();
    try {
      const users = (await env.kernel.byUrn("users"))!;
      const aliceId = (await env.kernel.child(users.id, "alice"))!.id;
      const targetFlows = ["read"];

      // Create a secret and four versions: 1.0.0 declares secrets, 1.1.0 declares none, 1.2.0 declares secrets but is not let run, 1.3.0 is withdrawn.
      expect(
        (await env.ask("PUT", "/api/v1/vault/pay_key", { session: env.admin, body: { value: "pay-secret-12345678", current: PASSWORD } })).status,
      ).toBe(201);
      await env.publish("1.0.0", ["api_key", "webhook_key"], { api_key: "  Stripe API key  " });
      await env.publish("1.1.0", []);
      await env.publish("1.2.0", ["api_key"]);
      await env.publish("1.3.0", ["api_key"]);

      // Let 1.0.0 run WITH ask roles + direct: true; let 1.1.0 run (no secrets); let 1.3.0 run then withdraw it.
      const let1 = await env.ask("PUT", `/api/v1/registry/${PKG}/1.0.0/runs`, {
        session: env.admin,
        body: {
          runs: true,
          file: FILE,
          flows: targetFlows,
          roles: { approver: [`user:${aliceId}`] },
          direct: true,
          current: PASSWORD,
        },
      });
      expect(let1.status).toBe(200);
      expect((await env.letRun("1.1.0")).status).toBe(200);
      expect((await env.letRun("1.3.0")).status).toBe(200);
      expect(
        (await env.ask("PUT", `/api/v1/registry/${PKG}/1.3.0/withdrawn`, { session: env.admin, body: { withdrawn: true } })).status,
      ).toBe(200);

      // Non-admin & guest refused 403 permission.denied (vault.read) on GET /api/v1/vault/targets.
      const guestRes = await env.ask("GET", "/api/v1/vault/targets");
      expect([guestRes.status, guestRes.body.error]).toEqual([403, "permission.denied"]);
      const memberRes = await env.ask("GET", "/api/v1/vault/targets", { session: env.other });
      expect([memberRes.status, memberRes.body.error]).toEqual([403, "permission.denied"]);

      // Origin: null refused 403 request.forged before auth (W13, VAULT_PATH).
      const nullOriginRes = await env.ask("GET", "/api/v1/vault/targets", {
        session: env.admin,
        headers: { origin: "null" },
      });
      expect([nullOriginRes.status, nullOriginRes.body.error]).toEqual([403, "request.forged"]);

      // Unbound admin token naming ONLY vault.read (without atom.get) passes authz but sees 0 entries (W3).
      const tokRes = await env.ask("POST", "/api/v1/me/tokens", {
        session: env.admin,
        body: { name: "vault-read-only", permissions: ["vault.read"], current: PASSWORD },
      });
      expect(tokRes.status).toBe(201);
      const readOnlyTargets = await env.ask("GET", "/api/v1/vault/targets", { token: tokRes.body.token as string });
      expect(readOnlyTargets.status).toBe(200);
      expect(readOnlyTargets.body.targets).toEqual([]);

      // Admin sees ONLY 1.0.0 (runnable, non-withdrawn, declares secrets), with trimmed secrets_said.
      const targets1 = await env.ask("GET", "/api/v1/vault/targets", { session: env.admin });
      expect(targets1.status).toBe(200);
      expect(targets1.body.truncated).toBe(false);
      expect(targets1.body.targets).toHaveLength(1);
      expect(targets1.body.targets[0]).toMatchObject({
        scope: "@acme",
        entry_name: "vaulted",
        entry: PKG,
        version: "1.0.0",
        file: FILE,
        flows: targetFlows,
        declared: ["api_key", "webhook_key"],
        secrets_said: { api_key: "Stripe API key" },
        secrets: {},
      });

      // Bind a secret via PUT .../runs WITHOUT roles or direct -> MUST preserve existing roles & direct!
      const boundRes = await env.ask("PUT", `/api/v1/registry/${PKG}/1.0.0/runs`, {
        session: env.admin,
        body: { runs: true, file: FILE, flows: targetFlows, secrets: { api_key: "pay_key" }, current: PASSWORD },
      });
      expect(boundRes.status).toBe(200);
      expect(boundRes.body.version.runs.secrets).toEqual({ api_key: "pay_key" });
      expect(boundRes.body.version.runs.roles).toEqual({ approver: [`user:${aliceId}`] });
      expect(boundRes.body.version.runs.direct).toBe(true);

      // GET /api/v1/vault/targets reflects the new binding immediately.
      const targets2 = await env.ask("GET", "/api/v1/vault/targets", { session: env.admin });
      expect(targets2.status).toBe(200);
      expect(targets2.body.targets[0].secrets).toEqual({ api_key: "pay_key" });

      // Explicit roles: {} and direct: false clear roles while keeping secrets intact!
      const clearRoles = await env.ask("PUT", `/api/v1/registry/${PKG}/1.0.0/runs`, {
        session: env.admin,
        body: { runs: true, file: FILE, flows: targetFlows, roles: {}, direct: false, current: PASSWORD },
      });
      expect(clearRoles.status).toBe(200);
      expect(clearRoles.body.version.runs.roles).toBeUndefined();
      expect(clearRoles.body.version.runs.direct).toBeUndefined();
      expect(clearRoles.body.version.runs.secrets).toEqual({ api_key: "pay_key" });

      // VT11: GET /api/v1/vault/targets preserves newest-version-first (`heldBy`) order within each entry (10.0.0 > 2.0.0 > 2.0.0-rc.1 > 1.0.0).
      for (const ver of ["2.0.0", "10.0.0", "2.0.0-rc.1"]) {
        await env.publish(ver, ["api_key"]);
        expect((await env.letRun(ver)).status).toBe(200);
      }
      const orderedTargets = await env.ask("GET", "/api/v1/vault/targets", { session: env.admin });
      expect(orderedTargets.status).toBe(200);
      expect(orderedTargets.body.targets.map((t: any) => t.version)).toEqual(["10.0.0", "2.0.0", "2.0.0-rc.1", "1.0.0"]);

      // Two scopes with interleaved entry names: scope must remain primary over entry_name.
      for (const pkg of ["@alpha/zeta", "@alpha/item", "@beta/alpha"]) {
        await env.publish("1.0.0", ["api_key"], undefined, pkg);
        expect((await env.letRun("1.0.0", { pkg })).status).toBe(200);
      }
      const multiScope = await env.ask("GET", "/api/v1/vault/targets", { session: env.admin });
      expect(multiScope.status).toBe(200);
      expect(
        multiScope.body.targets
          .filter((t: any) => t.scope === "@alpha" || t.scope === "@beta")
          .map((t: any) => `${t.scope}/${t.entry_name}`),
      ).toEqual(["@alpha/item", "@alpha/zeta", "@beta/alpha"]);
    } finally {
      await env.atom.stop();
    }
  }, 30_000);

  test("SM11, VT1: reserves meaning.embed_key.* prefix against create, new version, delete, reveal, and flow binding", async () => {
    const env = await createEnv();
    try {
      const reserved = "meaning.embed_key.deadbeef0102";
      // Create refused
      const putRes = await env.ask("PUT", `/api/v1/vault/${reserved}`, {
        session: env.admin,
        body: { value: "should-be-refused", current: PASSWORD },
      });
      expect(putRes.status).toBe(400);
      expect(putRes.body.error).toBe("input.invalid");

      // Delete secret / version / reveal refused even before existence check
      const delRes = await env.ask("DELETE", `/api/v1/vault/${reserved}`, {
        session: env.admin,
        body: { current: PASSWORD },
      });
      expect(delRes.status).toBe(400);
      expect(delRes.body.error).toBe("input.invalid");

      const delVer = await env.ask("DELETE", `/api/v1/vault/${reserved}/versions/1`, {
        session: env.admin,
        body: { current: PASSWORD },
      });
      expect(delVer.status).toBe(400);
      expect(delVer.body.error).toBe("input.invalid");

      const revRes = await env.ask("POST", `/api/v1/vault/${reserved}/versions/1/reveal`, {
        session: env.admin,
        body: { current: PASSWORD },
      });
      expect(revRes.status).toBe(400);
      expect(revRes.body.error).toBe("input.invalid");

      // New version against a pre-existing reserved secret refused
      const vault = (await env.atom.kernel.byUrn("vault"))!;
      const secretAtom = await env.atom.kernel.create({
        parent_id: vault.id,
        doc: { name: reserved, type: "vault.secret", description: "internal", kind: "text", next: 2 },
      });
      await env.atom.kernel.create({
        parent_id: secretAtom.id,
        doc: { name: "1", type: "vault.version", version: 1, sealed: sealVault(env.atom.key, secretAtom.id, 1, "internal-key") },
      });
      const newVerRes = await env.ask("PUT", `/api/v1/vault/${reserved}`, {
        session: env.admin,
        body: { value: "override-attempt", current: PASSWORD },
      });
      expect(newVerRes.status).toBe(400);
      expect(newVerRes.body.error).toBe("input.invalid");

      // Binding a flow to a reserved secret refused
      await env.publish("1.0.0", ["api_key"]);
      const bindRes = await env.letRun("1.0.0", { secrets: { api_key: reserved } });
      expect(bindRes.status).toBe(400);
      expect(bindRes.body.error).toBe("input.invalid");
    } finally {
      await env.atom.stop();
    }
  }, 30_000);
});
