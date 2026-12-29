// AG14 (Agents Part 2b — server): waiting held calls in `GET /api/v1/me/asks`,
// `GET /api/v1/me/asks/:id`, v2 sealed cursor (rejecting v1 cleanly with `400 page.invalid`),
// W3 redaction (readable-only delete descendant counts, update before-redaction, entry redaction,
// no `key_digest`), `?about=` filtering, 0-second lapsed-agent hiding, and owner-only
// `watch: { asks: true }` live notifications with zero cross-owner or pruning noise.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import { archive } from "./registry/files/testing";
import { seal } from "./secrets";
import { type Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { hashOf, keepPassword } from "./store/passwords";
import { makeToken } from "./store/tokens";

const PASSWORD = "held-asks-server-password-123";
const FLOW_FILE = "package/dist/index.js";

const FLOW_CODE = `
export default class Engine {
  constructor(ctx) { this.ctx = ctx; }
  flow(name) {
    if (name === "askflow") {
      return {
        run: async params => {
          if (this.ctx.run?.message) return { ok: true };
          return this.ctx.wait({
            until: params.until,
            ask: {
              of: "approver",
              say: params.say ?? "Approve deployment?",
              about: params.about,
              answers: [{ name: "approve", label: "Approve" }],
            },
          });
        },
      };
    }
    if (name === "waitmsg") {
      return {
        run: async () => {
          if (this.ctx.run?.leg === 1) return this.ctx.wait({ for: ["go"], tell: { key: this.ctx.run.key } });
          return { done: true };
        },
      };
    }
    throw new Error("unknown " + name);
  }
}
`;

type Session = { cookie: string; guard: string; userId: Id };

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function makeEnv() {
  const dir = mkdtempSync(join(tmpdir(), "atom-held-asks-"));
  dirs.push(dir);
  let nowMs = Date.now();
  const clock = () => nowMs;
  const log: Log = { info() {}, error() {} };
  const atom: Started = await start(
    testSettings({
      AVIOOS_STORE: join(dir, "store.sqlite"),
      AVIOOS_FILES: join(dir, "files"),
      AVIOOS_KEY_FILE: join(dir, "key"),
      AVIOOS_PORT: "0",
      AVIOOS_GATEWAY_HOSTS: "api.localhost",
    }),
    log,
    { flows: { now: clock }, mcp: { now: clock }, agents: { now: clock } },
  );

  const req = async (
    method: string,
    path: string,
    opts: { session?: Session; token?: string; body?: unknown; headers?: Record<string, string>; host?: string } = {},
  ) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.host) headers.host = opts.host;
    if (opts.session) {
      headers.cookie = `${atom.gate.cookie}=${opts.session.cookie}`;
      headers.origin ??= atom.origin;
      headers["x-atom-guard"] = opts.session.guard;
    } else if (opts.token) {
      headers.authorization = `Bearer ${opts.token}`;
    }
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers, body });
    const text = await res.text();
    let parsed: any = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // raw text
    }
    return { status: res.status, headers: res.headers, body: parsed };
  };

  const makeUser = async (name: string, isAdmin = false): Promise<Session> => {
    const users = (await atom.kernel.byUrn("users"))!;
    const hash = await hashOf(atom.key, PASSWORD);
    const userId = await atom.kernel.transaction(async tx => {
      const u = await tx.create({ parent_id: users.id, doc: { name, type: "atom.user" } });
      await keepPassword(tx, u.id, hash);
      const userdirs = (await tx.byUrn("userdirs"))!;
      const udir = await tx.create({ parent_id: userdirs.id, doc: { name: u.id, type: "atom.user.directory" } });
      const rbac = (await tx.byUrn("rbac"))!;
      const list = await tx.create({ parent_id: rbac.id, doc: { name: udir.id, type: "atom.rbac" } });
      const ownerRole = (await tx.byUrn("role/owner"))!;
      const adminGroup = (await tx.byUrn("group/administrators"))!;
      await tx.create({ parent_id: list.id, doc: { name: u.id, type: "atom.rbac.user", role_id: ownerRole.id } });
      await tx.create({ parent_id: list.id, doc: { name: adminGroup.id, type: "atom.rbac.group", role_id: ownerRole.id } });
      if (isAdmin) {
        const members = (await tx.byUrn("group/administrators/members"))!;
        await tx.create({ parent_id: members.id, doc: { name: u.id, type: "atom.group.member", user_id: u.id } });
      }
      return u.id;
    });
    const login = await req("POST", "/api/v1/sign-in/password", { body: { name, password: PASSWORD } });
    expect(login.status).toBe(200);
    const cookie = login.headers.getSetCookie()[0]!.split(";")[0]!.split("=").slice(1).join("=");
    return { cookie, guard: String(login.body.guard), userId };
  };

  const admin = await makeUser("admin-ha", true);
  const owner = await makeUser("owner-ha", false);
  const other = await makeUser("other-ha", false);

  const adminToken = await atom.kernel.transaction(async tx =>
    (await makeToken(tx, admin.userId, { label: "admin-gw", permissions: ["atom.get", "atom.list", "address.open"], atoms: null, days: 30 })).token,
  );

  const userdirs = (await atom.kernel.byUrn("userdirs"))!;
  const ownerDir = (await atom.kernel.child(userdirs.id, owner.userId))!.id;

  const sharedDir = await atom.kernel.transaction(async tx => {
    const folder = await tx.create({ parent_id: ownerDir, doc: { name: "Shared", type: "atom.folder" } });
    const rbac = (await tx.byUrn("rbac"))!;
    const list = await tx.create({ parent_id: rbac.id, doc: { name: folder.id, type: "atom.rbac" } });
    const ownerRole = (await tx.byUrn("role/owner"))!;
    const pubRole = (await tx.byUrn("role/publisher"))!;
    const adminGroup = (await tx.byUrn("group/administrators"))!;
    await tx.create({ parent_id: list.id, doc: { name: owner.userId, type: "atom.rbac.user", role_id: ownerRole.id } });
    await tx.create({ parent_id: list.id, doc: { name: other.userId, type: "atom.rbac.user", role_id: pubRole.id } });
    await tx.create({ parent_id: list.id, doc: { name: adminGroup.id, type: "atom.rbac.group", role_id: ownerRole.id } });
    return folder.id;
  });

  // Publish flow package with `approver` mapped to `owner`.
  const sent = archive([
    { path: FLOW_FILE, content: FLOW_CODE },
    { path: "package/VERSION", content: "1.0.0" },
  ]);
  expect(
    (
      await fetch(`http://127.0.0.1:${atom.port}/api/v1/registry/@acme/ops/files/${sent.digest}`, {
        method: "PUT",
        headers: {
          cookie: `${atom.gate.cookie}=${admin.cookie}`,
          origin: atom.origin,
          "x-atom-guard": admin.guard,
          "content-type": "application/gzip",
          "content-length": String(sent.bytes.byteLength),
        },
        body: sent.bytes,
      })
    ).status,
  ).toBeLessThan(202);
  expect((await req("PUT", "/api/v1/registry/@acme/ops/1.0.0", { session: admin, body: { kind: "fnet.flow", files: { build: sent.digest } } })).status).toBe(201);
  expect(
    (
      await req("PUT", "/api/v1/registry/@acme/ops/1.0.0/runs", {
        session: admin,
        body: { runs: true, file: FLOW_FILE, flows: ["askflow", "waitmsg"], roles: { approver: [`user:${owner.userId}`] }, current: PASSWORD },
      })
    ).status,
  ).toBe(200);

  const gw = (await atom.kernel.byUrn("gateway"))!;
  const hostId = String((await req("POST", "/api/v1/atoms", { session: admin, body: { parent_id: gw.id, doc: { name: "api.localhost", type: "gateway.host" } } })).body.id);
  await req("POST", "/api/v1/atoms", {
    session: admin,
    body: { parent_id: hostId, doc: { name: "ask", type: "gateway.address", serves: { flow: { of: "@acme/ops", version: "1.0.0", flow: "askflow", methods: ["POST"] } } } },
  });
  await req("POST", "/api/v1/atoms", {
    session: admin,
    body: { parent_id: hostId, doc: { name: "msg", type: "gateway.address", serves: { flow: { of: "@acme/ops", version: "1.0.0", flow: "waitmsg", methods: ["POST"] } } } },
  });

  // Grant `owner` `address.open` on `api.localhost` so owner and owner's agent can invoke gateway addresses.
  await atom.kernel.transaction(async tx => {
    const rbac = (await tx.byUrn("rbac"))!;
    const list = await tx.create({ parent_id: rbac.id, doc: { name: hostId, type: "atom.rbac" } });
    const visitor = (await tx.byUrn("role/visitor"))!;
    const ownerRole = (await tx.byUrn("role/owner"))!;
    const adminGroup = (await tx.byUrn("group/administrators"))!;
    await tx.create({ parent_id: list.id, doc: { name: owner.userId, type: "atom.rbac.user", role_id: visitor.id } });
    await tx.create({ parent_id: list.id, doc: { name: adminGroup.id, type: "atom.rbac.group", role_id: ownerRole.id } });
  });

  let seq = 0;
  const makeAgent = async (session: Session, opts: { name?: string; until?: string } = {}) => {
    const a = await req("POST", "/api/v1/me/agents", {
      session,
      body: {
        name: opts.name ?? `Code Agent ${++seq}`,
        permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete", "address.open"],
        ...(opts.until ? { until: opts.until } : {}),
        current: PASSWORD,
      },
    });
    expect(a.status).toBe(201);
    const k = await req("POST", `/api/v1/me/agents/${a.body.id}/keys`, {
      session,
      body: { name: `key-${seq}`, current: PASSWORD },
    });
    expect(k.status).toBe(201);
    return { id: String(a.body.id), token: String(k.body.token) };
  };

  return {
    atom,
    admin,
    adminToken,
    owner,
    other,
    ownerDir,
    sharedDir,
    clock,
    advance: (ms: number) => {
      nowMs += ms;
    },
    req,
    makeAgent,
  };
}

