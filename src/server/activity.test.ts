// AC1 to AC7 (the-activity.md): Activity Part 1 — doc-free bucketed runs listing & O(1) detail,
// administrator-only cooperative cancellation (`POST /api/v1/runs/<id>/cancel`, `409 run.over`),
// batched & budgeted trigger summaries with fixed-length sealed cursors, read-only local process
// snapshots (`system.get`), session-only throttled `watch: { activity: true }`, and older stores.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import { IDLE_MS } from "./flows/pool";
import { archive } from "./registry/files/testing";
import { runOf } from "./runs/places";
import { docOf, runIn } from "./runs/said";
import { guardOf } from "./secrets";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { endSession, makeSession } from "./store/sessions";
import { AGENT, ownerFolderOf } from "./agents/kept";
import { PAYLOAD_MAX_BYTES, sanitizePayloadValue } from "./activity/payload";
import { createBudgetedAccess } from "./activity/access";
import { makeAgentKey, makeToken } from "./store/tokens";

const logLines: string[] = [];
const log: Log = { info: line => logLines.push(line), error: line => logLines.push(line) };
const A = "/api/v1/atoms";
const R = "/api/v1/registry";
const PKG = "@acme/act";
const FILE = "package/dist/host/esm/index.js";

let ahead = 0;
const clock = () => Date.now() + ahead;

const ENGINE = `
import { appendFileSync } from "node:fs";
export default class Engine {
  constructor(context) { this.context = context; }
  flow(name) {
    const { run, wait, signal } = this.context;
    const flows = {
      steps: async params => {
        const step = (params.legs ?? [])[run.leg - 1] ?? {};
        if (step.wait) {
          const { in: within, key, ...said } = step.wait;
          return wait({
            ...said,
            ...(within === undefined ? {} : { until: new Date(Date.now() + (params.ahead ?? 0) + within).toISOString() }),
            ...(key ? { tell: { key: run.key } } : {}),
          });
        }
        if (step.refuse) {
          const err = new Error("refused");
          err.status = step.refuse.status ?? 422;
          if (step.refuse.name) err.name = step.refuse.name;
          throw err;
        }
        if (step.fail) throw new Error("boom");
        return step.returns ?? { ok: true, secretValue: "PRIVATE_VISITOR_PAYLOAD", leg: run.leg };
      },
      slow: async params => {
        if (run.leg === 1 && !params.immediate) {
          return wait({ for: ["go"], keep: { secret: "KEPT_SECRET" }, tell: { key: run.key } });
        }
        if (params.startedFile) appendFileSync(params.startedFile, "started\\n");
        return await new Promise((resolve) => {
          const timer = setTimeout(() => {
            if (params.doneFile) appendFileSync(params.doneFile, "finished\\n");
            resolve({ finished: true, tag: params.tag ?? "slow" });
          }, params.ms ?? 2500);
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            if (params.abortedFile) appendFileSync(params.abortedFile, "aborted\\n");
            resolve({ aborted: true });
          }, { once: true });
        });
      },
      sibling: async params => {
        await new Promise(r => setTimeout(r, params.ms ?? 250));
        return { sibling: "alive", tag: params.tag ?? "ok" };
      },
    };
    if (!Object.hasOwn(flows, name)) throw new Error("No flow " + name);
    return { run: flows[name] };
  }
}
`;

const BAD_ENGINE = `export default "not-a-class";`;
const FLOWS = ["steps", "slow", "sibling"];

interface Answer {
  status: number;
  headers: Headers;
  text: string;
  body: any;
}

interface Session {
  cookie: string;
  guard: string;
  sessionId: Id;
}

interface Env {
  atom: Started;
  kernel: Kernel;
  root: Id;
  host: Id;
  triggers: Id;
  entry: Id;
  dir: string;
}

const dirs: string[] = [];
const envs: Env[] = [];

function tempDir(prefix = "atom-activity-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function makeSessionFor(atom: Started, userId: Id): Promise<Session> {
  const made = await atom.kernel.transaction(tx => makeSession(tx, userId, "password"));
  const digest = made.session.urn!.slice("session/".length);
  return {
    cookie: `${atom.gate.cookie}=${made.token}`,
    guard: guardOf(atom.key, digest),
    sessionId: made.session.id,
  };
}

async function makeTokenFor(atom: Started, userId: Id, permissions: string[], atoms: Id[] | null = null): Promise<string> {
  const made = await atom.kernel.transaction(tx => makeToken(tx, userId, { label: "tok", permissions, atoms, days: 7 }));
  return made.token;
}

async function http(
  atom: Started,
  method: string,
  path: string,
  opts: {
    session?: Session;
    token?: string;
    host?: string;
    origin?: string | null;
    guard?: string | null;
    headers?: Record<string, string>;
    body?: unknown;
    rawBody?: string | Uint8Array;
    contentType?: string | null;
  } = {},
): Promise<Answer> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.host !== undefined) headers.host = opts.host;
  if (opts.token !== undefined) headers.authorization = `Bearer ${opts.token}`;
  else if (opts.session !== undefined) {
    headers.cookie = opts.session.cookie;
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      if (opts.origin !== null) headers.origin = opts.origin ?? atom.origin;
      if (opts.guard !== null) headers["x-atom-guard"] = opts.guard ?? opts.session.guard;
    }
  }
  if (opts.origin !== undefined && opts.origin !== null) headers.origin = opts.origin;
  let body: string | Uint8Array | undefined;
  if (opts.rawBody !== undefined) {
    body = opts.rawBody;
    if (opts.contentType !== undefined && opts.contentType !== null) headers["content-type"] = opts.contentType;
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers["content-type"] = opts.contentType ?? "application/json";
  }
  const res = await fetch(`${atom.origin}${path}`, { method, headers, body });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, headers: res.headers, text, body: parsed };
}

async function createUser(kernel: Kernel, name: string, opts: { admin?: boolean } = {}): Promise<Id> {
  return kernel.transaction(async tx => {
    const users = (await tx.byUrn("users"))!;
    const auth = (await tx.child((await tx.byUrn("group/authenticated"))!.id, "members"))!;
    const user = await tx.create({ parent_id: users.id, doc: { name, type: "atom.user", active: true } });
    await tx.create({ parent_id: auth.id, doc: { name: user.id, type: "atom.group.member" } });
    if (opts.admin) {
      const admins = (await tx.child((await tx.byUrn("group/administrators"))!.id, "members"))!;
      await tx.create({ parent_id: admins.id, doc: { name: user.id, type: "atom.group.member" } });
    }
    return user.id;
  });
}

async function grantRole(kernel: Kernel, targetId: Id, principalId: Id, roleUrn: string, kind: "user" | "group" = "user"): Promise<Id> {
  return kernel.transaction(async tx => {
    const rbac = (await tx.byUrn("rbac"))!;
    let role = await tx.byUrn(roleUrn);
    if (roleUrn === "role/viewer") {
      const roles = (await tx.byUrn("roles"))!;
      role = await tx.child(roles.id, "activity-reader");
      if (role === null) {
        const perms = (await tx.byUrn("permissions"))!;
        const getPerm = (await tx.child(perms.id, "atom.get"))!;
        const listPerm = (await tx.child(perms.id, "atom.list"))!;
        role = await tx.create({ parent_id: roles.id, doc: { name: "activity-reader", type: "atom.role" } });
        await tx.create({ parent_id: role.id, doc: { name: getPerm.id, type: "atom.role.permission" } });
        await tx.create({ parent_id: role.id, doc: { name: listPerm.id, type: "atom.role.permission" } });
      }
    }
    const admins = (await tx.byUrn("group/administrators"))!;
    const ownerRole = (await tx.byUrn("role/owner"))!;
    let list = await tx.child(rbac.id, targetId);
    if (list === null) {
      list = await tx.create({ parent_id: rbac.id, doc: { name: targetId, type: "atom.rbac" } });
      await tx.create({ parent_id: list.id, doc: { name: admins.id, type: "atom.rbac.group", role_id: ownerRole.id } });
    }
    const existing = await tx.child(list.id, principalId);
    if (existing !== null) {
      await tx.update(existing.id, { doc: { ...existing.doc, role_id: role!.id }, expecting: existing.revision });
      return existing.id;
    }
    return (await tx.create({
      parent_id: list.id,
      doc: { name: principalId, type: kind === "user" ? "atom.rbac.user" : "atom.rbac.group", role_id: role!.id },
    })).id;
  });
}

async function publishFlowPackage(
  atom: Started,
  adminToken: string,
  pkg = PKG,
  version = "1.0.0",
  code = ENGINE,
  flows = FLOWS,
): Promise<{ entryId: Id; digest: string }> {
  const [scope, name] = pkg.split("/");
  const sent = archive([
    { path: FILE, content: code },
    { path: "package/VERSION", content: version },
  ]);
  const up = await fetch(`${atom.origin}${R}/${pkg}/files/${sent.digest}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${adminToken}` },
    body: sent.bytes,
  });
  expect(up.status).toBeLessThan(202);
  const pub = await http(atom, "PUT", `${R}/${pkg}/${version}`, {
    token: adminToken,
    body: { kind: "fnet.flow", files: { build: sent.digest } },
  });
  expect(pub.status).toBe(201);
  const runsRes = await http(atom, "PUT", `${R}/${pkg}/${version}/runs`, {
    token: adminToken,
    body: { runs: true, file: FILE, flows, direct: true },
  });
  expect(runsRes.status).toBe(200);
  const entryId = await atom.kernel.reading(async tx => {
    const reg = (await tx.byUrn("registry"))!;
    const sc = (await tx.child(reg.id, scope!))!;
    return (await tx.child(sc.id, name!))!.id;
  });
  return { entryId, digest: sent.digest };
}

