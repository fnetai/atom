// #297 Part 2: Format 14 store and doors — Bin, Undo, Restore, Copy, light lists (`?fields=light`),
// drafts & opened lifecycle, quotas, purge, MCP `atom_delete`/`atom_copy`, agent holds, triggers/watchers/search.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEPTH_LIMIT, type Atom, type Id } from "../../contract/model";
import {
  BIN_MAX_ATOMS,
  BIN_OWNER_MAX_ENTRIES,
  BIN_RETENTION_MS,
  BIN_UNDO_MS,
  COPY_MAX_ATOMS,
  DRAFT_MAX_BYTES,
  DRAFT_MAX_PER_USER,
  OPENED_MAX_PER_USER,
} from "../kernel/format14";
import { Kernel } from "../kernel/kernel";
import { parsePostgresUrl } from "../kernel/pg-url";
import { MCP_PROTOCOL_VERSION } from "../shared/mcp";
import { SAID } from "../shared/words";
import { openCopyGuard, withCopyGuard } from "./copy";
import { purgeExpiredBinOnStart } from "./bin";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";

const PASSWORD = "a long enough password";
const ADMIN_PASSWORD = "the administrator's own password";
const TEST_KEY = "33".repeat(32);
const log: Log = { info: () => {}, error: () => {} };

const tempRoot = mkdtempSync(join(tmpdir(), "atom-bin-copy-"));
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

interface Session {
  cookie: string;
  guard: string;
}

interface Answer {
  status: number;
  body: any;
  headers: Headers;
}

let clockMs = Date.parse("2026-12-23T12:00:00Z");

