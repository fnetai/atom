// GR4, GR5, GR6, GR7 (d5): outgoing `links`, `backlinks`, and bounded 1–2 hop `related`
// HTTP routes and MCP tools (`atom_backlinks`, `atom_related`), verifying live filtering on both
// ends (incl. unreadable ancestors), `SR14`/`AG2` place clipping, `drawLinkBudget` closed-bound
// `more: true` residual, separate `LinksRate`, hub down-weighting, leaf stops, `MC8`/`MC9`, and
// SQLite↔PostgreSQL parity.

import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Atom, Id } from "../../contract/model";
import { asModel, Kernel } from "../kernel/kernel";
import { parsePostgresUrl } from "../kernel/pg-url";
import { drawLinkBudget } from "../kernel/search-rank";
import { readBacklinks, readOutgoingLinks, readRelated, withLinkBounds } from "./links/read";
import { frameKeyedListPayload } from "./mcp/frame";
import { recordAsker } from "./asker";
import { start, type Started } from "./start";
import { testSettings } from "./testing/settings";
import type { Log } from "./serve";

const PASSWORD = "a long enough password";
const ADMIN_PASSWORD = "the administrator's own password";
const TEST_KEY = "55".repeat(32);
const log: Log = { info: () => {}, error: () => {} };
const PG_URL = process.env.AVIOOS_TEST_POSTGRES?.trim() ?? "";
const pgTest = PG_URL ? test : test.skip;

const tempRoot = mkdtempSync(join(tmpdir(), "atom-links-read-test-"));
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

interface Rig {
  atom: Started;
  kernel: Kernel;
  rootUser: Id;
  adminId: Id;
  aliceId: Id;
  bobId: Id;
  adminDir: Id;
  aliceDir: Id;
  bobDir: Id;
  admin: Session;
  alice: Session;
  bob: Session;
  ownerRole: Id;
  editorRole: Id;
  viewerRole: Id;
  ask: (method: string, path: string, opts?: { body?: unknown; session?: Session; token?: string }) => Promise<Answer>;
  mcpInit: (token: string) => Promise<string>;
  mcpCall: (token: string, sessionId: string, name: string, args: Record<string, unknown>) => Promise<any>;
  makeToken: (session: Session, perms: string[], atoms?: Id[] | null, opts?: { exact?: boolean }) => Promise<string>;
  grantUser: (atomId: Id, userId: Id, roleId: Id) => Promise<void>;
  close: () => Promise<void>;
}

let seq = 0;
const newSqlite = () => join(tempRoot, `d5-${++seq}.sqlite`);

async function withFreshPg<T>(work: (url: string) => Promise<T>): Promise<T> {
  const base = parsePostgresUrl(PG_URL);
  const dbName = `atom_d5_${process.pid}_${++seq}_${randomBytes(3).toString("hex")}`;
  const adminSql = new SQL({ ...base, database: "postgres" });
  await adminSql.unsafe(`CREATE DATABASE "${dbName}"`);
  const u = new URL(PG_URL);
  u.pathname = `/${dbName}`;
  try {
    return await work(u.toString());
  } finally {
    await adminSql.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => {});
    await adminSql.close().catch(() => {});
  }
}

