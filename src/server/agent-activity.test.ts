// AG13, AG11, AG17, R12, C1, C6, DI14, W3, W14 (Agents Part 3a — trail, put-back, approximate reads,
// Activity > Agents API, single-proof key_name on create, and watch: { activity: true }).

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import { AGENT_TRAIL_RETENTION_MS, type AgentTrailLimits } from "../kernel/kernel";
import { type Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { hashOf, keepPassword } from "./store/passwords";
import { makeToken } from "./store/tokens";

const PASSWORD = "agent-activity-test-password-123";

type Session = { cookie: string; guard: string; userId: Id };

interface Env {
  dir: string;
  atom: Started;
  clock: () => number;
  advance: (ms: number) => void;
  owner: Session;
  other: Session;
  admin: Session;
  ownerDir: Id;
  sharedDir: Id;
  ownerPersonalToken: string;
  req: (
    method: string,
    path: string,
    opts?: { session?: Session; token?: string; body?: unknown; headers?: Record<string, string>; host?: string },
  ) => Promise<{ status: number; headers: Headers; body: any }>;
  mcpInit: (token: string) => Promise<string>;
  mcpCall: (token: string, sessionId: string, method: string, params?: Record<string, unknown>) => Promise<any>;
  makeAgent: (
    session: Session,
    opts?: { name?: string; description?: string; permissions?: string[]; atoms?: Id[] | null; holds?: unknown; until?: string; key_name?: string },
  ) => Promise<{ id: Id; token: string; keyId: Id }>;
  openWatch: (session: Session) => Promise<{ ws: WebSocket; events: any[]; waitFor: (pred: (ev: any) => boolean, ms?: number) => Promise<any>; close: () => void }>;
}

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function makeEnv(opts: { limits?: AgentTrailLimits; changesKept?: number; readsFlushMs?: number } = {}): Promise<Env> {
  const dir = mkdtempSync(join(tmpdir(), "atom-agent-activity-"));
  dirs.push(dir);
  let nowMs = Date.now();
  const clock = () => nowMs;
  const log: Log = { info() {}, error() {} };
  const atom = await start(
    testSettings({
      AVIOOS_STORE: join(dir, "store.sqlite"),
      AVIOOS_FILES: join(dir, "files"),
      AVIOOS_KEY_FILE: join(dir, "key"),
      AVIOOS_PORT: "0",
      AVIOOS_GATEWAY_HOSTS: "docs.localhost",
    }),
    log,
    {
      flows: { now: clock },
      mcp: { now: clock },
      agents: { now: clock },
      ...(opts.changesKept !== undefined ? { changesKept: opts.changesKept } : {}),
      agentTrail: { limits: opts.limits, readsFlushMs: opts.readsFlushMs ?? 60_000 },
      watch: { batchMs: 30, activityThrottleMs: 120, lookMs: 60_000 },
    },
  );

  const req: Env["req"] = async (method, path, ropts = {}) => {
    const headers: Record<string, string> = { ...(ropts.headers ?? {}) };
    if (ropts.host) headers.host = ropts.host;
    if (ropts.session) {
      headers.cookie = `${atom.gate.cookie}=${ropts.session.cookie}`;
      headers.origin ??= atom.origin;
      headers["x-atom-guard"] = ropts.session.guard;
    } else if (ropts.token) {
      headers.authorization = `Bearer ${ropts.token}`;
    }
    let body: string | undefined;
    if (ropts.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(ropts.body);
    }
    const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers, body, redirect: "manual" });
    const text = await res.text();
    let parsed: any = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // leave raw text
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

  const admin = await makeUser("admin-act", true);
  const owner = await makeUser("owner-act", false);
  const other = await makeUser("other-act", false);

  const userdirs = (await atom.kernel.byUrn("userdirs"))!;
  const ownerDir = (await atom.kernel.child(userdirs.id, owner.userId))!.id;

  const sharedDir = await atom.kernel.transaction(async tx => {
    const folder = await tx.create({ parent_id: ownerDir, doc: { name: "shared-space", type: "atom.folder" } });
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

  const ownerPersonalToken = await atom.kernel.transaction(async tx =>
    (
      await makeToken(tx, owner.userId, {
        label: "own-personal",
        permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete", "address.open"],
        atoms: null,
        days: 30,
      })
    ).token,
  );

  let agentSeq = 0;
  const makeAgent: Env["makeAgent"] = async (session, aopts = {}) => {
    const n = ++agentSeq;
    const a = await req("POST", "/api/v1/me/agents", {
      session,
      body: {
        name: aopts.name ?? `agent-${n}`,
        ...(aopts.description !== undefined ? { description: aopts.description } : {}),
        permissions: aopts.permissions ?? ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete", "address.open"],
        ...(aopts.atoms !== undefined ? { atoms: aopts.atoms } : {}),
        ...(aopts.holds !== undefined ? { holds: aopts.holds } : {}),
        ...(aopts.until !== undefined ? { until: aopts.until } : {}),
        key_name: aopts.key_name ?? `k-${n}`,
        current: PASSWORD,
      },
    });
    expect(a.status).toBe(201);
    expect(a.body.key?.token).toBeTruthy();
    return { id: String(a.body.id), token: String(a.body.key.token), keyId: String(a.body.key.id) };
  };

  let rpcSeq = 1;
  const mcpInit = async (token: string): Promise<string> => {
    const res = await req("POST", "/mcp", {
      token,
      headers: { accept: "application/json, text/event-stream" },
      body: { jsonrpc: "2.0", id: rpcSeq++, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
    });
    expect(res.status).toBe(200);
    const sid = res.headers.get("mcp-session-id");
    expect(sid).toBeTruthy();
    return sid!;
  };

  const mcpCall = async (token: string, sessionId: string, method: string, params?: Record<string, unknown>) => {
    const res = await req("POST", "/mcp", {
      token,
      headers: { "mcp-session-id": sessionId, accept: "application/json, text/event-stream" },
      body: { jsonrpc: "2.0", id: rpcSeq++, method, ...(params !== undefined ? { params } : {}) },
    });
    expect(res.status).toBe(200);
    return res.body;
  };

  const openWatch: Env["openWatch"] = async session => {
    const ws = new WebSocket(`ws://127.0.0.1:${atom.port}/api/v1/watch`, {
      headers: { cookie: `${atom.gate.cookie}=${session.cookie}`, origin: atom.origin },
    } as any);
    const events: any[] = [];
    const waiters: Array<{ pred: (ev: any) => boolean; resolve: (ev: any) => void }> = [];
    ws.addEventListener("message", ev => {
      const msg = JSON.parse(String(ev.data));
      events.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i]!.pred(msg)) {
          const w = waiters.splice(i, 1)[0]!;
          w.resolve(msg);
        }
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", e => reject(e), { once: true });
    });
    ws.send(JSON.stringify({ guard: session.guard, watch: { activity: true } }));
    const waitFor = (pred: (ev: any) => boolean, ms = 3_000) => {
      const existing = events.find(pred);
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for ws event; got ${JSON.stringify(events)}`)), ms);
        waiters.push({
          pred,
          resolve: ev => {
            clearTimeout(timer);
            resolve(ev);
          },
        });
      });
    };
    await waitFor(e => e.kind === "ready");
    return { ws, events, waitFor, close: () => ws.close() };
  };

  return {
    dir,
    atom,
    clock,
    advance: ms => {
      nowMs += ms;
    },
    owner,
    other,
    admin,
    ownerDir,
    sharedDir,
    ownerPersonalToken,
    req,
    mcpInit,
    mcpCall,
    makeAgent,
    openWatch,
  };
}

describe("Agents Part 3a: trail, put-back, approximate reads, and Activity > Agents (AG13)", () => {
  test("AG1, AG5, A27: POST /me/agents with key_name mints agent + working key in one transaction under one proof and validates key_name before proof", async () => {
    const env = await makeEnv();
    try {
      // Invalid key_name fails 400 BEFORE proof check (even with wrong password).
      const bad = await env.req("POST", "/api/v1/me/agents", {
        session: env.owner,
        body: { name: "bad-key", permissions: ["atom.get"], key_name: "   ", current: "wrong-password" },
      });
      expect(bad.status).toBe(400);
      expect(bad.body.error).toBe("input.invalid");

      // Valid key_name mints agent + first key in one transaction; token works immediately and is not returned on later GET.
      const created = await env.req("POST", "/api/v1/me/agents", {
        session: env.owner,
        body: { name: "single-proof", permissions: ["atom.get", "atom.list"], key_name: "primary-key", current: PASSWORD },
      });
      expect(created.status).toBe(201);
      expect(created.body.key.name).toBe("primary-key");
      expect(typeof created.body.key.token).toBe("string");
      expect(created.body.keys).toHaveLength(1);
      expect(created.body.keys[0].token).toBeUndefined();

      const useKey = await env.req("GET", `/api/v1/atoms/${env.ownerDir}`, { token: created.body.key.token });
      expect(useKey.status).toBe(200);

      const seenAgain = await env.req("GET", `/api/v1/me/agents/${created.body.id}`, { session: env.owner });
      expect(seenAgain.status).toBe(200);
      expect(seenAgain.body.key).toBeUndefined();
      expect(seenAgain.body.keys[0].name).toBe("primary-key");
    } finally {
      await env.atom.stop();
    }
  });

  test("AG13, R12, C6: trail records API, MCP, and held-call allow writes; put-back restores doc+config+urn across same-agent edits even past C6 pruning and returns 409 atom.changed when anyone else wrote since", async () => {
    // Tiny C6 cap (`changesKept: 5`) to prove put-back R12 check is completely independent of `change` pruning!
    const env = await makeEnv({ changesKept: 5 });
    try {
      const a1 = await env.makeAgent(env.owner, { name: "writer-a", holds: [] });
      const a2 = await env.makeAgent(env.owner, { name: "writer-b", holds: [] });
      const aHeld = await env.makeAgent(env.owner, { name: "held-writer", holds: [{ action: "update" }] });

      // 1. Owner creates a target note with doc, config, and custom URN.
      const base = await env.req("POST", "/api/v1/atoms", {
        session: env.owner,
        body: {
          parent_id: env.ownerDir,
          doc: { name: "notes", type: "atom", body: "v0", keep: "yes" },
          config: { theme: "warm" },
          urn: "notes/original",
        },
      });
      expect(base.status).toBe(201);
      const noteId: Id = base.body.id;

      // 2. Agent A updates via REST (rev 2), then updates again via MCP (rev 3), then moves (rev 4).
      const u1 = await env.req("PATCH", `/api/v1/atoms/${noteId}`, {
        token: a1.token,
        body: {
          doc: { name: "notes", type: "atom", body: "v1-api", extra: "from-a1" },
          config: { theme: "cool" },
          urn: "notes/v1",
        },
      });
      expect(u1.status).toBe(200);
      expect(u1.body.revision).toBe(2);

      const sid = await env.mcpInit(a1.token);
      const u2 = await env.mcpCall(a1.token, sid, "tools/call", {
        name: "atom_update",
        arguments: { id: noteId, doc: { name: "notes", type: "atom", body: "v2-mcp" }, config: null, urn: null },
      });
      expect(u2.result.isError).toBe(false);
      expect(u2.result.structuredContent.trusted.revision).toBe(3);

      const folder = await env.req("POST", "/api/v1/atoms", {
        token: a1.token,
        body: { parent_id: env.ownerDir, doc: { name: "sub", type: "atom.folder" } },
      });
      expect(folder.status).toBe(201);
      const moved = await env.req("POST", `/api/v1/atoms/${noteId}/move`, {
        token: a1.token,
        body: { parent_id: folder.body.id },
      });
      expect(moved.status).toBe(200);
      expect(moved.body.revision).toBe(4);

      // Push well past `changesKept: 5` on unrelated atoms so the C1 `change` rows for rev 2..4 are pruned!
      for (let i = 0; i < 10; i++) {
        const tmp = await env.req("POST", "/api/v1/atoms", {
          session: env.owner,
          body: { parent_id: env.ownerDir, doc: { name: `churn-${i}`, type: "atom" } },
        });
        expect(tmp.status).toBe(201);
      }

      // Inspect Activity > Agents detail for writer-a: newest first, never raw was_doc/was_config/was_urn!
      const detail = await env.req("GET", `/api/v1/activity/agents/${a1.id}`, { session: env.owner });
      expect(detail.status).toBe(200);
      expect(detail.body.changes.length).toBe(4); // move, create folder, update v2, update v1
      const rawJson = JSON.stringify(detail.body);
      expect(rawJson).not.toContain("was_doc");
      expect(rawJson).not.toContain("was_config");
      expect(rawJson).not.toContain("was_urn");

      const v1Entry = detail.body.changes.find((c: any) => c.kind === "updated" && c.fields?.some((f: any) => f.key === "urn" && f.before === "notes/original"));
      expect(v1Entry).toBeTruthy();
      expect(v1Entry.can_put_back).toBe(true);
      expect(v1Entry.allowed_by_owner).toBe(false);

      // Auth & Origin checks on put-back:
      // - Origin: null refused 403 before auth (POST & OPTIONS)
      const optNull = await env.req("OPTIONS", `/api/v1/me/agents/${a1.id}/changes/${v1Entry.id}/put-back`, { headers: { origin: "null" } });
      expect(optNull.status).toBe(403);
      expect(optNull.body.error).toBe("request.forged");
      const postNull = await env.req("POST", `/api/v1/me/agents/${a1.id}/changes/${v1Entry.id}/put-back`, {
        session: env.owner,
        headers: { origin: "null" },
      });
      expect(postNull.status).toBe(403);
      expect(postNull.body.error).toBe("request.forged");
      // - Agent key -> 401 session.unknown
      expect((await env.req("POST", `/api/v1/me/agents/${a1.id}/changes/${v1Entry.id}/put-back`, { token: a1.token })).status).toBe(401);
      // - Non-owner admin -> 404 atom.not_found
      expect((await env.req("POST", `/api/v1/me/agents/${a1.id}/changes/${v1Entry.id}/put-back`, { session: env.admin })).status).toBe(404);
      // - Non-updated trail entry (move) -> 400 input.invalid
      const moveEntry = detail.body.changes.find((c: any) => c.kind === "moved");
      expect((await env.req("POST", `/api/v1/me/agents/${a1.id}/changes/${moveEntry.id}/put-back`, { session: env.owner })).status).toBe(400);

      // 3. Owner puts back v1Entry (despite v2 update + move by same agent AND C6 pruning!): restores v0 doc, config, urn!
      const putBack = await env.req("POST", `/api/v1/me/agents/${a1.id}/changes/${v1Entry.id}/put-back`, { session: env.owner });
      expect(putBack.status).toBe(200);
      expect(putBack.body.doc).toEqual({ name: "notes", type: "atom", body: "v0", keep: "yes" });
      expect(putBack.body.config).toEqual({ theme: "warm" });
      expect(putBack.body.urn).toBe("notes/original");
      // Restored as the owner (no updated_via!).
      expect(putBack.body.updated_via).toBeUndefined();
      expect(putBack.body.revision).toBe(5);

      // 4. Replaying put-back on v1Entry now returns explicit HTTP 409 { error: "atom.changed" }!
      const replay = await env.req("POST", `/api/v1/me/agents/${a1.id}/changes/${v1Entry.id}/put-back`, { session: env.owner });
      expect(replay.status).toBe(409);
      expect(replay.body).toEqual({ error: "atom.changed" });

      // Meanwhile global PATCH /atoms/:id with stale If-Match STILL returns 412 atom.changed!
      const stalePatch = await env.req("PATCH", `/api/v1/atoms/${noteId}`, {
        session: env.owner,
        headers: { "if-match": '"2"' },
        body: { doc: { name: "notes", type: "atom", body: "stale" } },
      });
      expect(stalePatch.status).toBe(412);
      expect(stalePatch.body).toEqual({ error: "atom.changed" });

      // 5. Conflict when ANOTHER agent writes in between (even if original agent writes again afterward!).
      const a1Edit = await env.req("PATCH", `/api/v1/atoms/${noteId}`, {
        token: a1.token,
        body: { doc: { name: "notes", type: "atom", body: "by-a1" } },
      });
      expect(a1Edit.status).toBe(200); // rev 6
      const a2Edit = await env.req("PATCH", `/api/v1/atoms/${noteId}`, {
        token: a2.token,
        body: { doc: { name: "notes", type: "atom", body: "by-a2" } },
      });
      expect(a2Edit.status).toBe(200); // rev 7
      const a1EditAgain = await env.req("PATCH", `/api/v1/atoms/${noteId}`, {
        token: a1.token,
        body: { doc: { name: "notes", type: "atom", body: "by-a1-again" } },
      });
      expect(a1EditAgain.status).toBe(200); // rev 8

      const d2 = await env.req("GET", `/api/v1/activity/agents/${a1.id}`, { session: env.owner });
      // Newest (rev 8) CAN be put back; older (rev 6, separated by rev 7 from a2) CANNOT!
      const rev8Entry = d2.body.changes[0];
      const rev6Entry = d2.body.changes[1];
      expect(rev8Entry.can_put_back).toBe(true);
      expect(rev6Entry.can_put_back).toBe(false);
      const conflictOtherAgent = await env.req("POST", `/api/v1/me/agents/${a1.id}/changes/${rev6Entry.id}/put-back`, { session: env.owner });
      expect(conflictOtherAgent.status).toBe(409);
      expect(conflictOtherAgent.body).toEqual({ error: "atom.changed" });

      // 6. Held-call allow (#348 Note 4a): update allowed via held call is recorded with `allowed_by_owner: true` and put back like any agent change!
      const heldReq = await env.req("PATCH", `/api/v1/atoms/${noteId}`, {
        token: aHeld.token,
        body: { doc: { name: "notes", type: "atom", body: "via-held-allow" }, reason: "updating notes after review" },
      });
      expect(heldReq.status).toBe(202);
      const heldId: Id = heldReq.body.held_call.id;
      const allowRes = await env.req("POST", `/api/v1/held-calls/${heldId}/answer`, {
        session: env.owner,
        body: { answer: "allow" },
      });
      expect(allowRes.status).toBe(200);
      expect(allowRes.body.outcome).toBe("done");

      const heldDetail = await env.req("GET", `/api/v1/activity/agents/${aHeld.id}`, { session: env.owner });
      expect(heldDetail.status).toBe(200);
      expect(heldDetail.body.changes).toHaveLength(1);
      expect(heldDetail.body.changes[0].allowed_by_owner).toBe(true);
      expect(heldDetail.body.changes[0].can_put_back).toBe(true);

      const putBackHeld = await env.req("POST", `/api/v1/me/agents/${aHeld.id}/changes/${heldDetail.body.changes[0].id}/put-back`, {
        session: env.owner,
      });
      expect(putBackHeld.status).toBe(200);
      expect(putBackHeld.body.doc.body).toBe("by-a1-again");
    } finally {
      await env.atom.stop();
    }
  });

  test("AG13 (#348 Note 4b): agent.trail_full caps count & bytes, rolls back REST/MCP writes AND held-call allow savepoint, and 30-day expiry frees capacity", async () => {
    const env = await makeEnv({ limits: { maxCount: 2, maxBytes: 1024 * 1024 } });
    try {
      const aFree = await env.makeAgent(env.owner, { name: "free-agent", holds: [] });
      const aHeld = await env.makeAgent(env.owner, { name: "held-agent", holds: [{ action: "update" }] });

      const target = await env.req("POST", "/api/v1/atoms", {
        session: env.owner,
        body: { parent_id: env.ownerDir, doc: { name: "cap-target", type: "atom", v: 0 } },
      });
      expect(target.status).toBe(201);
      const targetId: Id = target.body.id;

      // Queue a held update BEFORE filling the trail.
      const held = await env.req("PATCH", `/api/v1/atoms/${targetId}`, {
        token: aHeld.token,
        body: { doc: { name: "cap-target", type: "atom", v: 999 } },
      });
      expect(held.status).toBe(202);
      const heldId: Id = held.body.held_call.id;

      // Fill the owner's 2-entry cap across REST + MCP.
      const c1 = await env.req("POST", "/api/v1/atoms", {
        token: aFree.token,
        body: { parent_id: env.ownerDir, doc: { name: "fill-1", type: "atom" } },
      });
      expect(c1.status).toBe(201);
      const sid = await env.mcpInit(aFree.token);
      const c2 = await env.mcpCall(aFree.token, sid, "tools/call", {
        name: "atom_create",
        arguments: { parent_id: env.ownerDir, doc: { name: "fill-2", type: "atom" } },
      });
      expect(c2.result.isError).toBe(false);

      // 3rd REST write fails 409 agent.trail_full and rolls back cleanly (atom does NOT exist!).
      const c3 = await env.req("POST", "/api/v1/atoms", {
        token: aFree.token,
        body: { parent_id: env.ownerDir, doc: { name: "rolled-back-rest", type: "atom" } },
      });
      expect(c3.status).toBe(409);
      expect(c3.body).toEqual({ error: "agent.trail_full" });
      expect(await env.atom.kernel.child(env.ownerDir, "rolled-back-rest")).toBeNull();

      // 3rd MCP write also returns domain error agent.trail_full and rolls back cleanly!
      const c3Mcp = await env.mcpCall(aFree.token, sid, "tools/call", {
        name: "atom_create",
        arguments: { parent_id: env.ownerDir, doc: { name: "rolled-back-mcp", type: "atom" } },
      });
      expect(c3Mcp.result.isError).toBe(true);
      expect(c3Mcp.result.structuredContent.error).toBe("agent.trail_full");
      expect(await env.atom.kernel.child(env.ownerDir, "rolled-back-mcp")).toBeNull();

      // Held-call allow while trail is full (#348 Note 4b): nested savepoint rolls back, atom stays v=0, held call ends failed: "agent.trail_full"!
      const allowFull = await env.req("POST", `/api/v1/held-calls/${heldId}/answer`, {
        session: env.owner,
        body: { answer: "allow" },
      });
      expect(allowFull.status).toBe(200);
      expect(allowFull.body.state).toBe("ended");
      expect(allowFull.body.outcome).toBe("failed");
      expect(allowFull.body.failure).toBe("agent.trail_full");
      const stillZero = await env.atom.kernel.get(targetId);
      expect(stillZero?.doc.v).toBe(0);

      // Activity > Agents reports `trail_usage.full: true`.
      const list = await env.req("GET", "/api/v1/activity/agents", { session: env.owner });
      expect(list.status).toBe(200);
      expect(list.body.trail_usage).toMatchObject({ count: 2, count_limit: 2, full: true });

      // H14: agents with equal last-used (unused) sort by label naturally.
      for (const name of ["Work", "drafts", "file 10", "file 2", "élan", "alpha"]) {
        await env.makeAgent(env.other, { name, holds: [] });
      }
      const ordered = await env.req("GET", "/api/v1/activity/agents", { session: env.other });
      expect(ordered.status).toBe(200);
      expect((ordered.body.agents as Array<{ name: string }>).map(a => a.name)).toEqual(["alpha", "drafts", "élan", "file 2", "file 10", "Work"]);

      // Advance clock past 30 days -> expired rows purged, writes succeed again!
      env.advance(AGENT_TRAIL_RETENTION_MS + 60_000);
      const afterExpiry = await env.req("POST", "/api/v1/atoms", {
        token: aFree.token,
        body: { parent_id: env.ownerDir, doc: { name: "after-30d", type: "atom" } },
      });
      expect(afterExpiry.status).toBe(201);
    } finally {
      await env.atom.stop();
    }
  });

  test("AG13, W3: byte cap (maxBytes) refuses 409 agent.trail_full, changes pagination via changes_after, and W3 revocation hides atom and refuses put-back 404", async () => {
    // 600-byte trail cap: one small update fits, a second large update exceeds maxBytes -> 409 agent.trail_full.
    const env = await makeEnv({ limits: { maxCount: 100, maxBytes: 600 } });
    try {
      const ag = await env.makeAgent(env.owner, { name: "byte-cap-agent", holds: [] });
      const big = await env.req("POST", "/api/v1/atoms", {
        session: env.owner,
        body: { parent_id: env.ownerDir, doc: { name: "big-note", type: "atom", payload: "x".repeat(700) } },
      });
      expect(big.status).toBe(201);
      // Updating `big` would store `was_doc` > 700 bytes -> exceeds 600-byte cap!
      const overBytes = await env.req("PATCH", `/api/v1/atoms/${big.body.id}`, {
        token: ag.token,
        body: { doc: { name: "big-note", type: "atom", payload: "small" } },
      });
      expect(overBytes.status).toBe(409);
      expect(overBytes.body).toEqual({ error: "agent.trail_full" });
      expect((await env.atom.kernel.get(big.body.id))?.doc.payload).toBe("x".repeat(700));

      // Two small creates fit under 600 bytes and paginate cleanly with changes_limit=1 & changes_after.
      const s1 = await env.req("POST", "/api/v1/atoms", {
        token: ag.token,
        body: { parent_id: env.ownerDir, doc: { name: "p1", type: "atom" } },
      });
      expect(s1.status).toBe(201);
      const s2 = await env.req("POST", "/api/v1/atoms", {
        token: ag.token,
        body: { parent_id: env.ownerDir, doc: { name: "p2", type: "atom" } },
      });
      expect(s2.status).toBe(201);

      const page1 = await env.req("GET", `/api/v1/activity/agents/${ag.id}?changes_limit=1`, { session: env.owner });
      expect(page1.status).toBe(200);
      expect(page1.body.changes).toHaveLength(1);
      expect(page1.body.changes[0].atom.id).toBe(s2.body.id);
      expect(page1.body.changes_next).toBeTruthy();

      const page2 = await env.req("GET", `/api/v1/activity/agents/${ag.id}?changes_limit=1&changes_after=${page1.body.changes_next}`, {
        session: env.owner,
      });
      expect(page2.status).toBe(200);
      expect(page2.body.changes).toHaveLength(1);
      expect(page2.body.changes[0].atom.id).toBe(s1.body.id);
      expect(page2.body.changes_next).toBeNull();

      // Bad query params -> 400 page.invalid before touching store.
      expect((await env.req("GET", `/api/v1/activity/agents/${ag.id}?changes_after=not-a-number`, { session: env.owner })).status).toBe(400);
      expect((await env.req("GET", `/api/v1/activity/agents/${ag.id}?changes_limit=0`, { session: env.owner })).status).toBe(400);
    } finally {
      await env.atom.stop();
    }

    // Separate env with normal limits to verify W3 when owner loses `atom.get` on a previously-edited atom.
    const env2 = await makeEnv();
    try {
      const ag = await env2.makeAgent(env2.owner, { name: "w3-agent", holds: [] });
      // Create a subfolder under `sharedDir` with its own grant list granting owner temporarily, then revoke owner!
      const docAtom = await env2.atom.kernel.transaction(async tx => {
        const a = await tx.create({ parent_id: env2.sharedDir, doc: { name: "revoked-atom", type: "atom", secret: "hidden-later" } });
        const rbac = (await tx.byUrn("rbac"))!;
        const list = await tx.create({ parent_id: rbac.id, doc: { name: a.id, type: "atom.rbac" } });
        const ownerRole = (await tx.byUrn("role/owner"))!;
        const adminGroup = (await tx.byUrn("group/administrators"))!;
        await tx.create({ parent_id: list.id, doc: { name: env2.owner.userId, type: "atom.rbac.user", role_id: ownerRole.id } });
        await tx.create({ parent_id: list.id, doc: { name: adminGroup.id, type: "atom.rbac.group", role_id: ownerRole.id } });
        return { atom: a, list };
      });

      const edited = await env2.req("PATCH", `/api/v1/atoms/${docAtom.atom.id}`, {
        token: ag.token,
        body: { doc: { name: "revoked-atom", type: "atom", secret: "edited-by-agent" } },
      });
      expect(edited.status).toBe(200);

      // Revoke owner's grant on `docAtom.atom`!
      await env2.atom.kernel.transaction(async tx => {
        const grant = await tx.child(docAtom.list.id, env2.owner.userId);
        if (grant !== null) await tx.remove(grant.id);
      });

      // Owner sees `atom: null`, `can_put_back: false`, zero `fields`, zero name/secret leak, and put-back returns 404!
      const det = await env2.req("GET", `/api/v1/activity/agents/${ag.id}`, { session: env2.owner });
      expect(det.status).toBe(200);
      expect(det.body.changes).toHaveLength(1);
      expect(det.body.changes[0].atom).toBeNull();
      expect(det.body.changes[0].can_put_back).toBe(false);
      expect(det.body.changes[0].fields).toBeUndefined();
      expect(JSON.stringify(det.body)).not.toContain("revoked-atom");
      expect(JSON.stringify(det.body)).not.toContain("hidden-later");
      expect(JSON.stringify(det.body)).not.toContain("edited-by-agent");

      const pb = await env2.req("POST", `/api/v1/me/agents/${ag.id}/changes/${det.body.changes[0].id}/put-back`, { session: env2.owner });
      expect(pb.status).toBe(404);
      expect(pb.body.error).toBe("atom.not_found");
    } finally {
      await env2.atom.stop();
    }
  });

  test("AG13, DI14, C1, AG11: approximate daily read counts across REST, search, MCP (excluding held_call_get/held-call://), and gateway; zero timers at idle; zero C1 changes; cleaned on agent and owner removal", async () => {
    const env = await makeEnv({ readsFlushMs: 60_000 });
    try {
      // DI14: zero timers at idle before any agent read.
      expect(env.atom.agentReads.timerCount).toBe(0);

      const ag = await env.makeAgent(env.owner, { name: "reader-agent", holds: [{ action: "delete" }] });
      const note = await env.req("POST", "/api/v1/atoms", {
        session: env.owner,
        body: { parent_id: env.ownerDir, doc: { name: "readable-note", type: "atom", text: "searchable-word" } },
      });
      expect(note.status).toBe(201);
      const noteId: Id = note.body.id;

      // Publish a gateway redirect address so we can verify gateway read counting too.
      const gwRoot = (await env.atom.kernel.byUrn("gateway"))!;
      const hostAtom = await env.atom.kernel.transaction(async tx => {
        const h = await tx.create({
          parent_id: gwRoot.id,
          doc: { name: "docs.localhost", type: "gateway.host", serves: { redirect: { to: "https://example.org", status: 302 } } },
        });
        const rbac = (await tx.byUrn("rbac"))!;
        const list = await tx.create({ parent_id: rbac.id, doc: { name: h.id, type: "atom.rbac" } });
        const ownerRole = (await tx.byUrn("role/owner"))!;
        const adminGroup = (await tx.byUrn("group/administrators"))!;
        await tx.create({ parent_id: list.id, doc: { name: env.owner.userId, type: "atom.rbac.user", role_id: ownerRole.id } });
        await tx.create({ parent_id: list.id, doc: { name: adminGroup.id, type: "atom.rbac.group", role_id: ownerRole.id } });
        return h;
      });
      expect(hostAtom.id).toBeTruthy();

      // Queue one held call so we can test that held_call_get / held-call:// / GET /held-calls/:id do NOT increment read count.
      const held = await env.req("DELETE", `/api/v1/atoms/${noteId}`, { token: ag.token });
      expect(held.status).toBe(202);
      const heldId: Id = held.body.held_call.id;

      // Personal token & session reads must NEVER arm the agent read timer or count.
      expect((await env.req("GET", `/api/v1/atoms/${noteId}`, { session: env.owner })).status).toBe(200);
      expect((await env.req("GET", `/api/v1/atoms/${noteId}`, { token: env.ownerPersonalToken })).status).toBe(200);
      expect(env.atom.agentReads.timerCount).toBe(0);

      // 1. REST reads (4 counted: get, children, roots, search; NOT counted: 404, can/:perm, GET /held-calls/:id)
      expect((await env.req("GET", `/api/v1/atoms/${noteId}`, { token: ag.token })).status).toBe(200); // +1
      expect(env.atom.agentReads.timerCount).toBe(1);
      expect((await env.req("GET", `/api/v1/atoms/${env.ownerDir}/children`, { token: ag.token })).status).toBe(200); // +2
      expect((await env.req("GET", "/api/v1/roots", { token: ag.token })).status).toBe(200); // +3
      expect((await env.req("POST", "/api/v1/search", { token: ag.token, body: { q: "readable" } })).status).toBe(200); // +4
      expect((await env.req("GET", "/api/v1/atoms/does-not-exist", { token: ag.token })).status).toBe(404); // +0
      expect((await env.req("GET", `/api/v1/atoms/${noteId}/can/atom.get`, { token: ag.token })).status).toBe(200); // +0
      expect((await env.req("GET", `/api/v1/held-calls/${heldId}`, { token: ag.token })).status).toBe(200); // +0

      // 2. MCP reads (6 counted: atom_get, atom_search, atom_list_roots, atom_list_children, resources/list, resources/read atom://; NOT counted: held_call_get, held-call://)
      const sid = await env.mcpInit(ag.token);
      expect((await env.mcpCall(ag.token, sid, "tools/call", { name: "atom_get", arguments: { id: noteId } })).result.isError).toBe(false); // +5
      expect((await env.mcpCall(ag.token, sid, "tools/call", { name: "atom_search", arguments: { q: "readable" } })).result.isError).toBe(false); // +6
      expect((await env.mcpCall(ag.token, sid, "tools/call", { name: "atom_list_roots", arguments: {} })).result.isError).toBe(false); // +7
      expect((await env.mcpCall(ag.token, sid, "tools/call", { name: "atom_list_children", arguments: { id: env.ownerDir } })).result.isError).toBe(false); // +8
      expect((await env.mcpCall(ag.token, sid, "resources/list")).result.resources).toBeArray(); // +9
      expect((await env.mcpCall(ag.token, sid, "resources/read", { uri: `atom://${noteId}` })).result.contents).toHaveLength(1); // +10
      // Excluded held-call reads:
      expect((await env.mcpCall(ag.token, sid, "tools/call", { name: "held_call_get", arguments: { id: heldId } })).result.isError).toBe(false); // +0
      expect((await env.mcpCall(ag.token, sid, "resources/read", { uri: `held-call://${heldId}` })).result.contents).toHaveLength(1); // +0

      // 3. Gateway redirect read (+1 -> 11 total)
      const gwRes = await env.req("GET", "/", { host: "docs.localhost", token: ag.token });
      expect(gwRes.status).toBe(302); // +11

      // Live unflushed total is immediately visible on Activity > Agents!
      const beforeFlush = await env.req("GET", `/api/v1/activity/agents/${ag.id}`, { session: env.owner });
      expect(beforeFlush.status).toBe(200);
      expect(beforeFlush.body.reads_approximate).toBe(true);
      expect(beforeFlush.body.agent.reads_30d).toBe(11);
      expect(beforeFlush.body.reads).toHaveLength(1);
      expect(beforeFlush.body.reads[0].count).toBe(11);

      // Flush writes to `agent_reads` with ZERO C1 changes and returns `timerCount` to 0 (DI14)!
      const changesBeforeFlush = (await env.atom.kernel.changes(Number.MAX_SAFE_INTEGER)).last;
      await env.atom.agentReads.flush();
      expect(env.atom.agentReads.timerCount).toBe(0);
      expect((await env.atom.kernel.changes(Number.MAX_SAFE_INTEGER)).last).toBe(changesBeforeFlush);

      const afterFlush = await env.req("GET", `/api/v1/activity/agents/${ag.id}`, { session: env.owner });
      expect(afterFlush.body.agent.reads_30d).toBe(11);

      // Deleting the agent removes its trail & reads rows cleanly.
      const delAg = await env.req("DELETE", `/api/v1/me/agents/${ag.id}`, { session: env.owner });
      expect(delAg.status).toBe(200);
      expect(await env.atom.kernel.listAgentReads(ag.id, "2000-01-01")).toEqual([]);
      expect((await env.atom.kernel.listAgentTrail(ag.id, env.clock())).entries).toEqual([]);

      // Also verify owner removal (`DELETE /atoms/:ownerId`, AG11) purges all trail & read rows of the owner!
      const ag2 = await env.makeAgent(env.owner, { name: "owner-gone-agent", holds: [] });
      await env.req("POST", "/api/v1/atoms", { token: ag2.token, body: { parent_id: env.ownerDir, doc: { name: "x", type: "atom" } } });
      await env.req("GET", `/api/v1/atoms/${noteId}`, { token: ag2.token });
      await env.atom.agentReads.flush();
      expect((await env.atom.kernel.listAgentTrail(ag2.id, env.clock())).entries).toHaveLength(1);
      expect(await env.atom.kernel.listAgentReads(ag2.id, "2000-01-01")).toHaveLength(1);

      const delOwner = await env.req("DELETE", `/api/v1/atoms/${env.owner.userId}`, { session: env.admin });
      expect(delOwner.status).toBe(200);
      expect((await env.atom.kernel.listAgentTrail(ag2.id, env.clock())).entries).toEqual([]);
      expect(await env.atom.kernel.listAgentReads(ag2.id, "2000-01-01")).toEqual([]);
    } finally {
      await env.atom.stop();
    }
  });

  test("AG13, W3, AC6: can_see_agents, Activity > Agents visibility, strict owner-vs-admin redaction, Origin: null, and watch: { activity: true }", async () => {
    const env = await makeEnv();
    try {
      // 1. Before owner makes any agent:
      // - admin sees can_see_agents: true on /activity/runs and /activity/triggers
      // - owner and other see can_see_agents: false and get 403 on /activity/agents
      // - bearer token sees can_see_agents: false and gets 401 on /activity/agents
      const adminRuns = await env.req("GET", "/api/v1/activity/runs", { session: env.admin });
      expect(adminRuns.status).toBe(200);
      expect(adminRuns.body.can_see_agents).toBe(true);
      const ownerRunsBefore = await env.req("GET", "/api/v1/activity/runs", { session: env.owner });
      expect(ownerRunsBefore.body.can_see_agents).toBe(false);
      const tokenRuns = await env.req("GET", "/api/v1/activity/runs", { token: env.ownerPersonalToken });
      expect(tokenRuns.body.can_see_agents).toBe(false);

      expect((await env.req("GET", "/api/v1/activity/agents", { session: env.owner })).status).toBe(403);
      expect((await env.req("GET", "/api/v1/activity/agents", { token: env.ownerPersonalToken })).status).toBe(401);
      expect((await env.req("GET", "/api/v1/activity/agents", { headers: { origin: "null" } })).status).toBe(403);
      expect((await env.req("OPTIONS", "/api/v1/activity/agents", { headers: { origin: "null" } })).status).toBe(403);

      // 2. Owner creates a private folder that even admin cannot read (explicit grant list with owner only? Wait: W21 requires admin group on grant lists, so test W3 with a second non-admin user AND test admin redaction on held calls + deleted atoms!).
      const ag = await env.makeAgent(env.owner, {
        name: "secret-inspector",
        description: "owner private note",
        holds: [{ action: "update", outside: true }],
      });
      const ownerRunsAfter = await env.req("GET", "/api/v1/activity/runs", { session: env.owner });
      expect(ownerRunsAfter.body.can_see_agents).toBe(true);
      const ownerTrigsAfter = await env.req("GET", "/api/v1/activity/triggers", { session: env.owner });
      expect(ownerTrigsAfter.body.can_see_agents).toBe(true);

      // Other user (no agents) still gets 403 on list and 404 on owner's agent detail!
      expect((await env.req("GET", "/api/v1/activity/agents", { session: env.other })).status).toBe(403);
      expect((await env.req("GET", `/api/v1/activity/agents/${ag.id}`, { session: env.other })).status).toBe(404);

      // Create an atom in ownerDir, update it, then delete it (so trail has removed atom -> atom: null!).
      const ephemeralAtom = await env.req("POST", "/api/v1/atoms", {
        token: ag.token,
        body: { parent_id: env.ownerDir, doc: { name: "gone-later", type: "atom", secret_note: "top-secret-body" } },
      });
      expect(ephemeralAtom.status).toBe(201);
      const ephemeralId: Id = ephemeralAtom.body.id;
      expect((await env.req("PATCH", `/api/v1/atoms/${ephemeralId}`, { token: ag.token, body: { doc: { name: "gone-later", type: "atom", secret_note: "edited" } } })).status).toBe(200);
      expect((await env.req("DELETE", `/api/v1/atoms/${ephemeralId}`, { session: env.owner })).status).toBe(200);

      // Create a held update in `sharedDir` (outside owner's own directory) with sensitive params & reason.
      const sharedAtom = await env.req("POST", "/api/v1/atoms", {
        session: env.owner,
        body: { parent_id: env.sharedDir, doc: { name: "shared-doc", type: "atom", body: "before" } },
      });
      expect(sharedAtom.status).toBe(201);
      const heldRes = await env.req("PATCH", `/api/v1/atoms/${sharedAtom.body.id}`, {
        token: ag.token,
        body: {
          doc: { name: "shared-doc", type: "atom", body: "SENSITIVE-PAYLOAD-VALUE" },
          reason: "PRIVATE-AGENT-REASON-TEXT",
        },
      });
      expect(heldRes.status).toBe(202);

      // 3. Owner view of detail: sees description, fields/touch, reason, trail_usage, and atom: null for removed atom!
      const ownerDetail = await env.req("GET", `/api/v1/activity/agents/${ag.id}`, { session: env.owner });
      expect(ownerDetail.status).toBe(200);
      expect(ownerDetail.body.agent.is_owner).toBe(true);
      expect(ownerDetail.body.agent.description).toBe("owner private note");
      expect(ownerDetail.body.trail_usage).toBeTruthy();
      expect(ownerDetail.body.changes[0].atom).toBeNull(); // removed atom -> null, zero path/name leak
      expect(JSON.stringify(ownerDetail.body.changes[0])).not.toContain("gone-later");
      expect(ownerDetail.body.held_calls).toHaveLength(1);
      expect(ownerDetail.body.held_calls[0].reason).toBe("PRIVATE-AGENT-REASON-TEXT");
      expect(ownerDetail.body.held_calls[0].touch.fields).toBeTruthy();

      // 4. Admin viewing owner's agent: STRICT redaction!
      const adminList = await env.req("GET", "/api/v1/activity/agents", { session: env.admin });
      expect(adminList.status).toBe(200);
      const listed = adminList.body.agents.find((x: any) => x.id === ag.id);
      expect(listed).toBeTruthy();
      expect(listed.is_owner).toBe(false);
      expect(listed.description).toBeUndefined();

      const adminDetail = await env.req("GET", `/api/v1/activity/agents/${ag.id}`, { session: env.admin });
      expect(adminDetail.status).toBe(200);
      expect(adminDetail.body.agent.is_owner).toBe(false);
      expect(adminDetail.body.agent.description).toBeUndefined();
      expect(adminDetail.body.trail_usage).toBeNull();
      // Changes: never can_put_back, never fields, never raw docs!
      for (const ch of adminDetail.body.changes) {
        expect(ch.can_put_back).toBe(false);
        expect(ch.fields).toBeUndefined();
        expect(ch.count).toBeUndefined();
      }
      // Held calls: strictly action, atom, state, held_at; ZERO args, params, fields, touch, reason, failure!
      expect(adminDetail.body.held_calls).toHaveLength(1);
      const adminHeld = adminDetail.body.held_calls[0];
      expect(adminHeld.action).toBe("update");
      expect(adminHeld.state).toBe("waiting");
      expect(adminHeld.atom?.id).toBe(sharedAtom.body.id);
      expect(adminHeld.reason).toBeUndefined();
      expect(adminHeld.touch).toBeUndefined();
      expect(adminHeld.fields).toBeUndefined();
      expect(adminHeld.params).toBeUndefined();
      expect(adminHeld.args).toBeUndefined();
      const adminJson = JSON.stringify(adminDetail.body);
      expect(adminJson).not.toContain("SENSITIVE-PAYLOAD-VALUE");
      expect(adminJson).not.toContain("PRIVATE-AGENT-REASON-TEXT");
      expect(adminJson).not.toContain("top-secret-body");
      expect(adminJson).not.toContain("gone-later");

      // 5. `watch: { activity: true }`: notifies owner and admin on agent write, sends NOTHING to unrelated `other`!
      const wOwner = await env.openWatch(env.owner);
      const wAdmin = await env.openWatch(env.admin);
      const wOther = await env.openWatch(env.other);
      try {
        const w = await env.req("POST", "/api/v1/atoms", {
          token: ag.token,
          body: { parent_id: env.ownerDir, doc: { name: "watch-trigger", type: "atom" } },
        });
        expect(w.status).toBe(201);

        const evOwner = await wOwner.waitFor(e => e.kind === "changed" && e.activity === true);
        const evAdmin = await wAdmin.waitFor(e => e.kind === "changed" && e.activity === true);
        expect(Object.keys(evOwner).sort()).toEqual(["activity", "cursor", "kind"]);
        expect(Object.keys(evAdmin).sort()).toEqual(["activity", "cursor", "kind"]);

        // Give unrelated `other` a brief window and verify zero activity notices leaked.
        await new Promise(r => setTimeout(r, 200));
        expect(wOther.events.filter(e => e.kind === "changed" && e.activity === true)).toHaveLength(0);
      } finally {
        wOwner.close();
        wAdmin.close();
        wOther.close();
      }
    } finally {
      await env.atom.stop();
    }
  });
});