async function makeServer(extra: Parameters<typeof start>[2] = {}, storePath = ":memory:"): Promise<{
  atom: Started;
  kernel: Kernel;
  aliceId: Id;
  bobId: Id;
  charlieId: Id;
  adminId: Id;
  aliceDir: Id;
  bobDir: Id;
  adminDir: Id;
  alice: Session;
  bob: Session;
  charlie: Session;
  admin: Session;
  ownerRole: Id;
  editorRole: Id;
  viewerRole: Id;
  listOnlyRole: Id;
  ask: (method: string, path: string, opts?: { body?: unknown; session?: Session; token?: string; headers?: Record<string, string>; omitGuard?: boolean }) => Promise<Answer>;
  mcpCall: (token: string, name: string, args: Record<string, unknown>) => Promise<any>;
  mcpListTools: (token: string) => Promise<string[]>;
  makePersonalToken: (session: Session, permissions: string[], atoms?: Id[]) => Promise<string>;
  makeAgentAndKey: (session: Session, permissions?: string[], holds?: unknown[]) => Promise<{ agentId: Id; token: string }>;
  grantUser: (atomId: Id, userId: Id, roleId: Id) => Promise<void>;
  grantGroup: (atomId: Id, groupId: Id, roleId: Id) => Promise<void>;
  makeGroup: (name: string, members: Id[]) => Promise<Id>;
}> {
  const atom = await start(
    testSettings({ AVIOOS_STORE: storePath, AVIOOS_KEY: TEST_KEY, AVIOOS_PORT: "0" }),
    log,
    {
      flows: { now: () => clockMs, lookMs: 60_000 },
      fires: { readMs: 60_000, lookMs: 60_000 },
      ...extra,
    },
  );
  const kernel = atom.kernel;
  let seq = 0;

  const ask = async (
    method: string,
    path: string,
    opts: { body?: unknown; session?: Session; token?: string; headers?: Record<string, string>; omitGuard?: boolean } = {},
  ): Promise<Answer> => {
    const headers: Record<string, string> = { host: `localhost:${atom.port}`, ...(opts.headers ?? {}) };
    if (opts.body !== undefined && headers["content-type"] === undefined) headers["content-type"] = "application/json";
    if (opts.session) {
      if (headers.origin === undefined) headers.origin = atom.origin;
      headers.cookie = opts.session.cookie;
      if (method !== "GET" && !opts.omitGuard && headers["x-atom-guard"] === undefined) {
        headers["x-atom-guard"] = opts.session.guard;
      }
    }
    if (opts.token !== undefined) headers.authorization = `Bearer ${opts.token}`;
    const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const text = await res.text();
    let body: any = null;
    try {
      body = text === "" ? null : JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: res.status, body, headers: res.headers };
  };

  // Complete owner setup (admin) via setup code and sign in.
  const rootUser = (await kernel.byUrn("user/root"))!;
  const setupRes = await ask("POST", "/api/v1/setup", {
    body: { code: atom.gate.setup!.code, name: "admin@atom.test", password: ADMIN_PASSWORD },
  });
  expect([setupRes.status, setupRes.body?.error]).toEqual([201, undefined]);
  const adminSignIn = await ask("POST", "/api/v1/sign-in/password", {
    body: { name: "admin@atom.test", password: ADMIN_PASSWORD },
  });
  expect([adminSignIn.status, adminSignIn.body?.error]).toEqual([200, undefined]);
  const admin: Session = {
    cookie: adminSignIn.headers.getSetCookie().filter(s => !/^(__Host-)?avioos-known/.test(s))[0]!.split(";")[0]!,
    guard: adminSignIn.body.guard,
  };
  const adminId: Id = setupRes.body.user.id;
  const adminDir = (await kernel.child((await kernel.byUrn("userdirs"))!.id, adminId))!.id;

  const createUser = async (email: string): Promise<{ id: Id; dir: Id; session: Session }> => {
    const usersFolder = (await kernel.byUrn("users"))!;
    const made = await ask("POST", "/api/v1/atoms", { session: admin, body: { parent_id: usersFolder.id, doc: { name: email, type: "atom.user" } } });
    expect([email, made.status]).toEqual([email, 201]);
    const userId = made.body.id as Id;
    const setPw = await ask("PUT", `/api/v1/users/${userId}/password`, { session: admin, body: { password: PASSWORD, current: ADMIN_PASSWORD } });
    expect([email, setPw.status]).toEqual([email, 200]);
    const signInRes = await ask("POST", "/api/v1/sign-in/password", { body: { name: email, password: PASSWORD } });
    expect([email, signInRes.status]).toEqual([email, 200]);
    const session: Session = {
      cookie: signInRes.headers.getSetCookie().filter(s => !/^(__Host-)?avioos-known/.test(s))[0]!.split(";")[0]!,
      guard: signInRes.body.guard,
    };
    const dir = (await kernel.child((await kernel.byUrn("userdirs"))!.id, userId))!.id;
    return { id: userId, dir, session };
  };

  const uAlice = await createUser("alice@atom.test");
  const uBob = await createUser("bob@atom.test");
  const uCharlie = await createUser("charlie@atom.test");

  const ownerRole = (await kernel.byUrn("role/owner"))!.id;
  const makeRole = async (name: string, perms: string[]): Promise<Id> => {
    const r = await kernel.create({ parent_id: (await kernel.byUrn("roles"))!.id, doc: { name, type: "atom.role" } }, rootUser.id);
    for (const p of perms) {
      await kernel.create({ parent_id: r.id, doc: { name: (await kernel.byUrn(`permission/${p}`))!.id, type: "atom.role.permission" } }, rootUser.id);
    }
    return r.id;
  };
  const editorRole = await makeRole("test-editor", ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"]);
  const viewerRole = await makeRole("test-viewer", ["atom.get", "atom.list"]);
  const listOnlyRole = await makeRole("test-list-only", ["atom.list"]);

  const adminsGroup = (await kernel.byUrn("group/administrators"))!.id;
  const ensureList = async (atomId: Id): Promise<Atom> => {
    const rbac = (await kernel.byUrn("rbac"))!;
    let list = await kernel.child(rbac.id, atomId);
    if (list === null) {
      list = await kernel.create({ parent_id: rbac.id, doc: { name: atomId, type: "atom.rbac" } }, rootUser.id);
      await kernel.create({ parent_id: list.id, doc: { name: adminsGroup, type: "atom.rbac.group", role_id: ownerRole } }, rootUser.id);
    }
    return list;
  };

  const grantUser = async (atomId: Id, userId: Id, roleId: Id) => {
    const list = await ensureList(atomId);
    const existing = await kernel.child(list.id, userId);
    if (existing !== null) {
      await kernel.update(existing.id, { doc: { ...existing.doc, role_id: roleId } }, rootUser.id);
    } else {
      await kernel.create({ parent_id: list.id, doc: { name: userId, type: "atom.rbac.user", role_id: roleId } }, rootUser.id);
    }
  };

  const grantGroup = async (atomId: Id, groupId: Id, roleId: Id) => {
    const list = await ensureList(atomId);
    const existing = await kernel.child(list.id, groupId);
    if (existing !== null) {
      await kernel.update(existing.id, { doc: { ...existing.doc, role_id: roleId } }, rootUser.id);
    } else {
      await kernel.create({ parent_id: list.id, doc: { name: groupId, type: "atom.rbac.group", role_id: roleId } }, rootUser.id);
    }
  };

  const makeGroup = async (name: string, members: Id[]): Promise<Id> => {
    const groups = (await kernel.byUrn("groups"))!;
    const g = await kernel.create({ parent_id: groups.id, doc: { name, type: "atom.group" } }, rootUser.id);
    const m = await kernel.create({ parent_id: g.id, doc: { name: "members", type: "atom.group.member.folder" } }, rootUser.id);
    for (const u of members) {
      await kernel.create({ parent_id: m.id, doc: { name: u, type: "atom.group.member" } }, rootUser.id);
    }
    return g.id;
  };

  const makePersonalToken = async (session: Session, permissions: string[], atoms?: Id[]): Promise<string> => {
    const pw = session === admin ? ADMIN_PASSWORD : PASSWORD;
    const res = await ask("POST", "/api/v1/me/tokens", {
      session,
      body: { name: `tok-${++seq}`, permissions, ...(atoms ? { atoms } : {}), current: pw },
    });
    expect([res.status, res.body?.error]).toEqual([201, undefined]);
    return res.body.token as string;
  };

  const makeAgentAndKey = async (
    session: Session,
    permissions = ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"],
    holds: unknown[] = [],
  ): Promise<{ agentId: Id; token: string }> => {
    const pw = session === admin ? ADMIN_PASSWORD : PASSWORD;
    const ag = await ask("POST", "/api/v1/me/agents", {
      session,
      body: { name: `ag-${++seq}`, permissions, holds, current: pw },
    });
    expect([ag.status, ag.body?.error]).toEqual([201, undefined]);
    const key = await ask("POST", `/api/v1/me/agents/${ag.body.id}/keys`, {
      session,
      body: { name: "key1", current: pw },
    });
    expect([key.status, key.body?.error]).toEqual([201, undefined]);
    return { agentId: ag.body.id as Id, token: key.body.token as string };
  };

  const initMcp = async (token: string): Promise<string> => {
    const res = await fetch(`http://127.0.0.1:${atom.port}/mcp`, {
      method: "POST",
      headers: {
        host: `localhost:${atom.port}`,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
      }),
    });
    expect(res.status).toBe(200);
    const sid = res.headers.get("mcp-session-id")!;
    expect(sid).toBeTruthy();
    return sid;
  };

  const mcpCall = async (token: string, name: string, args: Record<string, unknown>) => {
    const sid = await initMcp(token);
    const res = await fetch(`http://127.0.0.1:${atom.port}/mcp`, {
      method: "POST",
      headers: {
        host: `localhost:${atom.port}`,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": sid,
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as any;
  };

  const mcpListTools = async (token: string): Promise<string[]> => {
    const sid = await initMcp(token);
    const res = await fetch(`http://127.0.0.1:${atom.port}/mcp`, {
      method: "POST",
      headers: {
        host: `localhost:${atom.port}`,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": sid,
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    return body.result.tools.map((t: any) => t.name);
  };

  return {
    atom,
    kernel,
    aliceId: uAlice.id,
    bobId: uBob.id,
    charlieId: uCharlie.id,
    adminId,
    aliceDir: uAlice.dir,
    bobDir: uBob.dir,
    adminDir,
    alice: uAlice.session,
    bob: uBob.session,
    charlie: uCharlie.session,
    admin,
    ownerRole,
    editorRole,
    viewerRole,
    listOnlyRole,
    ask,
    mcpCall,
    mcpListTools,
    makePersonalToken,
    makeAgentAndKey,
    grantUser,
    grantGroup,
    makeGroup,
  };
}

describe("#297 Part 2: Bin, Undo, Restore, Copy, and Light Lists", () => {
  let env: Awaited<ReturnType<typeof makeServer>>;

  beforeAll(async () => {
    clockMs = Date.parse("2026-12-23T12:00:00Z");
    env = await makeServer();
  });

  afterAll(async () => {
    await env?.atom.stop();
  });

  test("Key security test (Team/Salaries/Bob): Undo, Restore, Copy, and Undo after removed group / empty grant list", async () => {
    // Setup: Alice creates Team (shared with Bob), with Salaries inside restricted to Alice + admins (NO Bob).
    const teamRes = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: env.aliceDir, doc: { name: "Team", type: "atom.folder" } },
    });
    expect(teamRes.status).toBe(201);
    const teamId: Id = teamRes.body.id;

    const salRes = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: teamId, doc: { name: "Salaries", type: "atom", secret: "top-secret" } },
    });
    expect(salRes.status).toBe(201);
    const salId: Id = salRes.body.id;

    await env.grantUser(teamId, env.aliceId, env.ownerRole);
    await env.grantUser(teamId, env.bobId, env.editorRole);
    // Salaries has its own grant list: ONLY Alice (+ admins), NO Bob!
    await env.grantUser(salId, env.aliceId, env.ownerRole);

    // Pre-check: Bob reads Team (200), gets 404 on Salaries.
    expect((await env.ask("GET", `/api/v1/atoms/${teamId}`, { session: env.bob })).status).toBe(200);
    expect((await env.ask("GET", `/api/v1/atoms/${salId}`, { session: env.bob })).status).toBe(404);

    // --- A) Delete + Undo ---
    const del1 = await env.ask("DELETE", `/api/v1/atoms/${teamId}`, { session: env.alice });
    expect(del1.status).toBe(200);
    expect(del1.body.removed).toBe(teamId);
    expect(typeof del1.body.bin).toBe("string");
    const bin1: Id = del1.body.bin;

    // While in Bin: neither Alice nor Bob sees Team or Salaries; search does not find them.
    expect((await env.ask("GET", `/api/v1/atoms/${teamId}`, { session: env.bob })).status).toBe(404);
    expect((await env.ask("GET", `/api/v1/atoms/${salId}`, { session: env.alice })).status).toBe(404);
    const searchInBin = await env.ask("POST", "/api/v1/search", { session: env.alice, body: { q: "Salaries" } });
    expect(searchInBin.status).toBe(200);
    expect(searchInBin.body.atoms.some((a: any) => a.id === salId)).toBe(false);

    // Undo within 10 minutes: Team comes back with Bob's share, Salaries stays restricted (Bob gets 404), and root revision goes up by +1!
    const teamRevBeforeDel = (await env.kernel.get(teamId))?.revision ?? 1;
    const undo1 = await env.ask("POST", `/api/v1/bin/${bin1}/undo`, { session: env.alice });
    expect(undo1.status).toBe(200);
    expect(undo1.body.atom.id).toBe(teamId);
    expect(undo1.body.atom.revision).toBe(teamRevBeforeDel + 1);
    expect(undo1.body.atoms).toBe(2);
    expect((await env.ask("GET", `/api/v1/atoms/${teamId}`, { session: env.bob })).status).toBe(200);
    expect((await env.ask("GET", `/api/v1/atoms/${salId}`, { session: env.bob })).status).toBe(404);
    expect((await env.ask("GET", `/api/v1/atoms/${salId}`, { session: env.alice })).status).toBe(200);
    // Search finds Salaries again immediately after Undo.
    const searchAfterUndo = await env.ask("POST", "/api/v1/search", { session: env.alice, body: { q: "Salaries" } });
    expect(searchAfterUndo.status).toBe(200);
    expect(searchAfterUndo.body.atoms.some((a: any) => a.id === salId)).toBe(true);

    // --- B) Delete + Undo when a group on Bonuses' grant list is deleted (list stays even if empty!) ---
    const tempGroup = await env.makeGroup("temp-finance", [env.aliceId, env.charlieId]);
    const restrictedRes = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: teamId, doc: { name: "Bonuses", type: "atom" } },
    });
    expect(restrictedRes.status).toBe(201);
    const bonusId: Id = restrictedRes.body.id;
    // Create a grant list on Bonuses with ONLY tempGroup (Alice has delete via tempGroup; when tempGroup is deleted, 0 grants survive!).
    const rbac = (await env.kernel.byUrn("rbac"))!;
    const bonusList = await env.kernel.create({ parent_id: rbac.id, doc: { name: bonusId, type: "atom.rbac" } });
    await env.kernel.create({ parent_id: bonusList.id, doc: { name: tempGroup, type: "atom.rbac.group", role_id: env.ownerRole } });
    // Before delete: Charlie reads Bonuses (via tempGroup), Bob gets 404.
    expect((await env.ask("GET", `/api/v1/atoms/${bonusId}`, { session: env.charlie })).status).toBe(200);
    expect((await env.ask("GET", `/api/v1/atoms/${bonusId}`, { session: env.bob })).status).toBe(404);

    // Delete Team -> goes to Bin. Now delete tempGroup while Team is in Bin!
    const del2 = await env.ask("DELETE", `/api/v1/atoms/${teamId}`, { session: env.alice });
    expect(del2.status).toBe(200);
    await env.kernel.remove(tempGroup);

    // Undo Team: Bonuses' grant list atom MUST still be restored even with 0 surviving grants -> Bob STILL gets 404!
    const undo2 = await env.ask("POST", `/api/v1/bin/${del2.body.bin}/undo`, { session: env.alice });
    expect(undo2.status).toBe(200);
    expect((await env.ask("GET", `/api/v1/atoms/${teamId}`, { session: env.bob })).status).toBe(200);
    expect((await env.ask("GET", `/api/v1/atoms/${bonusId}`, { session: env.bob })).status).toBe(404);
    expect((await env.ask("GET", `/api/v1/atoms/${bonusId}`, { session: env.charlie })).status).toBe(404);
    expect(await env.kernel.child(rbac.id, bonusId)).not.toBeNull();
    // Clean up Bonuses (whose empty grant list restricts even Alice now) before copying Team in Step C.
    await env.kernel.remove(bonusId);

    // --- C) Copy Team into a folder shared with Bob -> BOTH copied Team and copied Salaries get strict lists -> Bob gets 404! ---
    const sharedHolder = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: env.aliceDir, doc: { name: "SharedHolder", type: "atom.folder" } },
    });
    expect(sharedHolder.status).toBe(201);
    await env.grantUser(sharedHolder.body.id, env.aliceId, env.ownerRole);
    await env.grantUser(sharedHolder.body.id, env.bobId, env.viewerRole);

    const copyRes = await env.ask("POST", `/api/v1/atoms/${teamId}/copy`, {
      session: env.alice,
      body: { parent_id: sharedHolder.body.id, name: "Team Copy" },
    });
    expect(copyRes.status).toBe(201);
    const copiedTeamId: Id = copyRes.body.id;
    expect(copiedTeamId).not.toBe(teamId);
    const copiedChildren = await env.kernel.children(copiedTeamId);
    const copiedSal = copiedChildren.atoms.find(a => a.name === "Salaries")!;
    expect(copiedSal).toBeDefined();
    expect(copiedSal.id).not.toBe(salId);
    // Bob gets 404 on BOTH copied Team AND copied Salaries (root included got strict list!).
    expect((await env.ask("GET", `/api/v1/atoms/${copiedTeamId}`, { session: env.bob })).status).toBe(404);
    expect((await env.ask("GET", `/api/v1/atoms/${copiedSal.id}`, { session: env.bob })).status).toBe(404);
    expect((await env.ask("GET", `/api/v1/atoms/${copiedTeamId}`, { session: env.alice })).status).toBe(200);

    // --- D) Delete + Restore -> strict lists on Team and Salaries + `former_shares` names Bob + root revision goes up by +1! ---
    const teamRevBeforeRestore = (await env.kernel.get(teamId))!.revision;
    const del3 = await env.ask("DELETE", `/api/v1/atoms/${teamId}`, { session: env.alice });
    expect(del3.status).toBe(200);
    const restoreRes = await env.ask("POST", `/api/v1/me/bin/${del3.body.bin}/restore`, { session: env.alice });
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.body.atom.id).toBe(teamId);
    expect(restoreRes.body.atom.revision).toBe(teamRevBeforeRestore + 1);
    expect(restoreRes.body.moved_to_my_atoms).toBe(false);
    expect(restoreRes.body.renamed).toBe(false);
    expect(restoreRes.body.former_shares.some((s: any) => s.atom_id === teamId && s.principal_id === env.bobId)).toBe(true);
    // Administrators are NOT listed as former shares (they always stay).
    const adminsGroup = (await env.kernel.byUrn("group/administrators"))!.id;
    expect(restoreRes.body.former_shares.some((s: any) => s.principal_id === adminsGroup)).toBe(false);
    // After Restore, Bob gets 404 on BOTH Team AND Salaries!
    expect((await env.ask("GET", `/api/v1/atoms/${teamId}`, { session: env.bob })).status).toBe(404);
    expect((await env.ask("GET", `/api/v1/atoms/${salId}`, { session: env.bob })).status).toBe(404);
    expect((await env.ask("GET", `/api/v1/atoms/${salId}`, { session: env.alice })).status).toBe(200);
  });

  test("Bin session-only (A34), CSRF (W11), Origin: null pre-auth refusal, and admin Bin access", async () => {
    const personalTok = await env.makePersonalToken(env.alice, ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"]);
    const { token: agentTok } = await env.makeAgentAndKey(env.alice);

    // Personal token and agent key are refused 401 session.unknown on ALL Bin endpoints.
    for (const tok of [personalTok, agentTok]) {
      expect((await env.ask("GET", "/api/v1/me/bin", { token: tok })).status).toBe(401);
      expect((await env.ask("DELETE", "/api/v1/me/bin", { token: tok })).status).toBe(401);
      expect((await env.ask("DELETE", "/api/v1/me/bin/abc", { token: tok })).status).toBe(401);
      expect((await env.ask("POST", "/api/v1/me/bin/abc/restore", { token: tok })).status).toBe(401);
      expect((await env.ask("GET", "/api/v1/bin", { token: tok })).status).toBe(401);
      expect((await env.ask("POST", "/api/v1/bin/abc/undo", { token: tok })).status).toBe(401);
    }

    // Origin: null is refused pre-auth with 403 request.forged on Bin paths.
    const nullOriginMe = await env.ask("GET", "/api/v1/me/bin", { session: env.alice, headers: { origin: "null" } });
    expect(nullOriginMe.status).toBe(403);
    expect(nullOriginMe.body.error).toBe("request.forged");
    const nullOriginAdmin = await env.ask("POST", "/api/v1/bin/abc/undo", { session: env.admin, headers: { origin: "null" } });
    expect(nullOriginAdmin.status).toBe(403);
    expect(nullOriginAdmin.body.error).toBe("request.forged");

    // Missing CSRF guard on Bin mutation -> 403 request.forged.
    const noGuard = await env.ask("DELETE", "/api/v1/me/bin", { session: env.alice, omitGuard: true });
    expect(noGuard.status).toBe(403);
    expect(noGuard.body.error).toBe("request.forged");

    // Non-admin refused 403 on administrators' Bin `/api/v1/bin`.
    expect((await env.ask("GET", "/api/v1/bin", { session: env.alice })).status).toBe(403);
    expect((await env.ask("DELETE", "/api/v1/bin", { session: env.alice })).status).toBe(403);

    // Non-userdir root atom deleted by admin goes to administrators' Bin (`owner_id: null`).
    const rootAtom = await env.ask("POST", "/api/v1/atoms", {
      session: env.admin,
      body: { parent_id: null, doc: { name: "org-root-item", type: "atom.folder" } },
    });
    expect(rootAtom.status).toBe(201);
    await env.grantUser(rootAtom.body.id, env.adminId, env.ownerRole);
    const delRoot = await env.ask("DELETE", `/api/v1/atoms/${rootAtom.body.id}`, { session: env.admin });
    expect(delRoot.status).toBe(200);
    expect(typeof delRoot.body.bin).toBe("string");
    const adminBin = await env.ask("GET", "/api/v1/bin", { session: env.admin });
    expect(adminBin.status).toBe(200);
    expect(adminBin.body.entries.some((e: any) => e.id === delRoot.body.bin && e.owner_id === null)).toBe(true);
    // Admin restores it back to roots.
    const restoreRoot = await env.ask("POST", `/api/v1/bin/${delRoot.body.bin}/restore`, { session: env.admin });
    expect(restoreRoot.status).toBe(200);
    expect(restoreRoot.body.atom.parent_id).toBeNull();
    expect(restoreRoot.body.moved_to_my_atoms).toBe(false);
  });

  test("Undo escalation & edge cases: lost atom.create, 10-min expiry, wrong user, name/URN collision, concurrent Undo, agent delete undone by owner", async () => {
    const parent = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: env.aliceDir, doc: { name: "UndoParent", type: "atom.folder" } },
    });
    const parentId: Id = parent.body.id;
    await env.grantUser(parentId, env.aliceId, env.ownerRole);
    await env.grantUser(parentId, env.bobId, env.editorRole);

    // Bob creates and deletes an item inside Alice's shared folder -> goes to Alice's Bin, `by = bob`!
    const item = await env.ask("POST", "/api/v1/atoms", {
      session: env.bob,
      body: { parent_id: parentId, doc: { name: "BobsNote", type: "atom" }, urn: "custom/bobs-note" },
    });
    expect(item.status).toBe(201);
    const del = await env.ask("DELETE", `/api/v1/atoms/${item.body.id}`, { session: env.bob });
    expect(del.status).toBe(200);
    const binId: Id = del.body.bin;

    // Alice (Bin owner, NOT deleter) cannot Undo (404).
    expect((await env.ask("POST", `/api/v1/bin/${binId}/undo`, { session: env.alice })).status).toBe(404);

    // Downgrade Bob on parent to viewer (no `atom.create`) -> Bob's Undo MUST be refused 403!
    await env.grantUser(parentId, env.bobId, env.viewerRole);
    const undoDenied = await env.ask("POST", `/api/v1/bin/${binId}/undo`, { session: env.bob });
    expect(undoDenied.status).toBe(403);
    expect(undoDenied.body.error).toBe("permission.denied");

    // Restore Bob's editor role, create sibling with same name -> Undo refused 409 atom.name_taken, entry stays!
    await env.grantUser(parentId, env.bobId, env.editorRole);
    const blocker = await env.ask("POST", "/api/v1/atoms", {
      session: env.bob,
      body: { parent_id: parentId, doc: { name: "BobsNote", type: "atom" } },
    });
    const undoNameTaken = await env.ask("POST", `/api/v1/bin/${binId}/undo`, { session: env.bob });
    expect(undoNameTaken.status).toBe(409);
    expect(undoNameTaken.body.error).toBe("atom.name_taken");
    await env.kernel.remove(blocker.body.id);

    // Create another atom taking the URN -> Undo refused 409 atom.urn_taken, entry stays!
    const urnBlocker = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: env.aliceDir, doc: { name: "UrnBlocker", type: "atom" }, urn: "custom/bobs-note" },
    });
    const undoUrnTaken = await env.ask("POST", `/api/v1/bin/${binId}/undo`, { session: env.bob });
    expect(undoUrnTaken.status).toBe(409);
    expect(undoUrnTaken.body.error).toBe("atom.urn_taken");
    await env.kernel.remove(urnBlocker.body.id);

    // Two concurrent Undos: exactly 1 succeeds (200) and 1 fails (404).
    const [u1, u2] = await Promise.all([
      env.ask("POST", `/api/v1/bin/${binId}/undo`, { session: env.bob }),
      env.ask("POST", `/api/v1/bin/${binId}/undo`, { session: env.bob }),
    ]);
    expect([u1.status, u2.status].sort()).toEqual([200, 404]);

    // 10-minute expiry check: delete again, advance clock 10m + 1s -> Undo refused 409 bin.undo_over, Restore still works!
    const delAgain = await env.ask("DELETE", `/api/v1/atoms/${item.body.id}`, { session: env.bob });
    clockMs += BIN_UNDO_MS + 1_000;
    const undoExpired = await env.ask("POST", `/api/v1/bin/${delAgain.body.bin}/undo`, { session: env.bob });
    expect(undoExpired.status).toBe(409);
    expect(undoExpired.body.error).toBe("bin.undo_over");
    expect(SAID["bin.undo_over"]).toContain("still in the Bin");
    expect(SAID["bin.place_gone"]).toContain("still in the Bin");
    // Entry still in Alice's Bin and restorable by Alice.
    const rest = await env.ask("POST", `/api/v1/me/bin/${delAgain.body.bin}/restore`, { session: env.alice });
    expect(rest.status).toBe(200);

    // Agent delete -> owner can Undo in browser session within 10 minutes, agent itself cannot!
    const { token: agentTok } = await env.makeAgentAndKey(env.alice);
    const agNote = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: env.aliceDir, doc: { name: "AgentDelTarget", type: "atom" } },
    });
    const agDel = await env.ask("DELETE", `/api/v1/atoms/${agNote.body.id}`, { token: agentTok });
    expect(agDel.status).toBe(200);
    expect(typeof agDel.body.bin).toBe("string");
    // Agent refused on Undo (401 session.unknown).
    expect((await env.ask("POST", `/api/v1/bin/${agDel.body.bin}/undo`, { token: agentTok })).status).toBe(401);
    // Owner CAN undo agent's delete in a session!
    const ownerUndo = await env.ask("POST", `/api/v1/bin/${agDel.body.bin}/undo`, { session: env.alice });
    expect(ownerUndo.status).toBe(200);
    expect(ownerUndo.body.atom.id).toBe(agNote.body.id);
  });

  test("Restore fallback to My Atoms, sibling name collision, free vs taken URN, and bin.id_taken", async () => {
    const folder = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: env.aliceDir, doc: { name: "GoneFolder", type: "atom.folder" } },
    });
    const plan = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: folder.body.id, doc: { name: "Plan", type: "atom" }, urn: "custom/plan-urn" },
    });
    const delPlan = await env.ask("DELETE", `/api/v1/atoms/${plan.body.id}`, { session: env.alice });
    expect(delPlan.status).toBe(200);

    // Delete parent folder, create a sibling named "Plan" in Alice's My Atoms, and take the URN.
    await env.kernel.remove(folder.body.id);
    await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: env.aliceDir, doc: { name: "Plan", type: "atom" }, urn: "custom/plan-urn" },
    });

    const restored = await env.ask("POST", `/api/v1/me/bin/${delPlan.body.bin}/restore`, { session: env.alice });
    expect(restored.status).toBe(200);
    expect(restored.body.moved_to_my_atoms).toBe(true);
    expect(restored.body.renamed).toBe(true);
    expect(restored.body.atom.id).toBe(plan.body.id);
    expect(restored.body.atom.parent_id).toBe(env.aliceDir);
    expect(restored.body.atom.name).toBe("Plan 2");
    expect(restored.body.atom.urn).toBeNull(); // taken URN dropped!

    // Free URN is kept on Restore.
    const freeUrnAtom = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: env.aliceDir, doc: { name: "KeepUrn", type: "atom" }, urn: "custom/free-urn" },
    });
    const delFree = await env.ask("DELETE", `/api/v1/atoms/${freeUrnAtom.body.id}`, { session: env.alice });
    const restFree = await env.ask("POST", `/api/v1/me/bin/${delFree.body.bin}/restore`, { session: env.alice });
    expect(restFree.status).toBe(200);
    expect(restFree.body.atom.urn).toBe("custom/free-urn");

    // 409 bin.id_taken when live atom holds the same ID as a bin_atom row.
    const idTarget = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: env.aliceDir, doc: { name: "CollisionTarget", type: "atom" } },
    });
    const delId = await env.ask("DELETE", `/api/v1/atoms/${idTarget.body.id}`, { session: env.alice });
    // Re-insert a live atom with the same ID directly via insertBulkSubtree to simulate ID reuse.
    const nowIso = new Date(clockMs).toISOString();
    await env.kernel.insertBulkSubtree({
      atoms: [{
        id: idTarget.body.id,
        parent_id: env.aliceDir,
        path: `${(await env.kernel.get(env.aliceDir))!.path.join("/")}/${idTarget.body.id}`,
        name: "LiveSameId",
        type: "atom",
        system: false,
        doc: { name: "LiveSameId", type: "atom" },
        docText: JSON.stringify({ name: "LiveSameId", type: "atom" }),
        config: null,
        configText: null,
        urn: null,
        revision: 1,
        created_at: nowIso,
        updated_at: nowIso,
        created_by: env.aliceId,
        updated_by: env.aliceId,
        created_via: null,
        updated_via: null,
        text_by: null,
        text_via: null,
      }],
      grants: [],
      rootId: idTarget.body.id,
    });
    const restTaken = await env.ask("POST", `/api/v1/me/bin/${delId.body.bin}/restore`, { session: env.alice });
    expect(restTaken.status).toBe(409);
    expect(restTaken.body.error).toBe("bin.id_taken");
  });

  test("Ineligible deletes, ?bin=required, Bin quotas (409 bin.full), drafts & opened lifecycle, and forgetUser transfer", async () => {
    // System atom delete without ?bin=required -> permanent delete (`bin: null`); with ?bin=required -> 409 bin.not_allowed.
    const sysAtom = await env.ask("POST", "/api/v1/atoms", {
      session: env.admin,
      body: { parent_id: env.adminDir, doc: { name: "SysThing", type: "atom", system: true } },
    });
    expect(sysAtom.status).toBe(201);
    const reqBin = await env.ask("DELETE", `/api/v1/atoms/${sysAtom.body.id}?bin=required`, { session: env.admin });
    expect(reqBin.status).toBe(409);
    expect(reqBin.body.error).toBe("bin.not_allowed");
    const badBin = await env.ask("DELETE", `/api/v1/atoms/${sysAtom.body.id}?bin=bogus`, { session: env.admin });
    expect(badBin.status).toBe(400);
    expect(badBin.body.error).toBe("input.invalid");
    const permDel = await env.ask("DELETE", `/api/v1/atoms/${sysAtom.body.id}`, { session: env.admin });
    expect(permDel.status).toBe(200);
    expect(permDel.body).toEqual({ removed: sysAtom.body.id, bin: null });

    // Drafts & opened: kept while in Bin & after Undo/Restore; removed on delete-for-good, empty Bin, and permanent delete.
    const note = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: env.aliceDir, doc: { name: "DraftedNote", type: "atom" } },
    });
    await env.kernel.putDraft({ userId: env.aliceId, atomId: note.body.id, app: "@avioos/editor", revision: 1, base: null, text: "unsaved text", at: clockMs });
    await env.kernel.recordOpened([{ userId: env.aliceId, atomId: note.body.id, at: clockMs }]);

    const delToBin = await env.ask("DELETE", `/api/v1/atoms/${note.body.id}`, { session: env.alice });
    expect(delToBin.status).toBe(200);
    // Draft and opened still in kernel while in Bin!
    expect((await env.kernel.getDraft(env.aliceId, note.body.id))?.text).toBe("unsaved text");
    expect((await env.kernel.listOpened(env.aliceId)).some(o => o.atomId === note.body.id)).toBe(true);

    // Undo keeps draft & opened.
    expect((await env.ask("POST", `/api/v1/bin/${delToBin.body.bin}/undo`, { session: env.alice })).status).toBe(200);
    expect((await env.kernel.getDraft(env.aliceId, note.body.id))?.text).toBe("unsaved text");

    // Delete to Bin then delete-for-good -> removes draft & opened!
    const delToBin2 = await env.ask("DELETE", `/api/v1/atoms/${note.body.id}`, { session: env.alice });
    const delGood = await env.ask("DELETE", `/api/v1/me/bin/${delToBin2.body.bin}`, { session: env.alice });
    expect(delGood.status).toBe(200);
    expect(await env.kernel.getDraft(env.aliceId, note.body.id)).toBeNull();
    expect((await env.kernel.listOpened(env.aliceId)).some(o => o.atomId === note.body.id)).toBe(false);

    // Draft bounds: > 1 MiB refused `atom.too_large`, 51st draft refused `draft.full`, opened pruned to 50.
    let errTooLarge = "";
    try {
      await env.kernel.putDraft({ userId: env.charlieId, atomId: "a1", app: "@avioos/editor", revision: 1, base: null, text: "x".repeat(DRAFT_MAX_BYTES + 1), at: clockMs });
    } catch (e: any) {
      errTooLarge = e.code;
    }
    expect(errTooLarge).toBe("file.too_large");

    for (let i = 0; i < DRAFT_MAX_PER_USER; i++) {
      await env.kernel.putDraft({ userId: env.charlieId, atomId: `draft-atom-${i}`, app: "@avioos/editor", revision: 1, base: null, text: `d${i}`, at: clockMs + i });
    }
    let errFull = "";
    try {
      await env.kernel.putDraft({ userId: env.charlieId, atomId: "draft-atom-50", app: "@avioos/editor", revision: 1, base: null, text: "51st", at: clockMs + 99 });
    } catch (e: any) {
      errFull = e.code;
    }
    expect(errFull).toBe("draft.full");
    // Updating existing draft still succeeds when at 50!
    await env.kernel.putDraft({ userId: env.charlieId, atomId: "draft-atom-0", app: "@avioos/editor", revision: 2, base: "c".repeat(64), text: "updated", at: clockMs + 100 });
    expect((await env.kernel.getDraft(env.charlieId, "draft-atom-0"))?.text).toBe("updated");
    expect((await env.kernel.getDraft(env.charlieId, "draft-atom-0"))?.base).toBe("c".repeat(64));

    const openedAtomIds: Id[] = [];
    await env.kernel.transaction(async tx => {
      for (let i = 0; i < OPENED_MAX_PER_USER + 10; i++) {
        const made = await tx.create({ parent_id: env.aliceDir, doc: { name: `opened-${i}`, type: "atom" } }, env.aliceId);
        openedAtomIds.push(made.id);
      }
    });
    for (let i = 0; i < openedAtomIds.length; i++) {
      await env.kernel.recordOpened([{ userId: env.charlieId, atomId: openedAtomIds[i]!, at: clockMs + i * 1000 }]);
    }
    const openedList = await env.kernel.listOpened(env.charlieId, 100);
    expect(openedList.length).toBe(OPENED_MAX_PER_USER);
    expect(openedList[0]!.atomId).toBe(openedAtomIds[OPENED_MAX_PER_USER + 9]!);

    // Bin quota (`409 bin.full` on ?bin=required / MCP / agents; plain REST DELETE falls back to permanent delete `bin: null`).
    const small = await makeServer({ binLimits: { maxEntries: 2, maxBytes: 1024 * 1024 } });
    try {
      const a1 = await small.ask("POST", "/api/v1/atoms", { session: small.alice, body: { parent_id: small.aliceDir, doc: { name: "q1", type: "atom" } } });
      const a2 = await small.ask("POST", "/api/v1/atoms", { session: small.alice, body: { parent_id: small.aliceDir, doc: { name: "q2", type: "atom" } } });
      const a3 = await small.ask("POST", "/api/v1/atoms", { session: small.alice, body: { parent_id: small.aliceDir, doc: { name: "q3", type: "atom" } } });
      const a4 = await small.ask("POST", "/api/v1/atoms", { session: small.alice, body: { parent_id: small.aliceDir, doc: { name: "q4", type: "atom" } } });
      expect((await small.ask("DELETE", `/api/v1/atoms/${a1.body.id}`, { session: small.alice })).status).toBe(200);
      expect((await small.ask("DELETE", `/api/v1/atoms/${a2.body.id}`, { session: small.alice })).status).toBe(200);

      // 1) `?bin=required` refuses `409 bin.full` and leaves atom live!
      const fullReq = await small.ask("DELETE", `/api/v1/atoms/${a3.body.id}?bin=required`, { session: small.alice });
      expect(fullReq.status).toBe(409);
      expect(fullReq.body.error).toBe("bin.full");
      expect((await small.ask("GET", `/api/v1/atoms/${a3.body.id}`, { session: small.alice })).status).toBe(200);

      // 2) MCP `atom_delete` with a PERSONAL token is ALWAYS bin=required -> refuses `bin.full`, never permanent!
      const alicePersonalTok = await small.makePersonalToken(small.alice, ["atom.get", "atom.list", "atom.delete"]);
      const mcpFull = await small.mcpCall(alicePersonalTok, "atom_delete", { id: a3.body.id });
      expect(mcpFull.result.isError).toBe(true);
      expect(mcpFull.result.structuredContent.error).toBe("bin.full");
      expect((await small.ask("GET", `/api/v1/atoms/${a3.body.id}`, { session: small.alice })).status).toBe(200);

      // 3) Plain REST `DELETE` WITHOUT `?bin=required` deletes permanently (`bin: null`) so today's clients keep working!
      const plainFull = await small.ask("DELETE", `/api/v1/atoms/${a4.body.id}`, { session: small.alice });
      expect(plainFull.status).toBe(200);
      expect(plainFull.body).toEqual({ removed: a4.body.id, bin: null });
      expect((await small.ask("GET", `/api/v1/atoms/${a4.body.id}`, { session: small.alice })).status).toBe(404);
      // Existing 2 Bin entries remain untouched.
      expect((await small.ask("GET", "/api/v1/me/bin", { session: small.alice })).body.entries.length).toBe(2);

      // Empty Bin frees quota.
      const emptied = await small.ask("DELETE", "/api/v1/me/bin", { session: small.alice });
      expect(emptied.status).toBe(200);
      expect(emptied.body.deleted_entries).toBe(2);
      expect((await small.ask("DELETE", `/api/v1/atoms/${a3.body.id}`, { session: small.alice })).status).toBe(200);

      // Removed user (`forgetUser`): remaining Bin entries transfer to administrators' Bin with `was_owner`, and drafts/opened are cleared!
      await small.kernel.putDraft({ userId: small.aliceId, atomId: a3.body.id, app: "@avioos/editor", revision: 1, base: null, text: "bye", at: clockMs });
      await small.kernel.recordOpened([{ userId: small.aliceId, atomId: a3.body.id, at: clockMs }]);
      const delUser = await small.ask("DELETE", `/api/v1/atoms/${small.aliceId}`, { session: small.admin });
      expect(delUser.status).toBe(200);
      const adminBinAfter = await small.ask("GET", "/api/v1/bin", { session: small.admin });
      expect(adminBinAfter.body.entries.some((e: any) => e.owner_id === null && e.was_owner === small.aliceId && e.name === "q3")).toBe(true);
      expect(await small.kernel.getDraft(small.aliceId, a3.body.id)).toBeNull();
      expect(await small.kernel.listOpened(small.aliceId)).toEqual([]);
    } finally {
      await small.atom.stop();
    }
  });

  test("Copy: internal ref rewriting, URN stripping, atom.get on every descendant, copier readability pre-check, 429 copy.busy, single created change, and MCP atom_copy/atom_delete + holds", async () => {
    // Define a custom type with a `ref: true` field so we can verify internal ref rewriting!
    const typesFolder = (await env.kernel.byUrn("types"))!;
    const rootUser = (await env.kernel.byUrn("user/root"))!;
    await env.kernel.create(
      {
        parent_id: typesFolder.id,
        doc: {
          name: "custom.linked",
          type: "atom.type",
          paths: [
            { name: "target", type: "atom", ref: true },
          ],
        },
      },
      rootUser.id,
    );

    const extAtom = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: env.aliceDir, doc: { name: "ExternalTarget", type: "atom" } },
    });
    const srcFolder = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: env.aliceDir, doc: { name: "SrcTree", type: "atom.folder" }, urn: "custom/src-tree" },
    });
    const innerA = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: srcFolder.body.id, doc: { name: "InnerA", type: "atom" }, urn: "custom/inner-a" },
    });
    const innerB = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: {
        parent_id: srcFolder.body.id,
        doc: {
          name: "InnerB",
          type: "custom.linked",
          target: innerA.body.id,
          links: [
            { target_id: innerA.body.id, label: "internal" },
            { target_id: extAtom.body.id, label: "external" },
          ],
        },
      },
    });
    expect(innerB.status).toBe(201);

    const beforeChange = (await env.kernel.changes(Number.MAX_SAFE_INTEGER)).last;
    const copied = await env.ask("POST", `/api/v1/atoms/${srcFolder.body.id}/copy`, {
      session: env.alice,
      body: { parent_id: env.aliceDir, name: "CopiedTree" },
    });
    expect(copied.status).toBe(201);
    expect(copied.body.id).not.toBe(srcFolder.body.id);
    expect(copied.body.urn).toBeNull(); // URNs stripped!

    // Single `created` change with `atoms: 3`!
    const afterChanges = await env.kernel.changes(beforeChange);
    const createdChanges = afterChanges.changes.filter(c => c.kind === "created" && c.id === copied.body.id);
    expect(createdChanges.length).toBe(1);
    expect(createdChanges[0]!.atoms).toBe(3);

    const children = (await env.kernel.children(copied.body.id)).atoms;
    const copiedA = children.find(c => c.name === "InnerA")!;
    const copiedB = children.find(c => c.name === "InnerB")!;
    expect(copiedA.id).not.toBe(innerA.body.id);
    expect(copiedA.urn).toBeNull();
    // Internal ref rewritten to copiedA.id; doc.links entries stay untouched (GR1 keeps target IDs out of doc).
    expect(copiedB.doc.target).toBe(copiedA.id);
    expect((copiedB.doc.links as any[])[0].target_id).toBe(innerA.body.id);
    expect((copiedB.doc.links as any[])[1].target_id).toBe(extAtom.body.id);

    // Search finds copied atoms immediately.
    const foundCopy = await env.ask("POST", "/api/v1/search", { session: env.alice, body: { q: "CopiedTree" } });
    expect(foundCopy.status).toBe(200);
    expect(foundCopy.body.atoms.some((a: any) => a.id === copied.body.id)).toBe(true);

    // `atom.get` on EVERY atom in subtree: Bob can read parent but not restricted child -> copy refused 403!
    const partialParent = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: env.aliceDir, doc: { name: "PartialParent", type: "atom.folder" } },
    });
    const hiddenChild = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: partialParent.body.id, doc: { name: "HiddenChild", type: "atom" } },
    });
    await env.grantUser(partialParent.body.id, env.aliceId, env.ownerRole);
    await env.grantUser(partialParent.body.id, env.bobId, env.viewerRole);
    await env.grantUser(hiddenChild.body.id, env.aliceId, env.ownerRole);

    const bobCopyPartial = await env.ask("POST", `/api/v1/atoms/${partialParent.body.id}/copy`, {
      session: env.bob,
      body: { parent_id: env.bobDir, name: "StolenCopy" },
    });
    expect(bobCopyPartial.status).toBe(403);
    expect(bobCopyPartial.body.error).toBe("permission.denied");
    expect(await env.kernel.child(env.bobDir, "StolenCopy")).toBeNull();

    // Copier-readability pre-check BEFORE writing:
    // Bob (non-admin) owns a restricted atom `BobSecret` and has `atom.create` on Alice's folder `AliceDrop`.
    // Copying `BobSecret` into `AliceDrop` would give it a strict list `[Alice, administrators]`, locking Bob out -> MUST refuse 403 before writing!
    const aliceDrop = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: env.aliceDir, doc: { name: "AliceDrop", type: "atom.folder" } },
    });
    await env.grantUser(aliceDrop.body.id, env.aliceId, env.ownerRole);
    await env.grantUser(aliceDrop.body.id, env.bobId, env.editorRole);

    const bobSecret = await env.ask("POST", "/api/v1/atoms", {
      session: env.bob,
      body: { parent_id: env.bobDir, doc: { name: "BobSecret", type: "atom" } },
    });
    await env.grantUser(bobSecret.body.id, env.bobId, env.ownerRole);

    const lockoutCopy = await env.ask("POST", `/api/v1/atoms/${bobSecret.body.id}/copy`, {
      session: env.bob,
      body: { parent_id: aliceDrop.body.id, name: "WouldLockOut" },
    });
    expect(lockoutCopy.status).toBe(403);
    expect(lockoutCopy.body.error).toBe("permission.denied");
    expect(await env.kernel.child(aliceDrop.body.id, "WouldLockOut")).toBeNull();

    // Per-user concurrency guard -> `429 copy.busy` with `wait: 1`.
    const guard = openCopyGuard();
    let busyCode = "";
    let busyWait = "";
    await withCopyGuard(guard, env.aliceId, async () => {
      try {
        await withCopyGuard(guard, env.aliceId, async () => {});
      } catch (e: any) {
        busyCode = e.code;
        busyWait = e.about;
      }
    });
    expect(busyCode).toBe("copy.busy");
    expect(busyWait).toBe("1");

    // MCP `tools/list`, `atom_delete` (30-day Bin notice, no undo/restore tools), `atom_copy` + create hold!
    const { token: agentTok } = await env.makeAgentAndKey(
      env.alice,
      ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"],
      [{ action: "create" }],
    );
    const toolNames = await env.mcpListTools(agentTok);
    expect(toolNames).toContain("atom_copy");
    expect(toolNames).toContain("atom_delete");
    expect(toolNames.some(t => t.includes("undo") || t.includes("restore") || t.includes("bin"))).toBe(false);

    // MCP `atom_copy` triggers create hold -> owner allows -> copies atom + records 1 agent_trail row!
    const copySrc = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: env.aliceDir, doc: { name: "McpCopySrc", type: "atom" } },
    });
    const heldCopy = await env.mcpCall(agentTok, "atom_copy", {
      id: copySrc.body.id,
      parent_id: env.aliceDir,
      name: "McpCopyDst",
      reason: "copying note",
    });
    const heldMeta = heldCopy.result.structuredContent.trusted;
    expect(heldMeta.status).toBe("waiting");
    const heldId: Id = heldMeta.held_call.id;

    // Owner allows held copy -> creates McpCopyDst!
    const allowRes = await env.ask("POST", `/api/v1/held-calls/${heldId}/answer`, {
      session: env.alice,
      body: { answer: "allow" },
    });
    expect(allowRes.status).toBe(200);
    expect(allowRes.body.outcome).toBe("done");
    const copiedViaMcp = await env.kernel.child(env.aliceDir, "McpCopyDst");
    expect(copiedViaMcp).not.toBeNull();

    // MCP `atom_delete` moves to Bin and reports 30-day retention!
    const { token: unheldAgentTok } = await env.makeAgentAndKey(env.alice);
    const mcpDel = await env.mcpCall(unheldAgentTok, "atom_delete", { id: copiedViaMcp!.id });
    const delTrusted = mcpDel.result.structuredContent.trusted;
    expect(delTrusted.in_bin).toBe(true);
    expect(delTrusted.retention_days).toBe(30);
    expect(typeof delTrusted.bin).toBe("string");
  });

  test("Light list (?fields=light): children and roots, W7 list-only shape, AG12 updated_via, and 400 input.invalid", async () => {
    const folder = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: env.aliceDir, doc: { name: "LightFolder", type: "atom.folder" } },
    });
    await env.grantUser(folder.body.id, env.aliceId, env.ownerRole);
    await env.grantUser(folder.body.id, env.bobId, env.viewerRole);
    await env.grantUser(folder.body.id, env.charlieId, env.listOnlyRole);

    const { agentId, token: agTok } = await env.makeAgentAndKey(env.alice);
    const big = await env.ask("POST", "/api/v1/atoms", {
      token: agTok,
      body: { parent_id: folder.body.id, doc: { name: "BigDoc", type: "atom", payload: "A".repeat(10_000) } },
    });
    expect(big.status).toBe(201);

    // Owner sees exact agent ID in `updated_via` and `urn: null`, NO `doc`, NO `config`, NO `revision`.
    const lightAlice = await env.ask("GET", `/api/v1/atoms/${folder.body.id}/children?fields=light`, { session: env.alice });
    expect(lightAlice.status).toBe(200);
    expect(lightAlice.body.atoms.length).toBe(1);
    const itemAlice = lightAlice.body.atoms[0];
    expect(itemAlice.id).toBe(big.body.id);
    expect(itemAlice.name).toBe("BigDoc");
    expect(itemAlice.type).toBe("atom");
    expect(itemAlice.urn).toBeNull();
    expect(itemAlice.updated_via).toBe(agentId);
    expect("doc" in itemAlice).toBe(false);
    expect("config" in itemAlice).toBe(false);
    expect("revision" in itemAlice).toBe(false);

    // Bob (viewer, non-owner, non-admin) sees `updated_via: true` (AG12)!
    const lightBob = await env.ask("GET", `/api/v1/atoms/${folder.body.id}/children?fields=light`, { session: env.bob });
    expect(lightBob.status).toBe(200);
    expect(lightBob.body.atoms[0].updated_via).toBe(true);
    expect("doc" in lightBob.body.atoms[0]).toBe(false);

    // AG12: an agent (even owned by Alice!) MUST see `updated_via: true`, NEVER raw agent IDs!
    const { token: otherAgentTok } = await env.makeAgentAndKey(env.alice);
    const lightAgent = await env.ask("GET", `/api/v1/atoms/${folder.body.id}/children?fields=light`, { token: otherAgentTok });
    expect(lightAgent.status).toBe(200);
    expect(lightAgent.body.atoms[0].updated_via).toBe(true);
    expect("doc" in lightAgent.body.atoms[0]).toBe(false);

    // Charlie (list-only on children, readable parent) — W7 listed-not-got MUST NOT include `urn` or `updated_at`!
    await env.grantUser(folder.body.id, env.charlieId, env.viewerRole);
    await env.grantUser(big.body.id, env.charlieId, env.listOnlyRole);
    const lightCharlie = await env.ask("GET", `/api/v1/atoms/${folder.body.id}/children?fields=light`, { session: env.charlie });
    expect(lightCharlie.status).toBe(200);
    expect(lightCharlie.body.atoms).toEqual([{ id: big.body.id, name: "BigDoc", type: "atom" }]);

    // Roots `?fields=light` returns `urn` for readable seed roots (no second request needed!) and zero `doc`.
    const lightRoots = await env.ask("GET", "/api/v1/roots?fields=light", { session: env.admin });
    expect(lightRoots.status).toBe(200);
    expect(lightRoots.body.atoms.length).toBeGreaterThan(0);
    expect("doc" in lightRoots.body.atoms[0]).toBe(false);
    expect(lightRoots.body.atoms.some((a: { urn?: string | null }) => a.urn === "system")).toBe(true);

    const badFields = await env.ask("GET", `/api/v1/atoms/${folder.body.id}/children?fields=wrong`, { session: env.alice });
    expect(badFields.status).toBe(400);
    expect(badFields.body.error).toBe("input.invalid");
  });

  test("Expired Bin (>30d) hidden from list, size-bounded purge step, startup multi-tx purge, and reopen durability", async () => {
    const file = join(tempRoot, "durable-bin.sqlite");
    const srv = await makeServer({}, file);
    let keptUndoId: Id;
    let expiredBinId: Id;
    try {
      const a1 = await srv.ask("POST", "/api/v1/atoms", { session: srv.alice, body: { parent_id: srv.aliceDir, doc: { name: "Old1", type: "atom" } } });
      const a2 = await srv.ask("POST", "/api/v1/atoms", { session: srv.alice, body: { parent_id: srv.aliceDir, doc: { name: "Old2", type: "atom" } } });
      const a3 = await srv.ask("POST", "/api/v1/atoms", { session: srv.alice, body: { parent_id: srv.aliceDir, doc: { name: "UndoMe", type: "atom" } } });
      await srv.kernel.putDraft({ userId: srv.aliceId, atomId: a1.body.id, app: "@avioos/editor", revision: 1, base: null, text: "expired draft", at: clockMs });

      const d1 = await srv.ask("DELETE", `/api/v1/atoms/${a1.body.id}`, { session: srv.alice });
      clockMs += 1_000;
      const d2 = await srv.ask("DELETE", `/api/v1/atoms/${a2.body.id}`, { session: srv.alice });
      expiredBinId = d1.body.bin;
      expect(d2.status).toBe(200);

      // Advance 31 days -> Old1 and Old2 are expired, hidden from GET /api/v1/me/bin, refused on restore.
      clockMs += BIN_RETENTION_MS + 86_400_000;
      const listExpired = await srv.ask("GET", "/api/v1/me/bin", { session: srv.alice });
      expect(listExpired.body.entries.length).toBe(0);
      expect((await srv.ask("POST", `/api/v1/me/bin/${expiredBinId}/restore`, { session: srv.alice })).status).toBe(404);

      // Size-bounded purge step with maxAtoms = 1 removes oldest entry first, reports `more: true`!
      const step1 = await srv.kernel.purgeExpiredBinStep(clockMs, { maxAtoms: 1, maxBytes: 1024 * 1024 });
      expect(step1.purgedEntries).toBe(1);
      expect(step1.more).toBe(true);
      expect(await srv.kernel.getDraft(srv.aliceId, a1.body.id)).toBeNull();

      // Startup multi-tx purge clears remaining expired entry!
      const swept = await purgeExpiredBinOnStart(srv.kernel, () => clockMs);
      expect(swept.entries).toBe(1);

      // Delete & Undo a3, then close and reopen store to verify full durability!
      const d3 = await srv.ask("DELETE", `/api/v1/atoms/${a3.body.id}`, { session: srv.alice });
      const u3 = await srv.ask("POST", `/api/v1/bin/${d3.body.bin}/undo`, { session: srv.alice });
      expect(u3.status).toBe(200);
      keptUndoId = a3.body.id;
    } finally {
      await srv.atom.stop();
    }

    // Reopen persisted SQLite store and verify undone atom is intact!
    const reopened = await Kernel.open(file);
    try {
      const found = await reopened.get(keptUndoId!);
      expect(found).not.toBeNull();
      expect(found!.name).toBe("UndoMe");
    } finally {
      await reopened.close();
    }
  });

  test("Size limits: >5,000 atoms -> 413 bin.too_large (?bin=required), >1,000 atoms -> 413 copy.too_large, and 5,000-atom lock-hold timing (< 2.5s)", async () => {
    // Build a 1,001-atom subtree inside Alice's directory in a single kernel transaction to test copy.too_large fast!
    const root1001 = await env.kernel.create({ parent_id: env.aliceDir, doc: { name: "BigCopySrc", type: "atom.folder" } }, env.aliceId);
    const parentPath = root1001.path.join("/");
    const nowIso = new Date(clockMs).toISOString();
    await env.kernel.transaction(async tx => {
      const bulk = Array.from({ length: COPY_MAX_ATOMS }, (_, i) => {
        const cid = `c1001_${String(i).padStart(4, "0")}`;
        const doc = { name: `n${i}`, type: "atom" };
        return {
          id: cid,
          parent_id: root1001.id,
          path: `${parentPath}/${cid}`,
          name: `n${i}`,
          type: "atom",
          system: false,
          doc,
          docText: JSON.stringify(doc),
          config: null,
          configText: null,
          urn: null,
          revision: 1,
          created_at: nowIso,
          updated_at: nowIso,
          created_by: env.aliceId,
          updated_by: env.aliceId,
          created_via: null,
          updated_via: null,
          text_by: null,
          text_via: null,
        };
      });
      await tx.insertBulkSubtree({ atoms: bulk, grants: [], rootId: bulk[0]!.id });
    }, env.aliceId);

    const copyTooLarge = await env.ask("POST", `/api/v1/atoms/${root1001.id}/copy`, {
      session: env.alice,
      body: { parent_id: env.aliceDir, name: "TooBigCopy" },
    });
    expect(copyTooLarge.status).toBe(413);
    expect(copyTooLarge.body.error).toBe("copy.too_large");

    // Measure 5,000-atom delete-to-Bin and Restore lock-hold time (goal: < 2.5 s each on this machine).
    const file5k = join(tempRoot, "bench-5k.sqlite");
    const bench = await makeServer({}, file5k);
    try {
      const root5k = await bench.kernel.create({ parent_id: bench.aliceDir, doc: { name: "FiveK", type: "atom.folder" } }, bench.aliceId);
      const p5k = root5k.path.join("/");
      await bench.kernel.transaction(async tx => {
        const bulk = Array.from({ length: BIN_MAX_ATOMS - 1 }, (_, i) => {
          const cid = `b5k_${String(i).padStart(5, "0")}`;
          const doc = { name: `item-${i}`, type: "atom", body: "hello world sample text" };
          return {
            id: cid,
            parent_id: root5k.id,
            path: `${p5k}/${cid}`,
            name: `item-${i}`,
            type: "atom",
            system: false,
            doc,
            docText: JSON.stringify(doc),
            config: null,
            configText: null,
            urn: null,
            revision: 1,
            created_at: nowIso,
            updated_at: nowIso,
            created_by: bench.aliceId,
            updated_by: bench.aliceId,
            created_via: null,
            updated_via: null,
            text_by: null,
            text_via: null,
          };
        });
        await tx.insertBulkSubtree({ atoms: bulk, grants: [], rootId: bulk[0]!.id });
      }, bench.aliceId);

      // Adding 1 more child pushes subtree to 5,001 -> `?bin=required` refuses 413 bin.too_large!
      const extra1 = await bench.kernel.create({ parent_id: root5k.id, doc: { name: "item-overflow", type: "atom" } }, bench.aliceId);
      const tooLargeBin = await bench.ask("DELETE", `/api/v1/atoms/${root5k.id}?bin=required`, { session: bench.alice });
      expect(tooLargeBin.status).toBe(413);
      expect(tooLargeBin.body.error).toBe("bin.too_large");
      await bench.kernel.remove(extra1.id, bench.aliceId);

      // Now exactly 5,000 atoms: measure delete-to-Bin and Restore!
      const tDel0 = performance.now();
      const del5k = await bench.ask("DELETE", `/api/v1/atoms/${root5k.id}?bin=required`, { session: bench.alice });
      const del5kMs = performance.now() - tDel0;
      expect(del5k.status).toBe(200);
      expect(typeof del5k.body.bin).toBe("string");

      const tRest0 = performance.now();
      const rest5k = await bench.ask("POST", `/api/v1/me/bin/${del5k.body.bin}/restore`, { session: bench.alice });
      const rest5kMs = performance.now() - tRest0;
      expect(rest5k.status).toBe(200);
      expect(rest5k.body.atoms).toBe(BIN_MAX_ATOMS);

      // Log exact measured timings for PR notes & verify < 2.5s budget on this machine.
      console.info(`[#297 bench 5,000 atoms SQLite] delete-to-Bin: ${del5kMs.toFixed(1)} ms, restore: ${rest5kMs.toFixed(1)} ms`);
      expect(del5kMs).toBeLessThan(2500);
      expect(rest5kMs).toBeLessThan(2500);

      // Measure ~31.5 MiB payload subtree (32 x ~1 MiB atoms) delete-to-Bin and Restore (< 2.5s budget).
      const root32m = await bench.kernel.create({ parent_id: bench.aliceDir, doc: { name: "ThirtyTwoMiB", type: "atom.folder" } }, bench.aliceId);
      const p32m = root32m.path.join("/");
      const chunk1m = "M".repeat(980 * 1024);
      await bench.kernel.transaction(async tx => {
        const bulk = Array.from({ length: 32 }, (_, i) => {
          const cid = `m32_${String(i).padStart(3, "0")}`;
          const doc = { name: `blob-${i}`, type: "atom", body: chunk1m };
          return {
            id: cid,
            parent_id: root32m.id,
            path: `${p32m}/${cid}`,
            name: `blob-${i}`,
            type: "atom",
            system: false,
            doc,
            docText: JSON.stringify(doc),
            config: null,
            configText: null,
            urn: null,
            revision: 1,
            created_at: nowIso,
            updated_at: nowIso,
            created_by: bench.aliceId,
            updated_by: bench.aliceId,
            created_via: null,
            updated_via: null,
            text_by: null,
            text_via: null,
          };
        });
        await tx.insertBulkSubtree({ atoms: bulk, grants: [], rootId: bulk[0]!.id });
      }, bench.aliceId);

      // Adding 2 more 1 MiB atoms pushes subtree past 32 MiB -> `?bin=required` refuses 413 bin.too_large!
      const overA = await bench.kernel.create({ parent_id: root32m.id, doc: { name: "over-a", type: "atom", body: chunk1m } }, bench.aliceId);
      const overB = await bench.kernel.create({ parent_id: root32m.id, doc: { name: "over-b", type: "atom", body: chunk1m } }, bench.aliceId);
      const tooBigBytes = await bench.ask("DELETE", `/api/v1/atoms/${root32m.id}?bin=required`, { session: bench.alice });
      expect(tooBigBytes.status).toBe(413);
      expect(tooBigBytes.body.error).toBe("bin.too_large");
      await bench.kernel.remove(overA.id, bench.aliceId);
      await bench.kernel.remove(overB.id, bench.aliceId);

      const tDel32 = performance.now();
      const del32m = await bench.ask("DELETE", `/api/v1/atoms/${root32m.id}?bin=required`, { session: bench.alice });
      const del32mMs = performance.now() - tDel32;
      expect(del32m.status).toBe(200);

      const tRest32 = performance.now();
      const rest32m = await bench.ask("POST", `/api/v1/me/bin/${del32m.body.bin}/restore`, { session: bench.alice });
      const rest32mMs = performance.now() - tRest32;
      expect(rest32m.status).toBe(200);
      expect(rest32m.body.atoms).toBe(33);
      console.info(`[#297 bench ~31 MiB SQLite] delete-to-Bin: ${del32mMs.toFixed(1)} ms, restore: ${rest32mMs.toFixed(1)} ms`);
      expect(del32mMs).toBeLessThan(2500);
      expect(rest32mMs).toBeLessThan(2500);
    } finally {
      await bench.atom.stop();
    }
  }, 30_000);

  test("Triggers, watchers, and unindexed folders: single created change on Restore/Copy, single parent match, and unindexed stays unindexed after Undo", async () => {
    const { foldersOf, matchChanges, newGlobalBudget, recordWatched } = await import("./watch/match");

    // 1) Restore of multi-atom subtree emits ONE `created` change (`atoms: 3`) and matches a parent watcher ONCE!
    const box = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: env.aliceDir, doc: { name: "WatchBox", type: "atom.folder" } },
    });
    const sub = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: box.body.id, doc: { name: "SubRoot", type: "atom.folder" } },
    });
    await env.ask("POST", "/api/v1/atoms", { session: env.alice, body: { parent_id: sub.body.id, doc: { name: "Leaf1", type: "atom" } } });
    await env.ask("POST", "/api/v1/atoms", { session: env.alice, body: { parent_id: sub.body.id, doc: { name: "Leaf2", type: "atom" } } });

    const del = await env.ask("DELETE", `/api/v1/atoms/${sub.body.id}`, { session: env.alice });
    expect(del.status).toBe(200);

    const beforeRestore = (await env.kernel.changes(Number.MAX_SAFE_INTEGER)).last;
    const restored = await env.ask("POST", `/api/v1/me/bin/${del.body.bin}/restore`, { session: env.alice });
    expect(restored.status).toBe(200);
    const restoreChanges = (await env.kernel.changes(beforeRestore)).changes;
    expect(restoreChanges.length).toBe(1);
    expect(restoreChanges[0]!.kind).toBe("created");
    expect(restoreChanges[0]!.id).toBe(sub.body.id);
    expect(restoreChanges[0]!.atoms).toBe(3);

    // Watcher watching `WatchBox` sees the restore ONCE!
    const makeWatcher = async (since: number) => {
      const w = {
        user: env.aliceId,
        scope: undefined,
        atoms: new Set<Id>([box.body.id]),
        subtrees: new Set<Id>([box.body.id]),
        roots: false,
        apps: false,
        asks: false,
        activity: false,
        paths: new Map<Id, Id[]>(),
        gatewayEntries: new Map(),
        since,
      };
      await env.kernel.reading(async tx => {
        const folders = await foldersOf(tx);
        await recordWatched(tx, w, folders);
      });
      return w;
    };

    const wRestore = await makeWatcher(beforeRestore);
    const dirtyRestore = await env.kernel.reading(async tx =>
      matchChanges(tx, restoreChanges, [wRestore], await foldersOf(tx), newGlobalBudget()),
    );
    expect([...dirtyRestore.get(wRestore)!.subtrees]).toEqual([box.body.id]);

    // 2) Copy of multi-atom subtree emits ONE `created` change (`atoms: 3`) and matches a parent watcher ONCE!
    const beforeCopy = (await env.kernel.changes(Number.MAX_SAFE_INTEGER)).last;
    const copied = await env.ask("POST", `/api/v1/atoms/${sub.body.id}/copy`, {
      session: env.alice,
      body: { parent_id: box.body.id, name: "SubRootCopy" },
    });
    expect(copied.status).toBe(201);
    const copyChanges = (await env.kernel.changes(beforeCopy)).changes;
    expect(copyChanges.length).toBe(1);
    expect(copyChanges[0]!.kind).toBe("created");
    expect(copyChanges[0]!.id).toBe(copied.body.id);
    expect(copyChanges[0]!.atoms).toBe(3);

    const wCopy = await makeWatcher(beforeCopy);
    const dirtyCopy = await env.kernel.reading(async tx =>
      matchChanges(tx, copyChanges, [wCopy], await foldersOf(tx), newGlobalBudget()),
    );
    expect([...dirtyCopy.get(wCopy)!.subtrees]).toEqual([box.body.id]);

    // 3) Unindexed folder stays unindexed after insertBulkSubtree (Undo/Restore)!
    const quietFile = join(tempRoot, "unindexed-undo.sqlite");
    const qk = await Kernel.open(quietFile, { unindexed: ["custom/quiet"] });
    try {
      const quietRoot = await qk.create({ parent_id: null, doc: { name: "QuietFolder", type: "atom.folder" }, urn: "custom/quiet" });
      const secretChild = await qk.create({ parent_id: quietRoot.id, doc: { name: "WhisperedSecretToken", type: "atom" } });
      // Move secretChild to Bin and restore via insertBulkSubtree: MUST remain absent from search index!
      const moved = await qk.moveToBin({
        atomId: secretChild.id,
        binId: "bin-quiet-1",
        ownerId: null,
        by: null,
        byVia: null,
        byAllowedBy: null,
        fromParent: quietRoot.id,
        name: secretChild.name,
        rootId: secretChild.id,
        rootType: secretChild.type,
        at: clockMs,
        atoms: 1,
        bytes: 128,
        grants: [],
        shareCount: 0,
      });
      expect(moved.removed).toBe(1);
      const binRows = await qk.binAtoms("bin-quiet-1");
      const r = binRows[0]!;
      await qk.insertBulkSubtree({
        atoms: [{
          id: r.id,
          parent_id: quietRoot.id,
          path: `${quietRoot.path.join("/")}/${r.id}`,
          name: r.name,
          type: r.type,
          system: false,
          doc: JSON.parse(r.doc),
          docText: r.doc,
          config: null,
          configText: null,
          urn: null,
          revision: r.revision,
          created_at: r.created_at,
          updated_at: r.updated_at,
          created_by: r.created_by,
          updated_by: r.updated_by,
          created_via: r.created_via,
          updated_via: r.updated_via,
          text_by: r.text_by,
          text_via: r.text_via,
        }],
        grants: [],
        rootId: r.id,
        deleteBinId: "bin-quiet-1",
      });
      // Still exists live, still NOT indexed in `name_key`!
      expect((await qk.get(secretChild.id))?.name).toBe("WhisperedSecretToken");
      const { Database } = await import("bun:sqlite");
      await qk.close();
      const rawDb = new Database(quietFile);
      const idxCount = (rawDb.query("select count(*) as n from name_row where id = ?").get(secretChild.id) as { n: number }).n;
      rawDb.close(true);
      expect(idxCount).toBe(0);
    } finally {
      await qk.close().catch(() => {});
    }
  });

  test("Security & Draft 5 edge cases: Bin Threat #6 unreadable inner list, seed roots allowlist, Copy auto-naming, Undo redaction on lost read, and Restore cross-directory protection", async () => {
    const rootUser = (await env.kernel.byUrn("user/root"))!;

    // 1) Bin Threat #6: deleter holds `atom.delete` (WITHOUT `atom.get`) on an inner grant-listed atom inside their folder!
    // Must refuse `?bin=required` with `409 bin.not_allowed`, and plain DELETE must permanently delete (`bin: null`) instead of putting into Bin!
    const delOnlyRole = await env.kernel.create({ parent_id: (await env.kernel.byUrn("roles"))!.id, doc: { name: "delete-only-role", type: "atom.role" } }, rootUser.id);
    await env.kernel.create({ parent_id: delOnlyRole.id, doc: { name: (await env.kernel.byUrn("permission/atom.delete"))!.id, type: "atom.role.permission" } }, rootUser.id);

    const outer = await env.ask("POST", "/api/v1/atoms", { session: env.alice, body: { parent_id: env.aliceDir, doc: { name: "Threat6Outer", type: "atom.folder" } } });
    const innerSecret = await env.ask("POST", "/api/v1/atoms", { session: env.alice, body: { parent_id: outer.body.id, doc: { name: "UnreadableInner", type: "atom", secret: "eyes-only" } } });
    // Replace innerSecret's grant list so Alice has ONLY `atom.delete` (NO `atom.get`)!
    await env.grantUser(innerSecret.body.id, env.aliceId, delOnlyRole.id);
    expect((await env.ask("GET", `/api/v1/atoms/${innerSecret.body.id}`, { session: env.alice })).status).toBe(404);

    const reqBinRefused = await env.ask("DELETE", `/api/v1/atoms/${outer.body.id}?bin=required`, { session: env.alice });
    expect(reqBinRefused.status).toBe(409);
    expect(reqBinRefused.body.error).toBe("bin.not_allowed");
    // Plain DELETE deletes permanently (`bin: null`), never smuggling UnreadableInner into Alice's Bin!
    const autoDelPerm = await env.ask("DELETE", `/api/v1/atoms/${outer.body.id}`, { session: env.alice });
    expect(autoDelPerm.status).toBe(200);
    expect(autoDelPerm.body).toEqual({ removed: outer.body.id, bin: null });

    // 2) Seed roots allowlist (`gateway`, `triggers`, `registry`) & W18 reserved URNs: never enter Bin or Copy!
    const gatewayRoot = (await env.kernel.byUrn("gateway"))!;
    const hostAtom = await env.kernel.create({ parent_id: gatewayRoot.id, doc: { name: "site.example.test", type: "gateway.host" } }, rootUser.id);
    const reqBinGateway = await env.ask("DELETE", `/api/v1/atoms/${hostAtom.id}?bin=required`, { session: env.admin });
    expect(reqBinGateway.status).toBe(409);
    expect(reqBinGateway.body.error).toBe("bin.not_allowed");
    const copyGateway = await env.ask("POST", `/api/v1/atoms/${hostAtom.id}/copy`, { session: env.admin, body: { parent_id: env.adminDir } });
    expect(copyGateway.status).toBe(409);
    expect(copyGateway.body.error).toBe("atom.kept");
    const delGatewayPerm = await env.ask("DELETE", `/api/v1/atoms/${hostAtom.id}`, { session: env.admin });
    expect(delGatewayPerm.status).toBe(200);
    expect(delGatewayPerm.body).toEqual({ removed: hostAtom.id, bin: null });

    // 3) Copy WITHOUT `name` takes next free sibling name ("DupNote 2", "DupNote 3") on REST and MCP `atom_copy`!
    const dupSrc = await env.ask("POST", "/api/v1/atoms", { session: env.alice, body: { parent_id: env.aliceDir, doc: { name: "DupNote", type: "atom" } } });
    const dup1 = await env.ask("POST", `/api/v1/atoms/${dupSrc.body.id}/copy`, { session: env.alice, body: { parent_id: env.aliceDir } });
    expect(dup1.status).toBe(201);
    expect(dup1.body.name).toBe("DupNote 2");
    const dup2 = await env.ask("POST", `/api/v1/atoms/${dupSrc.body.id}/copy`, { session: env.alice, body: { parent_id: env.aliceDir } });
    expect(dup2.status).toBe(201);
    expect(dup2.body.name).toBe("DupNote 3");
    // Explicit colliding `name` still refuses 409 atom.name_taken!
    const dupExplicitClash = await env.ask("POST", `/api/v1/atoms/${dupSrc.body.id}/copy`, { session: env.alice, body: { parent_id: env.aliceDir, name: "DupNote 2" } });
    expect(dupExplicitClash.status).toBe(409);
    expect(dupExplicitClash.body.error).toBe("atom.name_taken");

    // 4) Undo redacts response `atom` when deleter lost read access to the root while it was in Bin!
    const undoRoom = await env.ask("POST", "/api/v1/atoms", { session: env.alice, body: { parent_id: env.aliceDir, doc: { name: "UndoRedactRoom", type: "atom.folder" } } });
    await env.grantUser(undoRoom.body.id, env.aliceId, env.ownerRole);
    await env.grantUser(undoRoom.body.id, env.bobId, env.editorRole);
    const bobGroup = await env.makeGroup("ephemeral-bob-access", [env.bobId]);
    const restrictedNote = await env.ask("POST", "/api/v1/atoms", { session: env.alice, body: { parent_id: undoRoom.body.id, doc: { name: "SecretToBob", type: "atom", body: "classified" } } });
    await env.grantGroup(restrictedNote.body.id, bobGroup, env.ownerRole);
    // Bob deletes SecretToBob -> Bin (`by = bob`), then bobGroup is deleted while in Bin.
    const bobDel = await env.ask("DELETE", `/api/v1/atoms/${restrictedNote.body.id}`, { session: env.bob });
    expect(bobDel.status).toBe(200);
    await env.kernel.remove(bobGroup);
    // Bob undoes -> succeeds (Bob still has atom.create on UndoRedactRoom), but response atom MUST be redacted (no `doc`!) and GET returns 404!
    const bobUndo = await env.ask("POST", `/api/v1/bin/${bobDel.body.bin}/undo`, { session: env.bob });
    expect(bobUndo.status).toBe(200);
    expect("doc" in bobUndo.body.atom).toBe(false);
    expect(bobUndo.body.atom).toEqual({ id: restrictedNote.body.id, name: "SecretToBob", type: "atom" });
    expect((await env.ask("GET", `/api/v1/atoms/${restrictedNote.body.id}`, { session: env.bob })).status).toBe(404);

    // 5) Restore cross-directory protection: if `from_parent` was moved into Bob's directory, Alice's `/me/bin/:id/restore` MUST fall back to Alice's My Atoms (`moved_to_my_atoms: true`), NEVER transferring ownership to Bob!
    const movableParent = await env.ask("POST", "/api/v1/atoms", { session: env.alice, body: { parent_id: env.aliceDir, doc: { name: "MovableParent", type: "atom.folder" } } });
    await env.grantUser(movableParent.body.id, env.aliceId, env.ownerRole);
    const alicePrivate = await env.ask("POST", "/api/v1/atoms", { session: env.alice, body: { parent_id: movableParent.body.id, doc: { name: "AlicePrivate", type: "atom", secret: "alice-only" } } });
    await env.grantUser(alicePrivate.body.id, env.aliceId, env.ownerRole);
    const delPriv = await env.ask("DELETE", `/api/v1/atoms/${alicePrivate.body.id}`, { session: env.alice });
    expect(delPriv.status).toBe(200);
    // Admin moves MovableParent into Bob's directory (Alice still has grant on MovableParent).
    await env.kernel.move(movableParent.body.id, env.bobDir, rootUser.id);
    // Alice restores from `/me/bin`: MUST land in Alice's My Atoms (`moved_to_my_atoms: true`), NOT Bob's directory!
    const restPriv = await env.ask("POST", `/api/v1/me/bin/${delPriv.body.bin}/restore`, { session: env.alice });
    expect(restPriv.status).toBe(200);
    expect(restPriv.body.moved_to_my_atoms).toBe(true);
    expect(restPriv.body.atom.parent_id).toBe(env.aliceDir);
    expect((await env.ask("GET", `/api/v1/atoms/${alicePrivate.body.id}`, { session: env.bob })).status).toBe(404);
    expect((await env.ask("GET", `/api/v1/atoms/${alicePrivate.body.id}`, { session: env.alice })).status).toBe(200);
  });
});