async function openRig(storeUrl: string, now?: () => number): Promise<Rig> {
  const atom = await start(
    testSettings({ AVIOOS_STORE: storeUrl, AVIOOS_KEY: TEST_KEY, AVIOOS_PORT: "0" }),
    log,
    { flows: { lookMs: 60_000, now }, fires: { readMs: 60_000, lookMs: 60_000 } },
  );
  const kernel = atom.kernel;

  const ask = async (
    method: string,
    path: string,
    opts: { body?: unknown; session?: Session; token?: string } = {},
  ): Promise<Answer> => {
    const headers: Record<string, string> = { host: `localhost:${atom.port}` };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (opts.token) {
      headers.authorization = `Bearer ${opts.token}`;
    } else if (opts.session) {
      headers.origin = atom.origin;
      headers.cookie = opts.session.cookie;
      if (method !== "GET") headers["x-atom-guard"] = opts.session.guard;
    }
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

  const mcpPost = async (token: string, payload: Record<string, unknown>, sessionId?: string) => {
    const headers: Record<string, string> = {
      host: `localhost:${atom.port}`,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (sessionId) headers["mcp-session-id"] = sessionId;
    return await fetch(`http://127.0.0.1:${atom.port}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
  };

  const mcpInit = async (token: string): Promise<string> => {
    const res = await mcpPost(token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
    });
    expect(res.status).toBe(200);
    return res.headers.get("mcp-session-id")!;
  };

  const mcpCall = async (token: string, sessionId: string, name: string, args: Record<string, unknown>) => {
    const res = await mcpPost(
      token,
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } },
      sessionId,
    );
    return { status: res.status, body: (await res.json()) as any };
  };

  const rootUser = (await kernel.byUrn("user/root"))!.id;
  const setupRes = await ask("POST", "/api/v1/setup", {
    body: { code: atom.gate.setup!.code, name: "admin@atom.test", password: ADMIN_PASSWORD },
  });
  expect(setupRes.status).toBe(201);
  const adminSignIn = await ask("POST", "/api/v1/sign-in/password", {
    body: { name: "admin@atom.test", password: ADMIN_PASSWORD },
  });
  const admin: Session = {
    cookie: adminSignIn.headers.getSetCookie().filter(s => !/^(__Host-)?avioos-known/.test(s))[0]!.split(";")[0]!,
    guard: adminSignIn.body.guard,
  };
  const adminId = setupRes.body.user.id as Id;
  const adminDir = (await kernel.child((await kernel.byUrn("userdirs"))!.id, adminId))!.id;

  const createUser = async (email: string) => {
    const users = (await kernel.byUrn("users"))!.id;
    const made = await ask("POST", "/api/v1/atoms", { session: admin, body: { parent_id: users, doc: { name: email, type: "atom.user" } } });
    const id = made.body.id as Id;
    await ask("PUT", `/api/v1/users/${id}/password`, { session: admin, body: { password: PASSWORD, current: ADMIN_PASSWORD } });
    const si = await ask("POST", "/api/v1/sign-in/password", { body: { name: email, password: PASSWORD } });
    const session: Session = {
      cookie: si.headers.getSetCookie().filter(s => !/^(__Host-)?avioos-known/.test(s))[0]!.split(";")[0]!,
      guard: si.body.guard,
    };
    const dir = (await kernel.child((await kernel.byUrn("userdirs"))!.id, id))!.id;
    return { id, dir, session };
  };

  const alice = await createUser("alice@atom.test");
  const bob = await createUser("bob@atom.test");

  const ownerRole = (await kernel.byUrn("role/owner"))!.id;
  const makeRole = async (name: string, perms: string[]) => {
    const r = await kernel.create({ parent_id: (await kernel.byUrn("roles"))!.id, doc: { name, type: "atom.role" } }, rootUser);
    for (const p of perms) {
      await kernel.create({ parent_id: r.id, doc: { name: (await kernel.byUrn(`permission/${p}`))!.id, type: "atom.role.permission" } }, rootUser);
    }
    return r.id;
  };
  const editorRole = await makeRole("d5-editor", ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"]);
  const viewerRole = await makeRole("d5-viewer", ["atom.get", "atom.list"]);
  const adminsGroup = (await kernel.byUrn("group/administrators"))!.id;

  const grantUser = async (atomId: Id, userId: Id, roleId: Id) => {
    const rbac = (await kernel.byUrn("rbac"))!.id;
    let list = await kernel.child(rbac, atomId);
    if (list === null) {
      list = await kernel.create({ parent_id: rbac, doc: { name: atomId, type: "atom.rbac" } }, rootUser);
      await kernel.create({ parent_id: list.id, doc: { name: adminsGroup, type: "atom.rbac.group", role_id: ownerRole } }, rootUser);
    }
    const existing = await kernel.child(list.id, userId);
    if (existing !== null) await kernel.update(existing.id, { doc: { ...existing.doc, role_id: roleId } }, rootUser);
    else await kernel.create({ parent_id: list.id, doc: { name: userId, type: "atom.rbac.user", role_id: roleId } }, rootUser);
  };

  const makeToken = async (session: Session, perms: string[], atoms?: Id[] | null, opts?: { exact?: boolean }) => {
    const body: Record<string, unknown> = {
      name: `tok-${++seq}`,
      permissions: perms,
      days: 1,
      current: session === admin ? ADMIN_PASSWORD : PASSWORD,
    };
    if (atoms !== undefined && atoms !== null) body.atoms = atoms;
    if (opts?.exact) body.exact = true;
    const res = await ask("POST", "/api/v1/me/tokens", { session, body });
    expect(res.status).toBe(201);
    return res.body.token as string;
  };

  await atom.linkSweeper.drain();

  return {
    atom,
    kernel,
    rootUser,
    adminId,
    aliceId: alice.id,
    bobId: bob.id,
    adminDir,
    aliceDir: alice.dir,
    bobDir: bob.dir,
    admin,
    alice: alice.session,
    bob: bob.session,
    ownerRole,
    editorRole,
    viewerRole,
    ask,
    mcpInit,
    mcpCall,
    makeToken,
    grantUser,
    close: () => atom.stop(),
  };
}

async function runParityScenario(rig: Rig) {
  const space = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "Space", type: "atom.folder" } } })).body as Atom;
  await rig.grantUser(space.id, rig.aliceId, rig.editorRole);

  const hub = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: space.id, doc: { name: "Hub", type: "atom", text: "hub" } } })).body as Atom;
  const target = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: space.id, doc: { name: "Target", type: "atom", text: "[[Hub]] [[Missing]]" } } })).body as Atom;
  const bridge = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: space.id, doc: { name: "Bridge", type: "atom", text: "[[Target]] [[LeafA]]" } } })).body as Atom;
  const leafA = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: space.id, doc: { name: "LeafA", type: "atom", text: "" } } })).body as Atom;
  const older = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: space.id, doc: { name: "Older", type: "atom", text: "[[Target]] [[Target|alias]]" } } })).body as Atom;
  const newer = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: space.id, doc: { name: "Newer", type: "atom", text: "[[Target]]" } } })).body as Atom;
  const hiddenDir = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "SecretPlace", type: "atom.folder" } } })).body as Atom;
  await rig.grantUser(hiddenDir.id, rig.adminId, rig.ownerRole);
  const secretNote = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: hiddenDir.id, doc: { name: "SecretNote", type: "atom", text: "[[Target]]" } } })).body as Atom;
  await rig.kernel.applyEdgeDiff({ fromId: secretNote.id, insertEdges: [{ kind: "link", anchor_key: "target", to_id: target.id }] });
  await rig.kernel.applyEdgeDiff({ fromId: target.id, insertEdges: [{ kind: "link", anchor_key: "secretnote", to_id: secretNote.id }] });

  // Bump newer after older so ordering differs from random ID order.
  await rig.ask("PATCH", `/api/v1/atoms/${newer.id}`, { session: rig.alice, body: { expecting: 1, doc: { name: "Newer", type: "atom", text: "[[Target]] updated" } } });

  const outRes = await rig.ask("GET", `/api/v1/atoms/${target.id}/links`, { session: rig.alice });
  const backRes = await rig.ask("GET", `/api/v1/atoms/${target.id}/backlinks`, { session: rig.alice });
  const relRes = await rig.ask("GET", `/api/v1/atoms/${target.id}/related`, { session: rig.alice });
  expect(outRes.status).toBe(200);
  expect(backRes.status).toBe(200);
  expect(relRes.status).toBe(200);

  return {
    links: outRes.body.links.map((l: any) => ({ key: l.key, name: l.name, kind: l.kind, hasNames: "names" in l })),
    linksMore: outRes.body.more,
    backlinks: backRes.body.backlinks.map((b: any) => ({ name: b.name, kind: b.kind })),
    backlinksMore: backRes.body.more,
    related: relRes.body.related.map((r: any) => ({ name: r.name, why: r.why, via: r.via?.name ?? null })),
    relatedMore: relRes.body.more,
    leafAExists: Boolean(leafA.id),
    bridgeExists: Boolean(bridge.id),
    olderExists: Boolean(older.id),
    hubExists: Boolean(hub.id),
  };
}

describe("GR4, GR5, GR6, GR7 (d5): outgoing links, backlinks, and related", () => {
  test("outgoing links shape, backlinks newest-first + dedup + kind filter + validation, and related reasons/hub/leaf/trigger", async () => {
    let nowMs = 1_700_000_000_000;
    const rig = await openRig(newSqlite(), () => nowMs);
    try {
      const space = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "Space", type: "atom.folder" } } })).body as Atom;
      await rig.grantUser(space.id, rig.aliceId, rig.editorRole);
      const hiddenDir = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "AdminOnly", type: "atom.folder" } } })).body as Atom;
      await rig.grantUser(hiddenDir.id, rig.adminId, rig.ownerRole);
      const closedTarget = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: hiddenDir.id, doc: { name: "Closed", type: "atom", text: "" } } })).body as Atom;

      const target = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: space.id, doc: { name: "Target", type: "atom", text: "[[Closed]] [[Missing]] [[Out1]]" } } })).body as Atom;
      const out1 = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: space.id, doc: { name: "Out1", type: "atom", text: "" } } })).body as Atom;
      const sibOnly = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: space.id, doc: { name: "SibOnly", type: "atom", text: "" } } })).body as Atom;

      // Closed outgoing target edge (simulates kept link to closed atom): absent identically to unresolved [[Missing]].
      await rig.kernel.applyEdgeDiff({ fromId: target.id, insertEdges: [{ kind: "link", anchor_key: "closed", to_id: closedTarget.id }] });

      // Outgoing `/links`: `{ key, id, name, path, names, kind }`, clipped to highest readable place.
      const outRes = await rig.ask("GET", `/api/v1/atoms/${target.id}/links`, { session: rig.alice });
      expect(outRes.status).toBe(200);
      expect(outRes.body.more).toBe(false);
      expect(outRes.body.catching_up).toBeUndefined();
      expect(outRes.body.links).toEqual([
        {
          key: "out1",
          id: out1.id,
          name: "Out1",
          path: [space.id, out1.id],
          names: ["Space", "Out1"],
          kind: "link",
        },
      ]);

      // Closed ancestor's name must never appear in outgoing `/links` `names` (both unreadable ancestor
      // omission and place-scoped token clipping to the highest readable place).
      const secretAncestor = (await rig.ask("POST", "/api/v1/atoms", {
        session: rig.admin,
        body: { parent_id: rig.adminDir, doc: { name: "HiddenAncestorName", type: "atom.folder" } },
      })).body as Atom;
      const hiddenChild = (await rig.ask("POST", "/api/v1/atoms", {
        session: rig.admin,
        body: { parent_id: secretAncestor.id, doc: { name: "HiddenAncestorChild", type: "atom" } },
      })).body as Atom;
      await rig.grantUser(hiddenChild.id, rig.aliceId, rig.viewerRole);
      const outerScope = (await rig.ask("POST", "/api/v1/atoms", {
        session: rig.alice,
        body: { parent_id: space.id, doc: { name: "OutsideScopeFolder", type: "atom.folder" } },
      })).body as Atom;
      const scopedChild = (await rig.ask("POST", "/api/v1/atoms", {
        session: rig.alice,
        body: { parent_id: outerScope.id, doc: { name: "ScopedChild", type: "atom" } },
      })).body as Atom;
      await rig.kernel.applyEdgeDiff({
        fromId: target.id,
        insertEdges: [
          { kind: "link", anchor_key: "hiddenchild", to_id: hiddenChild.id },
          { kind: "link", anchor_key: "scopedchild", to_id: scopedChild.id },
        ],
      });
      const outHidden = await rig.ask("GET", `/api/v1/atoms/${target.id}/links?kind=link`, { session: rig.alice });
      expect(outHidden.status).toBe(200);
      expect(outHidden.body.links.some((l: any) => l.id === hiddenChild.id)).toBe(false);
      expect(JSON.stringify(outHidden.body)).not.toContain("HiddenAncestorName");

      const scopedTok = await rig.makeToken(rig.alice, ["atom.get"], [target.id, scopedChild.id]);
      const outScoped = await rig.ask("GET", `/api/v1/atoms/${target.id}/links?kind=link`, { token: scopedTok });
      expect(outScoped.status).toBe(200);
      const scopedRow = outScoped.body.links.find((l: any) => l.id === scopedChild.id);
      expect(scopedRow).toEqual({
        key: "scopedchild",
        id: scopedChild.id,
        name: "ScopedChild",
        path: [scopedChild.id],
        names: ["ScopedChild"],
        kind: "link",
      });
      expect(JSON.stringify(outScoped.body)).not.toContain("OutsideScopeFolder");
      await rig.kernel.applyEdgeDiff({
        fromId: target.id,
        deleteEdges: [
          { kind: "link", anchor_key: "hiddenchild", to_id: hiddenChild.id },
          { kind: "link", anchor_key: "scopedchild", to_id: scopedChild.id },
        ],
      });
      nowMs += 2_000;

      // Backlinks: dedup across anchor_key AND across kinds (`link` > `ref` > `trigger`), newest first.
      const first = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: space.id, doc: { name: "First", type: "atom", text: "[[Target]] [[Target|Display]]" } } })).body as Atom;
      await rig.kernel.applyEdgeDiff({
        fromId: first.id,
        insertEdges: [
          { kind: "ref", anchor_key: "", to_id: target.id },
          { kind: "trigger", anchor_key: "", to_id: target.id },
        ],
      });
      await Bun.sleep(5);
      const second = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: space.id, doc: { name: "Second", type: "atom", text: "[[Target]]" } } })).body as Atom;
      await Bun.sleep(5);
      const trigOnly = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: space.id, doc: { name: "TrigOnly", type: "atom", text: "" } } })).body as Atom;
      await rig.kernel.applyEdgeDiff({ fromId: trigOnly.id, insertEdges: [{ kind: "trigger", anchor_key: "", to_id: target.id }] });

      const backAll = await rig.ask("GET", `/api/v1/atoms/${target.id}/backlinks`, { session: rig.alice });
      expect(backAll.status).toBe(200);
      expect(backAll.body.backlinks.map((b: any) => [b.id, b.kind])).toEqual([
        [trigOnly.id, "trigger"],
        [second.id, "link"],
        [first.id, "link"],
      ]);
      expect(backAll.body.backlinks[0].names).toEqual(["Space", "TrigOnly"]);
      expect(typeof backAll.body.backlinks[0].updated_at).toBe("string");

      // Kind filter
      const backRef = await rig.ask("GET", `/api/v1/atoms/${target.id}/backlinks?kind=ref`, { session: rig.alice });
      expect(backRef.body.backlinks.map((b: any) => b.id)).toEqual([first.id]);

      // Validation errors
      expect((await rig.ask("GET", `/api/v1/atoms/${target.id}/backlinks?limit=0`, { session: rig.alice })).status).toBe(400);
      expect((await rig.ask("GET", `/api/v1/atoms/${target.id}/backlinks?limit=101`, { session: rig.alice })).status).toBe(400);
      expect((await rig.ask("GET", `/api/v1/atoms/${target.id}/backlinks?kind=bad`, { session: rig.alice })).status).toBe(400);
      expect((await rig.ask("GET", `/api/v1/atoms/${target.id}/links?extra=1`, { session: rig.alice })).status).toBe(400);
      expect((await rig.ask("GET", `/api/v1/atoms/${target.id}/related?limit=51`, { session: rig.alice })).status).toBe(400);

      // Hub down-weighting + `atom.type` leaf stop + `'trigger'` omitted + no sibling-only entries.
      const smallBridge = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: space.id, doc: { name: "SmallBridge", type: "atom", text: "" } } })).body as Atom;
      const bigHub = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: space.id, doc: { name: "BigHub", type: "atom", text: "" } } })).body as Atom;
      const viaSmall = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: space.id, doc: { name: "ViaSmall", type: "atom", text: "" } } })).body as Atom;
      const viaHub = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: space.id, doc: { name: "ViaHub", type: "atom", text: "" } } })).body as Atom;
      await rig.kernel.applyEdgeDiff({ fromId: target.id, insertEdges: [{ kind: "link", anchor_key: "sb", to_id: smallBridge.id }, { kind: "link", anchor_key: "bh", to_id: bigHub.id }] });
      await rig.kernel.applyEdgeDiff({ fromId: smallBridge.id, insertEdges: [{ kind: "link", anchor_key: "vs", to_id: viaSmall.id }] });
      await rig.kernel.applyEdgeDiff({ fromId: bigHub.id, insertEdges: [{ kind: "link", anchor_key: "vh", to_id: viaHub.id }] });
      // Add 20 extra visible neighbours to BigHub so its visibleDegree >> SmallBridge's visibleDegree.
      for (let i = 0; i < 20; i++) {
        const sp = await rig.kernel.create({ parent_id: space.id, doc: { name: `Spoke${i}`, type: "atom", text: "" } }, rig.aliceId);
        await rig.kernel.applyEdgeDiff({ fromId: bigHub.id, insertEdges: [{ kind: "link", anchor_key: `sp${i}`, to_id: sp.id }] });
      }
      // Attach an `atom.type` leaf via `'ref'` with an outgoing edge behind it — must show as leaf and NEVER expand!
      const typesDir = (await rig.kernel.byUrn("types"))!.id;
      const customType = await rig.kernel.create({ parent_id: typesDir, doc: { name: "d5.sample", type: "atom.type" } }, rig.rootUser);
      const behindType = await rig.kernel.create({ parent_id: space.id, doc: { name: "BehindType", type: "atom", text: "" } }, rig.aliceId);
      await rig.kernel.applyEdgeDiff({ fromId: target.id, insertEdges: [{ kind: "ref", anchor_key: "", to_id: customType.id }] });
      await rig.kernel.applyEdgeDiff({ fromId: customType.id, insertEdges: [{ kind: "link", anchor_key: "bt", to_id: behindType.id }] });

      const relRes = await rig.ask("GET", `/api/v1/atoms/${target.id}/related?limit=50`, { session: rig.alice });
      expect(relRes.status).toBe(200);
      const rel = relRes.body.related as any[];
      const ids = rel.map(r => r.id);
      expect(ids).not.toContain(sibOnly.id); // sibling-only omitted
      expect(ids).not.toContain(trigOnly.id); // trigger omitted
      expect(ids).not.toContain(customType.id); // alice lacks system.get on system/types
      expect(ids).not.toContain(behindType.id); // never expanded through atom.type
      expect(rel.find(r => r.id === out1.id)?.why).toBe("links to");
      expect(rel.find(r => r.id === first.id)?.why).toBe("linked from");
      // 2-step ViaSmall must rank ahead of ViaHub despite ViaHub being newer!
      expect(ids.indexOf(viaSmall.id)).toBeGreaterThan(-1);
      expect(ids.indexOf(viaHub.id)).toBeGreaterThan(-1);
      expect(ids.indexOf(viaSmall.id)).toBeLessThan(ids.indexOf(viaHub.id));
      expect(rel.find(r => r.id === viaSmall.id)?.via).toEqual({ id: smallBridge.id, name: "SmallBridge", why: "links to" });

      // Admin (can read system/types) sees `customType` as a visible leaf neighbour and NEVER expands through it.
      const adminRel = await rig.ask("GET", `/api/v1/atoms/${target.id}/related?limit=50`, { session: rig.admin });
      expect(adminRel.status).toBe(200);
      const adminItems = adminRel.body.related as any[];
      expect(adminItems.find(r => r.id === customType.id)?.why).toBe("references");
      expect(adminItems.map(r => r.id)).not.toContain(behindType.id);
    } finally {
      await rig.close();
    }
  });

  test("related: closed notes do not crowd out open ones, newest stays first past 100, bridge caps raw reads, and via.why distinguishes direction (HTTP + MCP)", async () => {
    const rig = await openRig(newSqlite());
    try {
      const space = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "Space", type: "atom.folder" } } })).body as Atom;
      await rig.grantUser(space.id, rig.aliceId, rig.editorRole);
      const closed = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "ClosedPlace", type: "atom.folder" } } })).body as Atom;
      await rig.grantUser(closed.id, rig.adminId, rig.ownerRole);
      const mkNote = (parentId: Id, name: string, by: Id = rig.adminId) =>
        rig.kernel.create({ parent_id: parentId, doc: { name, type: "atom", text: "" } }, by);
      const mkEdge = (fromId: Id, toId: Id) =>
        rig.kernel.applyEdgeDiff({ fromId, insertEdges: [{ kind: "link", anchor_key: `k${toId.toLowerCase()}`, to_id: toId }] });

      // 1. 400 closed + 8 open linking to one target -> backlinks = 8, related = 8, more = false.
      const crowdTarget = (await mkNote(space.id, "CrowdT")).id;
      const closedIds: Id[] = [];
      for (let s = 0; s < 400; s += 200) {
        await rig.kernel.transaction(async tx => {
          for (let i = s; i < s + 200; i++) closedIds.push((await tx.create({ parent_id: closed.id, doc: { name: `C${i}`, type: "atom", text: "" } }, rig.adminId)).id);
        });
      }
      await rig.kernel.applyBulkEdgeOps({ insertEdges: closedIds.map(id => ({ from_id: id, kind: "link" as const, anchor_key: "ct", to_id: crowdTarget })) });
      for (let i = 0; i < 8; i++) await mkEdge((await mkNote(space.id, `O${i}`)).id, crowdTarget);
      const crowdBack = await rig.ask("GET", `/api/v1/atoms/${crowdTarget}/backlinks`, { session: rig.alice });
      const crowdRel = await rig.ask("GET", `/api/v1/atoms/${crowdTarget}/related`, { session: rig.alice });
      expect(crowdBack.status).toBe(200);
      expect(crowdRel.status).toBe(200);
      expect(crowdBack.body.backlinks.length).toBe(8);
      expect(crowdRel.body.related.length).toBe(8);
      expect(crowdRel.body.more).toBe(false);

      // 2. 400 open + 5 newer open linking to one target -> all 5 newest appear in the first 5 of related.
      const newestTarget = (await mkNote(space.id, "NewestT")).id;
      const openIds: Id[] = [];
      for (let s = 0; s < 400; s += 200) {
        await rig.kernel.transaction(async tx => {
          for (let i = s; i < s + 200; i++) openIds.push((await tx.create({ parent_id: space.id, doc: { name: `NOpen${i}`, type: "atom", text: "" } }, rig.adminId)).id);
        });
      }
      await rig.kernel.applyBulkEdgeOps({ insertEdges: openIds.map(id => ({ from_id: id, kind: "link" as const, anchor_key: "nt", to_id: newestTarget })) });
      await Bun.sleep(5);
      const newest: Id[] = [];
      for (let i = 0; i < 5; i++) {
        const id = (await mkNote(space.id, `Newest${i}`)).id;
        newest.push(id);
        await mkEdge(id, newestTarget);
      }
      const newestRel = await rig.ask("GET", `/api/v1/atoms/${newestTarget}/related`, { session: rig.alice });
      expect(newestRel.status).toBe(200);
      const firstFive = new Set((newestRel.body.related as any[]).slice(0, 5).map(x => x.id));
      expect(newest.every(id => firstFive.has(id))).toBe(true);

      // 3. Two-step `via: { id, name, why }` distinguishes Index->Sister from Far->Index (HTTP + MCP).
      const t = (await mkNote(space.id, "TwoStepT")).id;
      const idx = (await mkNote(space.id, "Index")).id;
      const sis = (await mkNote(space.id, "Sister")).id;
      const far = (await mkNote(space.id, "Far")).id;
      await mkEdge(idx, t);
      await mkEdge(idx, sis);
      await mkEdge(far, idx);
      const twoHttp = await rig.ask("GET", `/api/v1/atoms/${t}/related`, { session: rig.alice });
      expect(twoHttp.status).toBe(200);
      const twoItems = twoHttp.body.related as any[];
      expect(twoItems.find(x => x.id === sis)).toMatchObject({ why: "linked from", via: { id: idx, name: "Index", why: "links to" } });
      expect(twoItems.find(x => x.id === far)).toMatchObject({ why: "linked from", via: { id: idx, name: "Index", why: "linked from" } });

      const tok = await rig.makeToken(rig.alice, ["atom.get"]);
      const sid = await rig.mcpInit(tok);
      const twoMcp = await rig.mcpCall(tok, sid, "atom_related", { id: t });
      expect(twoMcp.body.result.isError).toBe(false);
      const mcpItems = twoMcp.body.result.structuredContent.untrusted_data.related as any[];
      expect(mcpItems.find(x => x.id === sis)?.via).toEqual({ id: idx, name: "Index", why: "links to" });
      expect(mcpItems.find(x => x.id === far)?.via).toEqual({ id: idx, name: "Index", why: "linked from" });

      // 4. One closed-heavy bridge stops at `bridgeRawMax` (300) without draining the whole closed budget.
      const hubT = (await mkNote(space.id, "HubT")).id;
      const heavyBridge = (await mkNote(space.id, "HeavyBridge")).id;
      await mkEdge(heavyBridge, hubT);
      await rig.kernel.applyBulkEdgeOps({ insertEdges: closedIds.map(id => ({ from_id: id, kind: "link" as const, anchor_key: "hb", to_id: heavyBridge })) });
      await withLinkBounds({ closedFixed: 1_000, bridgeRawMax: 300 }, async () => {
        const res = await rig.kernel.reading(tx => readRelated(tx, recordAsker({ user: rig.aliceId, how: "session" }), hubT, { excludeSignIn: false }));
        expect(res.related.length).toBe(1);
        expect(res.more).toBe(true);
      });

      // 5. `?beyond=true` (HTTP + MCP): omits step-1 even with 25 1-step links, returns [] for 1-step-only, rejects invalid values.
      const beyondT = (await mkNote(space.id, "BeyondT")).id;
      for (let i = 0; i < 25; i++) await mkEdge((await mkNote(space.id, `OneStep${i}`)).id, beyondT);
      const bBridge = (await mkNote(space.id, "BeyondBridge")).id;
      const bTwo = (await mkNote(space.id, "BeyondTwoStep")).id;
      await mkEdge(bBridge, beyondT);
      await mkEdge(bBridge, bTwo);
      const beyondHttp = await rig.ask("GET", `/api/v1/atoms/${beyondT}/related?beyond=true&limit=20`, { session: rig.alice });
      expect(beyondHttp.status).toBe(200);
      expect((beyondHttp.body.related as any[]).map(x => x.id)).toEqual([bTwo]);
      expect(beyondHttp.body.related[0].via).toEqual({ id: bBridge, name: "BeyondBridge", why: "links to" });
      expect((await rig.ask("GET", `/api/v1/atoms/${beyondT}/related?beyond=yes`, { session: rig.alice })).status).toBe(400);

      const onlyOneT = (await mkNote(space.id, "OnlyOneT")).id;
      const onlyOneA = (await mkNote(space.id, "OnlyOneA")).id;
      await mkEdge(onlyOneA, onlyOneT);
      const onlyOneRes = await rig.ask("GET", `/api/v1/atoms/${onlyOneT}/related?beyond=true`, { session: rig.alice });
      expect(onlyOneRes.status).toBe(200);
      expect(onlyOneRes.body.related).toEqual([]);
      expect(onlyOneRes.body.more).toBe(false);

      const beyondMcp = await rig.mcpCall(tok, sid, "atom_related", { id: beyondT, beyond: true });
      expect(beyondMcp.body.result.isError).toBe(false);
      expect((beyondMcp.body.result.structuredContent.untrusted_data.related as any[]).map(x => x.id)).toEqual([bTwo]);
      const badMcp = await rig.mcpCall(tok, sid, "atom_related", { id: beyondT, beyond: "true" });
      expect(badMcp.body.error?.code).toBe(-32602);

      // 6. Stream page-size parity: page sizes 1, 7, 100, and 500 produce identical backlinks & related answers.
      const alice = recordAsker({ user: rig.aliceId, how: "session" });
      const results: { b: any; r: any }[] = [];
      for (const page of [1, 7, 100, 500]) {
        await withLinkBounds({ streamFirstPage: page, streamNextPage: page }, async () => {
          const b = await rig.kernel.reading(tx => readBacklinks(tx, alice, newestTarget, { excludeSignIn: false, limit: 50 }));
          const r = await rig.kernel.reading(tx => readRelated(tx, alice, newestTarget, { excludeSignIn: false, limit: 50 }));
          results.push({ b, r });
        });
      }
      for (let i = 1; i < results.length; i++) {
        expect(results[i]).toEqual(results[0]!);
      }
    } finally {
      await rig.close();
    }
  }, 60_000);

  test("security: unreadable ancestors, place clipping, guests, drawLinkBudget residual, catching_up, and separate LinksRate", async () => {
    let nowMs = 1_700_000_000_000;
    const rig = await openRig(newSqlite(), () => nowMs);
    try {
      const space = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "Space", type: "atom.folder" } } })).body as Atom;
      await rig.grantUser(space.id, rig.aliceId, rig.editorRole);
      const target = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: space.id, doc: { name: "T", type: "atom", text: "" } } })).body as Atom;

      // Candidate readable directly by Alice, BUT parent folder is closed to Alice -> must be omitted (zero ancestor name leak!).
      const secretParent = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "TopSecretParent", type: "atom.folder" } } })).body as Atom;
      await rig.grantUser(secretParent.id, rig.adminId, rig.ownerRole);
      const orphanChild = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: secretParent.id, doc: { name: "OrphanChild", type: "atom", text: "" } } })).body as Atom;
      await rig.grantUser(orphanChild.id, rig.aliceId, rig.viewerRole);
      await rig.kernel.applyEdgeDiff({ fromId: orphanChild.id, insertEdges: [{ kind: "link", anchor_key: "t", to_id: target.id }] });

      const backAlice = await rig.ask("GET", `/api/v1/atoms/${target.id}/backlinks`, { session: rig.alice });
      expect(backAlice.status).toBe(200);
      expect(backAlice.body.backlinks).toEqual([]);

      // Guest -> 403 permission.denied
      expect((await rig.ask("GET", `/api/v1/atoms/${target.id}/links`)).status).toBe(403);
      expect((await rig.ask("GET", `/api/v1/atoms/${target.id}/backlinks`)).status).toBe(403);
      expect((await rig.ask("GET", `/api/v1/atoms/${target.id}/related`)).status).toBe(403);

      // Secret/missing/unreadable target -> 404 atom.not_found
      expect((await rig.ask("GET", "/api/v1/atoms/doesnotexist/backlinks", { session: rig.alice })).status).toBe(404);
      expect((await rig.ask("GET", `/api/v1/atoms/${secretParent.id}/links`, { session: rig.alice })).status).toBe(404);
      const signInSettings = (await rig.kernel.placeByUrn("settings/sign-in"))!;
      expect((await rig.ask("GET", `/api/v1/atoms/${signInSettings.id}/backlinks`, { session: rig.admin })).status).toBe(200);

      // Place-scoped token (`SR14`/`AG2`): clips `path`/`names` to highest readable place & hides outside atoms.
      const sub = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: space.id, doc: { name: "Sub", type: "atom.folder" } } })).body as Atom;
      const inSubTarget = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: sub.id, doc: { name: "InSubT", type: "atom", text: "" } } })).body as Atom;
      const inSubSrc = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: sub.id, doc: { name: "InSubSrc", type: "atom", text: "[[InSubT]]" } } })).body as Atom;
      const outSubSrc = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: space.id, doc: { name: "OutSubSrc", type: "atom", text: "[[InSubT]]" } } })).body as Atom;
      const placeTok = await rig.makeToken(rig.alice, ["atom.get"], [sub.id]);
      const pRes = await rig.ask("GET", `/api/v1/atoms/${inSubTId(inSubTarget)}/backlinks`, { token: placeTok });
      expect(pRes.status).toBe(200);
      expect(pRes.body.backlinks.map((b: any) => b.id)).toEqual([inSubSrc.id]);
      expect(pRes.body.backlinks[0].path).toEqual([sub.id, inSubSrc.id]);
      expect(pRes.body.backlinks[0].names).toEqual(["Sub", "InSubSrc"]);
      expect(pRes.body.backlinks.map((b: any) => b.id)).not.toContain(outSubSrc.id);

      // `exact: true` clips to `[id]`.
      const exactTok = await rig.makeToken(rig.alice, ["atom.get"], [inSubTarget.id, inSubSrc.id], { exact: true });
      const eRes = await rig.ask("GET", `/api/v1/atoms/${inSubTarget.id}/backlinks`, { token: exactTok });
      expect(eRes.body.backlinks[0].path).toEqual([inSubSrc.id]);
      expect(eRes.body.backlinks[0].names).toEqual(["InSubSrc"]);

      // `drawLinkBudget`: case-sensitive IDs differ & stays in [1600, 2000].
      const d1 = drawLinkBudget(2000, null, "alice", "backlinks", "AbCdEf012345");
      const d2 = drawLinkBudget(2000, null, "alice", "backlinks", "AbCdEf012345");
      expect(d1).toBe(d2);
      expect(d1).toBeGreaterThanOrEqual(1600);
      expect(d1).toBeLessThanOrEqual(2000);
      // Confirm deterministic `0 visible + more: true` residual when closed bound is reached.
      const closedTarget = await rig.kernel.create({ parent_id: space.id, doc: { name: "ClosedRes", type: "atom", text: "" } }, rig.aliceId);
      for (let i = 0; i < 6; i++) {
        const s = await rig.kernel.create({ parent_id: secretParent.id, doc: { name: `H${i}`, type: "atom", text: "" } }, rig.adminId);
        await rig.kernel.applyEdgeDiff({ fromId: s.id, insertEdges: [{ kind: "link", anchor_key: "c", to_id: closedTarget.id }] });
      }
      await withLinkBounds({ closedFixed: 3 }, async () => {
        const alice = recordAsker({ user: rig.aliceId, how: "session" });
        const bounded = await rig.kernel.reading(tx => readBacklinks(tx, alice, closedTarget.id, { excludeSignIn: false }));
        expect(bounded.backlinks).toEqual([]);
        expect(bounded.more).toBe(true);
      });

      // `catching_up: true` only while sweep is unfinished.
      await rig.kernel.markLinkSweepNeeded();
      const cu = await rig.ask("GET", `/api/v1/atoms/${target.id}/backlinks`, { session: rig.alice });
      expect(cu.body.catching_up).toBe(true);
      await rig.atom.linkSweeper.drain();
      const done = await rig.ask("GET", `/api/v1/atoms/${target.id}/backlinks`, { session: rig.alice });
      expect(done.body.catching_up).toBeUndefined();

      // Separate `LinksRate`: 10/s blocks 11th links call with 429 `search.too_many` while `/api/v1/search` still returns 200.
      nowMs = 1_700_000_010_000;
      for (let i = 0; i < 10; i++) {
        expect((await rig.ask("GET", `/api/v1/atoms/${target.id}/links`, { session: rig.alice })).status).toBe(200);
      }
      const r429 = await rig.ask("GET", `/api/v1/atoms/${target.id}/backlinks`, { session: rig.alice });
      expect(r429.status).toBe(429);
      expect(r429.body.error).toBe("search.too_many");
      expect(r429.headers.get("retry-after")).toBeTruthy();
      const s200 = await rig.ask("POST", "/api/v1/search", { session: rig.alice, body: { q: "InSub" } });
      expect(s200.status).toBe(200);
    } finally {
      await rig.close();
    }
  });

  test("MCP atom_backlinks & atom_related: MC8 sign-in ban, MC9 framing, outgoing as 'links to', and 64 KiB truncation", async () => {
    const rig = await openRig(newSqlite());
    try {
      const space = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "Space", type: "atom.folder" } } })).body as Atom;
      await rig.grantUser(space.id, rig.aliceId, rig.editorRole);
      const t = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: space.id, doc: { name: "Target", type: "atom", text: "[[Out\u202eName]]" } } })).body as Atom;
      const outN = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: space.id, doc: { name: "Out\u202eName", type: "atom", text: "" } } })).body as Atom;
      await rig.kernel.applyEdgeDiff({ fromId: t.id, insertEdges: [{ kind: "link", anchor_key: "out", to_id: outN.id }] });

      const tagName = "Src\u{E0001}\u202e\u0007";
      const srcN = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: space.id, doc: { name: tagName, type: "atom", text: "" } } })).body as Atom;
      await rig.kernel.applyEdgeDiff({ fromId: srcN.id, insertEdges: [{ kind: "link", anchor_key: "t", to_id: t.id }] });

      const tok = await rig.makeToken(rig.alice, ["atom.get"]);
      const sid = await rig.mcpInit(tok);

      // `atom_backlinks` neutralizes BiDi/control/Unicode-Tag.
      const bl = await rig.mcpCall(tok, sid, "atom_backlinks", { id: t.id });
      expect(bl.body.result.isError).toBe(false);
      const blData = bl.body.result.structuredContent.untrusted_data;
      expect(blData.backlinks[0].name).not.toContain("\u202e");
      expect(blData.backlinks[0].name).not.toContain("\u{E0001}");
      expect(blData.backlinks[0].name).toContain("U+E0001");

      // `atom_related` returns outgoing link as `why: "links to"` with neutralized name.
      const rel = await rig.mcpCall(tok, sid, "atom_related", { id: t.id });
      expect(rel.body.result.isError).toBe(false);
      const relItems = rel.body.result.structuredContent.untrusted_data.related as any[];
      const outItem = relItems.find(x => x.id === outN.id);
      expect(outItem?.why).toBe("links to");
      expect(outItem?.name).not.toContain("\u202e");

      // MC8: admin unbound token still cannot read `settings/sign-in` via MCP!
      const adminTok = await rig.makeToken(rig.admin, ["atom.get", "system.get"]);
      const adminSid = await rig.mcpInit(adminTok);
      const signInId = (await rig.kernel.placeByUrn("settings/sign-in"))!.id;
      const mc8 = await rig.mcpCall(adminTok, adminSid, "atom_backlinks", { id: signInId });
      expect(mc8.body.result.isError).toBe(true);
      expect(mc8.body.result.structuredContent.error).toBe("atom.not_found");

      // 64 KiB structural truncation sets `more: true`.
      const many = Array.from({ length: 120 }, (_, i) => ({
        id: `id${i}`,
        name: "N".repeat(200),
        path: ["a", `id${i}`],
        names: ["A".repeat(200), "N".repeat(200)],
        why: "linked from",
        via: { id: `v${i}`, name: "V".repeat(200) },
      }));
      const framed = frameKeyedListPayload("related", many, { more: false }, 4096);
      expect(framed.truncated).toBe(true);
      expect(framed.more).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(framed), "utf8")).toBeLessThanOrEqual(4096);
    } finally {
      await rig.close();
    }
  });

  pgTest("SQLite and PostgreSQL parity for outgoing links, backlinks, and related", async () => {
    const sqRig = await openRig(newSqlite());
    const sq = await runParityScenario(sqRig);
    await sqRig.close();

    const pg = await withFreshPg(async url => {
      const pgRig = await openRig(url);
      try {
        return await runParityScenario(pgRig);
      } finally {
        await pgRig.close();
      }
    });

    expect(pg).toEqual(sq);
  });
});

function inSubTId(a: Atom): Id {
  return a.id;
}