async function openEnv(opts: {
  dir?: string;
  watch?: { lookMs?: number; batchMs?: number; activityThrottleMs?: number };
  flowSeconds?: number;
  readyMs?: number;
} = {}): Promise<Env> {
  const dir = opts.dir ?? tempDir();
  ahead = 0;
  const settings = testSettings({
    AVIOOS_STORE: join(dir, "store.sqlite"),
    AVIOOS_FILES: join(dir, "files"),
    AVIOOS_PORT: "0",
    AVIOOS_GATEWAY_HOSTS: "site.example.test",
    AVIOOS_FLOW_SECONDS: String(opts.flowSeconds ?? 30),
    AVIOOS_RUN_DAYS: "7",
    AVIOOS_RUNS: "1000",
    AVIOOS_PLAIN_HTTP: "1",
  });
  const atom = await start(settings, log, {
    flows: { now: clock, readyMs: opts.readyMs ?? 5000, lookMs: 60_000 },
    fires: { readMs: 60_000, lookMs: 60_000 },
    watch: opts.watch,
  });
  const root = await atom.kernel.reading(async tx => (await tx.byUrn("user/root"))!.id);
  const adminToken = await makeTokenFor(atom, root, ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete", "address.open", "system.get", "system.list", "system.create", "system.edit", "system.delete", "flow.run"]);
  const { entryId } = await publishFlowPackage(atom, adminToken);
  const gatewayId = await atom.kernel.reading(async tx => (await tx.byUrn("gateway"))!.id);
  const triggersId = await atom.kernel.reading(async tx => (await tx.byUrn("triggers"))!.id);
  const hostRes = await http(atom, "POST", A, {
    token: adminToken,
    body: { parent_id: gatewayId, doc: { name: "site.example.test", type: "gateway.host" } },
  });
  expect(hostRes.status).toBe(201);
  const env: Env = { atom, kernel: atom.kernel, root, host: hostRes.body.id, triggers: triggersId, entry: entryId, dir };
  envs.push(env);
  return env;
}

class WsClient {
  readonly ws: WebSocket;
  readonly queue: any[] = [];
  readonly waiters: Array<(msg: any) => void> = [];
  closed: { code: number; reason: string } | null = null;
  private closeWaiters: Array<(c: { code: number; reason: string }) => void> = [];
  readonly opened: Promise<void>;

  constructor(url: string, headers: Record<string, string>) {
    this.ws = new WebSocket(url, { headers } as unknown as string[]);
    this.opened = new Promise((resolve, reject) => {
      this.ws.onopen = () => resolve();
      this.ws.onerror = () => reject(new Error("ws error"));
    });
    this.ws.onmessage = event => {
      const msg = JSON.parse(String(event.data));
      const waiter = this.waiters.shift();
      if (waiter) waiter(msg);
      else this.queue.push(msg);
    };
    this.ws.onclose = event => {
      this.closed = { code: event.code, reason: event.reason };
      for (const w of this.closeWaiters.splice(0)) w(this.closed);
    };
  }

  send(data: unknown): void {
    this.ws.send(JSON.stringify(data));
  }

  next(timeoutMs = 2500): Promise<any> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onMsg);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`timed out waiting for ws message after ${timeoutMs}ms`));
      }, timeoutMs);
      const onMsg = (msg: any) => {
        clearTimeout(timer);
        resolve(msg);
      };
      this.waiters.push(onMsg);
    });
  }

  drain(): void {
    this.queue.length = 0;
  }

  async expectNone(waitMs = 300): Promise<void> {
    if (this.queue.length > 0) throw new Error(`unexpected ws message: ${JSON.stringify(this.queue[0])}`);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onMsg);
        if (idx >= 0) this.waiters.splice(idx, 1);
        resolve();
      }, waitMs);
      const onMsg = (msg: any) => {
        clearTimeout(timer);
        reject(new Error(`unexpected ws message: ${JSON.stringify(msg)}`));
      };
      this.waiters.push(onMsg);
    });
  }

  waitClose(timeoutMs = 2500): Promise<{ code: number; reason: string }> {
    if (this.closed) return Promise.resolve(this.closed);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ws close`)), timeoutMs);
      this.closeWaiters.push(c => {
        clearTimeout(timer);
        resolve(c);
      });
    });
  }

  close(): void {
    try {
      this.ws.close(1000);
    } catch {}
  }
}

async function waitUntil(cond: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error("waitUntil timed out");
}

afterAll(async () => {
  ahead = 0;
  for (const env of envs.splice(0)) {
    await env.atom.stop();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Activity AC1 & AC2: runs list, detail, visibility, buckets, cursors, redaction", () => {
  test("check order, pre-auth Origin: null (incl. OPTIONS), passive header, caller gates, and query validation before store", async () => {
    const env = await openEnv();
    const adminSession = await makeSessionFor(env.atom, env.root);
    const alice = await createUser(env.kernel, "alice");
    const aliceSession = await makeSessionFor(env.atom, alice);

    // Pre-auth Origin: null refused across all 6 Activity/Cancel routes (GET, POST, OPTIONS), never setting ACAO: null.
    const paths = [
      ["GET", "/api/v1/activity/runs"],
      ["OPTIONS", "/api/v1/activity/runs"],
      ["GET", "/api/v1/activity/runs/abc"],
      ["POST", "/api/v1/runs/abc/cancel"],
      ["OPTIONS", "/api/v1/runs/abc/cancel"],
      ["GET", "/api/v1/activity/triggers"],
      ["GET", "/api/v1/activity/triggers/abc"],
      ["GET", "/api/v1/activity/processes"],
      ["OPTIONS", "/api/v1/activity/processes"],
    ] as const;
    for (const [method, path] of paths) {
      const res = await http(env.atom, method, path, { session: adminSession, origin: "null" });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe("request.forged");
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }

    // Wrong Host -> 421; untrusted Forwarded header -> 400 request.forwarded.
    const misdirected = await http(env.atom, "GET", "/api/v1/activity/runs", { host: "evil.example:9999" });
    expect(misdirected.status).toBe(421);
    expect(misdirected.body.error).toBe("request.misdirected");
    const forwarded = await http(env.atom, "GET", "/api/v1/activity/runs", {
      session: adminSession,
      headers: { "x-forwarded-for": "1.2.3.4" },
    });
    expect(forwarded.status).toBe(400);
    expect(forwarded.body.error).toBe("request.forwarded");

    // Token missing atom.get (only atom.list) -> 403 naming atom.get.
    const listOnlyTok = await makeTokenFor(env.atom, env.root, ["atom.list"]);
    const listOnlyRes = await http(env.atom, "GET", "/api/v1/activity/runs", { token: listOnlyTok });
    expect(listOnlyRes.status).toBe(403);
    expect(listOnlyRes.body).toEqual({ error: "permission.denied", permission: "atom.get" });

    // Unknown session -> 401 and clears cookie.
    const badCookie = await http(env.atom, "GET", "/api/v1/activity/runs", {
      headers: { cookie: `${env.atom.gate.cookie}=not-a-session` },
    });
    expect(badCookie.status).toBe(401);
    expect(badCookie.headers.get("set-cookie")).toContain("Max-Age=0");

    // Guest -> 403 permission.denied naming atom.get.
    const guestRes = await http(env.atom, "GET", "/api/v1/activity/runs");
    expect(guestRes.status).toBe(403);
    expect(guestRes.body).toEqual({ error: "permission.denied", permission: "atom.get" });

    // Bound token (scope.atoms !== null) -> 403 naming atom.get.
    const boundTok = await makeTokenFor(env.atom, env.root, ["atom.get", "atom.list", "system.get", "system.list"], [env.host]);
    const boundRes = await http(env.atom, "GET", "/api/v1/activity/runs", { token: boundTok });
    expect(boundRes.status).toBe(403);
    expect(boundRes.body).toEqual({ error: "permission.denied", permission: "atom.get" });

    // Token missing atom.list -> 403 naming atom.list.
    const getOnlyTok = await makeTokenFor(env.atom, env.root, ["atom.get"]);
    const getOnlyRes = await http(env.atom, "GET", "/api/v1/activity/runs", { token: getOnlyTok });
    expect(getOnlyRes.status).toBe(403);
    expect(getOnlyRes.body).toEqual({ error: "permission.denied", permission: "atom.list" });

    // Query parameter validation happens BEFORE reading store (even for non-admin without triggers access).
    expect((await http(env.atom, "GET", "/api/v1/activity/runs?state=nope", { session: aliceSession })).status).toBe(400);
    expect((await http(env.atom, "GET", "/api/v1/activity/runs?source=bad/id", { session: aliceSession })).body.error).toBe("input.invalid");
    expect((await http(env.atom, "GET", "/api/v1/activity/runs?limit=0", { session: aliceSession })).body.error).toBe("page.invalid");
    expect((await http(env.atom, "GET", "/api/v1/activity/runs?limit=51", { session: aliceSession })).body.error).toBe("page.invalid");
    expect((await http(env.atom, "GET", "/api/v1/activity/runs?after=invalid", { session: aliceSession })).body.error).toBe("page.invalid");

    // X-Atom-Passive: 1 leaves session.doc.used untouched.
    const usedBefore = await env.kernel.reading(async tx => (await tx.get(adminSession.sessionId))!.doc.used);
    const passiveRes = await http(env.atom, "GET", "/api/v1/activity/runs", {
      session: adminSession,
      headers: { "x-atom-passive": "1" },
    });
    expect(passiveRes.status).toBe(200);
    expect(passiveRes.headers.get("cache-control")).toBe("no-store");
    expect(passiveRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(passiveRes.body).toEqual({ runs: [], next: null, can_see_processes: true, can_see_agents: true });
    const usedAfter = await env.kernel.reading(async tx => (await tx.get(adminSession.sessionId))!.doc.used);
    expect(usedAfter).toBe(usedBefore);
  });

  test("address-begun runs are admin-only (closes RN15 run.id -> value escalation); trigger runs visible to trigger viewers with entry redaction", async () => {
    const env = await openEnv();
    const adminSession = await makeSessionFor(env.atom, env.root);
    const adminToken = await makeTokenFor(env.atom, env.root, ["atom.get", "atom.list", "atom.create", "atom.edit", "address.open", "system.get", "system.list", "flow.run"]);

    // Non-admin viewer on gateway host (the exact Sites viewer escalation scenario!)
    const gatewayViewer = await createUser(env.kernel, "gw-viewer");
    await grantRole(env.kernel, env.host, gatewayViewer, "role/viewer");
    const gwViewerSession = await makeSessionFor(env.atom, gatewayViewer);

    // Non-admin viewer on triggers (with NO access to registry entry!)
    const trigViewer = await createUser(env.kernel, "trig-viewer");
    await grantRole(env.kernel, env.triggers, trigViewer, "role/viewer");
    const trigViewerSession = await makeSessionFor(env.atom, trigViewer);

    // Create a public gateway address serving steps flow.
    const addrRes = await http(env.atom, "POST", A, {
      token: adminToken,
      body: {
        parent_id: env.host,
        doc: {
          name: "order",
          type: "gateway.address",
          serves: { flow: { of: PKG, version: "1.0.0", flow: "steps" } },
        },
      },
    });
    expect(addrRes.status).toBe(201);
    const addrId: Id = addrRes.body.id;
    // Allow guest/authenticated to open the gateway address (RN15 public address).
    await grantRole(env.kernel, addrId, await env.kernel.reading(async tx => (await tx.byUrn("group/authenticated"))!.id), "role/viewer", "group");
    const addrOpenPerm = await env.kernel.reading(async tx => (await tx.byUrn("permission/address.open"))!.id);
    await env.kernel.transaction(async tx => {
      const roles = (await tx.byUrn("roles"))!;
      const openRole = await tx.create({ parent_id: roles.id, doc: { name: "opener", type: "atom.role" } });
      await tx.create({ parent_id: openRole.id, doc: { name: addrOpenPerm, type: "atom.role.permission" } });
      const rbac = (await tx.byUrn("rbac"))!;
      const list = (await tx.child(rbac.id, addrId)) ?? (await tx.create({ parent_id: rbac.id, doc: { name: addrId, type: "atom.rbac" } }));
      await tx.create({
        parent_id: list.id,
        doc: { name: (await tx.byUrn("group/unauthenticated"))!.id, type: "atom.rbac.group", role_id: openRole.id },
      });
    });

    // Invoke address run that waits with an ask addressed to trigViewer and keeps private data.
    const askStart = await http(env.atom, "POST", "/order", {
      host: "site.example.test",
      body: {
        legs: [
          {
            wait: {
              for: ["approve"],
              keep: { secret: "DO_NOT_LEAK" },
              ask: {
                of: [`user:${trigViewer}`],
                say: "Approve private order",
                answers: [{ name: "approve", label: "Approve" }],
              },
            },
          },
          { returns: { privateData: "SECRET_VALUE" } },
        ],
      },
    });
    expect(askStart.status).toBe(202);
    const addrRunId: string = askStart.body.run.id;

    // Create a time trigger whose leg 1 waits, then fire it!
    const trigRes = await http(env.atom, "POST", A, {
      token: adminToken,
      body: {
        parent_id: env.triggers,
        doc: {
          name: "nightly-sync",
          type: "trigger",
          every: 60,
          runs: {
            of: PKG,
            version: "1.0.0",
            flow: "steps",
            params: {
              secretParam: "NEVER_EXPOSE",
              legs: [
                {
                  wait: {
                    for: ["done"],
                    keep: { keptSecret: "NEVER" },
                    ask: {
                      of: [`user:${trigViewer}`],
                      say: "Confirm sync",
                      answers: [{ name: "done", label: "Done" }],
                    },
                  },
                },
                { refuse: { status: 409, name: "sync.conflict" } },
              ],
            },
          },
        },
      },
    });
    expect(trigRes.status).toBe(201);
    const trigId: Id = trigRes.body.id;

    // Advance clock to fire the trigger.
    await env.atom.fires.read();
    ahead += 120_000;
    await env.atom.fires.look();
    await waitUntil(async () => {
      const f = await env.kernel.reading(async tx => {
        const firings = (await tx.byUrn("firings"))!;
        return tx.child(firings.id, trigId);
      });
      return f !== null && typeof f.doc.run === "string";
    });
    const trigRunId = await env.kernel.reading(async tx => (await tx.child((await tx.byUrn("firings"))!.id, trigId))!.doc.run as string);

    // 1. Gateway viewer sees ZERO runs (neither address run nor trigger run) and 404 on detail!
    const gwList = await http(env.atom, "GET", "/api/v1/activity/runs", { session: gwViewerSession });
    expect(gwList.status).toBe(200);
    expect(gwList.body).toEqual({ runs: [], next: null, can_see_processes: false, can_see_agents: false });
    expect((await http(env.atom, "GET", `/api/v1/activity/runs/${addrRunId}`, { session: gwViewerSession })).status).toBe(404);
    // Even with explicit ?source=<addrId>, gateway viewer gets empty!
    const gwBySource = await http(env.atom, "GET", `/api/v1/activity/runs?source=${addrId}`, { session: gwViewerSession });
    expect(gwBySource.status).toBe(200);
    expect(gwBySource.body.runs).toEqual([]);

    // 2. Trigger viewer sees ONLY the trigger-begun run (never the address run!), with entry/version/flow redacted!
    const trigList = await http(env.atom, "GET", "/api/v1/activity/runs", { session: trigViewerSession });
    expect(trigList.status).toBe(200);
    expect(trigList.body.can_see_processes).toBe(false);
    expect(trigList.body.runs.map((r: any) => r.run.id)).toEqual([trigRunId]);
    const item = trigList.body.runs[0];
    expect(item.source).toEqual({ id: trigId, name: "nightly-sync", how: "trigger", openable: true });
    expect(item.state).toBe("waiting");
    expect(item.can_cancel).toBe(false);
    // Entry-gated fields omitted when viewer lacks atom.get on entry!
    expect(item.entry).toBeUndefined();
    expect(item.version).toBeUndefined();
    expect(item.flow).toBeUndefined();
    // Forbidden fields never present!
    for (const bad of ["params", "kept", "request", "trigger", "message", "value", "key", "waited", "ask", "asked", "by", "digest", "file"]) {
      expect(item[bad]).toBeUndefined();
    }
    // Detail on address run -> 404 for trigger viewer.
    expect((await http(env.atom, "GET", `/api/v1/activity/runs/${addrRunId}`, { session: trigViewerSession })).status).toBe(404);
    // Detail on trigger run -> 200 with waits and waiting_for_you: true (since ask targeted trigViewer)!
    const trigDetail = await http(env.atom, "GET", `/api/v1/activity/runs/${trigRunId}`, { session: trigViewerSession });
    expect(trigDetail.status).toBe(200);
    expect(trigDetail.body.run.waits).toEqual({ for: ["done"] });
    expect(trigDetail.body.run.waiting_for_you).toBe(true);
    expect(trigDetail.body.run.ask).toBeUndefined();

    // 3. Admin sees BOTH runs, with full entry/version/flow, can_cancel: true, and waiting_for_you: false (since ask targets trigViewer, not root!).
    const adminList = await http(env.atom, "GET", "/api/v1/activity/runs", { session: adminSession });
    expect(adminList.status).toBe(200);
    expect(adminList.body.can_see_processes).toBe(true);
    expect(new Set(adminList.body.runs.map((r: any) => r.run.id))).toEqual(new Set([addrRunId, trigRunId]));
    const adminDetail = await http(env.atom, "GET", `/api/v1/activity/runs/${trigRunId}`, { session: adminSession });
    expect(adminDetail.status).toBe(200);
    expect(adminDetail.body.run.entry).toBe(PKG);
    expect(adminDetail.body.run.version).toBe("1.0.0");
    expect(adminDetail.body.run.flow).toBe("steps");
    expect(adminDetail.body.run.can_cancel).toBe(true);
    expect(adminDetail.body.run.waiting_for_you).toBe(false);

    // 4. Answer trigger run so leg 2 refuses with 409 sync.conflict -> verify refused redaction for trigViewer vs admin!
    const ansRes = await http(env.atom, "POST", `/api/v1/runs/${trigRunId}/answer`, {
      session: trigViewerSession,
      body: { name: "done" },
    });
    expect(ansRes.status).toBe(202);
    await env.atom.runs.look();
    const adminRefused = await http(env.atom, "GET", `/api/v1/activity/runs/${trigRunId}`, { session: adminSession });
    expect(adminRefused.body.run.state).toBe("refused");
    expect(adminRefused.body.run.status).toBe(409);
    expect(adminRefused.body.run.name).toBe("sync.conflict");
    expect(adminRefused.body.run.can_cancel).toBe(false);

    const viewerRefused = await http(env.atom, "GET", `/api/v1/activity/runs/${trigRunId}`, { session: trigViewerSession });
    expect(viewerRefused.body.run.state).toBe("refused");
    expect(viewerRefused.body.run.status).toBeUndefined();
    expect(viewerRefused.body.run.name).toBeUndefined();

    // 5. Token P18 (`system: true`) check: mark `nightly-sync` trigger as `system: true` and verify an admin token
    // with `atom.get`+`atom.list` ONLY (no `system.get`/`system.list`) cannot read that system trigger run!
    await env.kernel.transaction(async tx => {
      const trigAtom = (await tx.get(trigId))!;
      await tx.update(trigId, { doc: { ...trigAtom.doc, system: true }, expecting: trigAtom.revision });
    });
    const nonSysAdminTok = await makeTokenFor(env.atom, env.root, ["atom.get", "atom.list"]);
    const nonSysRes = await http(env.atom, "GET", "/api/v1/activity/runs", { token: nonSysAdminTok });
    expect(nonSysRes.status).toBe(200);
    expect(nonSysRes.body.can_see_processes).toBe(false);
    // `trigId` is system: true, so its run is hidden from non-system token; address run is non-system so it IS visible!
    expect(nonSysRes.body.runs.map((r: any) => r.run.id)).toEqual([addrRunId]);
    expect((await http(env.atom, "GET", `/api/v1/activity/runs/${trigRunId}`, { token: nonSysAdminTok })).status).toBe(404);
  });

  test("state filters, two-pointer merge of unswept expired runs into problems, ends <= now precedence over until <= now, and sealed cursor binding", async () => {
    const env = await openEnv();
    const adminSession = await makeSessionFor(env.atom, env.root);
    const adminToken = await makeTokenFor(env.atom, env.root, ["atom.get", "atom.list", "atom.create", "atom.edit", "address.open", "system.get", "system.list", "flow.run"]);

    const addrRes = await http(env.atom, "POST", A, {
      token: adminToken,
      body: {
        parent_id: env.host,
        doc: { name: "jobs", type: "gateway.address", serves: { flow: { of: PKG, version: "1.0.0", flow: "steps" } } },
      },
    });
    const addrId: Id = addrRes.body.id;

    // Run 1: active waiting run (will stay active).
    const r1 = await http(env.atom, "POST", "/jobs", {
      host: "site.example.test",
      token: adminToken,
      body: { legs: [{ wait: { for: ["go"] } }] },
    });
    expect(r1.status).toBe(202);
    const idActive: string = r1.body.run.id;

    // Run 2: waiting run with until <= now AND ends <= now (tests ends <= now precedence over until <= now & two-pointer merge BEFORE look() sweeps it!).
    const r2 = await http(env.atom, "POST", "/jobs", {
      host: "site.example.test",
      token: adminToken,
      body: { legs: [{ wait: { for: ["go"], in: 600_000 } }] },
    });
    expect(r2.status).toBe(202);
    const idExpired: string = r2.body.run.id;

    // Run 3: failed run (persisted problem).
    const r3 = await http(env.atom, "POST", "/jobs", {
      host: "site.example.test",
      token: adminToken,
      body: { legs: [{ wait: { for: ["go"], key: true } }, { fail: true }] },
    });
    expect(r3.status).toBe(202);
    const idFailed: string = r3.body.run.id;
    await http(env.atom, "POST", `/api/v1/runs/${idFailed}/message`, {
      token: adminToken,
      body: { key: r3.body.tell.key, name: "go" },
    });
    await env.atom.runs.look();

    // Mutate idExpired's `ends` & `until` directly into the past (without calling look()) to simulate unswept expired run.
    const past = clock() - 10_000;
    await env.kernel.transaction(async tx => {
      const found = (await runOf(tx, idExpired))!;
      const run = runIn(found.run);
      const updated = await tx.update(found.run.id, {
        doc: docOf({ ...run, until: past - 5000, ends: past }),
        expecting: found.run.revision,
      });
      env.atom.runs.wrote(updated);
    });

    // Check ends <= now precedence on Activity detail AND RN15 GET /api/v1/runs/<id>!
    const actExp = await http(env.atom, "GET", `/api/v1/activity/runs/${idExpired}`, { session: adminSession });
    expect(actExp.status).toBe(200);
    expect(actExp.body.run.state).toBe("expired");
    expect(actExp.body.run.leg).toBe(1); // NOT leg + 1!
    expect(actExp.body.run.waits).toBeUndefined();
    expect(actExp.body.run.until).toBeUndefined();
    expect(actExp.body.run.over).toBeUndefined();
    expect(actExp.body.run.can_cancel).toBe(false);

    const rn15Exp = await http(env.atom, "GET", `/api/v1/runs/${idExpired}`, { token: adminToken });
    expect(rn15Exp.status).toBe(200);
    expect(rn15Exp.body.state).toBe("expired");
    expect(rn15Exp.body.leg).toBe(1);
    expect(rn15Exp.body.waits).toBeUndefined();
    expect(rn15Exp.body.over).toBeUndefined();

    // ?state=active includes ONLY idActive (excludes unswept expired idExpired and failed idFailed).
    const activeList = await http(env.atom, "GET", "/api/v1/activity/runs?state=active", { session: adminSession });
    expect(activeList.body.runs.map((r: any) => r.run.id)).toEqual([idActive]);

    // ?state=problems merges persisted idFailed AND unswept expired idExpired!
    const probList = await http(env.atom, "GET", "/api/v1/activity/runs?state=problems", { session: adminSession });
    expect(new Set(probList.body.runs.map((r: any) => r.run.id))).toEqual(new Set([idFailed, idExpired]));

    // Pagination with limit=1 and domain-separated cursor binding.
    const page1 = await http(env.atom, "GET", "/api/v1/activity/runs?state=all&limit=1", { session: adminSession });
    expect(page1.body.runs.length).toBe(1);
    expect(typeof page1.body.next).toBe("string");
    const page2 = await http(env.atom, "GET", `/api/v1/activity/runs?state=all&limit=1&after=${encodeURIComponent(page1.body.next)}`, { session: adminSession });
    expect(page2.body.runs.length).toBe(1);
    expect(page2.body.runs[0].run.id).not.toBe(page1.body.runs[0].run.id);

    // Cursor bound to state, source, user, and canonical base64url alphabet -> rejected with 400 page.invalid on mismatch!
    expect((await http(env.atom, "GET", `/api/v1/activity/runs?state=all&after=${encodeURIComponent(page1.body.next + "!!!")}`, { session: adminSession })).body.error).toBe("page.invalid");
    expect((await http(env.atom, "GET", `/api/v1/activity/runs?state=problems&after=${encodeURIComponent(page1.body.next)}`, { session: adminSession })).body.error).toBe("page.invalid");
    expect((await http(env.atom, "GET", `/api/v1/activity/runs?state=all&source=${addrId}&after=${encodeURIComponent(page1.body.next)}`, { session: adminSession })).body.error).toBe("page.invalid");
    // Positive ?source= filter & W14/missing ?source= filter.
    const bySourceOk = await http(env.atom, "GET", `/api/v1/activity/runs?source=${addrId}`, { session: adminSession });
    expect(bySourceOk.status).toBe(200);
    expect(bySourceOk.body.runs.length).toBe(3);
    const runsFolderId = await env.kernel.reading(async tx => (await tx.byUrn("runs"))!.id);
    expect((await http(env.atom, "GET", `/api/v1/activity/runs?source=${runsFolderId}`, { session: adminSession })).body.runs).toEqual([]);
    expect((await http(env.atom, "GET", `/api/v1/activity/runs?source=missing-id`, { session: adminSession })).body.runs).toEqual([]);
    const otherAdmin = await createUser(env.kernel, "admin2", { admin: true });
    const otherSession = await makeSessionFor(env.atom, otherAdmin);
    expect((await http(env.atom, "GET", `/api/v1/activity/runs?state=all&after=${encodeURIComponent(page1.body.next)}`, { session: otherSession })).body.error).toBe("page.invalid");
  });

  test("AC2 (#205): bounded, redacted input & result on run detail only; RN15 & list unchanged; caller matrix, trigger.changes W3/P18, bounds & __proto__", async () => {
    const env = await openEnv();
    const adminSession = await makeSessionFor(env.atom, env.root);
    const adminToken = await makeTokenFor(env.atom, env.root, ["atom.get", "atom.list", "atom.create", "atom.edit", "address.open", "system.get", "system.list", "flow.run"]);
    const adminNoFlowTok = await makeTokenFor(env.atom, env.root, ["atom.get", "atom.list"]);
    const adminNoSysTok = await makeTokenFor(env.atom, env.root, ["atom.get", "atom.list", "flow.run"]);

    // Non-admin trigger viewer WITH atom.get on BOTH triggers AND registry entry!
    const trigViewer = await createUser(env.kernel, "viewer205");
    await grantRole(env.kernel, env.triggers, trigViewer, "role/viewer");
    await grantRole(env.kernel, env.entry, trigViewer, "role/viewer");
    const trigViewerSession = await makeSessionFor(env.atom, trigViewer);

    // Non-admin gateway viewer (must still receive 404 on address run detail).
    const gwViewer = await createUser(env.kernel, "gwviewer205");
    await grantRole(env.kernel, env.host, gwViewer, "role/viewer");
    const gwViewerSession = await makeSessionFor(env.atom, gwViewer);

    // Unscoped agent key owned by admin (must NEVER get payloads).
    const agentTok = await env.kernel.transaction(async tx => {
      const agentsFolder = await ownerFolderOf(tx, env.root, true);
      const created = await tx.create({
        parent_id: agentsFolder.id,
        doc: {
          name: "tmp-agent-205",
          label: "agent-205",
          type: AGENT,
          permissions: ["atom.get", "atom.list", "address.open"],
          atoms: null,
          made: new Date(clock()).toISOString(),
          until: new Date(clock() + 30 * 86_400_000).toISOString(),
        },
      });
      const agent = await tx.update(created.id, { doc: { ...created.doc, name: created.id } });
      return (await makeAgentKey(tx, env.root, agent, {
        label: "k1",
        permissions: ["atom.get", "atom.list", "address.open"],
        atoms: null,
        days: 7,
      }, clock())).token;
    });

    // 1. Gateway address run with sensitive params, query keys, __proto__, PEM string, Bearer string, and large result.
    const addrRes = await http(env.atom, "POST", A, {
      token: adminToken,
      body: { parent_id: env.host, doc: { name: "pay205", type: "gateway.address", serves: { flow: { of: PKG, version: "1.0.0", flow: "steps" } } } },
    });
    expect(addrRes.status).toBe(201);
    const bigText = "A".repeat(1200);
    const rawBody = JSON.stringify({
      amount: "12.5 EUR",
      apiKey: "sk_live_secret_123",
      webhook_secret: "whsec_999",
      pem: "-----BEGIN PRIVATE KEY-----\nMIIE...\n-----END PRIVATE KEY-----",
      authHeader: "Bearer eyJhbGciOiJIUzI1NiJ9.secret",
      note: bigText,
      legs: [
        { wait: { for: ["finish"], key: true } },
        {
          returns: {
            receipt: "ok-12.5",
            clientSecret: "cs_test_secret",
            nested: { a: { b: { c: { d: { e: { f: { g: "too-deep" } } } } } } },
          },
        },
      ],
    });
    // Inject literal `"__proto__"` key into raw JSON payload to verify prototype-pollution safety.
    const rawWithProto = `${rawBody.slice(0, -1)},"__proto__":{"polluted":true}}`;
    const startAddr = await http(env.atom, "POST", "/pay205/orders/42?mode=live&key=q_secret_key&token=q_tok&auth=q_auth", {
      host: "site.example.test",
      token: adminToken,
      rawBody: rawWithProto,
      contentType: "application/json",
    });
    expect(startAddr.status).toBe(202);
    const addrRunId: string = startAddr.body.run.id;

    // Send wait-ending message -> while `owed`, `input.message` appears with `{ name, at, data }` (redacted, NO `by`, NO `asked`).
    const msgRes = await http(env.atom, "POST", `/api/v1/runs/${addrRunId}/message`, {
      token: adminToken,
      body: { key: startAddr.body.tell.key, name: "finish", data: { approved: true, password: "p@ss" } },
    });
    expect(msgRes.status).toBe(202);

    const owedDetail = await http(env.atom, "GET", `/api/v1/activity/runs/${addrRunId}`, { session: adminSession });
    expect(owedDetail.status).toBe(200);
    expect(owedDetail.body.run.result).toBeUndefined();
    expect(owedDetail.body.run.input.message).toMatchObject({
      name: "finish",
      data: { value: { approved: true, password: "[redacted]" }, redacted: true },
    });
    expect(owedDetail.body.run.input.message.by).toBeUndefined();
    expect(owedDetail.body.run.input.message.asked).toBeUndefined();

    // Complete leg 2 so run finishes (`returned`).
    await env.atom.runs.look();

    // 1a. RN15 GET /api/v1/runs/<id> remains strictly unchanged (no params/request/trigger/kept/message/ask/input/result).
    const rn15 = await http(env.atom, "GET", `/api/v1/runs/${addrRunId}`, { token: adminToken });
    expect(rn15.status).toBe(200);
    expect(rn15.body.state).toBe("returned");
    expect(rn15.body.value.clientSecret).toBe("cs_test_secret"); // raw RN15 value untouched!
    for (const k of ["params", "request", "trigger", "kept", "message", "ask", "input", "result"]) {
      expect(rn15.body[k]).toBeUndefined();
    }

    // 1b. List endpoint GET /api/v1/activity/runs NEVER includes input or result.
    const listAdmin = await http(env.atom, "GET", "/api/v1/activity/runs", { session: adminSession });
    const listEntry = listAdmin.body.runs.find((r: any) => r.run.id === addrRunId);
    expect(listEntry).toBeDefined();
    expect(listEntry.input).toBeUndefined();
    expect(listEntry.result).toBeUndefined();

    // 1c. Caller matrix on GET /api/v1/activity/runs/<id>:
    expect((await http(env.atom, "GET", `/api/v1/activity/runs/${addrRunId}`, { session: gwViewerSession })).status).toBe(404);
    expect((await http(env.atom, "GET", `/api/v1/activity/runs/${addrRunId}`, { token: agentTok })).status).toBe(404);

    // Active admin unbound token WITHOUT flow.run -> 200 metadata only, NO input, NO result!
    const noFlowDetail = await http(env.atom, "GET", `/api/v1/activity/runs/${addrRunId}`, { token: adminNoFlowTok });
    expect(noFlowDetail.status).toBe(200);
    expect(noFlowDetail.body.run.input).toBeUndefined();
    expect(noFlowDetail.body.run.result).toBeUndefined();

    // Active admin session & unbound flow.run admin token -> 200 WITH bounded, redacted input + result!
    for (const opts of [{ session: adminSession }, { token: adminToken }]) {
      const det = await http(env.atom, "GET", `/api/v1/activity/runs/${addrRunId}`, opts);
      expect(det.status).toBe(200);
      const r = det.body.run;
      expect(r.input.request.method).toBe("POST");
      expect(r.input.request.path).toBe("/orders/42");
      expect(r.input.request.query.value).toEqual({ mode: "live", key: "[redacted]", token: "[redacted]", auth: "[redacted]" });
      expect(r.input.request.query.redacted).toBe(true);
      expect(r.input.params.value.amount).toBe("12.5 EUR");
      expect(r.input.params.value.apiKey).toBe("[redacted]");
      expect(r.input.params.value.webhook_secret).toBe("[redacted]");
      expect(r.input.params.value.pem).toBe("[redacted]");
      expect(r.input.params.value.authHeader).toBe("[redacted]");
      expect(r.input.params.value.note.length).toBeLessThanOrEqual(513);
      expect(r.input.params.redacted).toBe(true);
      expect(r.input.params.truncated).toBe(true);
      expect(r.result.value.receipt).toBe("ok-12.5");
      expect(r.result.value.clientSecret).toBe("[redacted]");
      expect(r.result.redacted).toBe(true);
      expect(r.result.truncated).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(r.input))).toBeLessThanOrEqual(PAYLOAD_MAX_BYTES);
      expect(Buffer.byteLength(JSON.stringify(r.result))).toBeLessThanOrEqual(PAYLOAD_MAX_BYTES);
      // Zero forbidden fields anywhere on run detail!
      for (const bad of ["kept", "key", "waited", "ask", "asked", "asked_at", "by", "allowed_agent", "digest", "file", "scope"]) {
        expect(r[bad]).toBeUndefined();
      }
      // Prototype was NEVER polluted!
      expect(({} as any).polluted).toBeUndefined();
    }

    // 2. Change-triggered run: non-admin trigger viewer (even WITH entry read!) gets NO input/result;
    //    admin gets W3/P18/C8-filtered `trigger.changes` (never `change.number`/`by`/`path`) and `atom: null` on unreadable/system atoms.
    const watchedRes = await http(env.atom, "POST", A, {
      session: adminSession,
      body: { parent_id: null, doc: { name: "watched-205", type: "atom.folder" } },
    });
    const watchedId = watchedRes.body.id as Id;
    await grantRole(env.kernel, watchedId, env.root, "role/owner");
    const tChgRes = await http(env.atom, "POST", A, {
      token: adminToken,
      body: {
        parent_id: env.triggers,
        doc: {
          name: "chg-205",
          type: "trigger",
          on: { under: watchedId, kinds: ["created"] },
          runs: { of: PKG, version: "1.0.0", flow: "steps", params: { legs: [{ wait: { for: ["go"] } }], secretNote: "hidden" } },
        },
      },
    });
    expect(tChgRes.status).toBe(201);
    const tChgId = tChgRes.body.id as Id;
    // Create one normal child and one `system: true` child (so adminNoSysTok lacks P18 `system.get` on the system child!).
    const normChild = (await http(env.atom, "POST", A, { token: adminToken, body: { parent_id: watchedId, doc: { name: "normal-doc", type: "atom.folder" } } })).body.id as Id;
    expect(normChild).toBeDefined();
    await env.kernel.create({ parent_id: watchedId, doc: { name: "sys-child", type: "atom.folder", system: true } }, env.root);
    await env.atom.follows.look();
    const tChgRunId = await env.kernel.reading(async tx => (await tx.child((await tx.byUrn("firings"))!.id, tChgId))!.doc.run as string);

    // Non-admin trigger viewer WITH entry access STILL gets NO input & NO result!
    const tvDet = await http(env.atom, "GET", `/api/v1/activity/runs/${tChgRunId}`, { session: trigViewerSession });
    expect(tvDet.status).toBe(200);
    expect(tvDet.body.run.entry).toBe(PKG);
    expect(tvDet.body.run.input).toBeUndefined();
    expect(tvDet.body.run.result).toBeUndefined();

    // Agent key on trigger run ALSO gets NO input & NO result!
    const agTrigDet = await http(env.atom, "GET", `/api/v1/activity/runs/${tChgRunId}`, { token: agentTok });
    expect(agTrigDet.status).toBe(200);
    expect(agTrigDet.body.run.input).toBeUndefined();
    expect(agTrigDet.body.run.result).toBeUndefined();

    // Admin token WITHOUT system.get sees `normal-doc` but `sys-child` is redacted to `atom: null` (P18), and zero `number`/`by`/`path`!
    const noSysDet = await http(env.atom, "GET", `/api/v1/activity/runs/${tChgRunId}`, { token: adminNoSysTok });
    expect(noSysDet.status).toBe(200);
    const chgTrig = noSysDet.body.run.input.trigger;
    expect(chgTrig.kind).toBe("change");
    expect(chgTrig.count).toBe(2);
    expect(chgTrig.changes).toHaveLength(2);
    expect(chgTrig.changes.some((c: any) => c.atom?.name === "normal-doc")).toBe(true);
    expect(chgTrig.changes.some((c: any) => c.atom === null)).toBe(true);
    for (const c of chgTrig.changes) {
      expect(c.number).toBeUndefined();
      expect(c.by).toBeUndefined();
      expect(c.path).toBeUndefined();
      expect(c.for).toBeUndefined();
    }

    // Admin with `!getsEntry` (replace entry's grant list to allow only env.root, excluding admin2) gets NO input & NO result!
    const admin2 = await createUser(env.kernel, "admin205-noentry", { admin: true });
    const admin2Session = await makeSessionFor(env.atom, admin2);
    await env.kernel.transaction(async tx => {
      const rbac = (await tx.byUrn("rbac"))!;
      const existing = await tx.child(rbac.id, env.entry);
      if (existing !== null) await tx.remove(existing.id);
      const list = await tx.create({ parent_id: rbac.id, doc: { name: env.entry, type: "atom.rbac" } });
      const ownerRole = (await tx.byUrn("role/owner"))!;
      await tx.create({ parent_id: list.id, doc: { name: env.root, type: "atom.rbac.user", role_id: ownerRole.id } });
    });
    const noEntryDet = await http(env.atom, "GET", `/api/v1/activity/runs/${tChgRunId}`, { session: admin2Session });
    expect(noEntryDet.status).toBe(200);
    expect(noEntryDet.body.run.entry).toBeUndefined();
    expect(noEntryDet.body.run.input).toBeUndefined();
    expect(noEntryDet.body.run.result).toBeUndefined();

    // 2b. Unreadable `on.under` (system: true folder under watchedId for adminNoSysTok) omits `changes` completely while keeping `count` & `missed`,
    //     removed atom falls back to readable parent, and > 20 changes clips to 20 with `truncated: true`.
    const sysWatched = (await env.kernel.create({ parent_id: watchedId, doc: { name: "sys-watched-205", type: "atom.folder", system: true } }, env.root)).id;
    const tSysChgRes = await http(env.atom, "POST", A, {
      token: adminToken,
      body: {
        parent_id: env.triggers,
        doc: {
          name: "sys-chg-205",
          type: "trigger",
          on: { under: sysWatched, kinds: ["created"] },
          runs: { of: PKG, version: "1.0.0", flow: "steps", params: { legs: [{ wait: { for: ["go"] } }] } },
        },
      },
    });
    expect(tSysChgRes.status).toBe(201);
    const tSysChg = tSysChgRes.body.id as Id;
    await env.kernel.create({ parent_id: sysWatched, doc: { name: "hidden-child", type: "atom.folder" } }, env.root);
    await env.atom.follows.look();
    const tSysRunId = await env.kernel.reading(async tx => (await tx.child((await tx.byUrn("firings"))!.id, tSysChg))!.doc.run as string);
    const unreadableUnderDet = await http(env.atom, "GET", `/api/v1/activity/runs/${tSysRunId}`, { token: adminNoSysTok });
    expect(unreadableUnderDet.status).toBe(200);
    expect(unreadableUnderDet.body.run.input.trigger).toMatchObject({ kind: "change", count: 1, missed: false });
    expect(unreadableUnderDet.body.run.input.trigger.changes).toBeUndefined();

    // Removed atom falls back to readable parent & > 20 changes clips to 20 with `truncated: true`.
    await env.kernel.remove(normChild);
    const removedCheckDet = await http(env.atom, "GET", `/api/v1/activity/runs/${tChgRunId}`, { session: adminSession });
    expect(removedCheckDet.body.run.input.trigger.changes.some((c: any) => c.atom?.name === "normal-doc")).toBe(true);

    const manyWatched = (await http(env.atom, "POST", A, { session: adminSession, body: { parent_id: null, doc: { name: "many-205", type: "atom.folder" } } })).body.id as Id;
    await grantRole(env.kernel, manyWatched, env.root, "role/owner");
    const tMany = (
      await http(env.atom, "POST", A, {
        token: adminToken,
        body: {
          parent_id: env.triggers,
          doc: {
            name: "many-chg-205",
            type: "trigger",
            on: { under: manyWatched, kinds: ["created"] },
            runs: { of: PKG, version: "1.0.0", flow: "steps", params: { legs: [{ wait: { for: ["go"] } }] } },
          },
        },
      })
    ).body.id as Id;
    for (let i = 0; i < 25; i++) {
      await env.kernel.create({ parent_id: manyWatched, doc: { name: `m-${i}`, type: "atom.folder" } }, env.root);
    }
    await env.atom.follows.look();
    const tManyRunId = await env.kernel.reading(async tx => (await tx.child((await tx.byUrn("firings"))!.id, tMany))!.doc.run as string);
    const manyDet = await http(env.atom, "GET", `/api/v1/activity/runs/${tManyRunId}`, { session: adminSession });
    expect(manyDet.body.run.input.trigger.count).toBe(25);
    expect(manyDet.body.run.input.trigger.changes).toHaveLength(20);
    expect(manyDet.body.run.input.trigger.truncated).toBe(true);

    // 3. Direct sanitizer unit bounds check: huge 100 KiB payload clips cleanly to STRICTLY <= 8 KiB with truncated: true,
    //    and a 65 KiB all-uppercase key runs in strictly linear time (no ReDoS backtracking) while acronym keys still redact.
    const hugeObj: Record<string, string> = {};
    for (let i = 0; i < 100; i++) hugeObj[`k${i}`] = "X".repeat(1000);
    const clipped = sanitizePayloadValue(hugeObj);
    expect(clipped.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(clipped))).toBeLessThanOrEqual(PAYLOAD_MAX_BYTES);

    const t0 = performance.now();
    const longUpper = sanitizePayloadValue({ ["A".repeat(65_000)]: "ok", APIKey: "sk_1", HTTPAuthToken: "tok_2" });
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(200);
    expect(longUpper.truncated).toBe(true);
    expect(longUpper.redacted).toBe(true);
    expect((longUpper.value as Record<string, unknown>).APIKey).toBe("[redacted]");
    expect((longUpper.value as Record<string, unknown>).HTTPAuthToken).toBe("[redacted]");
  });
});

describe("Activity AC3: POST /api/v1/runs/<id>/cancel — atomic & cooperative without killing shared process", () => {
  test("check order, W9 body rules, permissions, 409 run.over, atomic ask/wait strip, and cooperative sibling-safe abort", async () => {
    const env = await openEnv();
    const adminSession = await makeSessionFor(env.atom, env.root);
    const adminToken = await makeTokenFor(env.atom, env.root, ["atom.get", "atom.list", "atom.create", "atom.edit", "address.open", "system.get", "system.list", "flow.run"]);
    const noFlowAdminTok = await makeTokenFor(env.atom, env.root, ["atom.get", "atom.list", "system.get"]);
    const bob = await createUser(env.kernel, "bob");
    const bobSession = await makeSessionFor(env.atom, bob);

    // Non-admin / guest / token without flow.run -> 403 permission.denied naming flow.run BEFORE checking id!
    expect((await http(env.atom, "POST", "/api/v1/runs/does-not-exist/cancel")).body).toEqual({ error: "permission.denied", permission: "flow.run" });
    expect((await http(env.atom, "POST", "/api/v1/runs/does-not-exist/cancel", { session: bobSession })).body).toEqual({ error: "permission.denied", permission: "flow.run" });
    expect((await http(env.atom, "POST", "/api/v1/runs/does-not-exist/cancel", { token: noFlowAdminTok })).body).toEqual({ error: "permission.denied", permission: "flow.run" });

    // Session missing X-Atom-Guard -> 403 request.forged.
    expect((await http(env.atom, "POST", "/api/v1/runs/does-not-exist/cancel", { session: adminSession, guard: null })).body.error).toBe("request.forged");

    // W9 body validation: > 1 KiB -> 413; non-empty without JSON content-type -> 400; non-empty non-{} -> 400; 0-byte without content-type -> 404 (accepted body!).
    expect((await http(env.atom, "POST", "/api/v1/runs/does-not-exist/cancel", { session: adminSession, rawBody: "a".repeat(1025), contentType: "application/json" })).status).toBe(413);
    expect((await http(env.atom, "POST", "/api/v1/runs/does-not-exist/cancel", { session: adminSession, rawBody: "{}", contentType: "text/plain" })).status).toBe(400);
    expect((await http(env.atom, "POST", "/api/v1/runs/does-not-exist/cancel", { session: adminSession, body: { extra: 1 } })).status).toBe(400);
    expect((await http(env.atom, "POST", "/api/v1/runs/does-not-exist/cancel", { session: adminSession })).status).toBe(404);

    // Create gateway addresses for waiting ask run and slow/sibling runs sharing the same flow file process.
    const addrSteps = (await http(env.atom, "POST", A, {
      token: adminToken,
      body: { parent_id: env.host, doc: { name: "ask-cancel", type: "gateway.address", serves: { flow: { of: PKG, version: "1.0.0", flow: "steps" } } } },
    })).body.id as Id;
    const addrSlow = (await http(env.atom, "POST", A, {
      token: adminToken,
      body: { parent_id: env.host, doc: { name: "slow", type: "gateway.address", serves: { flow: { of: PKG, version: "1.0.0", flow: "slow" } } } },
    })).body.id as Id;
    const addrSibling = (await http(env.atom, "POST", A, {
      token: adminToken,
      body: { parent_id: env.host, doc: { name: "sibling", type: "gateway.address", serves: { flow: { of: PKG, version: "1.0.0", flow: "sibling" } } } },
    })).body.id as Id;

    // 1. Cancel a waiting ask run: strips ask/for/until/kept/message, retains asked/key/waited -> late answer/message gets 409 run.not_waiting!
    const waitingRes = await http(env.atom, "POST", "/ask-cancel", {
      host: "site.example.test",
      token: adminToken,
      body: {
        legs: [
          {
            wait: {
              for: ["approve"],
              key: true,
              keep: { secret: 1 },
              ask: { of: [`user:${bob}`], say: "Approve?", answers: [{ name: "approve", label: "Approve" }] },
            },
          },
        ],
      },
    });
    expect(waitingRes.status).toBe(202);
    const waitRunId: string = waitingRes.body.run.id;
    const waitKey: string = waitingRes.body.tell.key;

    // Bound admin token scoped to another atom (addrSlow) -> 404 on addrSteps's run!
    const boundWrong = await makeTokenFor(env.atom, env.root, ["flow.run"], [addrSlow]);
    expect((await http(env.atom, "POST", `/api/v1/runs/${waitRunId}/cancel`, { token: boundWrong })).status).toBe(404);

    // Cancel with `{}` body succeeds!
    const cancel1 = await http(env.atom, "POST", `/api/v1/runs/${waitRunId}/cancel`, { session: adminSession, body: {} });
    expect(cancel1.status).toBe(200);
    expect(cancel1.body.run).toEqual({ id: waitRunId });
    expect(cancel1.body.state).toBe("cancelled");
    expect(typeof cancel1.body.over).toBe("string");

    // Second cancel -> 409 run.over (and NOT logged!).
    const logsBefore = logLines.length;
    const cancelAgain = await http(env.atom, "POST", `/api/v1/runs/${waitRunId}/cancel`, { session: adminSession });
    expect(cancelAgain.status).toBe(409);
    expect(cancelAgain.body).toEqual({ error: "run.over" });
    expect(logLines.length).toBe(logsBefore);

    // Late POST /answer and POST /message -> 409 run.not_waiting!
    const lateAns = await http(env.atom, "POST", `/api/v1/runs/${waitRunId}/answer`, { session: bobSession, body: { name: "approve" } });
    expect(lateAns.status).toBe(409);
    expect(lateAns.body.error).toBe("run.not_waiting");
    const lateMsg = await http(env.atom, "POST", `/api/v1/runs/${waitRunId}/message`, { token: adminToken, body: { key: waitKey, name: "approve" } });
    expect(lateMsg.status).toBe(409);
    expect(lateMsg.body.error).toBe("run.not_waiting");

    // RN15 GET /api/v1/runs/<id> answers state: "cancelled" without exposing who cancelled it.
    const rn15 = await http(env.atom, "GET", `/api/v1/runs/${waitRunId}`, { token: adminToken });
    expect(rn15.status).toBe(200);
    expect(rn15.body.state).toBe("cancelled");
    expect(rn15.body.by).toBeUndefined();

    // 2. Cooperative abort of an in-flight leg does NOT kill a sibling run in the same shared process!
    const startedFile = join(env.dir, "slow-started.txt");
    const abortedFile = join(env.dir, "slow-aborted.txt");
    const slowStart = await http(env.atom, "POST", "/slow", {
      host: "site.example.test",
      token: adminToken,
      body: { startedFile, abortedFile, ms: 5000 },
    });
    expect(slowStart.status).toBe(202);
    const slowRunId: string = slowStart.body.run.id;
    // Send message to wake leg 2, then start look() in background!
    await http(env.atom, "POST", `/api/v1/runs/${slowRunId}/message`, {
      token: adminToken,
      body: { key: slowStart.body.tell.key, name: "go" },
    });
    const lookPromise = env.atom.runs.look();
    await waitUntil(() => {
      try {
        return readFileSync(startedFile, "utf8").includes("started");
      } catch {
        return false;
      }
    });

    // Start a concurrent sibling run in the EXACT SAME flow process!
    const siblingPromise = http(env.atom, "POST", "/sibling", {
      host: "site.example.test",
      token: adminToken,
      body: { ms: 300, tag: "survives-cancel" },
    });

    // Cancel the in-flight slow run cooperatively while sibling is running!
    const cancelInFlight = await http(env.atom, "POST", `/api/v1/runs/${slowRunId}/cancel`, { session: adminSession });
    expect(cancelInFlight.status).toBe(200);
    expect(cancelInFlight.body.state).toBe("cancelled");

    // Verify slow run's signal aborted AND sibling run completed cleanly in the shared process!
    await waitUntil(() => {
      try {
        return readFileSync(abortedFile, "utf8").includes("aborted");
      } catch {
        return false;
      }
    });
    const siblingRes = await siblingPromise;
    expect(siblingRes.status).toBe(200);
    expect(siblingRes.body).toEqual({ sibling: "alive", tag: "survives-cancel" });
    await lookPromise;

    // Verify slow run remained `cancelled` (late finish() discarded on atom.changed).
    const slowAfter = await http(env.atom, "GET", `/api/v1/activity/runs/${slowRunId}`, { session: adminSession });
    expect(slowAfter.body.run.state).toBe("cancelled");
  });

  test("cross-Atom cancel aborts in-flight leg on Atom A via sync() reconciliation", async () => {
    const sharedDir = tempDir("atom-activity-multi-");
    const envA = await openEnv({ dir: sharedDir });
    const settingsB = testSettings({
      AVIOOS_STORE: join(sharedDir, "store.sqlite"),
      AVIOOS_FILES: join(sharedDir, "files"),
      AVIOOS_PORT: "0",
      AVIOOS_GATEWAY_HOSTS: "site.example.test",
      AVIOOS_FLOW_SECONDS: "30",
      AVIOOS_RUN_DAYS: "7",
      AVIOOS_RUNS: "1000",
      AVIOOS_PLAIN_HTTP: "1",
    });
    const atomB = await start(settingsB, log, {
      flows: { now: clock, readyMs: 5000, lookMs: 60_000 },
      fires: { readMs: 60_000, lookMs: 60_000 },
    });
    try {
      const adminToken = await makeTokenFor(envA.atom, envA.root, ["atom.get", "atom.list", "atom.create", "atom.edit", "address.open", "system.get", "system.list", "flow.run"]);
      await http(envA.atom, "POST", A, {
        token: adminToken,
        body: { parent_id: envA.host, doc: { name: "cross", type: "gateway.address", serves: { flow: { of: PKG, version: "1.0.0", flow: "slow" } } } },
      });

      const startedFile = join(sharedDir, "cross-started.txt");
      const abortedFile = join(sharedDir, "cross-aborted.txt");
      const startRes = await http(envA.atom, "POST", "/cross", {
        host: "site.example.test",
        token: adminToken,
        body: { startedFile, abortedFile, ms: 5000 },
      });
      const runId: string = startRes.body.run.id;
      await http(envA.atom, "POST", `/api/v1/runs/${runId}/message`, {
        token: adminToken,
        body: { key: startRes.body.tell.key, name: "go" },
      });

      // Atom A claims and runs leg 2.
      const lookA = envA.atom.runs.look();
      await waitUntil(() => {
        try {
          return readFileSync(startedFile, "utf8").includes("started");
        } catch {
          return false;
        }
      });

      // Atom B lists the run via runs.sync() and cancels it!
      const bSession = await makeSessionFor(atomB, envA.root);
      const bList = await http(atomB, "GET", "/api/v1/activity/runs", { session: bSession });
      expect(bList.body.runs.some((r: any) => r.run.id === runId)).toBe(true);
      const bCancel = await http(atomB, "POST", `/api/v1/runs/${runId}/cancel`, { session: bSession });
      expect(bCancel.status).toBe(200);
      expect(bCancel.body.state).toBe("cancelled");

      // Atom A syncs -> reconciles `mine` -> cooperatively aborts leg 2's signal!
      await envA.atom.runs.sync();
      await waitUntil(() => {
        try {
          return readFileSync(abortedFile, "utf8").includes("aborted");
        } catch {
          return false;
        }
      });
      await lookA;
    } finally {
      await atomB.stop();
    }
  });
});

describe("Activity AC4: GET /api/v1/activity/triggers & /triggers/<id>", () => {
  test("sealed cursor validation before store, pagination, TR10/TR23 parity, place & entry redaction, invalid triggers, and no params", async () => {
    const env = await openEnv();
    const adminSession = await makeSessionFor(env.atom, env.root);
    const adminToken = await makeTokenFor(env.atom, env.root, ["atom.get", "atom.list", "atom.create", "atom.edit", "address.open", "system.get", "system.list", "flow.run"]);
    const viewer = await createUser(env.kernel, "tviewer");
    await grantRole(env.kernel, env.triggers, viewer, "role/viewer");
    const viewerSession = await makeSessionFor(env.atom, viewer);

    // Pre-store cursor validation (zero W3 oracle) & uniform 404 on overlong id (W3).
    expect((await http(env.atom, "GET", "/api/v1/activity/triggers?after=bogus", { session: viewerSession })).body.error).toBe("page.invalid");
    const overlongId = "a".repeat(256);
    expect((await http(env.atom, "GET", `/api/v1/activity/triggers/${overlongId}`, { session: adminSession })).status).toBe(404);
    expect((await http(env.atom, "GET", `/api/v1/activity/triggers/${overlongId}`, { session: viewerSession })).status).toBe(404);

    // Create watched folder (readable by admin, NOT by viewer).
    const folderRes = await http(env.atom, "POST", A, {
      session: adminSession,
      body: { parent_id: null, doc: { name: "secret-watched", type: "atom.folder" } },
    });
    expect(folderRes.status).toBe(201);
    const privateFolder = folderRes.body.id as Id;
    await grantRole(env.kernel, privateFolder, env.root, "role/owner");

    // Create 3 triggers: time trigger, change trigger on privateFolder, and paused time trigger.
    const tTimeRes = await http(env.atom, "POST", A, {
      token: adminToken,
      body: {
        parent_id: env.triggers,
        doc: {
          name: "a-time",
          type: "trigger",
          every: 120,
          runs: { of: PKG, version: "1.0.0", flow: "steps", params: { bigSecret: "X".repeat(200) } },
        },
      },
    });
    expect(tTimeRes.status).toBe(201);
    const tTime = tTimeRes.body.id as Id;
    const tChangeRes = await http(env.atom, "POST", A, {
      token: adminToken,
      body: {
        parent_id: env.triggers,
        doc: {
          name: "b-change",
          type: "trigger",
          on: { under: privateFolder, kinds: ["created"] },
          runs: { of: PKG, version: "1.0.0", flow: "steps", params: { hidden: true } },
        },
      },
    });
    expect(tChangeRes.status).toBe(201);
    const tChange = tChangeRes.body.id as Id;
    const tOffRes = await http(env.atom, "POST", A, {
      token: adminToken,
      body: {
        parent_id: env.triggers,
        doc: {
          name: "c-paused",
          type: "trigger",
          every: 300,
          off: true,
          runs: { of: PKG, version: "1.0.0", flow: "steps" },
        },
      },
    });
    expect(tOffRes.status).toBe(201);
    const tOff = tOffRes.body.id as Id;

    // Fire both time and change triggers.
    await env.atom.fires.read();
    ahead += 180_000;
    await env.atom.fires.look();
    const itemRes = await http(env.atom, "POST", A, { token: adminToken, body: { parent_id: privateFolder, doc: { name: "item-1", type: "atom.folder" } } });
    expect(itemRes.status).toBe(201);
    await env.atom.follows.look();

    // Paginate with limit=1 and verify fixed-length cursors & complete traversal.
    const p1 = await http(env.atom, "GET", "/api/v1/activity/triggers?limit=1", { session: adminSession });
    expect(p1.status).toBe(200);
    expect(p1.body.can_see_processes).toBe(true);
    expect(p1.body.triggers.map((t: any) => t.trigger.name)).toEqual(["a-time"]);
    expect(p1.body.triggers[0].kind).toBe("time");
    expect(p1.body.triggers[0].schedule).toEqual({ every: 120, at: 0 });
    expect(p1.body.triggers[0].runs).toEqual({ entry: PKG, version: "1.0.0", flow: "steps" });
    expect(p1.body.triggers[0].params).toBeUndefined();
    expect(p1.body.triggers[0].runs.params).toBeUndefined();
    expect(typeof p1.body.next).toBe("string");

    const p2 = await http(env.atom, "GET", `/api/v1/activity/triggers?limit=1&after=${encodeURIComponent(p1.body.next)}`, { session: adminSession });
    expect(p2.body.triggers.map((t: any) => t.trigger.name)).toEqual(["b-change"]);
    expect(p2.body.triggers[0].kind).toBe("change");
    expect(p2.body.triggers[0].on.place).toEqual({ id: privateFolder, name: "secret-watched", openable: true });
    expect(p2.body.triggers[0].last.count).toBe(1);
    // Fixed-length cursor regardless of trigger name length!
    expect(p2.body.next.length).toBe(p1.body.next.length);

    const p3 = await http(env.atom, "GET", `/api/v1/activity/triggers?limit=1&after=${encodeURIComponent(p2.body.next)}`, { session: adminSession });
    expect(p3.body.triggers.map((t: any) => t.trigger.name)).toEqual(["c-paused"]);
    expect(p3.body.triggers[0].off).toBe(true);
    expect(p3.body.triggers[0].next).toBeNull();
    expect(p3.body.next).toBeNull();

    // Parity with GET /api/v1/triggers/<id>/firing for non-admin viewer (entry & privateFolder unreadable!).
    const tr23 = await http(env.atom, "GET", `/api/v1/triggers/${tChange}/firing`, { session: viewerSession });
    const ac4 = await http(env.atom, "GET", `/api/v1/activity/triggers/${tChange}`, { session: viewerSession });
    expect(tr23.status).toBe(200);
    expect(ac4.status).toBe(200);
    expect(ac4.body.trigger.last).toEqual(tr23.body.last);
    expect(ac4.body.trigger.last.count).toBeUndefined();
    expect(ac4.body.trigger.on.place).toBeUndefined();
    expect(ac4.body.trigger.runs).toBeUndefined();

    // H18: cross-endpoint `childrenAs` mark, wrong-user cursor, and non-canonical cursor must all fail 400 page.invalid!
    const childrenRes = await http(env.atom, "GET", `/api/v1/atoms/${env.triggers}/children?limit=1`, { session: adminSession });
    expect(typeof childrenRes.body.next).toBe("string");
    expect((await http(env.atom, "GET", `/api/v1/activity/triggers?after=${encodeURIComponent(childrenRes.body.next)}`, { session: adminSession })).body.error).toBe("page.invalid");
    expect((await http(env.atom, "GET", `/api/v1/activity/triggers?after=${encodeURIComponent(p1.body.next)}`, { session: viewerSession })).body.error).toBe("page.invalid");
    expect((await http(env.atom, "GET", `/api/v1/activity/triggers?after=${encodeURIComponent(p1.body.next + "!!!")}`, { session: adminSession })).body.error).toBe("page.invalid");

    // Old v1 sealed trigger cursor (byte order) is refused as 400 page.invalid under v2 (H14 order).
    const { seal } = await import("./secrets");
    const v1Plain = Buffer.alloc(256);
    v1Plain[0] = Buffer.byteLength("a-time", "utf8");
    v1Plain.write("a-time", 1, "utf8");
    const adminUser = (await env.kernel.byUrn("user/root"))!.id;
    const v1Cursor = seal(env.atom.key, `atom:activity:triggers:v1\0${adminUser}`, v1Plain);
    expect((await http(env.atom, "GET", `/api/v1/activity/triggers?after=${encodeURIComponent(v1Cursor)}`, { session: adminSession })).body.error).toBe("page.invalid");

    // H14: mixed-name triggers list naturally (`drafts` < `file 2` < `file 10` < `Work`).
    for (const name of ["Work", "drafts", "file 10", "file 2"]) {
      const r = await http(env.atom, "POST", A, {
        token: adminToken,
        body: { parent_id: env.triggers, doc: { name, type: "trigger", every: 300, off: true, runs: { of: PKG, version: "1.0.0", flow: "steps" } } },
      });
      expect(r.status).toBe(201);
    }
    const mixedTrigs = await http(env.atom, "GET", "/api/v1/activity/triggers?limit=20", { session: adminSession });
    expect(mixedTrigs.body.triggers.map((t: any) => t.trigger.name)).toEqual(["a-time", "b-change", "c-paused", "drafts", "file 2", "file 10", "Work"]);

    // TR10/TR23 parity: `last.came === "running"` past `longest` answers `"lost"`, and editing a change trigger hides stale `taking.of !== revision`!
    await env.kernel.transaction(async tx => {
      const firings = (await tx.byUrn("firings"))!;
      const rec = (await tx.child(firings.id, tTime))!;
      await tx.update(rec.id, {
        doc: { ...rec.doc, came: "running", began: new Date(clock() - 10 * 60_000).toISOString(), took: null },
        expecting: rec.revision,
      });
    });
    const lostTr10 = await http(env.atom, "GET", `/api/v1/triggers/${tTime}/firing`, { session: adminSession });
    const lostAc4 = await http(env.atom, "GET", `/api/v1/activity/triggers/${tTime}`, { session: adminSession });
    expect(lostTr10.body.last.came).toBe("lost");
    expect(lostAc4.body.trigger.last).toEqual(lostTr10.body.last);

    // Edit `tChange` so `trigger.revision` advances -> `last` becomes `null` (TR18/TR23 parity).
    const editChange = await http(env.atom, "PATCH", `${A}/${tChange}`, {
      token: adminToken,
      body: { doc: { name: "b-change", type: "trigger", on: { under: privateFolder, kinds: ["created", "updated"] }, runs: { of: PKG, version: "1.0.0", flow: "steps" } } },
    });
    expect(editChange.status).toBe(200);
    const staleTr23 = await http(env.atom, "GET", `/api/v1/triggers/${tChange}/firing`, { session: adminSession });
    const staleAc4 = await http(env.atom, "GET", `/api/v1/activity/triggers/${tChange}`, { session: adminSession });
    expect(staleTr23.body.last).toBeNull();
    expect(staleAc4.body.trigger.last).toBeNull();

    // Non-trigger or wrong-parent id -> 404.
    expect((await http(env.atom, "GET", `/api/v1/activity/triggers/${privateFolder}`, { session: adminSession })).status).toBe(404);
    expect(tTime).toBeDefined();
    expect(tOff).toBeDefined();
  });

  test("AC4 (#206): bounded recent firings (max 10), TR18 revision reset, live run_state with foreign-run isolation, and TR4 can_edit/can_delete gates", async () => {
    const env = await openEnv();
    const adminSession = await makeSessionFor(env.atom, env.root);
    const adminToken = await makeTokenFor(env.atom, env.root, ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete", "address.open", "system.get", "system.list", "flow.run"]);
    const adminNoFlowTok = await makeTokenFor(env.atom, env.root, ["atom.get", "atom.list", "atom.edit", "atom.delete"]);

    // Create non-admin viewer (read+list) AND non-admin editor (read+list+edit+delete on triggers).
    const viewer = await createUser(env.kernel, "tviewer206");
    await grantRole(env.kernel, env.triggers, viewer, "role/viewer");
    const viewerSession = await makeSessionFor(env.atom, viewer);

    const nonAdminEditor = await createUser(env.kernel, "teditor206");
    await grantRole(env.kernel, env.triggers, nonAdminEditor, "role/owner");
    const nonAdminEditorSession = await makeSessionFor(env.atom, nonAdminEditor);

    // 1. Bounded recent firings (12 firings -> capped at 10 newest first; omitted from list).
    const tHistRes = await http(env.atom, "POST", A, {
      token: adminToken,
      body: {
        parent_id: env.triggers,
        doc: { name: "hist-time", type: "trigger", every: 60, runs: { of: PKG, version: "*", flow: "sibling", params: { ms: 1 } } },
      },
    });
    expect(tHistRes.status).toBe(201);
    const tHist = tHistRes.body.id as Id;
    await env.atom.fires.read();
    for (let i = 0; i < 12; i++) {
      ahead += 60_000;
      await env.atom.fires.look();
    }
    const listHist = await http(env.atom, "GET", "/api/v1/activity/triggers", { session: adminSession });
    const listItem = listHist.body.triggers.find((t: any) => t.trigger.id === tHist);
    expect(listItem).toBeDefined();
    expect(listItem.recent).toBeUndefined();
    expect(listItem.can_edit).toBeUndefined();
    expect(listItem.can_delete).toBeUndefined();

    const detHist = await http(env.atom, "GET", `/api/v1/activity/triggers/${tHist}`, { session: adminSession });
    expect(detHist.status).toBe(200);
    expect(detHist.body.trigger.recent).toHaveLength(10);
    expect(detHist.body.trigger.last).toEqual(detHist.body.trigger.recent[0]);
    for (let i = 1; i < detHist.body.trigger.recent.length; i++) {
      expect(Date.parse(detHist.body.trigger.recent[i - 1].began)).toBeGreaterThanOrEqual(Date.parse(detHist.body.trigger.recent[i].began));
    }

    // 2. Change trigger history + TR18 revision reset clears both last and recent.
    const watchedRes = await http(env.atom, "POST", A, {
      session: adminSession,
      body: { parent_id: null, doc: { name: "watched-206", type: "atom.folder" } },
    });
    const watchedId = watchedRes.body.id as Id;
    await grantRole(env.kernel, watchedId, env.root, "role/owner");
    const tChgRes = await http(env.atom, "POST", A, {
      token: adminToken,
      body: {
        parent_id: env.triggers,
        doc: { name: "hist-change", type: "trigger", on: { under: watchedId, kinds: ["created"] }, runs: { of: PKG, version: "1.0.0", flow: "sibling", params: { ms: 1 } } },
      },
    });
    expect(tChgRes.status).toBe(201);
    const tChg = tChgRes.body.id as Id;
    for (let i = 0; i < 3; i++) {
      ahead += 2_000;
      await http(env.atom, "POST", A, { token: adminToken, body: { parent_id: watchedId, doc: { name: `c-${i}`, type: "atom.folder" } } });
      await env.atom.follows.look();
    }
    const chgBefore = await http(env.atom, "GET", `/api/v1/activity/triggers/${tChg}`, { session: adminSession });
    expect(chgBefore.body.trigger.recent.length).toBe(3);
    // Advance change trigger revision -> TR18 hides stale last AND recent.
    const chgEdit = await http(env.atom, "PATCH", `${A}/${tChg}`, {
      token: adminToken,
      body: { doc: { name: "hist-change", type: "trigger", on: { under: watchedId, kinds: ["created", "updated"] }, runs: { of: PKG, version: "1.0.0", flow: "sibling" } } },
    });
    expect(chgEdit.status).toBe(200);
    const chgAfter = await http(env.atom, "GET", `/api/v1/activity/triggers/${tChg}`, { session: adminSession });
    expect(chgAfter.body.trigger.last).toBeNull();
    expect(chgAfter.body.trigger.recent).toEqual([]);

    // 3. Live run_state on waiting firing (list + detail) & foreign-run isolation.
    const tWaitRes = await http(env.atom, "POST", A, {
      token: adminToken,
      body: {
        parent_id: env.triggers,
        doc: { name: "wait-trig", type: "trigger", every: 60, runs: { of: PKG, version: "1.0.0", flow: "steps", params: { legs: [{ wait: { for: ["go"] } }] } } },
      },
    });
    expect(tWaitRes.status).toBe(201);
    const tWait = tWaitRes.body.id as Id;
    await env.atom.fires.read();
    ahead += 60_000;
    await env.atom.fires.look();
    const waitDet1 = await http(env.atom, "GET", `/api/v1/activity/triggers/${tWait}`, { session: adminSession });
    expect(waitDet1.body.trigger.last.came).toBe("waiting");
    expect(waitDet1.body.trigger.last.run_state).toBe("waiting");
    const trigRunId: string = waitDet1.body.trigger.last.run;

    // Cancel the waiting run -> trigger list & detail immediately reflect live run_state: "cancelled"!
    expect((await http(env.atom, "POST", `/api/v1/runs/${trigRunId}/cancel`, { session: adminSession })).status).toBe(200);
    const waitList2 = await http(env.atom, "GET", "/api/v1/activity/triggers", { session: adminSession });
    const waitListItem = waitList2.body.triggers.find((t: any) => t.trigger.id === tWait);
    expect(waitListItem.last.came).toBe("waiting");
    expect(waitListItem.last.run_state).toBe("cancelled");
    const waitDet2 = await http(env.atom, "GET", `/api/v1/activity/triggers/${tWait}`, { session: adminSession });
    expect(waitDet2.body.trigger.last.run_state).toBe("cancelled");
    expect(waitDet2.body.trigger.recent[0].run_state).toBe("cancelled");

    // Foreign-run isolation: point a firing record's `run` to an address-begun run -> run_state MUST be omitted!
    await http(env.atom, "POST", A, {
      token: adminToken,
      body: { parent_id: env.host, doc: { name: "foreign-addr", type: "gateway.address", serves: { flow: { of: PKG, version: "1.0.0", flow: "steps" } } } },
    });
    const addrRunRes = await http(env.atom, "POST", "/foreign-addr", { host: "site.example.test", token: adminToken, body: { legs: [{ wait: { for: ["go"] } }] } });
    const foreignRunId: string = addrRunRes.body.run.id;
    await env.kernel.transaction(async tx => {
      const firings = (await tx.byUrn("firings"))!;
      const rec = (await tx.child(firings.id, tWait))!;
      await tx.update(rec.id, { doc: { ...rec.doc, came: "waiting", run: foreignRunId }, expecting: rec.revision });
    });
    const foreignDet = await http(env.atom, "GET", `/api/v1/activity/triggers/${tWait}`, { session: adminSession });
    expect(foreignDet.body.trigger.last.came).toBe("waiting");
    expect(foreignDet.body.trigger.last.run_state).toBeUndefined();

    // 4. TR4 can_edit & can_delete gates.
    expect(detHist.body.trigger.can_edit).toBe(true);
    expect(detHist.body.trigger.can_delete).toBe(true);
    const viewerDet = await http(env.atom, "GET", `/api/v1/activity/triggers/${tHist}`, { session: viewerSession });
    expect(viewerDet.body.trigger.can_edit).toBe(false);
    expect(viewerDet.body.trigger.can_delete).toBe(false);
    // Non-admin with atom.edit + atom.delete on triggers: can_edit MUST be false (TR4 admin-only), can_delete true.
    const editorDet = await http(env.atom, "GET", `/api/v1/activity/triggers/${tHist}`, { session: nonAdminEditorSession });
    expect(editorDet.body.trigger.can_edit).toBe(false);
    expect(editorDet.body.trigger.can_delete).toBe(true);
    // Admin token without flow.run: can_edit MUST be false, can_delete true.
    const noFlowDet = await http(env.atom, "GET", `/api/v1/activity/triggers/${tHist}`, { token: adminNoFlowTok });
    expect(noFlowDet.body.trigger.can_edit).toBe(false);
    expect(noFlowDet.body.trigger.can_delete).toBe(true);
    // Unscoped agent key owned by admin with atom.delete: AG3/MC8 forbids agents from editing or deleting triggers!
    const agentTok = await env.kernel.transaction(async tx => {
      const agentsFolder = await ownerFolderOf(tx, env.root, true);
      const created = await tx.create({
        parent_id: agentsFolder.id,
        doc: {
          name: "tmp-agent-206",
          label: "trig-agent-206",
          type: AGENT,
          permissions: ["atom.get", "atom.list", "atom.edit", "atom.delete"],
          atoms: null,
          made: new Date(clock()).toISOString(),
          until: new Date(clock() + 30 * 86_400_000).toISOString(),
        },
      });
      const agent = await tx.update(created.id, { doc: { ...created.doc, name: created.id } });
      return (await makeAgentKey(tx, env.root, agent, {
        label: "k1",
        permissions: ["atom.get", "atom.list", "atom.edit", "atom.delete"],
        atoms: null,
        days: 7,
      }, clock())).token;
    });
    const agentDet = await http(env.atom, "GET", `/api/v1/activity/triggers/${tHist}`, { token: agentTok });
    expect(agentDet.status).toBe(200);
    expect(agentDet.body.trigger.can_edit).toBe(false);
    expect(agentDet.body.trigger.can_delete).toBe(false);

    // Invalid trigger: can_edit MUST be false, can_delete true for admin.
    const invId = (await env.kernel.create({ parent_id: env.triggers, doc: { name: "invalid-206", type: "trigger", every: 1 } }, env.root)).id;
    const invDet = await http(env.atom, "GET", `/api/v1/activity/triggers/${invId}`, { session: adminSession });
    expect(invDet.body.trigger.kind).toBe("invalid");
    expect(invDet.body.trigger.can_edit).toBe(false);
    expect(invDet.body.trigger.can_delete).toBe(true);
  });
});

describe("Activity AC5: GET /api/v1/activity/processes", () => {
  test("admin-only system.get gate, read-only (does not reset idle timer), idle_ends, held cooldown pruning, and deleted entry omission", async () => {
    const env = await openEnv({ readyMs: 500 });
    const adminSession = await makeSessionFor(env.atom, env.root);
    const adminSysTok = await makeTokenFor(env.atom, env.root, ["system.get"]);
    const adminFlowOnlyTok = await makeTokenFor(env.atom, env.root, ["flow.run"]);
    const adminBoundSysTok = await makeTokenFor(env.atom, env.root, ["system.get"], [env.host]);
    const alice = await createUser(env.kernel, "alice-proc");
    const aliceSession = await makeSessionFor(env.atom, alice);

    // Permissions: guest, non-admin, bound token, flow.run-only token -> 403 naming system.get!
    expect((await http(env.atom, "GET", "/api/v1/activity/processes")).body).toEqual({ error: "permission.denied", permission: "system.get" });
    expect((await http(env.atom, "GET", "/api/v1/activity/processes", { session: aliceSession })).body).toEqual({ error: "permission.denied", permission: "system.get" });
    expect((await http(env.atom, "GET", "/api/v1/activity/processes", { token: adminFlowOnlyTok })).body).toEqual({ error: "permission.denied", permission: "system.get" });
    expect((await http(env.atom, "GET", "/api/v1/activity/processes", { token: adminBoundSysTok })).body).toEqual({ error: "permission.denied", permission: "system.get" });

    // Unbound admin system.get token succeeds!
    const emptyRes = await http(env.atom, "GET", "/api/v1/activity/processes", { token: adminSysTok });
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.body).toEqual({
      scope: "local",
      limits: { processes: 8, runs_per_process: 16, change_runs_per_process: 8, idle_seconds: 300, run_seconds: 30 },
      processes: [],
      held: [],
      ended: [],
    });

    // Start a flow process via a quick gateway request.
    const adminToken = await makeTokenFor(env.atom, env.root, ["atom.get", "atom.list", "atom.create", "atom.edit", "address.open", "system.get", "system.list", "flow.run"]);
    await http(env.atom, "POST", A, {
      token: adminToken,
      body: { parent_id: env.host, doc: { name: "ping", type: "gateway.address", serves: { flow: { of: PKG, version: "1.0.0", flow: "sibling" } } } },
    });
    const runRes = await http(env.atom, "POST", "/ping", { host: "site.example.test", token: adminToken, body: { ms: 10 } });
    expect(runRes.status).toBe(200);

    const snap1 = await http(env.atom, "GET", "/api/v1/activity/processes", { session: adminSession });
    expect(snap1.status).toBe(200);
    expect(snap1.body.processes.length).toBe(1);
    const p = snap1.body.processes[0];
    expect(p.state).toBe("ready");
    expect(p.sources).toEqual([{ entry: PKG, version: "1.0.0", allowed_by: { id: env.root, name: "root" } }]);
    expect(p.file).toBe(FILE);
    expect(p.running).toBe(0);
    expect(p.waiting).toBe(0);
    expect(typeof p.started).toBe("string");
    expect(typeof p.asked).toBe("string");
    expect(typeof p.idle_ends).toBe("string");
    // Never exposes pid, path, digest, env, or requests!
    for (const bad of ["pid", "folder", "path", "digest", "env", "argv", "requests"]) {
      expect(p[bad]).toBeUndefined();
    }

    // Strictly read-only: advancing clock and reading /processes must NOT update `asked` or prevent F6 idle eviction!
    ahead += 60_000;
    const snap2 = await http(env.atom, "GET", "/api/v1/activity/processes", { session: adminSession });
    expect(snap2.body.processes[0].asked).toBe(p.asked);
    expect(snap2.body.processes[0].idle_ends).toBe(p.idle_ends);

    // Deleted entry omitted from processes[].sources (AC5), and idle_ends omitted while running > 0!
    const slowAddr = (await http(env.atom, "POST", A, {
      token: adminToken,
      body: { parent_id: env.host, doc: { name: "slowproc", type: "gateway.address", serves: { flow: { of: PKG, version: "1.0.0", flow: "sibling" } } } },
    })).body.id as Id;
    expect(slowAddr).toBeDefined();
    const inFlightReq = http(env.atom, "POST", "/slowproc", { host: "site.example.test", token: adminToken, body: { ms: 350 } });
    await waitUntil(() => env.atom.flows.snapshot().processes.some(pr => pr.running > 0));
    const busySnap = await http(env.atom, "GET", "/api/v1/activity/processes", { session: adminSession });
    expect(busySnap.body.processes[0].running).toBeGreaterThan(0);
    expect(busySnap.body.processes[0].idle_ends).toBeUndefined();
    expect((await inFlightReq).status).toBe(200);

    // Advance past IDLE_MS -> pool.look() ends the idle process!
    ahead += IDLE_MS;
    await env.atom.flows.look();
    await waitUntil(() => env.atom.flows.snapshot().processes.length === 0);
    const snap3 = await http(env.atom, "GET", "/api/v1/activity/processes", { session: adminSession });
    expect(snap3.body.processes).toEqual([]);
    expect(snap3.body.ended.length).toBe(1);
    expect(snap3.body.ended[0].why).toBe("idle");

    // Unloadable flow enters cooldown (`held`), then prunes when cooldown expires!
    const badPkg = "@acme/badproc";
    const { entryId: badEntryId } = await publishFlowPackage(env.atom, adminToken, badPkg, "1.0.0", BAD_ENGINE, ["main"]);
    await http(env.atom, "POST", A, {
      token: adminToken,
      body: { parent_id: env.host, doc: { name: "bad", type: "gateway.address", serves: { flow: { of: badPkg, version: "1.0.0", flow: "main" } } } },
    });
    const badRun = await http(env.atom, "POST", "/bad", { host: "site.example.test", token: adminToken, body: {} });
    expect(badRun.status).toBe(502);

    const heldSnap = await http(env.atom, "GET", "/api/v1/activity/processes", { session: adminSession });
    expect(heldSnap.body.held.length).toBe(1);
    expect(heldSnap.body.held[0].sources).toEqual([{ entry: badPkg, version: "1.0.0" }]);
    expect(heldSnap.body.held[0].file).toBe(FILE);

    // Removing the entry omits it cleanly from held[].sources!
    await env.kernel.transaction(tx => tx.remove(badEntryId));
    const afterRemove = await http(env.atom, "GET", "/api/v1/activity/processes", { session: adminSession });
    expect(afterRemove.body.held[0].sources).toEqual([]);

    // Removing the live package entry omits it from processes[].sources too!
    await http(env.atom, "POST", "/ping", { host: "site.example.test", token: adminToken, body: { ms: 5 } });
    await env.kernel.transaction(tx => tx.remove(env.entry));
    const afterRemoveLive = await http(env.atom, "GET", "/api/v1/activity/processes", { session: adminSession });
    expect(afterRemoveLive.body.processes[0].sources).toEqual([]);

    // Advancing past cooldown prunes `held`!
    ahead += 65_000;
    const afterExpire = await http(env.atom, "GET", "/api/v1/activity/processes", { session: adminSession });
    expect(afterExpire.body.held).toEqual([]);
  });

  test("PT1, AC5: live & ended process records capture allowedBy, first, archive-relative file, and end reasons while AC5 HTTP shape stays unchanged with zero PIDs", async () => {
    const env = await openEnv({ readyMs: 500 });
    const adminSession = await makeSessionFor(env.atom, env.root);
    const adminToken = await makeTokenFor(env.atom, env.root, ["atom.get", "atom.list", "atom.create", "atom.edit", "address.open", "system.get", "flow.run"]);

    const addrId = (await http(env.atom, "POST", A, {
      token: adminToken,
      body: { parent_id: env.host, doc: { name: "pt1addr", type: "gateway.address", serves: { flow: { of: PKG, version: "1.0.0", flow: "sibling" } } } },
    })).body.id as Id;
    expect(addrId).toBeDefined();

    // 1. Start a live flow process via address -> PT1 live record has opaque UUID, allowedBy, first.kind="address", archive-relative file.
    const r = await http(env.atom, "POST", "/pt1addr", { host: "site.example.test", token: adminToken, body: { ms: 5 } });
    expect(r.status).toBe(200);

    const activeRecords = env.atom.processLedger.active();
    expect(activeRecords.length).toBe(1);
    const rec = activeRecords[0]!;
    expect(rec.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(rec.kind).toBe("flow");
    expect(rec.file).toBe(FILE);
    expect(rec.first).toEqual({ kind: "address", id: addrId });
    expect(rec.sources).toEqual([{ entry: env.entry, version: "1.0.0", allowedBy: env.root }]);
    expect(JSON.stringify(rec)).not.toMatch(/\bpid\b|uniqueId|p_uniqueid|folder|cwd|argv/i);

    // 2. AC5 HTTP response returns enriched Part 3 tree shape with zero OS PIDs, paths, or args!
    const ac5 = await http(env.atom, "GET", "/api/v1/activity/processes", { session: adminSession });
    expect(ac5.status).toBe(200);
    expect(ac5.body.processes.length).toBe(1);
    expect(ac5.body.processes[0].id).toBe(rec.id);
    expect(Object.keys(ac5.body.processes[0]).sort()).toEqual([
      "asked",
      "by_change",
      "can_end",
      "can_read_output",
      "descendants",
      "file",
      "first",
      "id",
      "idle_ends",
      "kind",
      "memory_bytes",
      "output",
      "running",
      "sources",
      "started",
      "state",
      "waiting",
    ]);
    expect(ac5.body.processes[0].sources).toEqual([{ entry: PKG, version: "1.0.0", allowed_by: { id: env.root, name: "root" } }]);
    expect(ac5.body.processes[0].first).toEqual({ kind: "address", id: addrId, name: "pt1addr", openable: true });
    expect(ac5.body.processes[0].can_end).toBe(true);
    expect(ac5.body.processes[0].can_read_output).toBe(false);
    expect(ac5.body.processes[0].output).toBe("empty");
    expect(ac5.body.processes[0].memory_bytes).toBeGreaterThan(0);
    expect(JSON.stringify(ac5.body)).not.toMatch(/\bpid\b|uniqueId|p_uniqueid|folder|cwd|argv/i);

    // 3. Idle expiration moves record to ended ring buffer with why="idle" after PT3 completes and leaves 0 tree look timers (DI14).
    ahead += IDLE_MS;
    await env.atom.flows.look();
    await waitUntil(() => env.atom.processLedger.active().length === 0);
    expect(env.atom.processLedger.active()).toEqual([]);
    expect(env.atom.treeFollower.activeTimerCount()).toBe(0);
    const endedIdle = env.atom.processLedger.get(rec.id);
    expect(endedIdle?.why).toBe("idle");
    expect(endedIdle?.ended).toBeGreaterThanOrEqual(rec.started);
    expect(endedIdle?.exitCode).toBeUndefined();
    expect(endedIdle?.stray).toBe(0);

    const ac5Ended = await http(env.atom, "GET", "/api/v1/activity/processes", { session: adminSession });
    expect(ac5Ended.body.processes).toEqual([]);
    expect(ac5Ended.body.ended.length).toBe(1);
    expect(ac5Ended.body.ended[0].id).toBe(rec.id);
    expect(ac5Ended.body.ended[0].why).toBe("idle");
    expect(ac5Ended.body.ended[0].can_end).toBe(false);
    expect(ac5Ended.body.ended[0].stray).toBe(0);
  });

  test("PT7: enriched AC5 W14/W3/P18 first isolation (system.get-only token never leaks atom names), removed user refs, and POST .../end full check-order + 16 concurrent runs in flight", async () => {
    const dir = tempDir("atom-pt7-http-");
    ahead = 0;
    const logs: string[] = [];
    const capLog = {
      info: (line: string) => logs.push(line),
      error: (line: string) => logs.push(`ERROR: ${line}`),
    };
    const settings = testSettings({
      AVIOOS_STORE: join(dir, "store.sqlite"),
      AVIOOS_FILES: join(dir, "files"),
      AVIOOS_PORT: "0",
      AVIOOS_GATEWAY_HOSTS: "site.example.test",
      AVIOOS_FLOW_SECONDS: "30",
      AVIOOS_RUN_DAYS: "7",
      AVIOOS_RUNS: "1000",
      AVIOOS_FRONT: "127.0.0.1,::1",
      AVIOOS_PLAIN_HTTP: "1",
    });
    const atom = await start(settings, capLog, {
      flows: { now: clock, readyMs: 5_000, graceMs: 300, lookMs: 60_000 },
      fires: { readMs: 60_000, lookMs: 60_000 },
    });
    const root = await atom.kernel.reading(async tx => (await tx.byUrn("user/root"))!.id);
    const gatewayId = await atom.kernel.reading(async tx => (await tx.byUrn("gateway"))!.id);
    const triggersId = await atom.kernel.reading(async tx => (await tx.byUrn("triggers"))!.id);
    const adminFullTok = await makeTokenFor(atom, root, [
      "atom.get",
      "atom.list",
      "atom.create",
      "atom.edit",
      "atom.delete",
      "address.open",
      "system.get",
      "system.list",
      "system.create",
      "system.edit",
      "system.delete",
      "flow.run",
    ]);
    const hostRes = await http(atom, "POST", A, {
      token: adminFullTok,
      body: { parent_id: gatewayId, doc: { name: "site.example.test", type: "gateway.host" } },
    });
    expect(hostRes.status).toBe(201);
    const env: Env = { atom, kernel: atom.kernel, root, host: hostRes.body.id, triggers: triggersId, entry: "", dir };
    envs.push(env);

    // Publish flow that supports slow 16-way concurrent runs and spawning a detached descendant.
    const pt7Code = `