// ---- Draft 6 round-trip invariant ("what the Bin took, Undo and Restore bring back") on SQLite AND PostgreSQL ----

function defineAwkwardBinRoundTripSuite(
  label: string,
  createStore: () => Promise<{ storePath: string; cleanup: () => Promise<void> }>,
) {
  describe(`#297 Draft 6: Bin round-trip invariant & awkward contents (${label})`, () => {
    let storeCleanup: (() => Promise<void>) | null = null;
    let env: Awaited<ReturnType<typeof makeServer>>;

    beforeAll(async () => {
      const store = await createStore();
      storeCleanup = store.cleanup;
      env = await makeServer({}, store.storePath);
    }, 60_000);

    afterAll(async () => {
      await env?.atom.stop();
      if (storeCleanup !== null) await storeCleanup();
    }, 60_000);

    const mk = (parent: Id, doc: Record<string, unknown>, s: Session, urn?: string) =>
      env.ask("POST", "/api/v1/atoms", { session: s, body: { parent_id: parent, doc, ...(urn !== undefined ? { urn } : {}) } });

    test("control-plane types below a folder never enter the Bin (?bin=required, agent, MCP personal token); plain DELETE is permanent", async () => {
      const { token: adminAgentTok } = await env.makeAgentAndKey(env.admin);
      const adminPersonalTok = await env.makePersonalToken(env.admin, ["atom.get", "atom.list", "atom.create", "atom.delete"]);
      const typesFolder = (await env.kernel.byUrn("types"))!;
      await env.kernel.create({
        parent_id: typesFolder.id,
        doc: { name: "custom.sub.type", type: "atom.type", extends: "atom.type" },
      });

      const controlTypes = [
        "atom.type",
        "custom.sub.type",
        "atom.role",
        "atom.group",
        "atom.group.member.folder",
        "atom.permission",
        "atom.rbac",
        "atom.rbac.user",
        "atom.user",
        "atom.user.directory",
      ];

      for (const type of controlTypes) {
        const folder = await mk(env.adminDir, { name: `Ctrl-${type}`, type: "atom.folder" }, env.admin);
        expect(folder.status).toBe(201);
        const extra: Record<string, unknown> = type === "atom.rbac.user" ? { role_id: env.ownerRole } : {};
        const nm = ["atom.rbac", "atom.rbac.user", "atom.user.directory"].includes(type) ? env.aliceId : "child";
        const child = await mk(folder.body.id, { name: nm, type, ...extra }, env.admin);
        if (child.status !== 201) {
          // Types already blocked at creation under a folder (e.g. atom.user / atom.user.directory) cannot exist there.
          await env.ask("DELETE", `/api/v1/atoms/${folder.body.id}`, { session: env.admin });
          continue;
        }

        // 1) `?bin=required` MUST refuse `409 bin.not_allowed`!
        const reqDel = await env.ask("DELETE", `/api/v1/atoms/${folder.body.id}?bin=required`, { session: env.admin });
        expect([type, reqDel.status, reqDel.body.error]).toEqual([type, 409, "bin.not_allowed"]);

        // 2) Agent key DELETE MUST refuse `409 bin.not_allowed`!
        const agDel = await env.ask("DELETE", `/api/v1/atoms/${folder.body.id}`, { token: adminAgentTok });
        expect([type, agDel.status, agDel.body.error]).toEqual([type, 409, "bin.not_allowed"]);

        // 3) MCP `atom_delete` with a PERSONAL token MUST refuse `bin.not_allowed` (never permanent)!
        const mcpDel = await env.mcpCall(adminPersonalTok, "atom_delete", { id: folder.body.id });
        expect(mcpDel.result.isError).toBe(true);
        expect([type, mcpDel.result.structuredContent.error]).toEqual([type, "bin.not_allowed"]);

        // 4) Plain REST DELETE without `?bin=required` deletes permanently (`bin: null`).
        const plainDel = await env.ask("DELETE", `/api/v1/atoms/${folder.body.id}`, { session: env.admin });
        expect([type, plainDel.status, plainDel.body.bin]).toEqual([type, 200, null]);
      }
    });

    test("what the Bin took, Undo and Restore bring back: dangling ref, grown schema, inner T6, empty list, URN, 64 levels", async () => {
      const typesFolder = (await env.kernel.byUrn("types"))!;

      // Helper to verify BOTH Undo and Restore round-trip on a folder in Alice's directory.
      const verifyUndoAndRestore = async (
        folderId: Id,
        expectedAtoms: number,
        between?: () => Promise<void>,
        afterUndo?: () => Promise<void>,
        afterRestore?: () => Promise<void>,
      ) => {
        // Pass 1: Delete -> optional mutation -> Undo!
        const d1 = await env.ask("DELETE", `/api/v1/atoms/${folderId}?bin=required`, { session: env.alice });
        expect(d1.status).toBe(200);
        expect(typeof d1.body.bin).toBe("string");
        if (between) await between();
        const u = await env.ask("POST", `/api/v1/bin/${d1.body.bin}/undo`, { session: env.alice });
        expect([u.status, u.body?.error]).toEqual([200, undefined]);
        expect(u.body.atoms).toBe(expectedAtoms);
        if (afterUndo) await afterUndo();

        // Pass 2: Delete -> Restore!
        const d2 = await env.ask("DELETE", `/api/v1/atoms/${folderId}?bin=required`, { session: env.alice });
        expect(d2.status).toBe(200);
        const r = await env.ask("POST", `/api/v1/me/bin/${d2.body.bin}/restore`, { session: env.alice });
        expect([r.status, r.body?.error]).toEqual([200, undefined]);
        expect(r.body.atoms).toBe(expectedAtoms);
        if (afterRestore) await afterRestore();
      };

      // Case 1: Dangling ref (`ref: true` pointing to a target deleted before the card's folder).
      await env.kernel.create({
        parent_id: typesFolder.id,
        doc: { name: "awk.card", type: "atom.type", extends: "atom", paths: [{ name: "about", ref: true, type: "atom" }] },
      });
      const target = (await mk(env.aliceDir, { name: "AwkTarget", type: "atom.folder" }, env.alice)).body;
      const cardsFolder = (await mk(env.aliceDir, { name: "AwkCards", type: "atom.folder" }, env.alice)).body;
      const card = await mk(cardsFolder.id, { name: "Card1", type: "awk.card", about: target.id }, env.alice);
      expect(card.status).toBe(201);
      expect((await env.ask("DELETE", `/api/v1/atoms/${target.id}?bin=required`, { session: env.alice })).status).toBe(200);
      await verifyUndoAndRestore(cardsFolder.id, 2);
      // Copy STILL enforces T5 (refuses dangling ref with `400 type.refused`)!
      const copyDangling = await env.ask("POST", `/api/v1/atoms/${cardsFolder.id}/copy`, {
        session: env.alice,
        body: { parent_id: env.aliceDir, name: "AwkCardsCopy" },
      });
      expect(copyDangling.status).toBe(400);
      expect(copyDangling.body.error).toBe("type.refused");

      // Case 2: Grown schema (new required field added while folder lies in the Bin).
      const noteType = await env.kernel.create({
        parent_id: typesFolder.id,
        doc: { name: "awk.note", type: "atom.type", extends: "atom", paths: [{ name: "a", type: "string" }] },
      });
      const notesFolder = (await mk(env.aliceDir, { name: "AwkNotes", type: "atom.folder" }, env.alice)).body;
      expect((await mk(notesFolder.id, { name: "Note1", type: "awk.note", a: "ok" }, env.alice)).status).toBe(201);
      await verifyUndoAndRestore(notesFolder.id, 2, async () => {
        await env.kernel.update(noteType.id, {
          doc: {
            name: "awk.note",
            type: "atom.type",
            extends: "atom",
            paths: [
              { name: "a", type: "string" },
              { name: "b", type: "string" },
            ],
          },
        });
      });
      // Copy STILL enforces T3 (refuses missing new required field with `400 type.refused`)!
      const copyGrown = await env.ask("POST", `/api/v1/atoms/${notesFolder.id}/copy`, {
        session: env.alice,
        body: { parent_id: env.aliceDir, name: "AwkNotesCopy" },
      });
      expect(copyGrown.status).toBe(400);
      expect(copyGrown.body.error).toBe("type.refused");

      // Case 3: Narrowed inner placement (inner T6 is NOT re-asked on Undo/Restore; top T6, T1, and T7 ARE asked).
      const innerType = await env.kernel.create({
        parent_id: typesFolder.id,
        doc: { name: "awk.inner", type: "atom.type", extends: "atom" },
      });
      const innerHolder = (await mk(env.aliceDir, { name: "AwkInnerHolder", type: "atom.folder" }, env.alice)).body;
      expect((await mk(innerHolder.id, { name: "InnerAtom", type: "awk.inner" }, env.alice)).status).toBe(201);
      await verifyUndoAndRestore(innerHolder.id, 2, async () => {
        await env.kernel.update(innerType.id, {
          config: { validations: [{ type: "type", parents: [{ name: "awk.note" }] }] },
        });
      });

      // Case 4: Empty grant list after sole non-admin role is deleted while in Bin -> Undo keeps empty list (restricting Bob), Restore creates strict list.
      const rolesFolder = (await env.kernel.byUrn("roles"))!;
      const rootUser = (await env.kernel.byUrn("user/root"))!;
      const tempRole = await env.kernel.create({ parent_id: rolesFolder.id, doc: { name: "awk-temp-role", type: "atom.role" } }, rootUser.id);
      for (const perm of ["atom.get", "atom.list", "atom.delete"]) {
        await env.kernel.create(
          { parent_id: tempRole.id, doc: { name: (await env.kernel.byUrn(`permission/${perm}`))!.id, type: "atom.role.permission" } },
          rootUser.id,
        );
      }
      const listRoom = (await mk(env.aliceDir, { name: "AwkListRoom", type: "atom.folder" }, env.alice)).body;
      await env.grantUser(listRoom.id, env.aliceId, env.ownerRole);
      await env.grantUser(listRoom.id, env.bobId, env.viewerRole);
      const restrictedChild = (await mk(listRoom.id, { name: "EmptyListChild", type: "atom" }, env.alice)).body;
      // Grant list holding ONLY tempRole for Alice (remove admin grant too so deleting tempRole leaves an EMPTY list!).
      const rbac = (await env.kernel.byUrn("rbac"))!;
      const childList = await env.kernel.create({ parent_id: rbac.id, doc: { name: restrictedChild.id, type: "atom.rbac" } }, rootUser.id);
      await env.kernel.create(
        { parent_id: childList.id, doc: { name: env.aliceId, type: "atom.rbac.user", role_id: tempRole.id } },
        rootUser.id,
      );
      await verifyUndoAndRestore(
        listRoom.id,
        2,
        async () => {
          await env.kernel.remove(tempRole.id, rootUser.id);
        },
        async () => {
          // After Undo: grant list atom MUST exist (even empty!) so Bob still cannot read EmptyListChild.
          const restoredList = await env.kernel.child(rbac.id, restrictedChild.id);
          expect(restoredList).not.toBeNull();
          expect((await env.kernel.children(restoredList!.id)).atoms.length).toBe(0);
          expect((await env.ask("GET", `/api/v1/atoms/${restrictedChild.id}`, { session: env.bob })).status).toBe(404);
          // Re-grant Alice so Alice can delete listRoom for the Restore pass.
          await env.grantUser(restrictedChild.id, env.aliceId, env.ownerRole);
        },
        async () => {
          // After Restore: strict grant list restricts Bob and allows Alice.
          expect((await env.ask("GET", `/api/v1/atoms/${restrictedChild.id}`, { session: env.bob })).status).toBe(404);
          expect((await env.ask("GET", `/api/v1/atoms/${restrictedChild.id}`, { session: env.alice })).status).toBe(200);
        },
      );

      // Case 5: Custom URN (free vs taken on Undo & Restore).
      const urnFolder = (await mk(env.aliceDir, { name: "AwkUrnFolder", type: "atom.folder" }, env.alice, "custom/awk-folder")).body;
      await verifyUndoAndRestore(
        urnFolder.id,
        1,
        undefined,
        async () => {
          expect((await env.kernel.byUrn("custom/awk-folder"))?.id).toBe(urnFolder.id);
        },
        async () => {
          expect((await env.kernel.byUrn("custom/awk-folder"))?.id).toBe(urnFolder.id);
        },
      );
      // When URN is taken before Restore, Restore drops it cleanly and succeeds.
      const delUrn = await env.ask("DELETE", `/api/v1/atoms/${urnFolder.id}?bin=required`, { session: env.alice });
      expect(delUrn.status).toBe(200);
      const urnSquatter = await mk(env.aliceDir, { name: "Squatter", type: "atom" }, env.alice, "custom/awk-folder");
      expect(urnSquatter.status).toBe(201);
      const restDroppedUrn = await env.ask("POST", `/api/v1/me/bin/${delUrn.body.bin}/restore`, { session: env.alice });
      expect(restDroppedUrn.status).toBe(200);
      expect(restDroppedUrn.body.atom.urn).toBeNull();

      // Case 6: 64 levels (`DEPTH_LIMIT`): 62 nested folders below `aliceDir` (depth 2 + 62 = 64 exact boundary).
      let curParent = env.aliceDir;
      let topDeepId: Id = "";
      const chainDepth = DEPTH_LIMIT - 2; // aliceDir has path length 2 (`[userdirs, aliceDir]`)
      for (let i = 0; i < chainDepth; i++) {
        const made = await mk(curParent, { name: `L${i}`, type: "atom.folder" }, env.alice);
        expect(made.status).toBe(201);
        if (i === 0) topDeepId = made.body.id;
        curParent = made.body.id;
      }
      expect((await env.kernel.get(curParent))!.path.length).toBe(DEPTH_LIMIT);
      await verifyUndoAndRestore(
        topDeepId,
        chainDepth,
        undefined,
        async () => {
          expect((await env.kernel.get(curParent))!.path.length).toBe(DEPTH_LIMIT);
        },
        async () => {
          expect((await env.kernel.get(curParent))!.path.length).toBe(DEPTH_LIMIT);
        },
      );

      // Case 7: Words of Undo — gone parent (`409 bin.place_gone`), too late (`409 bin.undo_over`), another user (`404 atom.not_found`).
      const parentF = (await mk(env.aliceDir, { name: "UndoGoneParent", type: "atom.folder" }, env.alice)).body;
      const innerF = (await mk(parentF.id, { name: "UndoGoneChild", type: "atom.folder" }, env.alice)).body;
      const delInner = await env.ask("DELETE", `/api/v1/atoms/${innerF.id}?bin=required`, { session: env.alice });
      expect(delInner.status).toBe(200);
      expect((await env.ask("DELETE", `/api/v1/atoms/${parentF.id}?bin=required`, { session: env.alice })).status).toBe(200);
      // Another user -> 404 atom.not_found.
      const bobUndo = await env.ask("POST", `/api/v1/bin/${delInner.body.bin}/undo`, { session: env.bob });
      expect(bobUndo.status).toBe(404);
      expect(bobUndo.body.error).toBe("atom.not_found");
      // Original parent gone -> 409 bin.place_gone (entry stays in Bin!).
      const goneUndo = await env.ask("POST", `/api/v1/bin/${delInner.body.bin}/undo`, { session: env.alice });
      expect(goneUndo.status).toBe(409);
      expect(goneUndo.body.error).toBe("bin.place_gone");
      // Too late -> 409 bin.undo_over (entry stays in Bin!).
      clockMs += BIN_UNDO_MS + 1_000;
      const lateUndo = await env.ask("POST", `/api/v1/bin/${delInner.body.bin}/undo`, { session: env.alice });
      expect(lateUndo.status).toBe(409);
      expect(lateUndo.body.error).toBe("bin.undo_over");
      // Restore still succeeds with My Atoms fallback!
      const restFallback = await env.ask("POST", `/api/v1/me/bin/${delInner.body.bin}/restore`, { session: env.alice });
      expect(restFallback.status).toBe(200);
      expect(restFallback.body.moved_to_my_atoms).toBe(true);
    }, 60_000);

    test("canMany parity with can: user grant, group grant, no grant, empty list, system atom (P18), unknown id, and switched-off person", async () => {
      const rootUser = (await env.kernel.byUrn("user/root"))!;
      const rbac = (await env.kernel.byUrn("rbac"))!;
      const usersFolder = (await env.kernel.byUrn("users"))!;
      const systemFolder = (await env.kernel.byUrn("system"))!;

      // Create a switched-off user who still has grants in the store.
      const offUserAtom = await env.kernel.create(
        { parent_id: usersFolder.id, doc: { name: "off-parity@atom.test", type: "atom.user", off: true } },
        rootUser.id,
      );
      const bobGroup = await env.makeGroup("canmany-bob-group", [env.bobId, offUserAtom.id]);
      const emptyGroup = await env.makeGroup("canmany-empty-group", []);

      // 1) User grant (direct)
      const directAtom = await env.kernel.create({ parent_id: env.aliceDir, doc: { name: "CM-Direct", type: "atom" } }, rootUser.id);
      await env.grantUser(directAtom.id, env.bobId, env.editorRole);
      await env.grantUser(directAtom.id, offUserAtom.id, env.viewerRole);

      // 2) Group grant (member vs non-member)
      const groupAtom = await env.kernel.create({ parent_id: env.aliceDir, doc: { name: "CM-Group", type: "atom" } }, rootUser.id);
      await env.grantGroup(groupAtom.id, bobGroup, env.viewerRole);
      await env.grantGroup(groupAtom.id, emptyGroup, env.ownerRole);

      // 3) No governing grant list (bare root atom with no rbac list)
      const ungoverned = await env.kernel.create({ parent_id: null, doc: { name: "CM-UngovernedRoot", type: "atom" } }, rootUser.id);

      // 4) Empty grant list (overrides parent grant!)
      const emptyListParent = await env.kernel.create({ parent_id: env.aliceDir, doc: { name: "CM-EmptyParent", type: "atom.folder" } }, rootUser.id);
      await env.grantUser(emptyListParent.id, env.bobId, env.ownerRole);
      const emptyListChild = await env.kernel.create({ parent_id: emptyListParent.id, doc: { name: "CM-EmptyChild", type: "atom" } }, rootUser.id);
      await env.kernel.create({ parent_id: rbac.id, doc: { name: emptyListChild.id, type: "atom.rbac" } }, rootUser.id);

      // 5) System atom (P18: atom.* maps to system.* — viewerRole has atom.get/atom.list ONLY, NOT system.get!)
      const sysAtom = await env.kernel.create(
        { parent_id: systemFolder.id, doc: { name: "CM-SystemAtom", type: "atom", system: true } },
        rootUser.id,
      );
      await env.grantUser(sysAtom.id, env.bobId, env.viewerRole);
      await env.grantUser(sysAtom.id, env.aliceId, env.ownerRole);

      // 6) Multi-batch (>500 atoms) including a system atom in batch 2 so cross-batch permission reload is exercised.
      const batchRoot = await env.kernel.create({ parent_id: env.aliceDir, doc: { name: "CM-BatchRoot", type: "atom.folder" } }, rootUser.id);
      await env.grantUser(batchRoot.id, env.bobId, env.viewerRole);
      const batchChildren: Id[] = [];
      await env.kernel.transaction(async tx => {
        for (let i = 0; i < 510; i++) {
          const c = await tx.create({ parent_id: batchRoot.id, doc: { name: `cm-b-${i}`, type: "atom" } }, rootUser.id);
          batchChildren.push(c.id);
        }
      }, rootUser.id);
      // Put a system atom at the END (batch 2, after 500 non-system atoms).
      const targetIds: Id[] = [
        directAtom.id,
        groupAtom.id,
        ungoverned.id,
        emptyListParent.id,
        emptyListChild.id,
        "unknown-atom-id-does-not-exist",
        ...batchChildren,
        sysAtom.id,
      ];
      const perms = ["atom.get", "atom.list", "atom.delete", "system.get", "system.delete"];
      const usersToCheck = [env.aliceId, env.bobId, env.charlieId, env.adminId, offUserAtom.id];

      for (const uid of usersToCheck) {
        const bulk = await env.kernel.canMany(uid, perms, targetIds);
        expect(bulk.size).toBe(targetIds.length);
        // Check every interesting atom + first/last batch atoms against `can` one by one.
        const spotIds = [
          directAtom.id,
          groupAtom.id,
          ungoverned.id,
          emptyListParent.id,
          emptyListChild.id,
          "unknown-atom-id-does-not-exist",
          batchChildren[0]!,
          batchChildren[505]!,
          sysAtom.id,
        ];
        for (const aid of spotIds) {
          for (const perm of perms) {
            const single = await env.kernel.can(uid, perm, aid);
            const fromBulk = bulk.get(aid)?.has(perm) ?? false;
            expect([uid, aid, perm, fromBulk]).toEqual([uid, aid, perm, single]);
          }
        }
      }

      // Unknown permission throws `permission.unknown` identically to `can`, even on empty atom_ids.
      let errCode: string | null = null;
      try {
        await env.kernel.canMany(env.aliceId, ["no.such.permission"], []);
      } catch (e: any) {
        errCode = e?.code ?? null;
      }
      expect(errCode).toBe("permission.unknown");
    }, 60_000);
  });
}