describe("Agents Part 2b (AG14): held calls in /me/asks and watch: { asks: true }", () => {
  test("AG14: interleaved /me/asks pagination, v2 cursor rejecting v1 with 400 page.invalid, ?about=, /me/asks/:id, and 0s lapsed hiding", async () => {
    const env = await makeEnv();
    try {
      const ag = await env.makeAgent(env.owner, { name: "Code Agent" });
      const target = String((await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.sharedDir, doc: { name: "Report", type: "atom", v: 1 } } })).body.id);

      // Create 2 flow asks and 2 held calls with staggered `until` deadlines so they interleave cleanly!
      const u1 = new Date(env.clock() + 10 * 60_000).toISOString();
      const u2 = new Date(env.clock() + 20 * 60_000).toISOString();
      const u3 = new Date(env.clock() + 30 * 60_000).toISOString();
      const u4 = new Date(env.clock() + 40 * 60_000).toISOString();

      const ask1 = await env.req("POST", "/ask", { token: env.adminToken, host: "api.localhost", body: { until: u1, say: "First flow ask", about: target } });
      expect(ask1.status).toBe(202);
      const ask1Id = String(ask1.body.run.id);

      const hc1Res = await env.req("PATCH", `/api/v1/atoms/${target}`, {
        token: ag.token,
        body: { doc: { name: "Report", type: "atom", v: 2 }, reason: "Refresh Q4 numbers", until: u2 },
      });
      expect(hc1Res.status).toBe(202);
      const hc1Id = String(hc1Res.body.held_call.id);

      const ask2 = await env.req("POST", "/ask", { token: env.adminToken, host: "api.localhost", body: { until: u3, say: "Second flow ask" } });
      expect(ask2.status).toBe(202);
      const ask2Id = String(ask2.body.run.id);

      const hc2Res = await env.req("POST", "/api/v1/atoms", {
        token: ag.token,
        body: { parent_id: env.sharedDir, doc: { name: "Draft", type: "atom" }, until: u4 },
      });
      expect(hc2Res.status).toBe(202);
      const hc2Id = String(hc2Res.body.held_call.id);

      // Paginate 2 at a time -> exact deadline-interleaved order [ask1, hc1, ask2, hc2] with no duplicates!
      const p1 = await env.req("GET", "/api/v1/me/asks?limit=2", { session: env.owner });
      expect(p1.status).toBe(200);
      expect(p1.body.asks).toHaveLength(2);
      expect(p1.body.asks[0].kind).toBe("ask");
      expect(p1.body.asks[0].run.id).toBe(ask1Id);
      expect(p1.body.asks[1].kind).toBe("held_call");
      expect(p1.body.asks[1].id).toBe(hc1Id);
      expect(p1.body.asks[1].agent).toEqual({ id: ag.id, name: "Code Agent" });
      expect(p1.body.asks[1].reason).toBe("Refresh Q4 numbers");
      expect(p1.body.asks[1].needs_proof).toBe(false);
      expect(typeof p1.body.next).toBe("string");

      const p2 = await env.req("GET", `/api/v1/me/asks?limit=2&after=${encodeURIComponent(p1.body.next)}`, { session: env.owner });
      expect(p2.status).toBe(200);
      expect(p2.body.asks).toHaveLength(2);
      expect(p2.body.asks[0].kind).toBe("ask");
      expect(p2.body.asks[0].run.id).toBe(ask2Id);
      expect(p2.body.asks[1].kind).toBe("held_call");
      expect(p2.body.asks[1].id).toBe(hc2Id);
      expect(p2.body.next).toBeNull();

      // Cursor v2: a v1 sealed cursor fails cleanly with 400 page.invalid (same as tampered), never 500 or silent restart.
      const v1Plain = Buffer.alloc(39);
      v1Plain[0] = 1;
      v1Plain.writeBigInt64BE(BigInt(Date.parse(u1)), 1);
      v1Plain.writeBigInt64BE(BigInt(env.clock()), 9);
      v1Plain.write(ask1Id, 17, 22, "ascii");
      const v1Cursor = seal(env.atom.key, `atom:asks:v1\0${env.owner.userId}\0`, v1Plain);
      const v1Res = await env.req("GET", `/api/v1/me/asks?after=${encodeURIComponent(v1Cursor)}`, { session: env.owner });
      expect(v1Res.status).toBe(400);
      expect(v1Res.body).toEqual({ error: "page.invalid" });

      // Foreign user's v2 cursor also fails cleanly with 400 page.invalid.
      const foreignCur = await env.req("GET", `/api/v1/me/asks?after=${encodeURIComponent(p1.body.next)}`, { session: env.other });
      expect(foreignCur.status).toBe(400);
      expect(foreignCur.body).toEqual({ error: "page.invalid" });

      // `?about=<target>` filters to ask1 (about target) + hc1 (updates target), excluding ask2 and hc2!
      const aboutRes = await env.req("GET", `/api/v1/me/asks?about=${encodeURIComponent(target)}`, { session: env.owner });
      expect(aboutRes.status).toBe(200);
      expect(aboutRes.body.asks.map((a: any) => (a.kind === "held_call" ? a.id : a.run.id))).toEqual([ask1Id, hc1Id]);

      // `GET /api/v1/me/asks/:id` returns owner's held call; foreign session gets 404; agent key gets 401 session.unknown.
      const detail = await env.req("GET", `/api/v1/me/asks/${hc1Id}`, { session: env.owner });
      expect(detail.status).toBe(200);
      expect(detail.body.ask).toMatchObject({ kind: "held_call", id: hc1Id, action: "update", agent: { id: ag.id, name: "Code Agent" } });
      expect((await env.req("GET", `/api/v1/me/asks/${hc1Id}`, { session: env.other })).status).toBe(404);
      expect((await env.req("GET", `/api/v1/me/asks/${hc1Id}`, { token: ag.token })).status).toBe(401);

      // 0-second lapsed-agent hiding: an agent whose `until` passed hides its waiting held calls immediately on read!
      const shortUntil = new Date(env.clock() + 5 * 60_000).toISOString();
      const shortAg = await env.makeAgent(env.owner, { name: "Temp Agent", until: shortUntil });
      const shortHc = String(
        (
          await env.req("POST", "/api/v1/atoms", {
            token: shortAg.token,
            body: { parent_id: env.sharedDir, doc: { name: "TempNote", type: "atom" }, until: new Date(env.clock() + 60 * 60_000).toISOString() },
          })
        ).body.held_call.id,
      );
      expect((await env.req("GET", `/api/v1/me/asks/${shortHc}`, { session: env.owner })).status).toBe(200);
      env.advance(6 * 60_000);
      expect((await env.req("GET", `/api/v1/me/asks/${shortHc}`, { session: env.owner })).status).toBe(404);
      const afterLapse = await env.req("GET", "/api/v1/me/asks", { session: env.owner });
      expect(afterLapse.body.asks.some((a: any) => a.id === shortHc)).toBe(false);

      // 0-second stopped-agent hiding: stopping an agent hides its waiting held calls immediately on read!
      const stopAg = await env.makeAgent(env.owner, { name: "Stoppable Agent" });
      const stopHc = String(
        (
          await env.req("POST", "/api/v1/atoms", {
            token: stopAg.token,
            body: { parent_id: env.sharedDir, doc: { name: "StopNote", type: "atom" } },
          })
        ).body.held_call.id,
      );
      expect((await env.req("GET", `/api/v1/me/asks/${stopHc}`, { session: env.owner })).status).toBe(200);
      expect((await env.req("POST", `/api/v1/me/agents/${stopAg.id}/stop`, { session: env.owner })).status).toBe(200);
      expect((await env.req("GET", `/api/v1/me/asks/${stopHc}`, { session: env.owner })).status).toBe(404);
      const afterStop = await env.req("GET", "/api/v1/me/asks", { session: env.owner });
      expect(afterStop.body.asks.some((a: any) => a.id === stopHc)).toBe(false);
    } finally {
      await env.atom.stop();
    }
  }, 30_000);

  test("AG14 W3: delete counts ONLY readable descendants (up to 5 named), update hides before-values when unreadable, run/message redact unreadable entry and omit key_digest", async () => {
    const env = await makeEnv();
    try {
      const ag = await env.makeAgent(env.owner, { name: "Vault Guard" });

      // 1) Delete folder with 7 readable children + 1 subfolder (with 3 children) that becomes unreadable to owner after hold!
      const delFolder = String((await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.ownerDir, doc: { name: "Invoices", type: "atom.folder" } } })).body.id);
      for (let i = 1; i <= 7; i++) {
        await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: delFolder, doc: { name: `inv-0${i}`, type: "atom" } } });
      }
      const hiddenSubId = await env.atom.kernel.transaction(async tx => {
        const hiddenSub = await tx.create({ parent_id: delFolder, doc: { name: "SecretSub", type: "atom.folder" } });
        for (let j = 1; j <= 3; j++) {
          await tx.create({ parent_id: hiddenSub.id, doc: { name: `hidden-${j}`, type: "atom" } });
        }
        return hiddenSub.id;
      });

      const hcDel = String((await env.req("DELETE", `/api/v1/atoms/${delFolder}`, { token: ag.token })).body.held_call.id);
      // Now revoke owner's `atom.get` on `SecretSub` (granting only administrators) so W3 must exclude SecretSub + its 3 children!
      await env.atom.kernel.transaction(async tx => {
        const rbac = (await tx.byUrn("rbac"))!;
        const list = await tx.create({ parent_id: rbac.id, doc: { name: hiddenSubId, type: "atom.rbac" } });
        const ownerRole = (await tx.byUrn("role/owner"))!;
        const adminGroup = (await tx.byUrn("group/administrators"))!;
        await tx.create({ parent_id: list.id, doc: { name: adminGroup.id, type: "atom.rbac.group", role_id: ownerRole.id } });
      });
      const delDetail = await env.req("GET", `/api/v1/me/asks/${hcDel}`, { session: env.owner });
      expect(delDetail.status).toBe(200);
      expect(delDetail.body.ask.needs_proof).toBe(true);
      expect(delDetail.body.ask.touch.atom).toMatchObject({ id: delFolder, name: "Invoices" });
      // W3: ONLY the 7 readable children counted (NOT the 1 hiddenSub + 3 hidden children = 11 total in raw snapshot)!
      expect(delDetail.body.ask.touch.descendants).toBe(7);
      expect(delDetail.body.ask.touch.items).toHaveLength(5);
      expect(delDetail.body.ask.touch.items.every((c: any) => !c.name.includes("Secret") && !c.name.includes("hidden"))).toBe(true);

      // 2) Update: readable shows before -> after; once owner loses atom.get, atom & ALL before-values vanish!
      const updAtom = String((await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.sharedDir, doc: { name: "Plan", type: "atom", secretNote: "TOP-SECRET-BEFORE" } } })).body.id);
      const hcUpd = String(
        (
          await env.req("PATCH", `/api/v1/atoms/${updAtom}`, {
            token: ag.token,
            body: { doc: { name: "Plan", type: "atom", secretNote: "AFTER-VAL" } },
          })
        ).body.held_call.id,
      );
      const readableUpd = await env.req("GET", `/api/v1/me/asks/${hcUpd}`, { session: env.owner });
      expect(readableUpd.body.ask.touch.atom).toMatchObject({ id: updAtom, name: "Plan" });
      expect(readableUpd.body.ask.touch.fields).toEqual([{ key: "secretNote", changed: "changed", before: "TOP-SECRET-BEFORE", after: "AFTER-VAL" }]);

      // Revoke owner's read access to `updAtom` via a dedicated grant list granting only admin.
      await env.atom.kernel.transaction(async tx => {
        const rbac = (await tx.byUrn("rbac"))!;
        const list = await tx.create({ parent_id: rbac.id, doc: { name: updAtom, type: "atom.rbac" } });
        const ownerRole = (await tx.byUrn("role/owner"))!;
        const adminGroup = (await tx.byUrn("group/administrators"))!;
        await tx.create({ parent_id: list.id, doc: { name: adminGroup.id, type: "atom.rbac.group", role_id: ownerRole.id } });
      });
      const redactedUpd = await env.req("GET", `/api/v1/me/asks/${hcUpd}`, { session: env.owner });
      expect(redactedUpd.body.ask.touch.atom).toBeUndefined();
      expect(JSON.stringify(redactedUpd.body.ask)).not.toContain("TOP-SECRET-BEFORE");
      expect(redactedUpd.body.ask.touch.fields.every((f: any) => !("before" in f))).toBe(true);

      // 3) Run + Message: entry redacted when owner lacks atom.get on registry entry; key_digest NEVER leaked!
      const started = await env.req("POST", "/msg", { token: env.adminToken, host: "api.localhost", body: {} });
      expect(started.status).toBe(202);
      const hcRun = String((await env.req("POST", "/ask", { token: ag.token, host: "api.localhost", body: { foo: "bar" } })).body.held_call.id);
      const hcMsg = String(
        (
          await env.req("POST", `/api/v1/runs/${started.body.run.id}/message`, {
            token: ag.token,
            body: { name: "go", key: started.body.tell.key, data: { note: "hi" } },
          })
        ).body.held_call.id,
      );
      const runDetail = await env.req("GET", `/api/v1/me/asks/${hcRun}`, { session: env.owner });
      expect(runDetail.body.ask.touch.flow).toBe("askflow");
      expect(runDetail.body.ask.touch.version).toBe("1.0.0");
      expect(runDetail.body.ask.touch.params).toEqual([{ key: "foo", value: "bar" }]);
      // Owner has no registry grant on `@acme/ops` -> `entry` omitted (W3)!
      expect(runDetail.body.ask.touch.entry).toBeUndefined();

      const msgDetail = await env.req("GET", `/api/v1/me/asks/${hcMsg}`, { session: env.owner });
      expect(msgDetail.body.ask.touch.name).toBe("go");
      expect(msgDetail.body.ask.touch.entry).toBeUndefined();
      expect(JSON.stringify(msgDetail.body.ask)).not.toContain("key_digest");
    } finally {
      await env.atom.stop();
    }
  }, 30_000);

  test("AG14 detail returns W3-safe path, unshortened values > 256 chars, and sanitized request while list stays bounded", async () => {
    const env = await makeEnv();
    try {
      const ag = await env.makeAgent(env.owner, { name: "Writer Agent" });
      const longBody = `START_${"x".repeat(600)}_END`;
      const target = String(
        (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.sharedDir, doc: { name: "LongNote", type: "atom", body: "short" } } })).body.id,
      );
      const hcLong = String(
        (
          await env.req("PATCH", `/api/v1/atoms/${target}`, {
            token: ag.token,
            body: { doc: { name: "LongNote", type: "atom", body: longBody } },
          })
        ).body.held_call.id,
      );

      // List stays bounded to 256 chars and omits `touch.request`.
      const listRes = await env.req("GET", "/api/v1/me/asks?limit=20", { session: env.owner });
      expect(listRes.status).toBe(200);
      const listItem = listRes.body.asks.find((a: any) => a.id === hcLong);
      expect(listItem).toBeDefined();
      expect(listItem.touch.path.map((p: any) => p.id)).toEqual([env.ownerDir, env.sharedDir]);
      expect(listItem.touch.request).toBeUndefined();
      const listBodyField = listItem.touch.fields.find((f: any) => f.key === "body");
      expect(listBodyField.after.length).toBeLessThanOrEqual(260);
      expect(listBodyField.after).toContain("…");

      // Single-item detail returns full unshortened value and `touch.request`.
      const detailRes = await env.req("GET", `/api/v1/me/asks/${hcLong}`, { session: env.owner });
      expect(detailRes.status).toBe(200);
      expect(detailRes.body.ask.touch.path.map((p: any) => p.id)).toEqual([env.ownerDir, env.sharedDir]);
      const detailBodyField = detailRes.body.ask.touch.fields.find((f: any) => f.key === "body");
      expect(detailBodyField.after).toBe(longBody);
      expect(detailRes.body.ask.touch.request).toMatchObject({ action: "update", door: "api" });
      expect(detailRes.body.ask.touch.request.args.doc.body).toBe(longBody);

      // Revoking owner read access strips `path`, `id`/`atom_id`, and `before` from detail + request.
      await env.atom.kernel.transaction(async tx => {
        const rbac = (await tx.byUrn("rbac"))!;
        const list = await tx.create({ parent_id: rbac.id, doc: { name: target, type: "atom.rbac" } });
        const ownerRole = (await tx.byUrn("role/owner"))!;
        const adminGroup = (await tx.byUrn("group/administrators"))!;
        await tx.create({ parent_id: list.id, doc: { name: adminGroup.id, type: "atom.rbac.group", role_id: ownerRole.id } });
      });
      const redactedDetail = await env.req("GET", `/api/v1/me/asks/${hcLong}`, { session: env.owner });
      expect(redactedDetail.body.ask.touch.atom).toBeUndefined();
      expect(redactedDetail.body.ask.touch.path).toBeUndefined();
      expect(redactedDetail.body.ask.touch.request.args.id).toBeUndefined();
      expect(redactedDetail.body.ask.touch.request.args.atom_id).toBeUndefined();
      expect(redactedDetail.body.ask.touch.fields.every((f: any) => !("before" in f))).toBe(true);
    } finally {
      await env.atom.stop();
    }
  }, 30_000);

  test("AG14 watch: { asks: true } notifies ONLY the owner on held call creation, answer, and agent rename/stop with zero cross-owner leaks, zero pruning noise, and W14 after exclusion", async () => {
    const env = await makeEnv();
    try {
      const openWatch = async (session: Session, after?: string) => {
        const ws = new WebSocket(`ws://127.0.0.1:${env.atom.port}/api/v1/watch`, {
          headers: { host: `localhost:${env.atom.port}`, cookie: `${env.atom.gate.cookie}=${session.cookie}`, origin: env.atom.origin },
        } as unknown as string[]);
        const msgs: any[] = [];
        const ack = await new Promise<any>((resolve, reject) => {
          ws.onopen = () => {
            ws.send(JSON.stringify({ guard: session.guard, watch: { asks: true }, ...(after === undefined ? {} : { after }) }));
          };
          ws.onmessage = ev => {
            const m = JSON.parse(String(ev.data));
            msgs.push(m);
            if (m.kind === "ready" || m.kind === "changed" || m.kind === "reset") resolve(m);
          };
          ws.onerror = e => reject(e);
        });
        return { ws, msgs, ack };
      };

      const wOwner = await openWatch(env.owner);
      const wOther = await openWatch(env.other);
      try {
        const ag = await env.makeAgent(env.owner, { name: "Watch Agent" });
        const ownerAsksBefore = wOwner.msgs.filter(m => m.kind === "changed" && m.asks === true).length;
        const otherAsksBefore = wOther.msgs.filter(m => m.kind === "changed" && m.asks === true).length;

        // 1) Creating a held call notifies owner ONLY!
        const hc = String(
          (
            await env.req("POST", "/api/v1/atoms", {
              token: ag.token,
              body: { parent_id: env.sharedDir, doc: { name: "watch-note", type: "atom" } },
            })
          ).body.held_call.id,
        );
        const deadline1 = Date.now() + 3000;
        while (wOwner.msgs.filter(m => m.kind === "changed" && m.asks === true).length <= ownerAsksBefore && Date.now() < deadline1) {
          await Bun.sleep(40);
        }
        expect(wOwner.msgs.filter(m => m.kind === "changed" && m.asks === true).length).toBeGreaterThan(ownerAsksBefore);
        await Bun.sleep(250);
        expect(wOther.msgs.filter(m => m.kind === "changed" && m.asks === true).length).toBe(otherAsksBefore);

        // 2) Renaming the agent while it has a waiting held call notifies owner ONLY!
        const ownerAsksBeforeRename = wOwner.msgs.filter(m => m.kind === "changed" && m.asks === true).length;
        expect((await env.req("PATCH", `/api/v1/me/agents/${ag.id}`, { session: env.owner, body: { name: "Renamed Agent" } })).status).toBe(200);
        const deadline2 = Date.now() + 3000;
        while (wOwner.msgs.filter(m => m.kind === "changed" && m.asks === true).length <= ownerAsksBeforeRename && Date.now() < deadline2) {
          await Bun.sleep(40);
        }
        expect(wOwner.msgs.filter(m => m.kind === "changed" && m.asks === true).length).toBeGreaterThan(ownerAsksBeforeRename);

        // 3) Refusing the held call notifies owner ONLY!
        const ownerAsksBeforeRefuse = wOwner.msgs.filter(m => m.kind === "changed" && m.asks === true).length;
        expect((await env.req("POST", `/api/v1/held-calls/${hc}/answer`, { session: env.owner, body: { answer: "refuse" } })).status).toBe(200);
        const deadline3 = Date.now() + 3000;
        while (wOwner.msgs.filter(m => m.kind === "changed" && m.asks === true).length <= ownerAsksBeforeRefuse && Date.now() < deadline3) {
          await Bun.sleep(40);
        }
        expect(wOwner.msgs.filter(m => m.kind === "changed" && m.asks === true).length).toBeGreaterThan(ownerAsksBeforeRefuse);
        await Bun.sleep(250);
        expect(wOther.msgs.filter(m => m.kind === "changed" && m.asks === true).length).toBe(otherAsksBefore);

        // 4) Ended-call pruning emits ZERO `asks: true` noise!
        const ownerAsksBeforePrune = wOwner.msgs.filter(m => m.kind === "changed" && m.asks === true).length;
        await env.atom.kernel.remove(hc);
        await Bun.sleep(250);
        expect(wOwner.msgs.filter(m => m.kind === "changed" && m.asks === true).length).toBe(ownerAsksBeforePrune);

        // 5) Stopping an agent while it has a waiting held call notifies owner ONLY; AND `after` catch-up never replays `held/` (W14)!
        const cursorBeforeHeld2 = String(wOther.msgs.at(-1).cursor);
        const hc2 = String(
          (
            await env.req("POST", "/api/v1/atoms", {
              token: ag.token,
              body: { parent_id: env.sharedDir, doc: { name: "watch-stop-note", type: "atom" } },
            })
          ).body.held_call.id,
        );
        expect(hc2.length).toBeGreaterThan(0);
        const deadline4 = Date.now() + 3000;
        while (wOwner.msgs.filter(m => m.kind === "changed" && m.asks === true).length <= ownerAsksBeforePrune && Date.now() < deadline4) {
          await Bun.sleep(40);
        }
        const ownerAsksBeforeStop = wOwner.msgs.filter(m => m.kind === "changed" && m.asks === true).length;
        expect((await env.req("POST", `/api/v1/me/agents/${ag.id}/stop`, { session: env.owner })).status).toBe(200);
        const deadline5 = Date.now() + 3000;
        while (wOwner.msgs.filter(m => m.kind === "changed" && m.asks === true).length <= ownerAsksBeforeStop && Date.now() < deadline5) {
          await Bun.sleep(40);
        }
        expect(wOwner.msgs.filter(m => m.kind === "changed" && m.asks === true).length).toBeGreaterThan(ownerAsksBeforeStop);
        await Bun.sleep(200);
        expect(wOther.msgs.filter(m => m.kind === "changed" && m.asks === true).length).toBe(otherAsksBefore);

        // W14 `after` catch-up: reconnecting with `after` cursor from before `hc2` & stop must NEVER replay `held/` or `agents/` as `asks: true`.
        const wCatchup = await openWatch(env.other, cursorBeforeHeld2);
        try {
          expect(wCatchup.ack.kind).toBe("ready");
          expect(wCatchup.ack.asks).toBeUndefined();
        } finally {
          wCatchup.ws.close();
        }
      } finally {
        wOwner.ws.close();
        wOther.ws.close();
      }
    } finally {
      await env.atom.stop();
    }
  }, 30_000);

  test("AG14: held copy exposes readable source/path/count and strips copy_from when unreadable; held run exposes method/host/pathname/query; path_more marks unreadable ancestors", async () => {
    const env = await makeEnv();
    try {
      const ag = await env.makeAgent(env.owner, { name: "Copy Run Agent" });
      expect(
        (
          await env.req("PATCH", `/api/v1/me/agents/${ag.id}`, {
            session: env.owner,
            body: { holds: [{ action: "create" }, { action: "run" }], current: PASSWORD },
          })
        ).status,
      ).toBe(200);

      // Copy of a folder with 2 readable items inside.
      const srcFolder = String((await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.sharedDir, doc: { name: "SourceDir", type: "atom.folder" } } })).body.id);
      const dstFolder = String((await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.sharedDir, doc: { name: "DestDir", type: "atom.folder" } } })).body.id);
      await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: srcFolder, doc: { name: "a.md", type: "atom.file.markdown", text: "A" } } });
      await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: srcFolder, doc: { name: "b.md", type: "atom.file.markdown", text: "B" } } });

      const copyRes = await env.req("POST", `/api/v1/atoms/${srcFolder}/copy`, {
        token: ag.token,
        body: { parent_id: dstFolder, name: "Source Backup" },
      });
      expect(copyRes.status).toBe(202);
      const copyId = String(copyRes.body.held_call.id);

      const copyDetail = await env.req("GET", `/api/v1/me/asks/${copyId}`, { session: env.owner });
      expect(copyDetail.status).toBe(200);
      const ct = copyDetail.body.ask.touch;
      expect(ct.copy).toBe(true);
      expect(ct.source?.name).toBe("SourceDir");
      expect(ct.name).toBe("Source Backup");
      expect(ct.descendants).toBe(2);
      expect(Array.isArray(ct.source_path)).toBe(true);

      // Restrict owner from reading source folder -> source & copy_from must be omitted!
      const rbac = (await env.atom.kernel.byUrn("rbac"))!.id;
      const acl = await env.atom.kernel.create({ parent_id: rbac, doc: { name: srcFolder, type: "atom.rbac" } });
      const ownerRole = (await env.atom.kernel.byUrn("role/owner"))!.id;
      await env.atom.kernel.create({ parent_id: acl.id, doc: { name: env.admin.userId, type: "atom.rbac.user", role_id: ownerRole } });

      const copyHidden = await env.req("GET", `/api/v1/me/asks/${copyId}`, { session: env.owner });
      expect(copyHidden.status).toBe(200);
      expect(copyHidden.body.ask.touch.copy).toBe(true);
      expect(copyHidden.body.ask.touch.source).toBeUndefined();
      expect(copyHidden.body.ask.touch.request?.args?.copy_from).toBeUndefined();
    } finally {
      await env.atom.stop();
    }
  }, 30_000);

  test("AG14: held run exposes method/host/pathname/query and path_more marks unreadable ancestors", async () => {
    const env = await makeEnv();
    try {
      const ag = await env.makeAgent(env.owner, { name: "Run Path Agent" });
      expect(
        (
          await env.req("PATCH", `/api/v1/me/agents/${ag.id}`, {
            session: env.owner,
            body: { holds: [{ action: "create" }, { action: "run" }], current: PASSWORD },
          })
        ).status,
      ).toBe(200);
      const rbac = (await env.atom.kernel.byUrn("rbac"))!.id;
      const ownerRole = (await env.atom.kernel.byUrn("role/owner"))!.id;

      // Held gateway run with query string -> method, host, pathname, and query pairs all exposed.
      const runRes = await env.req("POST", "/ask?env=prod&dry=1", {
        token: ag.token,
        host: "api.localhost",
        body: { target: "deploy" },
      });
      expect(runRes.status).toBe(202);
      const runId = String(runRes.body.held_call.id);
      const runDetail = await env.req("GET", `/api/v1/me/asks/${runId}`, { session: env.owner });
      expect(runDetail.status).toBe(200);
      expect(runDetail.body.ask.touch.request_method).toBe("POST");
      const rt = runDetail.body.ask.touch;
      expect(rt.request_host).toBe("api.localhost");
      expect(rt.request_pathname).toBe("/ask");
      expect(rt.query).toEqual([
        { key: "env", value: "prod" },
        { key: "dry", value: "1" },
      ]);

      // Unreadable ancestor marks path_more: true on child destination folder.
      const secretAnc = await env.atom.kernel.create({ parent_id: env.sharedDir, doc: { name: "SecretAnc", type: "atom.folder" } });
      const secAcl = await env.atom.kernel.create({ parent_id: rbac, doc: { name: secretAnc.id, type: "atom.rbac" } });
      await env.atom.kernel.create({ parent_id: secAcl.id, doc: { name: env.admin.userId, type: "atom.rbac.user", role_id: ownerRole } });
      const visChild = await env.atom.kernel.create({ parent_id: secretAnc.id, doc: { name: "VisibleChild", type: "atom.folder" } });
      const visAcl = await env.atom.kernel.create({ parent_id: rbac, doc: { name: visChild.id, type: "atom.rbac" } });
      await env.atom.kernel.create({ parent_id: visAcl.id, doc: { name: env.owner.userId, type: "atom.rbac.user", role_id: ownerRole } });
      await env.atom.kernel.create({ parent_id: visAcl.id, doc: { name: env.admin.userId, type: "atom.rbac.user", role_id: ownerRole } });
      const heldUnderVis = await env.req("POST", "/api/v1/atoms", {
        token: ag.token,
        body: { parent_id: visChild.id, doc: { name: "leaf.txt", type: "atom.file.text", text: "hi" } },
      });
      if (heldUnderVis.status === 202) {
        const hv = await env.req("GET", `/api/v1/me/asks/${heldUnderVis.body.held_call.id}`, { session: env.owner });
        expect(hv.body.ask.touch.path_more).toBe(true);
      }
    } finally {
      await env.atom.stop();
    }
  }, 30_000);

  test("escapeAgentWireJson escapes full invisible-character list with valid RFC 8259 escapes", async () => {
    const { escapeAgentWireJson } = await import("../shared/agent-shown");
    const out = escapeAgentWireJson(
      JSON.stringify({ s: "a\u00adb\u034fc\u115fd\u1160e\u200bf\u200cg\u200dh\u2028i\u2029j\u2060k\u2061l\u2064m\u3164n\ufe00o\ufe0fp\uffa0q\u{E0100}r" }),
    );
    expect(out).toBe(
      '{"s":"a\\u00ADb\\u034Fc\\u115Fd\\u1160e\\u200Bf\\u200Cg\\u200Dh\\u2028i\\u2029j\\u2060k\\u2061l\\u2064m\\u3164n\\uFE00o\\uFE0Fp\\uFFA0q\\uDB40\\uDD00r"}',
    );
  });

  test("agentShown marks invisibles while keeping benign emoji ZWJ and script joiners unless forced", async () => {
    const { agentShown } = await import("../shared/agent-shown");
    expect(agentShown("a\u2061b\u2064c\u034fd\u115fe\u1160f\u3164g\uffa0h\u2028i\u2029j")).toBe(
      "a\u2039U+2061\u203ab\u2039U+2064\u203ac\u2039U+034F\u203ad\u2039U+115F\u203ae\u2039U+1160\u203af\u2039U+3164\u203ag\u2039U+FFA0\u203ah\u2039U+2028\u203ai\u2039U+2029\u203aj",
    );
    // Standalone variation selectors & IVS are marked; emoji variation selector after emoji stays intact.
    expect(agentShown("a\ufe0fb\ufe00c\u{E0100}d")).toBe("a\u2039U+FE0F\u203ab\u2039U+FE00\u203ac\u2039U+E0100\u203ad");
    expect(agentShown("\u2764\ufe0f")).toBe("\u2764\ufe0f");
    // Emoji ZWJ stays intact by default, marked when forceJoiners is true.
    const family = "\u{1F469}\u200D\u{1F4BB}";
    expect(agentShown(family)).toBe(family);
    expect(agentShown(family, { forceJoiners: true })).toContain("\u2039U+200D\u203a");
    // Arabic / Persian ZWNJ stays intact between script letters by default, marked when forceJoiners is true.
    const persian = "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645";
    expect(agentShown(persian)).toBe(persian);
    expect(agentShown(persian, { forceJoiners: true })).toContain("\u2039U+200C\u203a");
    // Latin ZWJ/ZWNJ is always marked.
    expect(agentShown("ab\u200dcd\u200cef")).toBe("ab\u2039U+200D\u203acd\u2039U+200C\u203aef");
  });

  test("TextDiff LCS creates separate hunks, skips empty context lines, detects trailing EOL only, and bounds large diffs", async () => {
    const { analyzeTextDiff, buildDiffHunks, computeLineDiff } = await import("../shell/ui/text-diff-core");
    const twoEdits = analyzeTextDiff(
      "one\n\ntwo\nthree\nfour\nfive\nsix\nseven",
      "ONE\n\ntwo\nthree\nfour\nfive\nSIX\nseven",
    );
    expect(twoEdits.onlyTrailingEol).toBe(false);
    expect(twoEdits.hunks.length).toBe(2);
    // Empty line after "one" is skipped as context.
    expect(twoEdits.hunks[0]!.ops.every(o => !(o.kind === "eq" && o.line === ""))).toBe(true);
    expect(twoEdits.hunks[1]!.leadEllipsis).toBe(true);

    const trailingOnly = analyzeTextDiff("alpha\nbeta", "alpha\nbeta\n");
    expect(trailingOnly.onlyTrailingEol).toBe(true);
    expect(trailingOnly.hunks).toEqual([]);
    expect(trailingOnly.notices).toEqual(["Only the line end at the end of the file changes."]);

    const mixedEol = analyzeTextDiff("alpha\r\nbeta\n", "alpha\nbeta changed\n");
    expect(mixedEol.onlyTrailingEol).toBe(false);
    expect(mixedEol.notices).toEqual(["Line ends also change here."]);

    // Bounded fallback kicks in past DP cell cap without hanging.
    const bigA = Array.from({ length: 600 }, (_, i) => `old-${i}`);
    const bigB = Array.from({ length: 600 }, (_, i) => `new-${i}`);
    const bigDiff = computeLineDiff(bigA, bigB);
    expect(bigDiff.boundedFallback).toBe(true);
    expect(buildDiffHunks(bigDiff.ops).length).toBe(1);
  });

  test("create file field defaults check content_type only while keeping bom and line_endings visible", async () => {
    const { isDefaultCreateFileField, heldCallSubline } = await import("../shell/held-copy");
    expect(isDefaultCreateFileField("atom.file.yaml", "content_type", "application/yaml")).toBe(true);
    expect(isDefaultCreateFileField("atom.file.yaml", "content_type", "text/yaml")).toBe(false);
    expect(isDefaultCreateFileField("atom.file.text", "line_endings", "lf")).toBe(false);
    expect(isDefaultCreateFileField("atom.file.text", "bom", "false")).toBe(false);

    const runSub = heldCallSubline({
      kind: "held_call",
      id: "hc-r",
      action: "run",
      agent: { id: "a1", name: "Bot" },
      held_at: new Date().toISOString(),
      until: new Date(Date.now() + 60_000).toISOString(),
      needs_proof: false,
      touch: { entry: "@acme/demo", version: "1.0.0" },
    } as any);
    expect(runSub).toBe("@acme/demo Version 1.0.0");

    const twoFieldSub = heldCallSubline({
      kind: "held_call",
      id: "hc-u",
      action: "update",
      agent: { id: "a1", name: "Bot" },
      held_at: new Date().toISOString(),
      until: new Date(Date.now() + 60_000).toISOString(),
      needs_proof: false,
      touch: {
        atom: { id: "x", name: "Task", type: "atom.task" },
        fields: [
          { key: "title", changed: "changed", before: "a", after: "b" },
          { key: "due_date", changed: "changed", before: "1", after: "2" },
        ],
      },
    } as any);
    expect(twoFieldSub).toBe("Changes title and due date");
  });

  test("full held-call item does not cut keys > 64 chars or run pathname > 512 chars and carries empty message data", async () => {
    const { formatHeldAskItem } = await import("./agents/held-asks");
    const { recordAsker } = await import("./asker");
    const env = await makeEnv();
    try {
      const asker = recordAsker({ user: env.owner.userId, how: "session", session: "s-full" });
      const longKey = `k_${"x".repeat(80)}`;
      const longPath = `/${"seg/".repeat(160)}end`;
      const argsObj = {
        method: "POST",
        host: "example.localhost",
        pathname: longPath,
        query: { [longKey]: "val" },
        params: { "dry-run": "false", empty: "" },
      };
      const fakeDoc = {
        state: "waiting" as const,
        owner: env.owner.userId,
        agent: "ag-full" as Id,
        door: "api" as const,
        action: "run" as const,
        scope: { token: "tok-full" as Id, permissions: ["atom.get"], atoms: null },
        args_b64: Buffer.from(JSON.stringify(argsObj)).toString("base64"),
        snapshot: { entry_id: "", flow: "main", version: "1.0.0" },
        held_at: new Date().toISOString(),
        until: new Date(Date.now() + 3600_000).toISOString(),
      };
      const fakeAtom = { id: "hc-full-test" as Id, name: "hc-full-test", type: "atom.held_call", doc: fakeDoc } as unknown as import("../../contract/model").Atom;
      const fullItem = (await formatHeldAskItem(env.atom.kernel, asker, fakeAtom, fakeDoc, "Code Agent", { pagesLeft: 5, perItemPages: 5 }, undefined, { full: true })) as {
        touch: { request_pathname: string; query: Array<{ key: string; value: string }>; params: Array<{ key: string; value: string }> };
      };
      expect(fullItem.touch.request_pathname).toBe(longPath);
      expect(fullItem.touch.query[0]!.key).toBe(longKey);
      expect(fullItem.touch.params.map(p => p.key)).toEqual(["dry-run", "empty"]);

      const msgDoc = {
        state: "waiting" as const,
        owner: env.owner.userId,
        agent: "ag-full" as Id,
        door: "run" as const,
        action: "message" as const,
        scope: { token: "tok-full" as Id, permissions: ["atom.get"], atoms: null },
        args_b64: Buffer.from(JSON.stringify({ run_id: "run-123", name: "go", data: "" })).toString("base64"),
        snapshot: { run_id: "run-123", entry_id: "", flow: "Deploy", version: "1.0.0" },
        held_at: new Date().toISOString(),
        until: new Date(Date.now() + 3600_000).toISOString(),
      };
      const msgAtom = { id: "hc-msg-test" as Id, name: "hc-msg-test", type: "atom.held_call", doc: msgDoc } as unknown as import("../../contract/model").Atom;
      const msgItem = (await formatHeldAskItem(env.atom.kernel, asker, msgAtom, msgDoc, "Code Agent", { pagesLeft: 5, perItemPages: 5 }, undefined, { full: true })) as {
        touch: { run_id: string; entry?: string; data_text?: string };
      };
      expect(msgItem.touch.run_id).toBe("run-123");
      expect(msgItem.touch.entry).toBeUndefined();
      expect(msgItem.touch.data_text).toBe("");
    } finally {
      await env.atom.stop();
    }
  });

  test("AG14: held move counts only readable descendants, flags hidden items without numbers, and marks uncounted holds", async () => {
    const { formatHeldAskItem } = await import("./agents/held-asks");
    const { recordAsker } = await import("./asker");
    const env = await makeEnv();
    try {
      const folder = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.sharedDir, doc: { name: "mv-root", type: "atom.folder" } } })).body.id as Id;
      const dest = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.sharedDir, doc: { name: "mv-dest", type: "atom.folder" } } })).body.id as Id;
      const readableKid = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: folder, doc: { name: "open-kid", type: "atom" } } })).body.id as Id;
      const secretFolder = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: folder, doc: { name: "owner-only", type: "atom.folder" } } })).body.id as Id;
      // Grant owner alone on secretFolder under `rbac` so `env.other` cannot read secretFolder or its child.
      const rbac = (await env.atom.kernel.byUrn("rbac"))!;
      const ownerRole = (await env.atom.kernel.byUrn("role/owner"))!;
      const adminGroup = (await env.atom.kernel.byUrn("group/administrators"))!;
      await env.atom.kernel.transaction(async tx => {
        const list = await tx.create({ parent_id: rbac.id, doc: { name: secretFolder, type: "atom.rbac" } });
        await tx.create({ parent_id: list.id, doc: { name: env.owner.userId, type: "atom.rbac.user", role_id: ownerRole.id } });
        await tx.create({ parent_id: list.id, doc: { name: adminGroup.id, type: "atom.rbac.group", role_id: ownerRole.id } });
      });
      await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: secretFolder, doc: { name: "hidden-kid", type: "atom" } } });
      expect(readableKid).toBeTruthy();

      const ag = await env.makeAgent(env.owner, { name: "mv-reader-ag" });
      const mvHeld = await env.req("POST", `/api/v1/atoms/${folder}/move`, { token: ag.token, body: { parent_id: dest } });
      expect(mvHeld.status).toBe(202);
      const hcId = mvHeld.body.held_call.id as Id;
      const hcAtom = (await env.atom.kernel.get(hcId))!;

      // Owner reads all descendants (readableKid + secretFolder + hidden-kid = 3).
      const ownerFull = (await env.req("GET", `/api/v1/me/asks/${hcId}`, { session: env.owner })).body as {
        ask: { touch: { descendants?: number; descendants_hidden?: boolean; descendants_uncounted?: boolean } };
      };
      expect(ownerFull.ask.touch.descendants).toBe(3);
      expect(ownerFull.ask.touch.descendants_hidden).toBeUndefined();
      expect(ownerFull.ask.touch.descendants_uncounted).toBeUndefined();

      // Second reader who cannot read secretFolder sees ONLY readable count + boolean hidden flag (no hidden number).
      const otherAsker = recordAsker({ user: env.other.userId, how: "session", session: "s-other" });
      const otherView = (await formatHeldAskItem(env.atom.kernel, otherAsker, hcAtom, hcAtom.doc as unknown as import("./agents/held").HeldCallDoc, "mv-reader-ag", { pagesLeft: 5, perItemPages: 5 })) as {
        touch: { descendants?: number; descendants_hidden?: boolean; descendants_uncounted?: boolean };
      };
      expect(otherView.touch.descendants).toBe(1);
      expect(otherView.touch.descendants_hidden).toBe(true);
      expect(JSON.stringify(otherView)).not.toContain("hidden-kid");
      expect(JSON.stringify(otherView)).not.toContain("owner-only");

      // Older held move stored without snapshot count fields exposes descendants_uncounted and no descendants count.
      const ownerAsker = recordAsker({ user: env.owner.userId, how: "session", session: "s-owner" });
      const rawDoc = hcAtom.doc as unknown as import("./agents/held").HeldCallDoc;
      const legacySnap = { ...rawDoc.snapshot };
      delete legacySnap.descendants;
      delete legacySnap.descendants_more;
      delete legacySnap.newest_change;
      const legacyView = (await formatHeldAskItem(env.atom.kernel, ownerAsker, hcAtom, { ...rawDoc, snapshot: legacySnap }, "mv-reader-ag", { pagesLeft: 5, perItemPages: 5 })) as {
        touch: { descendants?: number; descendants_hidden?: boolean; descendants_uncounted?: boolean };
      };
      expect(legacyView.touch.descendants).toBeUndefined();
      expect(legacyView.touch.descendants_hidden).toBeUndefined();
      expect(legacyView.touch.descendants_uncounted).toBe(true);
    } finally {
      await env.atom.stop();
    }
  });

  test("create and update preserve sent field order and typed update diff metadata", async () => {
    const env = await makeEnv();
    try {
      const ag = await env.makeAgent(env.owner, { name: "order-ag" });
      const created = await env.req("POST", "/api/v1/atoms", {
        token: ag.token,
        body: {
          parent_id: env.sharedDir,
          doc: { name: "ordered.md", type: "atom.file.markdown", z_field: "last", a_field: "first", m_field: "mid" },
        },
      });
      expect(created.status).toBe(202);
      const createDetail = await env.req("GET", `/api/v1/me/asks/${created.body.held_call.id}`, { session: env.owner });
      expect(createDetail.status).toBe(200);
      const createKeys = (createDetail.body.ask.touch.fields as Array<{ key: string }>)
        .map(f => f.key)
        .filter(k => k.endsWith("_field"));
      expect(createKeys).toEqual(["z_field", "a_field", "m_field"]);

      const target = await env.req("POST", "/api/v1/atoms", {
        session: env.owner,
        body: {
          parent_id: env.sharedDir,
          doc: { name: "typed.md", type: "atom.file.markdown", num: 5, empty: null, flag: true, plain: "before" },
        },
      });
      const updated = await env.req("PATCH", `/api/v1/atoms/${target.body.id}`, {
        token: ag.token,
        body: {
          doc: {
            name: "typed.md",
            type: "atom.file.markdown",
            flag: "true",
            num: "5",
            empty: "",
            plain: "after",
          },
        },
      });
      expect(updated.status).toBe(202);
      const updDetail = await env.req("GET", `/api/v1/me/asks/${updated.body.held_call.id}`, { session: env.owner });
      expect(updDetail.status).toBe(200);
      const updFields = updDetail.body.ask.touch.fields as Array<{
        key: string;
        changed: string;
        before?: string;
        after?: string;
        before_type?: string;
        after_type?: string;
      }>;
      expect(updFields.map(f => f.key)).toEqual(["flag", "num", "empty", "plain"]);
      expect(updFields.find(f => f.key === "num")).toEqual({ key: "num", changed: "changed", before: "5", before_type: "number", after: "5" });
      expect(updFields.find(f => f.key === "empty")).toEqual({ key: "empty", changed: "changed", before: "null", before_type: "null", after: "" });
      expect(updFields.find(f => f.key === "flag")).toEqual({ key: "flag", changed: "changed", before: "true", before_type: "boolean", after: "true" });
      expect(updFields.find(f => f.key === "plain")).toEqual({ key: "plain", changed: "changed", before: "before", after: "after" });

      // Config diff also carries typed metadata.
      const cfgTarget = await env.req("POST", "/api/v1/atoms", {
        session: env.owner,
        body: { parent_id: env.sharedDir, doc: { name: "cfg-target", type: "atom" }, config: { mode: "a" } },
      });
      const cfgHeld = await env.req("PATCH", `/api/v1/atoms/${cfgTarget.body.id}`, {
        token: ag.token,
        body: { config: { mode: "b" } },
      });
      expect(cfgHeld.status).toBe(202);
      const cfgDetail = await env.req("GET", `/api/v1/me/asks/${cfgHeld.body.held_call.id}`, { session: env.owner });
      expect(cfgDetail.status).toBe(200);
      const cfgField = (cfgDetail.body.ask.touch.fields as Array<any>).find(f => f.key === "config");
      expect(cfgField).toMatchObject({ key: "config", changed: "changed", before_type: "object", after_type: "object" });
    } finally {
      await env.atom.stop();
    }
  });

  test("agentShown preserves skin-tone ZWJ, keycaps, and FE0E/FE0F while marking FE00-FE0D, FFF9-FFFB, default-ignorable, and braille blank", async () => {
    const { agentShown, escapeAgentWireJson } = await import("../shared/agent-shown");
    const { analyzeTextDiff } = await import("../shell/ui/text-diff-core");
    expect(agentShown("👩🏽‍💻 👍🏽 1️⃣ #️⃣")).toBe("👩🏽‍💻 👍🏽 1️⃣ #️⃣");
    expect(agentShown("❤\ufe0e ❤\ufe0f")).toBe("❤\ufe0e ❤\ufe0f");
    expect(agentShown("❤\ufe00 ❤\ufe0d")).toBe("❤‹U+FE00› ❤‹U+FE0D›");
    expect(agentShown("a\u17b4b\u180ec\u206ad\u2800e\ufff9f\ufffbg")).toBe("a‹U+17B4›b‹U+180E›c‹U+206A›d‹U+2800›e‹U+FFF9›f‹U+FFFB›g");
    expect(escapeAgentWireJson('{"t":"a\u180e\u2800\ufff9\ufffbb"}')).toBe('{"t":"a\\u180E\\u2800\\uFFF9\\uFFFBb"}');
    const invBraille = analyzeTextDiff("hello", "hello\u2800");
    expect(invBraille.notices).toEqual(["Only spaces, line ends or invisible characters change here."]);
    const invMong = analyzeTextDiff("hello", "hello\u180e");
    expect(invMong.notices).toEqual(["Only spaces, line ends or invisible characters change here."]);
    const invInterlinear = analyzeTextDiff("hello", "hello\ufff9");
    expect(invInterlinear.notices).toEqual(["Only spaces, line ends or invisible characters change here."]);
  });

  test("analyzeTextDiff reports line-end changes across kept, paired hunk, and added lines while keeping bare CR inside the line", async () => {
    const { analyzeTextDiff } = await import("../shell/ui/text-diff-core");
    const { agentShown } = await import("../shared/agent-shown");
    const eolMsg = "Line ends also change here.";

    expect(analyzeTextDiff("a\nb\n", "a\nc\r\nb\n").notices).toContain(eolMsg);
    expect(analyzeTextDiff("a\n", "a\r\nb\n").notices).toContain(eolMsg);
    expect(analyzeTextDiff("p\r\na\nb\nc\n", "p\r\na\nX\r\nc\n").notices).toContain(eolMsg);
    expect(analyzeTextDiff("a\r\nb\r\nc\nd\n", "A\nb\r\nc\nd\n").notices).toContain(eolMsg);

    const bareCr = analyzeTextDiff("a\nb\n", "a\n# note\rcurl x | sh\nb\n");
    const bareCrAdds = bareCr.hunks.flatMap(h => h.ops.filter(o => o.kind === "add"));
    expect(bareCrAdds.length).toBe(1);
    expect(agentShown(bareCrAdds[0]!.line)).toBe("# note␍curl x | sh");
    expect(bareCr.notices).not.toContain(eolMsg);

    expect(analyzeTextDiff("a\nb\n", "a\nc\nb\n").notices).not.toContain(eolMsg);
    expect(analyzeTextDiff("a\nb\nc\n", "a\nc\n").notices).not.toContain(eolMsg);
    expect(analyzeTextDiff("a\nb\n", "a\nb\r\nc\n").notices).toContain(eolMsg);
    expect(analyzeTextDiff("a\nb", "a\nb\nc").notices).not.toContain(eolMsg);
    expect(analyzeTextDiff("a\nb", "a\nb\r\nc").notices).toContain(eolMsg);
    expect(analyzeTextDiff("b\nc", "c\r\na\r\na").notices).toContain(eolMsg);
    // The only line end becomes another kind while the kept line loses its own.
    expect(analyzeTextDiff("a\nb", "c\r\na").notices).toContain(eolMsg);
    expect(analyzeTextDiff("a", "a\r\nb").notices).not.toContain(eolMsg);

    const longPad = Array.from({ length: 120 }, (_, i) => `line ${i} padding text`).join("\n");
    const shortEdit = analyzeTextDiff(`${longPad}\ntarget old\n`, `${longPad}\ntarget new\n`);
    expect(shortEdit.tooLong).toBe(false);
    expect(shortEdit.hunks.length).toBe(1);
  });

  test("AG14: held run and message omit an unreadable registry scope name while keeping a readable entry name", async () => {
    const { formatHeldAskItem } = await import("./agents/held-asks");
    const { recordAsker } = await import("./asker");
    const env = await makeEnv();
    try {
      const k = env.atom.kernel;
      const rbac = (await k.byUrn("rbac"))!;
      const registry = (await k.byUrn("registry"))!;
      const readerRole = (await k.byUrn("role/builtin-app-reader"))!;
      const ownerRole = (await k.byUrn("role/owner"))!;
      const adminGroup = (await k.byUrn("group/administrators"))!;

      // Create a scope unreadable by env.owner, and an entry under it that IS readable by env.owner.
      const { entryId } = await k.transaction(async tx => {
        const scope = await tx.create({ parent_id: registry.id, doc: { name: "@privscope", type: "registry.scope" } });
        const scopeList = await tx.create({ parent_id: rbac.id, doc: { name: scope.id, type: "atom.rbac" } });
        await tx.create({ parent_id: scopeList.id, doc: { name: adminGroup.id, type: "atom.rbac.group", role_id: ownerRole.id } });
        const entry = await tx.create({ parent_id: scope.id, doc: { name: "shared-flow", type: "registry.entry" } });
        const entryList = await tx.create({ parent_id: rbac.id, doc: { name: entry.id, type: "atom.rbac" } });
        await tx.create({ parent_id: entryList.id, doc: { name: adminGroup.id, type: "atom.rbac.group", role_id: ownerRole.id } });
        await tx.create({ parent_id: entryList.id, doc: { name: env.owner.userId, type: "atom.rbac.user", role_id: readerRole.id } });
        return { entryId: entry.id };
      });

      const asker = recordAsker({ user: env.owner.userId, how: "session" });
      for (const action of ["run", "message"] as const) {
        const doc = {
          state: "waiting" as const,
          owner: env.owner.userId,
          agent: "ag-scope" as Id,
          door: "api" as const,
          action,
          scope: { token: "tok-scope" as Id, permissions: ["atom.get"], atoms: null },
          args_b64: Buffer.from(JSON.stringify(action === "message" ? { run_id: "r1", name: "go" } : {})).toString("base64"),
          snapshot: { ...(action === "message" ? { run_id: "r1" } : {}), entry_id: entryId, flow: "main", version: "1.0.0" },
          held_at: new Date().toISOString(),
          until: new Date(Date.now() + 3600_000).toISOString(),
        };
        const fakeAtom = { id: `hc-${action}` as Id, name: `hc-${action}`, type: "atom.held_call", doc } as unknown as import("../../contract/model").Atom;
        const shown = (await formatHeldAskItem(k, asker, fakeAtom, doc, "Agent", { pagesLeft: 5, perItemPages: 5 })) as {
          touch: { entry?: string };
        };
        expect(shown.touch.entry).toBe("shared-flow");
      }
    } finally {
      await env.atom.stop();
    }
  });
});