import { spawn } from "node:child_process";
export default class Engine {
  flow(name) {
    const flows = {
      slow16: async params => {
        await new Promise(r => setTimeout(r, Number(params?.ms ?? 25000)));
        return { done: true };
      },
      detached: async () => {
        const c = spawn("/bin/sh", ["-c", "trap '' TERM; while :; do sleep 1; done"], { stdio: "ignore", detached: true });
        c.unref();
        return { pid: c.pid };
      },
    };
    if (!Object.hasOwn(flows, name)) throw new Error("No flow " + name);
    return { run: flows[name] };
  }
}
`;
    const publishedEntryId = await publishFlowPackage(atom, adminFullTok, PKG, "1.0.0", pt7Code, ["slow16", "detached"]);

    const admin2 = await createUser(atom.kernel, "TempAdmin", { admin: true });
    const bob = await createUser(atom.kernel, "BobNonAdmin");
    const adminSession = await makeSessionFor(atom, root);
    const bobSession = await makeSessionFor(atom, bob);
    const sysOnlyTok = await makeTokenFor(atom, root, ["system.get"]);
    const flowRunTok = await makeTokenFor(atom, root, ["system.get", "flow.run"]);

    const slowAddrId = (
      await http(atom, "POST", A, {
        token: adminFullTok,
        body: { parent_id: env.host, doc: { name: "secret-named-addr", type: "gateway.address", serves: { flow: { of: PKG, version: "1.0.0", flow: "slow16" } } } },
      })
    ).body.id as Id;
    await http(atom, "POST", A, {
      token: adminFullTok,
      body: { parent_id: env.host, doc: { name: "detached-addr", type: "gateway.address", serves: { flow: { of: PKG, version: "1.0.0", flow: "detached" } } } },
    });

    // Spawn process + detached stubborn child so both descendants & PT3 cleanup are verified.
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
      // Warm via slowAddr first so `first` is `secret-named-addr`!
      const warmRes = await http(atom, "POST", "/secret-named-addr", {
        host: "site.example.test",
        token: adminFullTok,
        body: { ms: 5 },
      });
      expect(warmRes.status).toBe(200);
      const detRes = await http(atom, "POST", "/detached-addr", {
        host: "site.example.test",
        token: adminFullTok,
        body: {},
      });
      expect(detRes.status).toBe(200);
      detachedPid = detRes.body.pid as number;
      expect(isAlive(detachedPid)).toBe(true);

      const procId = atom.flows.snapshot().processes[0]!.id;
      atom.treeFollower.lookNow(procId);

      // 1. Admin session sees `first.name`, `openable: true`, `descendants`, `memory_bytes`, `can_end: true`.
      const asAdmin = await http(atom, "GET", "/api/v1/activity/processes", { session: adminSession });
      expect(asAdmin.status).toBe(200);
      const pAdmin = asAdmin.body.processes[0];
      expect(pAdmin.id).toBe(procId);
      expect(pAdmin.first).toEqual({ kind: "address", id: slowAddrId, name: "secret-named-addr", openable: true });
      expect(pAdmin.descendants.count).toBeGreaterThanOrEqual(1);
      expect(pAdmin.memory_bytes).toBeGreaterThan(0);
      expect(pAdmin.can_end).toBe(true);
      expect(pAdmin.can_read_output).toBe(false);

      // 2. Unbound `system.get`-only admin token NEVER learns atom name (`W3`/`P18`), and gets `can_end: false` (`A34`)!
      const asSysTok = await http(atom, "GET", "/api/v1/activity/processes", { token: sysOnlyTok });
      expect(asSysTok.status).toBe(200);
      const pTok = asSysTok.body.processes[0];
      expect(pTok.first).toEqual({ kind: "address", id: slowAddrId, openable: false });
      expect(pTok.first.name).toBeUndefined();
      expect(pTok.can_end).toBe(false);
      expect(pTok.can_read_output).toBe(false);

      // 3. `POST /api/v1/activity/processes/:id/end` exact check order:
      // (a) Pre-auth `Origin: null` on POST and OPTIONS -> 403 request.forged, NO ACAO!
      const nullPost = await http(atom, "POST", `/api/v1/activity/processes/${procId}/end`, {
        origin: "null",
        session: adminSession,
      });
      expect(nullPost.status).toBe(403);
      expect(nullPost.body.error).toBe("request.forged");
      expect(nullPost.headers.get("access-control-allow-origin")).toBeNull();
      const nullOpt = await http(atom, "OPTIONS", `/api/v1/activity/processes/${procId}/end`, {
        origin: "null",
      });
      expect(nullOpt.status).toBe(403);
      expect(nullOpt.headers.get("access-control-allow-origin")).toBeNull();

      // (b) Explicit pre-askerOf non-loopback plain HTTP refusal (A43) even with a bearer token or guest!
      const plainTok = await http(atom, "POST", `/api/v1/activity/processes/${procId}/end`, {
        token: flowRunTok,
        headers: { "x-forwarded-for": "203.0.113.9" },
      });
      expect(plainTok.status).toBe(403);
      expect(plainTok.body.error).toBe("sign_in.way_off");

      // (c) Session-only (A34): bad bearer -> 401 token.unknown; valid admin tokens & guest -> 401 session.unknown!
      const badBearer = await http(atom, "POST", `/api/v1/activity/processes/${procId}/end`, { token: "bogus-token" });
      expect(badBearer.status).toBe(401);
      expect(badBearer.body.error).toBe("token.unknown");
      for (const tok of [sysOnlyTok, flowRunTok, adminFullTok]) {
        const resTok = await http(atom, "POST", `/api/v1/activity/processes/${procId}/end`, { token: tok });
        expect(resTok.status).toBe(401);
        expect(resTok.body.error).toBe("session.unknown");
      }
      const asGuest = await http(atom, "POST", `/api/v1/activity/processes/${procId}/end`);
      expect(asGuest.status).toBe(401);
      expect(asGuest.body.error).toBe("session.unknown");

      // (d) Missing/wrong W11 CSRF guard -> 403 request.forged.
      const noGuard = await http(atom, "POST", `/api/v1/activity/processes/${procId}/end`, {
        session: adminSession,
        guard: null,
      });
      expect(noGuard.status).toBe(403);
      expect(noGuard.body.error).toBe("request.forged");

      // (e) Non-admin session -> 403 permission.denied naming system.get BEFORE validating `:id` or body!
      const bobBadId = await http(atom, "POST", "/api/v1/activity/processes/not-a-uuid/end", {
        session: bobSession,
        rawBody: "not json{",
        contentType: "text/plain",
      });
      expect(bobBadId.status).toBe(403);
      expect(bobBadId.body).toEqual({ error: "permission.denied", permission: "system.get" });

      // (f) UUID `:id` validation strictly BEFORE body I/O, then body size (<= 1 KiB) & shape (empty or `{}`).
      const badId = await http(atom, "POST", "/api/v1/activity/processes/not-a-uuid/end", { session: adminSession });
      expect(badId.status).toBe(400);
      expect(badId.body.error).toBe("input.invalid");
      // Malformed `:id` + > 1 KiB body must answer 400 input.invalid (not 413 request.too_large).
      const badIdTooBig = await http(atom, "POST", "/api/v1/activity/processes/not-a-uuid/end", {
        session: adminSession,
        rawBody: "x".repeat(2048),
        contentType: "application/json",
      });
      expect(badIdTooBig.status).toBe(400);
      expect(badIdTooBig.body.error).toBe("input.invalid");
      const tooBig = await http(atom, "POST", `/api/v1/activity/processes/${procId}/end`, {
        session: adminSession,
        rawBody: "x".repeat(2048),
        contentType: "application/json",
      });
      expect(tooBig.status).toBe(413);
      expect(tooBig.body.error).toBe("request.too_large");
      const extraKey = await http(atom, "POST", `/api/v1/activity/processes/${procId}/end`, {
        session: adminSession,
        body: { force: true },
      });
      expect(extraKey.status).toBe(400);
      expect(extraKey.body.error).toBe("input.invalid");

      // W14 / CL12 hardening: entryRef rejects non-registry & secret-folder atom IDs (prevents runner-injected name oracle).
      const vaultRoot = await atom.kernel.reading(tx => tx.byUrn("vault"));
      expect(vaultRoot).not.toBeNull();
      const fakeSecretId = await atom.kernel.transaction(async tx => {
        const a = await tx.create({ parent_id: vaultRoot!.id, doc: { name: "top-secret-key", type: "atom" } });
        return a.id;
      });
      const entryChecks = await atom.kernel.reading(async tx => {
        const access = await createBudgetedAccess(tx, { user: root, how: "session" }, 100);
        return {
          realEntry: await access.entryRef(publishedEntryId.entryId),
          secretEntry: await access.entryRef(fakeSecretId),
          userAtom: await access.entryRef(admin2),
          addrAtom: await access.entryRef(slowAddrId),
        };
      });
      expect(entryChecks.realEntry).toBe(PKG);
      expect(entryChecks.secretEntry).toBeNull();
      expect(entryChecks.userAtom).toBeNull();
      expect(entryChecks.addrAtom).toBeNull();

      // (g) Unknown UUID -> 404 atom.not_found.
      const unknownRes = await http(atom, "POST", `/api/v1/activity/processes/${crypto.randomUUID()}/end`, {
        session: adminSession,
      });
      expect(unknownRes.status).toBe(404);
      expect(unknownRes.body.error).toBe("atom.not_found");

      // (h) Revoked session -> 401 session.ended with Set-Cookie clearing cookie.
      const tempSession = await makeSessionFor(atom, admin2);
      await atom.kernel.transaction(async tx => {
        const cur = await tx.get(tempSession.sessionId);
        if (cur) await endSession(tx, cur, "revoked");
      });
      const revokedRes = await http(atom, "POST", `/api/v1/activity/processes/${procId}/end`, {
        session: tempSession,
      });
      expect(revokedRes.status).toBe(401);
      expect(revokedRes.body.error).toBe("session.ended");
      expect(revokedRes.headers.get("set-cookie")).toContain("Max-Age=0");

      // 4. Happy path with 16 concurrent HTTP requests in flight -> ALL 16 get 502 flow.failed with ZERO hangs!
      const inFlight16 = Array.from({ length: 16 }, () =>
        http(atom, "POST", "/secret-named-addr", {
          host: "site.example.test",
          token: adminFullTok,
          body: { ms: 25_000 },
        }),
      );
      await waitUntil(() => (atom.flows.snapshot().processes[0]?.running ?? 0) === 16);

      const admin2Session = await makeSessionFor(atom, admin2);
      const changeBefore = (await atom.kernel.reading(tx => tx.changes(0, 1000))).last;
      const endRes = await http(atom, "POST", `/api/v1/activity/processes/${procId}/end`, {
        session: admin2Session,
        body: {},
      });
      expect(endRes.status).toBe(200);
      expect(endRes.headers.get("cache-control")).toBe("no-store");
      expect(endRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(endRes.body).toEqual({
        id: procId,
        state: "ending",
        why: "person",
        ended_by: { id: admin2, name: "TempAdmin" },
        affected_runs: 16,
      });

      // Exact DI5 log line emitted and ZERO C1 store changes written!
      expect(logs).toContain(`process ended: id=${procId} by=${admin2} reason=person runs=16`);
      const changeAfter = (await atom.kernel.reading(tx => tx.changes(0, 1000))).last;
      expect(changeAfter).toBe(changeBefore);

      // Immediate second POST .../end answers 409 process.over (unlogged under W5!).
      const logsBefore409 = logs.length;
      const dupEnd = await http(atom, "POST", `/api/v1/activity/processes/${procId}/end`, { session: adminSession });
      expect(dupEnd.status).toBe(409);
      expect(dupEnd.body).toEqual({ error: "process.over" });
      expect(logs.length).toBe(logsBefore409);

      // EVERY ONE of the 16 in-flight HTTP requests resolves promptly with 502 flow.failed (zero hangs!).
      const answers16 = await Promise.race([
        Promise.all(inFlight16),
        Bun.sleep(5_000).then(() => null),
      ]);
      expect(answers16).not.toBeNull();
      expect(answers16!.length).toBe(16);
      for (const ans of answers16!) {
        expect(ans.status).toBe(502);
        expect(ans.body).toEqual({ error: "flow.failed" });
      }

      // Detached descendant ended by PT3, and process moves to ended[] on the exact same UUID!
      await waitUntil(() => !isAlive(detachedPid) && atom.flows.snapshot().processes.length === 0, 5_000);
      expect(isAlive(detachedPid)).toBe(false);

      // Remove admin2 user -> `ended_by` gracefully resolves `name: null` (`VT15` / `PT7`)!
      await atom.kernel.transaction(tx => tx.remove(admin2));
      const afterEnded = await http(atom, "GET", "/api/v1/activity/processes", { session: adminSession });
      expect(afterEnded.status).toBe(200);
      expect(afterEnded.body.processes).toEqual([]);
      expect(afterEnded.body.ended[0].id).toBe(procId);
      expect(afterEnded.body.ended[0].why).toBe("person");
      expect(afterEnded.body.ended[0].ended_by).toEqual({ id: admin2, name: null });
      expect(afterEnded.body.ended[0].stray).toBe(0);
      expect(afterEnded.body.ended[0].can_end).toBe(false);

      // Calling POST .../end on an already-ended process still returns 409 process.over.
      const endedAgain = await http(atom, "POST", `/api/v1/activity/processes/${procId}/end`, { session: adminSession });
      expect(endedAgain.status).toBe(409);
      expect(endedAgain.body).toEqual({ error: "process.over" });
    } finally {
      if (detachedPid > 1) {
        try {
          process.kill(detachedPid, "SIGKILL");
        } catch {}
      }
    }
  }, 25_000);
});

describe("Activity AC6 & AC7: watch: { activity: true } live updates & older stores", () => {
  test("session-only (bearer -> 4400), trigger/address partitioning, zero run.roles notices, separate throttle, admin-only pool nudges, live-only after", async () => {
    const env = await openEnv({ watch: { batchMs: 40, activityThrottleMs: 350, lookMs: 60_000 } });
    const adminSession = await makeSessionFor(env.atom, env.root);
    const adminToken = await makeTokenFor(env.atom, env.root, ["atom.get", "atom.list", "atom.create", "atom.edit", "address.open", "system.get", "system.list", "flow.run"]);

    const trigViewer = await createUser(env.kernel, "watch-tviewer");
    await grantRole(env.kernel, env.triggers, trigViewer, "role/viewer");
    const trigViewerSession = await makeSessionFor(env.atom, trigViewer);

    const wsUrl = env.atom.origin.replace(/^http/, "ws") + "/api/v1/watch";

    // 1. Bearer token sending `activity: true` closes with 4400!
    const bearerWs = new WsClient(wsUrl, { authorization: `Bearer ${adminToken}` });
    await bearerWs.opened;
    bearerWs.send({ watch: { activity: true } });
    expect((await bearerWs.waitClose()).code).toBe(4400);

    // 2. Connect admin + trigger-viewer session watchers.
    const adminWs = new WsClient(wsUrl, { cookie: adminSession.cookie, origin: env.atom.origin });
    await adminWs.opened;
    adminWs.send({ guard: adminSession.guard, watch: { activity: true } });
    const adminReady = await adminWs.next();
    expect(adminReady.kind).toBe("ready");

    const viewerWs = new WsClient(wsUrl, { cookie: trigViewerSession.cookie, origin: env.atom.origin });
    await viewerWs.opened;
    viewerWs.send({ guard: trigViewerSession.guard, watch: { activity: true } });
    const viewerReady = await viewerWs.next();
    expect(viewerReady.kind).toBe("ready");

    // 3. Address-begun run notifies admin ONLY (never trigViewer!), and process lifecycle also notifies admin ONLY!
    await http(env.atom, "POST", A, {
      token: adminToken,
      body: { parent_id: env.host, doc: { name: "waddr", type: "gateway.address", serves: { flow: { of: PKG, version: "1.0.0", flow: "steps" } } } },
    });
    const addrRun = await http(env.atom, "POST", "/waddr", {
      host: "site.example.test",
      token: adminToken,
      body: { legs: [{ wait: { for: ["go"], key: true } }] },
    });
    expect(addrRun.status).toBe(202);

    const adminNotice = await adminWs.next();
    expect(adminNotice.kind).toBe("changed");
    expect(adminNotice.activity).toBe(true);
    // Bare notice: never leaks IDs, states, or counts!
    expect(Object.keys(adminNotice).sort()).toEqual(["activity", "cursor", "kind"]);
    await viewerWs.expectNone(450);

    // 4. Editing `run.roles` (`PUT .../runs` without changing flow/file? Wait: `PUT .../runs` writes `runs:` mark too; edit `run.roles` directly to verify skip!).
    // Wait for any throttled follow-up notice from step 3's process startup + run write to settle and drain it first.
    await new Promise(r => setTimeout(r, 450));
    adminWs.drain();
    await env.kernel.transaction(async tx => {
      const runs = (await tx.byUrn("runs"))!;
      const entryFolder = (await tx.child(runs.id, env.entry)) ?? (await tx.create({ parent_id: runs.id, doc: { name: env.entry, type: "run.entry" } }));
      const rolesAtom = (await tx.child(entryFolder.id, "1.0.0"))!;
      await tx.update(rolesAtom.id, { doc: { ...rolesAtom.doc, direct: true }, expecting: rolesAtom.revision });
    });
    await env.atom.watch.tickNow();
    await adminWs.expectNone(250);
    await viewerWs.expectNone(250);

    // 5. Trigger creation & firing notifies BOTH admin and trigViewer!
    await http(env.atom, "POST", A, {
      token: adminToken,
      body: { parent_id: env.triggers, doc: { name: "watch-trig", type: "trigger", every: 60, runs: { of: PKG, version: "1.0.0", flow: "steps" } } },
    });
    const vNotice = await viewerWs.next();
    expect(vNotice.kind).toBe("changed");
    expect(vNotice.activity).toBe(true);
    const aNotice2 = await adminWs.next();
    expect(aNotice2.kind).toBe("changed");
    expect(aNotice2.activity).toBe(true);

    // 6. Throttle separates `activity` (>= 350 ms in test) from `atoms` (40 ms)!
    const folder = (await http(env.atom, "POST", A, { session: adminSession, body: { parent_id: null, doc: { name: "fast-atom", type: "atom.folder" } } })).body.id as Id;
    await grantRole(env.kernel, folder, env.root, "role/owner");
    adminWs.send({ watch: { atoms: [folder], activity: true } });
    const reReady = await adminWs.next();
    expect(reReady.kind).toBe("ready");

    // Trigger first activity notice so `lastActivitySent` is stamped, then immediately trigger second activity + atom write!
    await http(env.atom, "POST", "/waddr", {
      host: "site.example.test",
      token: adminToken,
      body: { legs: [{ wait: { for: ["go"] } }] },
    });
    const firstAct = await adminWs.next();
    expect(firstAct.activity).toBe(true);
    const tFirst = Date.now();

    // Immediately write another run AND update `folder`!
    await http(env.atom, "POST", "/waddr", {
      host: "site.example.test",
      token: adminToken,
      body: { legs: [{ wait: { for: ["go"] } }] },
    });
    await http(env.atom, "PATCH", `${A}/${folder}`, { session: adminSession, body: { doc: { name: "fast-atom-2", type: "atom.folder" } } });

    // Order-independent with real timers: on a slow runner the two requests above may already outlast
    // the 350 ms throttle, so collect both notices regardless of arrival order. This still proves that
    // `atoms` and `activity` travel on separate frames (neither carries the other's field) and that the
    // second `activity` notice never arrives sooner than the throttle window after the first.
    let atomsMsg: Record<string, unknown> | undefined;
    let secondAct: Record<string, unknown> | undefined;
    let tSecondAct = 0;
    for (let i = 0; i < 4 && (atomsMsg === undefined || secondAct === undefined); i++) {
      const msg = await adminWs.next();
      expect(msg.kind).toBe("changed");
      if (Array.isArray(msg.atoms)) {
        atomsMsg = msg;
      } else if (msg.activity === true) {
        secondAct = msg;
        tSecondAct = Date.now();
      } else {
        throw new Error(`Unexpected notice while waiting for atoms and activity: ${JSON.stringify(msg)}`);
      }
    }
    expect(atomsMsg).toBeDefined();
    expect(atomsMsg!.atoms).toEqual([folder]);
    expect(atomsMsg!.activity).toBeUndefined();

    expect(secondAct).toBeDefined();
    expect(secondAct!.activity).toBe(true);
    expect(secondAct!.atoms).toBeUndefined();
    expect(tSecondAct - tFirst).toBeGreaterThanOrEqual(280); // Throttled near 350 ms!

    // 7. Live-only (`after` catch-up): reconnecting with an older cursor never evaluates `activity` during catch-up!
    const oldCursor = firstAct.cursor;
    const catchupWs = new WsClient(wsUrl, { cookie: adminSession.cookie, origin: env.atom.origin });
    await catchupWs.opened;
    catchupWs.send({ guard: adminSession.guard, watch: { activity: true }, after: oldCursor });
    const catchupAck = await catchupWs.next();
    expect(catchupAck.kind).toBe("ready");
    expect(catchupAck.activity).toBeUndefined();

    adminWs.close();
    viewerWs.close();
    catchupWs.close();
  });

  test("AC7: older store without runs/triggers/firings returns 200 empty on lists, 404 on detail/cancel, and empty processes", async () => {
    const dir = tempDir("atom-activity-old-");
    const settings = testSettings({
      AVIOOS_STORE: join(dir, "store.sqlite"),
      AVIOOS_FILES: join(dir, "files"),
      AVIOOS_PORT: "0",
      AVIOOS_PLAIN_HTTP: "1",
    });
    const atom = await start(settings, log, { flows: { now: clock, lookMs: 60_000 }, fires: { readMs: 60_000, lookMs: 60_000 } });
    try {
      const root = await atom.kernel.reading(async tx => (await tx.byUrn("user/root"))!.id);
      const adminSession = await makeSessionFor(atom, root);
      // Remove `runs`, `triggers`, and `firings` to simulate an older store (RN19, TR14, AC7).
      await atom.kernel.transaction(async tx => {
        for (const urn of ["runs", "triggers", "firings"]) {
          const folder = await tx.byUrn(urn);
          if (folder !== null) await tx.remove(folder.id);
        }
      });

      const rList = await http(atom, "GET", "/api/v1/activity/runs", { session: adminSession });
      expect(rList.status).toBe(200);
      expect(rList.body).toEqual({ runs: [], next: null, can_see_processes: true, can_see_agents: true });

      const tList = await http(atom, "GET", "/api/v1/activity/triggers", { session: adminSession });
      expect(tList.status).toBe(200);
      expect(tList.body).toEqual({ triggers: [], next: null, can_see_processes: true, can_see_agents: true });

      expect((await http(atom, "GET", "/api/v1/activity/runs/abcdefghijklmnopqrstuv", { session: adminSession })).status).toBe(404);
      expect((await http(atom, "GET", "/api/v1/activity/triggers/some-id", { session: adminSession })).status).toBe(404);
      expect((await http(atom, "POST", "/api/v1/runs/abcdefghijklmnopqrstuv/cancel", { session: adminSession })).status).toBe(404);

      const pList = await http(atom, "GET", "/api/v1/activity/processes", { session: adminSession });
      expect(pList.status).toBe(200);
      expect(pList.body.processes).toEqual([]);
      expect(pList.body.held).toEqual([]);
    } finally {
      await atom.stop();
    }
  });

  test("AC1–AC6 edge cases: why redaction vs legs, until<=now owed+leg+1, expired cancel 409, invalid trigger, idle readCount, rbac revoke, unwatch cancel, and pool exit nudge", async () => {
    const env = await openEnv({ watch: { batchMs: 40, activityThrottleMs: 350, lookMs: 60_000 } });
    const adminSession = await makeSessionFor(env.atom, env.root);
    const adminToken = await makeTokenFor(env.atom, env.root, ["atom.get", "atom.list", "atom.create", "atom.edit", "address.open", "system.get", "system.list", "flow.run"]);

    // Zero idle reads before any WebSocket watcher opens (LV9, AC6).
    expect(env.atom.watch.readCount).toBe(0);

    const trigViewer = await createUser(env.kernel, "edge-viewer");
    const trigGrantId = await grantRole(env.kernel, env.triggers, trigViewer, "role/viewer");
    const trigViewerSession = await makeSessionFor(env.atom, trigViewer);

    // 1. Trigger run with `why: "writer"` redacted to `"entry"` for non-entry-reader, while `why: "legs"` stays `"legs"`.
    const tRes = await http(env.atom, "POST", A, {
      token: adminToken,
      body: {
        parent_id: env.triggers,
        doc: {
          name: "edge-trig",
          type: "trigger",
          every: 60,
          runs: { of: PKG, version: "1.0.0", flow: "steps", params: { legs: [{ wait: { for: ["go"], in: 1000 } }] } },
        },
      },
    });
    expect(tRes.status).toBe(201);
    const trigId = tRes.body.id as Id;
    await env.atom.fires.read();
    ahead += 120_000;
    await env.atom.fires.look();
    await waitUntil(() => env.kernel.reading(async tx => typeof (await tx.child((await tx.byUrn("firings"))!.id, trigId))?.doc.run === "string"));
    const runId = await env.kernel.reading(async tx => (await tx.child((await tx.byUrn("firings"))!.id, trigId))!.doc.run as string);

    // Advance past `until` (but before `ends`) -> Activity & RN15 answer `owed` and `leg: 2`!
    ahead += 5_000;
    const owedDet = await http(env.atom, "GET", `/api/v1/activity/runs/${runId}`, { session: trigViewerSession });
    expect(owedDet.status).toBe(200);
    expect(owedDet.body.run.state).toBe("owed");
    expect(owedDet.body.run.leg).toBe(2);

    // Force `ends <= now` and verify `POST /cancel` refuses with `409 run.over` even before `look()` sweeps!
    await env.kernel.transaction(async tx => {
      const found = (await runOf(tx, runId))!;
      const run = runIn(found.run);
      const updated = await tx.update(found.run.id, {
        doc: docOf({ ...run, ends: clock() - 1000 }),
        expecting: found.run.revision,
      });
      env.atom.runs.wrote(updated);
    });
    const expCancel = await http(env.atom, "POST", `/api/v1/runs/${runId}/cancel`, { session: adminSession });
    expect(expCancel.status).toBe(409);
    expect(expCancel.body).toEqual({ error: "run.over" });

    // Mutate to `nothing` + `why: "writer"` -> redacted to `"entry"` for trigViewer, kept `"writer"` for admin.
    await env.kernel.transaction(async tx => {
      const found = (await runOf(tx, runId))!;
      const run = runIn(found.run);
      const updated = await tx.update(found.run.id, {
        doc: docOf({ ...run, state: "nothing", why: "writer", over: clock() }),
        expecting: found.run.revision,
      });
      env.atom.runs.wrote(updated);
    });
    expect((await http(env.atom, "GET", `/api/v1/activity/runs/${runId}`, { session: trigViewerSession })).body.run.why).toBe("entry");
    expect((await http(env.atom, "GET", `/api/v1/activity/runs/${runId}`, { session: adminSession })).body.run.why).toBe("writer");

    // Mutate to `failed` + `why: "legs"` -> NEVER redacted even for trigViewer!
    await env.kernel.transaction(async tx => {
      const found = (await runOf(tx, runId))!;
      const run = runIn(found.run);
      const updated = await tx.update(found.run.id, {
        doc: docOf({ ...run, state: "failed", why: "legs", over: clock() }),
        expecting: found.run.revision,
      });
      env.atom.runs.wrote(updated);
    });
    expect((await http(env.atom, "GET", `/api/v1/activity/runs/${runId}`, { session: trigViewerSession })).body.run.why).toBe("legs");

    // 2. Invalid trigger doc (`kind: "invalid"`) in AC4!
    await env.kernel.transaction(tx => tx.create({ parent_id: env.triggers, doc: { name: "z-broken", type: "trigger", every: -5 } }));
    const trList = await http(env.atom, "GET", "/api/v1/activity/triggers", { session: adminSession });
    const broken = trList.body.triggers.find((t: any) => t.trigger.name === "z-broken");
    expect(broken).toBeDefined();
    expect(broken.kind).toBe("invalid");
    expect(broken.next).toBeNull();
    expect(broken.runs).toBeUndefined();

    // 3. AC6: RBAC revocation sends one notice, then subsequent trigger writes send ZERO notices;
    // unwatch cancels pending activityTimer; pool exit nudge notifies admin ONLY.
    const wsUrl = env.atom.origin.replace(/^http/, "ws") + "/api/v1/watch";
    const adminWs = new WsClient(wsUrl, { cookie: adminSession.cookie, origin: env.atom.origin });
    await adminWs.opened;
    adminWs.send({ guard: adminSession.guard, watch: { activity: true } });
    expect((await adminWs.next()).kind).toBe("ready");

    const viewerWs = new WsClient(wsUrl, { cookie: trigViewerSession.cookie, origin: env.atom.origin });
    await viewerWs.opened;
    viewerWs.send({ guard: trigViewerSession.guard, watch: { activity: true } });
    expect((await viewerWs.next()).kind).toBe("ready");

    // Revoke trigViewer's grant on `triggers` -> viewer receives one notice, then silence on later trigger writes!
    await env.kernel.transaction(tx => tx.remove(trigGrantId));
    const revokeNotice = await viewerWs.next();
    expect(revokeNotice.kind).toBe("changed");
    expect(revokeNotice.activity).toBe(true);
    await new Promise(r => setTimeout(r, 400));

    // Create a new trigger -> viewer must receive ZERO notices!
    await http(env.atom, "POST", A, {
      token: adminToken,
      body: { parent_id: env.triggers, doc: { name: "after-revoke", type: "trigger", every: 60, runs: { of: PKG, version: "1.0.0", flow: "steps" } } },
    });
    expect((await adminWs.next()).activity).toBe(true);
    await viewerWs.expectNone(450);

    // Local process exit nudge (via idle look) notifies admin ONLY (never viewer)!
    await new Promise(r => setTimeout(r, 400));
    ahead += IDLE_MS + 1000;
    await env.atom.flows.look();
    const exitNotice = await adminWs.next();
    expect(exitNotice.kind).toBe("changed");
    expect(exitNotice.activity).toBe(true);
    await viewerWs.expectNone(450);

    // Dropping `activity: true` cancels any pending throttled activity timer!
    // First trigger one notice to stamp `lastActivitySent`, then immediately trigger a second write that queues on the throttle timer before unwatching.
    await http(env.atom, "POST", A, {
      token: adminToken,
      body: { parent_id: env.triggers, doc: { name: "stamp-throttle", type: "trigger", every: 60, runs: { of: PKG, version: "1.0.0", flow: "steps" } } },
    });
    expect((await adminWs.next()).activity).toBe(true);
    await http(env.atom, "POST", A, {
      token: adminToken,
      body: { parent_id: env.triggers, doc: { name: "before-unwatch", type: "trigger", every: 60, runs: { of: PKG, version: "1.0.0", flow: "steps" } } },
    });
    await env.atom.watch.tickNow();
    adminWs.send({ watch: {} });
    let msg = await adminWs.next();
    if (msg.kind === "changed") msg = await adminWs.next();
    expect(msg.kind).toBe("ready");
    await adminWs.expectNone(450);

    adminWs.close();
    viewerWs.close();
  }, 15_000);

  test("AC3 & AC6 regressions: P18 system:true trigger silence, pool nudge non-admin preservation, cancel ask watch, removed source 404, runs:* & closing rbac notices", async () => {
    const env = await openEnv({ watch: { batchMs: 40, activityThrottleMs: 300, lookMs: 60_000 } });
    const adminSession = await makeSessionFor(env.atom, env.root);
    const adminToken = await makeTokenFor(env.atom, env.root, ["atom.get", "atom.list", "atom.create", "atom.edit", "address.open", "system.get", "system.list", "flow.run"]);
    const wsUrl = env.atom.origin.replace(/^http/, "ws") + "/api/v1/watch";

    // (a) P18 `system: true` trigger under `triggers` must NOT leak an `activity: true` notice to a non-admin viewer!
    // (b) A pool lifecycle nudge must NOT suppress a real trigger notice for a non-admin viewer!
    const viewer2 = await createUser(env.kernel, "p18-viewer");
    await grantRole(env.kernel, env.triggers, viewer2, "role/viewer");
    const viewer2Session = await makeSessionFor(env.atom, viewer2);
    const v2Ws = new WsClient(wsUrl, { cookie: viewer2Session.cookie, origin: env.atom.origin });
    await v2Ws.opened;
    v2Ws.send({ guard: viewer2Session.guard, watch: { activity: true } });
    expect((await v2Ws.next()).kind).toBe("ready");

    // Create a `system: true` trigger directly under `triggers` and write its firing record -> viewer2 must stay silent!
    const sysTrigId = await env.kernel.transaction(async tx => {
      const t = await tx.create({
        parent_id: env.triggers,
        doc: { name: "sys-only-trig", type: "trigger", system: true, every: 60, runs: { of: PKG, version: "1.0.0", flow: "steps" } },
      });
      const firings = (await tx.byUrn("firings"))!;
      await tx.create({
        parent_id: firings.id,
        doc: { name: t.id, type: "trigger.firing", due: new Date(clock()).toISOString(), began: new Date(clock()).toISOString(), took: 1, came: "returned" },
      });
      return t.id;
    });
    expect(sysTrigId).toBeDefined();
    await env.atom.watch.tickNow();
    await v2Ws.expectNone(400);

    // Trigger a pool lifecycle event (start a flow process) AND immediately create a readable trigger for viewer2 -> viewer2 MUST receive the notice!
    await http(env.atom, "POST", A, {
      token: adminToken,
      body: { parent_id: env.host, doc: { name: "pool-ping", type: "gateway.address", serves: { flow: { of: PKG, version: "1.0.0", flow: "sibling" } } } },
    });
    await http(env.atom, "POST", "/pool-ping", { host: "site.example.test", token: adminToken, body: { ms: 5 } });
    await http(env.atom, "POST", A, {
      token: adminToken,
      body: { parent_id: env.triggers, doc: { name: "visible-after-pool", type: "trigger", every: 60, runs: { of: PKG, version: "1.0.0", flow: "steps" } } },
    });
    const v2Notice = await v2Ws.next();
    expect(v2Notice.kind).toBe("changed");
    expect(v2Notice.activity).toBe(true);

    // (c) `POST /cancel` notifies `watch: { asks: true }` for the targeted user and `404` when source was removed.
    const askWatcher = await createUser(env.kernel, "cancel-ask-user");
    const askWatcherSession = await makeSessionFor(env.atom, askWatcher);
    const askWs = new WsClient(wsUrl, { cookie: askWatcherSession.cookie, origin: env.atom.origin });
    await askWs.opened;
    askWs.send({ guard: askWatcherSession.guard, watch: { asks: true } });
    expect((await askWs.next()).kind).toBe("ready");
    const addrForCancel = (await http(env.atom, "POST", A, {
      token: adminToken,
      body: { parent_id: env.host, doc: { name: "cancel-ask", type: "gateway.address", serves: { flow: { of: PKG, version: "1.0.0", flow: "steps" } } } },
    })).body.id as Id;
    const askRun = await http(env.atom, "POST", "/cancel-ask", {
      host: "site.example.test",
      token: adminToken,
      body: {
        legs: [{ wait: { for: ["ok"], ask: { of: [`user:${askWatcher}`], say: "Cancel me", answers: [{ name: "ok", label: "OK" }] } } }],
      },
    });
    expect(askRun.status).toBe(202);
    expect((await askWs.next()).asks).toBe(true);
    expect((await http(env.atom, "POST", `/api/v1/runs/${askRun.body.run.id}/cancel`, { session: adminSession })).status).toBe(200);
    expect((await askWs.next()).asks).toBe(true);

    // Removing the source atom causes `POST /cancel` on its active run to return 404 atom.not_found!
    const runToOrphan = await http(env.atom, "POST", "/cancel-ask", {
      host: "site.example.test",
      token: adminToken,
      body: { legs: [{ wait: { for: ["ok"] } }] },
    });
    await env.kernel.transaction(tx => tx.remove(addrForCancel));
    expect((await http(env.atom, "POST", `/api/v1/runs/${runToOrphan.body.run.id}/cancel`, { session: adminSession })).status).toBe(404);

    // (d) `runs:*` mark notifies watcher with `atom.get` on entry, and closing RBAC list on registry entry notifies inherited reader!
    const regWatcher = await createUser(env.kernel, "reg-watcher");
    const scopeId = await env.kernel.reading(async tx => (await tx.place(env.entry))!.parent_id!);
    await grantRole(env.kernel, scopeId, regWatcher, "role/viewer");
    const regWatcherSession = await makeSessionFor(env.atom, regWatcher);
    const regWs = new WsClient(wsUrl, { cookie: regWatcherSession.cookie, origin: env.atom.origin });
    await regWs.opened;
    regWs.send({ guard: regWatcherSession.guard, watch: { activity: true } });
    expect((await regWs.next()).kind).toBe("ready");
    // Updating `runs:1.0.0` mark (changing `flows` so F2 writes a change!) notifies `regWatcher`!
    expect((await http(env.atom, "PUT", `${R}/${PKG}/1.0.0/runs`, {
      token: adminToken,
      body: { runs: true, file: FILE, flows: ["steps", "slow"], direct: true },
    })).status).toBe(200);
    expect((await regWs.next()).activity).toBe(true);
    await new Promise(r => setTimeout(r, 350));
    // Creating a closing grant list on `env.entry` notifies `regWatcher` (inherited access from registry)!
    await env.kernel.transaction(async tx => {
      const rbac = (await tx.byUrn("rbac"))!;
      await tx.create({ parent_id: rbac.id, doc: { name: env.entry, type: "atom.rbac" } });
    });
    expect((await regWs.next()).activity).toBe(true);
    regWs.close();
    v2Ws.close();
    askWs.close();
  }, 15_000);
});