defineAwkwardBinRoundTripSuite("SQLite", async () => ({
  storePath: ":memory:",
  cleanup: async () => {},
}));

const PG_URL = process.env.AVIOOS_TEST_POSTGRES?.trim() ?? "";

describe.skipIf(!PG_URL)("#297 Draft 6: PostgreSQL round-trip parity", () => {
  defineAwkwardBinRoundTripSuite("PostgreSQL", async () => {
    const dbName = `atom_bin_${randomBytes(6).toString("hex")}`;
    const admin = new SQL(parsePostgresUrl(PG_URL));
    try {
      await admin.unsafe(`CREATE DATABASE "${dbName}" ENCODING 'UTF8'`);
    } finally {
      await admin.close();
    }
    const u = new URL(PG_URL);
    u.pathname = `/${dbName}`;
    return {
      storePath: u.toString(),
      cleanup: async () => {
        const cleanup = new SQL(parsePostgresUrl(PG_URL));
        try {
          await cleanup.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}' AND pid <> pg_backend_pid()`);
          await cleanup.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`);
        } finally {
          await cleanup.close();
        }
      },
    };
  });
});

test("GR1–GR2 Format 17 server flow: text_by/text_via across agent write + owner rename, copy, Undo, and Restore (never exposed)", async () => {
  const dbPath = join(tempRoot, "format17-text-by-server.sqlite");
  const env = await makeServer({}, dbPath);
  const { Database } = await import("bun:sqlite");
  const readTextAuthors = (atomId: Id): { text_by: string | null; text_via: string | null } => {
    const db = new Database(dbPath, { readonly: true });
    try {
      return db.query("select text_by, text_via from atom where id = ?1").get(atomId) as { text_by: string | null; text_via: string | null };
    } finally {
      db.close(true);
    }
  };
  const assertHidden = (obj: unknown) => {
    const rec = obj as Record<string, unknown>;
    expect("text_by" in rec).toBe(false);
    expect("text_via" in rec).toBe(false);
  };
  try {
    const { agentId, token } = await env.makeAgentAndKey(env.alice, ["atom.get", "atom.create", "atom.edit"]);
    const created = await env.ask("POST", "/api/v1/atoms", {
      token,
      body: { parent_id: env.aliceDir, doc: { name: "AgentPlan", type: "atom", text: "draft v1" } },
    });
    expect(created.status).toBe(201);
    assertHidden(created.body);
    const noteId: Id = created.body.id;
    expect(readTextAuthors(noteId)).toEqual({ text_by: env.aliceId, text_via: agentId });

    // Owner renames the note without changing doc.text -> text_by AND text_via survive.
    const renamed = await env.ask("PATCH", `/api/v1/atoms/${noteId}`, {
      session: env.alice,
      body: { doc: { name: "OwnerRenamedPlan", type: "atom", text: "draft v1" }, expecting: created.body.revision },
    });
    expect(renamed.status).toBe(200);
    assertHidden(renamed.body);
    expect(readTextAuthors(noteId)).toEqual({ text_by: env.aliceId, text_via: agentId });

    // Copy assigns the copier (Bob) as text_by, text_via = null; copying a folder keeps both null.
    await env.grantUser(env.aliceDir, env.bobId, env.viewerRole);
    const copied = await env.ask("POST", `/api/v1/atoms/${noteId}/copy`, {
      session: env.bob,
      body: { parent_id: env.bobDir, name: "BobCopy" },
    });
    expect(copied.status).toBe(201);
    assertHidden(copied.body);
    expect(readTextAuthors(copied.body.id)).toEqual({ text_by: env.bobId, text_via: null });

    const folder = await env.ask("POST", "/api/v1/atoms", {
      session: env.alice,
      body: { parent_id: env.aliceDir, doc: { name: "EmptyFolder", type: "atom.folder" } },
    });
    expect(folder.status).toBe(201);
    const folderCopy = await env.ask("POST", `/api/v1/atoms/${folder.body.id}/copy`, {
      session: env.bob,
      body: { parent_id: env.bobDir, name: "EmptyFolderCopy" },
    });
    expect(folderCopy.status).toBe(201);
    expect(readTextAuthors(folderCopy.body.id)).toEqual({ text_by: null, text_via: null });

    // Delete to Bin -> Undo preserves text_by and text_via verbatim.
    const del1 = await env.ask("DELETE", `/api/v1/atoms/${noteId}?bin=required`, { session: env.alice });
    expect(del1.status).toBe(200);
    const undone = await env.ask("POST", `/api/v1/bin/${del1.body.bin}/undo`, { session: env.alice });
    expect(undone.status).toBe(200);
    assertHidden(undone.body.atom);
    expect(readTextAuthors(noteId)).toEqual({ text_by: env.aliceId, text_via: agentId });

    // Delete to Bin -> Restore preserves text_by and text_via verbatim.
    const del2 = await env.ask("DELETE", `/api/v1/atoms/${noteId}?bin=required`, { session: env.alice });
    expect(del2.status).toBe(200);
    const restored = await env.ask("POST", `/api/v1/me/bin/${del2.body.bin}/restore`, { session: env.alice });
    expect(restored.status).toBe(200);
    assertHidden(restored.body.atom);
    expect(readTextAuthors(noteId)).toEqual({ text_by: env.aliceId, text_via: agentId });
  } finally {
    await env.atom.stop();
  }
});
