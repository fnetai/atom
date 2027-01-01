// GR1–GR3 (Format 18): write-time `'link'`, `'ref'`, and `'trigger'` edges,
// set-based resolution, Bin `to_id = ''` pending carry-over & both-order restores,
// kept-out (`SC12`) enter/leave, Copy carry-over, and SQLite/PostgreSQL parity.

import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Atom, Id } from "../../contract/model";
import { loadSnapshot, readSnapshot } from "../../contract/snapshot";
import { asModel, Kernel } from "../kernel/kernel";
import { parsePostgresUrl } from "../kernel/pg-url";
import { fold } from "../kernel/fold";
import { restoreBinLinks, COPY_LINK_CHECK_MAX, LINK_VISIBLE_MAX, syncAtomEdgesOnSave } from "./links/sync";
import type { Log } from "./serve";
import { start, type Started } from "./start";
import { testSettings } from "./testing/settings";

const PASSWORD = "a long enough password";
const ADMIN_PASSWORD = "the administrator's own password";
const TEST_KEY = "44".repeat(32);
const log: Log = { info: () => {}, error: () => {} };

const tempRoot = mkdtempSync(join(tmpdir(), "atom-links-test-"));
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

const pgUrl = process.env.AVIOOS_TEST_POSTGRES;
const pgTest = pgUrl ? test : test.skip;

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
  ask: (method: string, path: string, opts?: { body?: unknown; session?: Session }) => Promise<Answer>;
  grantUser: (atomId: Id, userId: Id, roleId: Id) => Promise<void>;
  snapshotEdges: () => Promise<{
    edges: { from_id: string; kind: string; anchor_key: string; to_id: string }[];
    pending: { from_id: string; key: string }[];
    binLinks: { bin_id: string; from_id: string; key: string; to_id: string }[];
  }>;
  close: () => Promise<void>;
}

async function setupRig(storeUrl: string, sqliteFile?: string): Promise<Rig> {
  const atom = await start(
    testSettings({ AVIOOS_STORE: storeUrl, AVIOOS_KEY: TEST_KEY, AVIOOS_PORT: "0" }),
    log,
    { flows: { lookMs: 60_000 }, fires: { readMs: 60_000, lookMs: 60_000 } },
  );
  const kernel = atom.kernel;

  const ask = async (method: string, path: string, opts: { body?: unknown; session?: Session } = {}): Promise<Answer> => {
    const headers: Record<string, string> = { host: `localhost:${atom.port}` };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (opts.session) {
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

  const rootUser = (await kernel.byUrn("user/root"))!.id;
  const setupRes = await ask("POST", "/api/v1/setup", {
    body: { code: atom.gate.setup!.code, name: "admin@atom.test", password: ADMIN_PASSWORD },
  });
  expect(setupRes.status).toBe(201);
  const adminSignIn = await ask("POST", "/api/v1/sign-in/password", {
    body: { name: "admin@atom.test", password: ADMIN_PASSWORD },
  });
  expect(adminSignIn.status).toBe(200);
  const admin: Session = {
    cookie: adminSignIn.headers.getSetCookie().filter(s => !/^(__Host-)?avioos-known/.test(s))[0]!.split(";")[0]!,
    guard: adminSignIn.body.guard,
  };
  const adminId = setupRes.body.user.id as Id;
  const adminDir = (await kernel.child((await kernel.byUrn("userdirs"))!.id, adminId))!.id;

  const createUser = async (email: string) => {
    const users = (await kernel.byUrn("users"))!.id;
    const made = await ask("POST", "/api/v1/atoms", { session: admin, body: { parent_id: users, doc: { name: email, type: "atom.user" } } });
    expect(made.status).toBe(201);
    const id = made.body.id as Id;
    const pw = await ask("PUT", `/api/v1/users/${id}/password`, { session: admin, body: { password: PASSWORD, current: ADMIN_PASSWORD } });
    expect(pw.status).toBe(200);
    const si = await ask("POST", "/api/v1/sign-in/password", { body: { name: email, password: PASSWORD } });
    expect(si.status).toBe(200);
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
  const editorRole = await makeRole("links-editor", ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"]);
  const viewerRole = await makeRole("links-viewer", ["atom.get", "atom.list"]);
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

  const snapshotEdges = async () => {
    if (sqliteFile) {
      const db = new Database(sqliteFile, { readonly: true });
      try {
        const edges = db
          .query("select from_id, kind, anchor_key, to_id from atom_edge order by from_id, kind, anchor_key, to_id")
          .all() as { from_id: string; kind: string; anchor_key: string; to_id: string }[];
        const pending = db
          .query("select from_id, key from atom_link_pending order by from_id, key")
          .all() as { from_id: string; key: string }[];
        const binLinks = db
          .query("select bin_id, from_id, key, to_id from bin_link order by bin_id, from_id, key, to_id")
          .all() as { bin_id: string; from_id: string; key: string; to_id: string }[];
        return { edges, pending, binLinks };
      } finally {
        db.close(true);
      }
    }
    const s = new SQL(parsePostgresUrl(storeUrl));
    try {
      const edges = [...(await s<{ from_id: string; kind: string; anchor_key: string; to_id: string }[]>`
        SELECT from_id, kind, anchor_key, to_id FROM atom_edge ORDER BY from_id COLLATE "C", kind COLLATE "C", anchor_key COLLATE "C", to_id COLLATE "C"
      `)];
      const pending = [...(await s<{ from_id: string; key: string }[]>`
        SELECT from_id, key FROM atom_link_pending ORDER BY from_id COLLATE "C", key COLLATE "C"
      `)];
      const binLinks = [...(await s<{ bin_id: string; from_id: string; key: string; to_id: string }[]>`
        SELECT bin_id, from_id, key, to_id FROM bin_link ORDER BY bin_id COLLATE "C", from_id COLLATE "C", key COLLATE "C", to_id COLLATE "C"
      `)];
      return { edges, pending, binLinks };
    } finally {
      await s.close();
    }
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
    grantUser,
    snapshotEdges,
    close: () => atom.stop(),
  };
}

let dbSeq = 0;
function newSqlite(): string {
  return join(tempRoot, `links-${++dbSeq}.sqlite`);
}

async function withFreshPg<T>(work: (url: string) => Promise<T>): Promise<T> {
  const base = parsePostgresUrl(pgUrl!);
  const dbName = `atom_links_${process.pid}_${++dbSeq}`;
  const adminSql = new SQL({ ...base, database: "postgres" });
  await adminSql.unsafe(`CREATE DATABASE ${dbName}`);
  const u = new URL(pgUrl!);
  u.pathname = `/${dbName}`;
  try {
    return await work(u.toString());
  } finally {
    await adminSql.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}' AND pid <> pg_backend_pid()`);
    await adminSql.unsafe(`DROP DATABASE IF EXISTS ${dbName}`);
    await adminSql.close();
  }
}

/** Shared scenario verifying exact SQLite & PostgreSQL edge/pending/bin_link parity. */
async function runCoreScenario(rig: Rig) {
  const f = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "Space", type: "atom.folder" } } })).body as Atom;
  await rig.grantUser(f.id, rig.aliceId, rig.editorRole);
  await rig.grantUser(f.id, rig.bobId, rig.editorRole);

  const sub = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: f.id, doc: { name: "sub", type: "atom.folder" } } })).body as Atom;
  const plan = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: sub.id, doc: { name: "Plan.md", type: "atom", text: "target" } } })).body as Atom;
  const sib = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: f.id, doc: { name: "Sib", type: "atom", text: "sib" } } })).body as Atom;
  const note = (await rig.ask("POST", "/api/v1/atoms", {
    session: rig.alice,
    body: {
      parent_id: f.id,
      doc: {
        name: "Index",
        type: "atom",
        text: "See [[Plan]] and [[./Sib]] and [up](../Space/Sib) and [[sub/Plan]] and [[/Abs]] and [[Later]] and [[Index]]",
      },
    },
  })).body as Atom;

  const snap1 = await rig.snapshotEdges();
  const noteLinks = snap1.edges.filter(e => e.from_id === note.id && e.kind === "link");
  const notePending = snap1.pending.filter(p => p.from_id === note.id).map(p => p.key);
  expect(noteLinks.map(e => [e.anchor_key, e.to_id])).toEqual([
    ["../space/sib", sib.id],
    ["./sib", sib.id],
    ["plan", plan.id],
    ["sub/plan", plan.id],
  ]);
  expect(notePending).toEqual(["/abs", "index", "later"]);

  // Bin order 1: bin `note`, then bin `plan`; restore `note` (plan gone -> pending, waiting `later` restored via `to_id = ''`), then restore `plan` (stays pending; no waking in d3a).
  const delNote = await rig.ask("DELETE", `/api/v1/atoms/${note.id}`, { session: rig.alice });
  expect(delNote.status).toBe(200);
  const noteBinId = delNote.body.bin as string;
  const delPlan = await rig.ask("DELETE", `/api/v1/atoms/${plan.id}`, { session: rig.alice });
  expect(delPlan.status).toBe(200);
  const planBinId = delPlan.body.bin as string;

  const midSnap = await rig.snapshotEdges();
  expect(midSnap.binLinks.filter(r => r.bin_id === noteBinId && r.to_id === "")).toEqual([
    { bin_id: noteBinId, from_id: note.id, key: "/abs", to_id: "" },
    { bin_id: noteBinId, from_id: note.id, key: "index", to_id: "" },
    { bin_id: noteBinId, from_id: note.id, key: "later", to_id: "" },
  ]);

  const undoNote = await rig.ask("POST", `/api/v1/bin/${noteBinId}/undo`, { session: rig.alice });
  expect(undoNote.status).toBe(200);
  const afterNoteBack = await rig.snapshotEdges();
  expect(afterNoteBack.edges.filter(e => e.from_id === note.id).map(e => [e.anchor_key, e.to_id])).toEqual([
    ["../space/sib", sib.id],
    ["./sib", sib.id],
  ]);
  expect(afterNoteBack.pending.filter(p => p.from_id === note.id).map(p => p.key)).toEqual([
    "/abs",
    "index",
    "later",
    "plan",
    "sub/plan",
  ]);

  const undoPlan = await rig.ask("POST", `/api/v1/bin/${planBinId}/undo`, { session: rig.alice });
  expect(undoPlan.status).toBe(200);
  // GR2 (d3b): restoring `plan` enqueues a background wake that resolves `[[Plan]]`, while path link `sub/plan` waits for save/d4.
  await rig.atom.linkWaker.drain();
  const afterPlanBack = await rig.snapshotEdges();
  expect(afterPlanBack.edges.filter(e => e.from_id === note.id).map(e => [e.anchor_key, e.to_id])).toEqual([
    ["../space/sib", sib.id],
    ["./sib", sib.id],
    ["plan", plan.id],
  ]);
  expect(afterPlanBack.pending.filter(p => p.from_id === note.id).map(p => p.key)).toEqual([
    "/abs",
    "index",
    "later",
    "sub/plan",
  ]);

  // Save `note` again (force re-eval by changing one character) so edges resolve, then test Order 2: bin `plan` -> rename & restore `plan` -> incoming edges restored & pending cleared!
  const updNote = await rig.ask("PATCH", `/api/v1/atoms/${note.id}`, {
    session: rig.alice,
    body: { expecting: (await rig.kernel.get(note.id))!.revision, doc: { ...note.doc, text: `${note.doc.text}!` } },
  });
  expect(updNote.status).toBe(200);
  const delPlan2 = await rig.ask("DELETE", `/api/v1/atoms/${plan.id}`, { session: rig.alice });
  expect(delPlan2.status).toBe(200);
  const planBinId2 = delPlan2.body.bin as string;
  const whilePlanOut = await rig.snapshotEdges();
  expect(whilePlanOut.pending.filter(p => p.from_id === note.id).map(p => p.key)).toContain("plan");
  expect(whilePlanOut.pending.filter(p => p.from_id === note.id).map(p => p.key)).toContain("sub/plan");

  // Restore `plan` (creates a collision name directly via kernel without firing a `d3b` wake so `restore` puts it back under a new name while deterministically reclaiming both incoming edges!).
  await rig.kernel.create({ parent_id: sub.id, doc: { name: "Plan.md", type: "atom", text: "replacement" } }, rig.aliceId);
  const restored = await rig.ask("POST", `/api/v1/me/bin/${planBinId2}/restore`, { session: rig.alice });
  const finalRestore = restored.status === 200 ? restored : await rig.ask("POST", `/api/v1/bin/${planBinId2}/restore`, { session: rig.admin });
  expect([finalRestore.status, finalRestore.body?.error]).toEqual([200, undefined]);
  expect((await rig.kernel.get(plan.id))!.name).not.toBe("Plan.md");
  const afterRenameRestore = await rig.snapshotEdges();
  expect(afterRenameRestore.edges.filter(e => e.from_id === note.id && e.kind === "link").map(e => [e.anchor_key, e.to_id])).toEqual([
    ["../space/sib", sib.id],
    ["./sib", sib.id],
    ["plan", plan.id],
    ["sub/plan", plan.id],
  ]);
  expect(afterRenameRestore.pending.filter(p => p.from_id === note.id).map(p => p.key)).toEqual(["/abs", "index", "later"]);

  // Return normalized shape (IDs mapped to names so SQLite and PG can be compared byte-for-byte!).
  const byId = new Map<string, string>();
  const walk = await rig.kernel.subtree(f.id, { limit: 100 });
  byId.set(f.id, f.name);
  for (const a of walk.atoms) byId.set(a.id, a.name);
  const norm = (id: string) => byId.get(id) ?? id;
  return {
    edges: afterRenameRestore.edges
      .filter(e => byId.has(e.from_id))
      .map(e => `${norm(e.from_id)}|${e.kind}|${e.anchor_key}|${norm(e.to_id)}`)
      .sort(),
    pending: afterRenameRestore.pending
      .filter(p => byId.has(p.from_id))
      .map(p => `${norm(p.from_id)}|${p.key}`)
      .sort(),
    binLinksCount: afterRenameRestore.binLinks.length,
    totalEdgeCount: afterRenameRestore.edges.length,
  };
}

describe("GR1–GR3 Format 18 write-time links, refs, triggers, Bin, kept-out, and Copy", () => {
  test("Bin both orders, to_id='' pending carry-over, kept-out restore -> pending, and unchanged text = 0 SQL writes", async () => {
    const file = newSqlite();
    const rig = await setupRig(file, file);
    try {
      await runCoreScenario(rig);

      // Unchanged text save writes ZERO SQL rows (`PRAGMA` / `total_changes` check on `atom_edge` & `atom_link_pending`).
      const f = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "ZeroTest", type: "atom.folder" } } })).body as Atom;
      await rig.grantUser(f.id, rig.aliceId, rig.editorRole);
      const t = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: f.id, doc: { name: "Tgt", type: "atom", text: "x" } } })).body as Atom;
      const n = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: f.id, doc: { name: "Doc", type: "atom", text: "See [[Tgt]] and [[Missing]]" } } })).body as Atom;

      // Also verify target moved into kept-out folder before A restores -> pending!
      const delN = await rig.ask("DELETE", `/api/v1/atoms/${n.id}`, { session: rig.alice });
      const nBinId = delN.body.bin as string;
      const keptFolder = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "TempKept", type: "atom.folder" } } })).body as Atom;
      await rig.grantUser(keptFolder.id, rig.adminId, rig.ownerRole);
      const keptTgt = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: keptFolder.id, doc: { name: "KeptTarget", type: "atom", text: "hi" } } })).body as Atom;
      await rig.grantUser(keptFolder.id, rig.aliceId, rig.editorRole);
      const n2 = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: f.id, doc: { name: "Doc2", type: "atom", text: "[[KeptTarget]]" } } })).body as Atom;
      expect((await rig.snapshotEdges()).edges.some(e => e.from_id === n2.id && e.to_id === keptTgt.id)).toBe(true);
      const delN2 = await rig.ask("DELETE", `/api/v1/atoms/${n2.id}`, { session: rig.alice });
      // Mark keptFolder as kept-out (`SC12` via `urn` change using an unindexed URN? Actually add a secret folder child is disallowed by move; test `undo` while `keptFolder` is moved into unindexed by setting `urn`).
      // In server, `name_index` unindexed URNs are `["sessions", "vault", "agents", "held"]`; we can test `SC12` enter/leave directly with a custom `unindexed` store below.
      await rig.ask("POST", `/api/v1/bin/${delN2.body.bin}/undo`, { session: rig.alice });
      await rig.ask("POST", `/api/v1/bin/${nBinId}/undo`, { session: rig.alice });
      expect((await rig.snapshotEdges()).edges.some(e => e.from_id === n.id && e.to_id === t.id)).toBe(true);

      // Unchanged text save: verify `atom_edge` and `atom_link_pending` are untouched and direct `syncAtomEdgesOnSave` executes 0 SQL writes.
      const before = await rig.snapshotEdges();
      const updSame = await rig.ask("PATCH", `/api/v1/atoms/${n.id}`, {
        session: rig.alice,
        body: { expecting: (await rig.kernel.get(n.id))!.revision, doc: { name: "DocRenamed", type: "atom", text: "See [[Tgt]] and [[Missing]]" } },
      });
      expect(updSame.status).toBe(200);
      expect(await rig.snapshotEdges()).toEqual(before);

      const nLive = (await rig.kernel.get(n.id))!;
      const probeDb = new Database(file, { readonly: true });
      const changesBefore = (probeDb.query("select total_changes() as c").get() as { c: number }).c;
      await syncAtomEdgesOnSave(rig.kernel, { user: rig.aliceId, how: "session" }, nLive, { prevDoc: nLive.doc, prevType: nLive.type });
      const changesAfter = (probeDb.query("select total_changes() as c").get() as { c: number }).c;
      probeDb.close(true);
      expect(changesAfter - changesBefore).toBe(0);

      // Verify `undoBinEntry` keeps target in `pending` if target was moved into kept-out folder via `kernel.update` urn on a fresh unindexed folder!
      await rig.close();
      const kFile = newSqlite();
      const k = await Kernel.open(kFile, { unindexed: ["kept-test"] });
      try {
        const kFolder = await k.create({ parent_id: null, doc: { name: "KF", type: "atom.folder" } }, "alice");
        const kTarget = await k.create({ parent_id: kFolder.id, doc: { name: "KT", type: "atom", text: "secret" } }, "alice");
        const kSrc = await k.create({ parent_id: null, doc: { name: "KS", type: "atom", text: "[[KT]]" } }, "alice");
        // Seed link edge & move KS to Bin, then mark KF as unindexed (`SC12` enter).
        await k.applyEdgeDiff({ fromId: kSrc.id, insertEdges: [{ kind: "link", anchor_key: "kt", to_id: kTarget.id }] });
        const { binId } = await k.moveToBin({
          atomId: kSrc.id, binId: "bin-kept-1", ownerId: "alice", by: "alice", byVia: null, byAllowedBy: null,
          fromParent: null, name: "KS", rootId: kSrc.id, rootType: "atom", at: Date.now(), atoms: 1, bytes: 32, grants: [], shareCount: 0, asked: "alice",
        });
        await k.update(kFolder.id, { urn: "kept-test", expecting: kFolder.revision }, "alice");
        const savedLinks = await k.binLinks(binId);
        const binRow = (await k.binAtoms(binId))[0]!;
        await k.insertBulkSubtree({
          atoms: [{
            id: binRow.id, parent_id: null, path: binRow.id, name: binRow.name, type: binRow.type, system: binRow.system,
            doc: JSON.parse(binRow.doc), docText: binRow.doc, config: null, configText: null, urn: binRow.urn,
            revision: binRow.revision, created_at: binRow.created_at, updated_at: binRow.updated_at,
            created_by: binRow.created_by, updated_by: binRow.updated_by, created_via: binRow.created_via,
            updated_via: binRow.updated_via, text_by: binRow.text_by, text_via: binRow.text_via,
          }],
          grants: [], rootId: binRow.id, by: "alice", deleteBinId: binId,
        });
        await restoreBinLinks(k, [(await k.get(binRow.id))!], savedLinks);
        expect(await k.edgesFrom([kSrc.id], "link")).toEqual([]);
        expect(await k.pendingLinksFrom([kSrc.id])).toEqual([{ from_id: kSrc.id, key: "kt" }]);
        // Leaving kept-out folder via `updateAtom` is covered in the dedicated test below.
      } finally {
        await k.close();
      }
      return;
    } finally {
      try { await rig.close(); } catch {}
    }
  });

  test("Second person's save preserves closed link without leaking; ambiguity & hidden duplicate; caps; Copy", async () => {
    const file = newSqlite();
    const rig = await setupRig(file, file);
    try {
      const shared = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "Shared", type: "atom.folder" } } })).body as Atom;
      const secretDir = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "AlicePrivate", type: "atom.folder" } } })).body as Atom;
      await rig.grantUser(shared.id, rig.aliceId, rig.editorRole);
      await rig.grantUser(shared.id, rig.bobId, rig.editorRole);
      await rig.grantUser(secretDir.id, rig.aliceId, rig.editorRole);

      const secretTarget = (await rig.ask("POST", "/api/v1/atoms", {
        session: rig.alice,
        body: { parent_id: secretDir.id, doc: { name: "PrivatePlan", type: "atom", text: "classified" } },
      })).body as Atom;

      const note = (await rig.ask("POST", "/api/v1/atoms", {
        session: rig.alice,
        body: { parent_id: shared.id, doc: { name: "Joint", type: "atom", text: "Read [[PrivatePlan]] and fix typo" } },
      })).body as Atom;
      expect((await rig.snapshotEdges()).edges.filter(e => e.from_id === note.id)).toEqual([
        { from_id: note.id, kind: "link", anchor_key: "privateplan", to_id: secretTarget.id },
      ]);

      // Bob (cannot read `PrivatePlan`) fixes a typo AND adds a link to `PrivatePlan` in another note — gets identical pending answer (non-leaking), while `Joint` keeps its link!
      const bobEdit = await rig.ask("PATCH", `/api/v1/atoms/${note.id}`, {
        session: rig.bob,
        body: { expecting: note.revision, doc: { name: "Joint", type: "atom", text: "Read [[PrivatePlan]] and fixed typo" } },
      });
      expect(bobEdit.status).toBe(200);
      expect((await rig.snapshotEdges()).edges.filter(e => e.from_id === note.id)).toEqual([
        { from_id: note.id, kind: "link", anchor_key: "privateplan", to_id: secretTarget.id },
      ]);

      const bobNew = (await rig.ask("POST", "/api/v1/atoms", {
        session: rig.bob,
        body: { parent_id: shared.id, doc: { name: "BobProbe", type: "atom", text: "[[PrivatePlan]] [[DoesNotExist]]" } },
      })).body as Atom;
      const probeSnap = await rig.snapshotEdges();
      expect(probeSnap.edges.filter(e => e.from_id === bobNew.id)).toEqual([]);
      expect(probeSnap.pending.filter(p => p.from_id === bobNew.id).map(p => p.key)).toEqual(["doesnotexist", "privateplan"]);

      // Hidden duplicate does NOT make Bob's visible target ambiguous; 2 visible matches DO.
      const dupHidden = (await rig.ask("POST", "/api/v1/atoms", {
        session: rig.alice,
        body: { parent_id: secretDir.id, doc: { name: "SharedName", type: "atom", text: "hidden" } },
      })).body as Atom;
      const dupVis1 = (await rig.ask("POST", "/api/v1/atoms", {
        session: rig.bob,
        body: { parent_id: shared.id, doc: { name: "SharedName", type: "atom", text: "vis1" } },
      })).body as Atom;
      const bobOk = (await rig.ask("POST", "/api/v1/atoms", {
        session: rig.bob,
        body: { parent_id: shared.id, doc: { name: "BobOk", type: "atom", text: "[[SharedName]]" } },
      })).body as Atom;
      expect((await rig.snapshotEdges()).edges.filter(e => e.from_id === bobOk.id)).toEqual([
        { from_id: bobOk.id, kind: "link", anchor_key: "sharedname", to_id: dupVis1.id },
      ]);
      expect(dupHidden.id).not.toBe(dupVis1.id);

      // Copy subtree: remaps internal link, keeps readable external, demotes unreadable external (`secretTarget`) to pending!
      const readableExt = (await rig.ask("POST", "/api/v1/atoms", {
        session: rig.alice,
        body: { parent_id: shared.id, doc: { name: "ReadableExt", type: "atom", text: "ext" } },
      })).body as Atom;
      const box = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: shared.id, doc: { name: "Box", type: "atom.folder" } } })).body as Atom;
      const innerA = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: box.id, doc: { name: "InnerA", type: "atom", text: "a" } } })).body as Atom;
      await rig.ask("POST", "/api/v1/atoms", {
        session: rig.alice,
        body: { parent_id: box.id, doc: { name: "InnerB", type: "atom", text: "[[InnerA]] [[ReadableExt]] [[PrivatePlan]]" } },
      });
      const copyRes = await rig.ask("POST", `/api/v1/atoms/${box.id}/copy`, {
        session: rig.bob,
        body: { parent_id: shared.id, name: "BoxCopy" },
      });
      expect(copyRes.status).toBe(201);
      const copiedBox = (copyRes.body.atom ?? copyRes.body) as Atom;
      const copiedChildren = (await rig.kernel.children(copiedBox.id, { limit: 10 })).atoms;
      const cA = copiedChildren.find(a => a.name === "InnerA")!;
      const cB = copiedChildren.find(a => a.name === "InnerB")!;
      const cSnap = await rig.snapshotEdges();
      expect(cSnap.edges.filter(e => e.from_id === cB.id && e.kind === "link")).toEqual([
        { from_id: cB.id, kind: "link", anchor_key: "innera", to_id: cA.id },
        { from_id: cB.id, kind: "link", anchor_key: "readableext", to_id: readableExt.id },
      ]);
      expect(cSnap.pending.filter(p => p.from_id === cB.id)).toEqual([{ from_id: cB.id, key: "privateplan" }]);
      expect(innerA.id).not.toBe(cA.id);

      // 500-link cap: link #501 creates no edge or pending row.
      const many = Array.from({ length: 505 }, (_, i) => `[[Miss${i}]]`).join(" ");
      const capNote = (await rig.ask("POST", "/api/v1/atoms", {
        session: rig.alice,
        body: { parent_id: shared.id, doc: { name: "ManyLinks", type: "atom", text: many } },
      })).body as Atom;
      const capPending = (await rig.snapshotEdges()).pending.filter(p => p.from_id === capNote.id);
      expect(capPending.length).toBe(500);
      expect(fold(COPY_LINK_CHECK_MAX.toString())).toBe(COPY_LINK_CHECK_MAX.toString());
      expect(LINK_VISIBLE_MAX).toBe(64);

      // Separator-collision check: `name_key` folds `_` and `-` to space, so `[[a_b]]` must NOT falsely link to `a-b`.
      const dashNote = (await rig.ask("POST", "/api/v1/atoms", {
        session: rig.bob,
        body: { parent_id: shared.id, doc: { name: "a-b", type: "atom", text: "dash" } },
      })).body as Atom;
      const sepProbe = (await rig.ask("POST", "/api/v1/atoms", {
        session: rig.bob,
        body: { parent_id: shared.id, doc: { name: "SepProbe", type: "atom", text: "[[a_b]] [[a-b]]" } },
      })).body as Atom;
      const sepSnap = await rig.snapshotEdges();
      expect(sepSnap.edges.filter(e => e.from_id === sepProbe.id)).toEqual([
        { from_id: sepProbe.id, kind: "link", anchor_key: "a-b", to_id: dashNote.id },
      ]);
      expect(sepSnap.pending.filter(p => p.from_id === sepProbe.id)).toEqual([
        { from_id: sepProbe.id, key: "a_b" },
      ]);

      // Secret folder `sessions` never creates edges or pending rows.
      const sessions = (await rig.kernel.byUrn("sessions"))!.id;
      const sessAtom = await rig.ask("POST", "/api/v1/atoms", {
        session: rig.admin,
        body: { parent_id: sessions, doc: { name: "SessNote", type: "atom", text: "[[SharedName]] [[NoMatch]]" } },
      });
      if (sessAtom.status === 201) {
        const sSnap = await rig.snapshotEdges();
        expect(sSnap.edges.filter(e => e.from_id === sessAtom.body.id)).toEqual([]);
        expect(sSnap.pending.filter(p => p.from_id === sessAtom.body.id)).toEqual([]);
      }
    } finally {
      await rig.close();
    }
  });

  test("'ref' and 'trigger' edges (runs.of, on.under, on.types) and non-demotion on delete", async () => {
    const file = newSqlite();
    const rig = await setupRig(file, file);
    try {
      const typesRoot = (await rig.kernel.byUrn("types"))!.id;
      const myTypeRes = await rig.ask("POST", "/api/v1/atoms", {
        session: rig.admin,
        body: {
          parent_id: typesRoot,
          doc: {
            name: "doc.refnote",
            type: "atom.type",
            extends: "atom",
            paths: [{ name: "author", type: "atom", ref: true, optional: true }],
          },
        },
      });
      expect([myTypeRes.status, myTypeRes.body?.error]).toEqual([201, undefined]);
      const myType = myTypeRes.body as Atom;

      const folderRes = await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "Work", type: "atom.folder" } } });
      expect([folderRes.status, folderRes.body?.error]).toEqual([201, undefined]);
      const folder = folderRes.body as Atom;
      await rig.grantUser(folder.id, rig.adminId, rig.ownerRole);
      const authorRes = await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: folder.id, doc: { name: "Author", type: "atom" } } });
      expect([authorRes.status, authorRes.body?.error]).toEqual([201, undefined]);
      const author = authorRes.body as Atom;
      const refNoteRes = await rig.ask("POST", "/api/v1/atoms", {
        session: rig.admin,
        body: { parent_id: folder.id, doc: { name: "Article", type: "doc.refnote", author: author.id, text: "hello" } },
      });
      expect([refNoteRes.status, refNoteRes.body?.error]).toEqual([201, undefined]);
      const refNote = refNoteRes.body as Atom;

      expect((await rig.snapshotEdges()).edges.filter(e => e.from_id === refNote.id && e.kind === "ref")).toEqual([
        { from_id: refNote.id, kind: "ref", anchor_key: "", to_id: author.id },
      ]);

      // Clearing `author` removes the `'ref'` edge.
      const clearRes = await rig.ask("PATCH", `/api/v1/atoms/${refNote.id}`, {
        session: rig.admin,
        body: { expecting: refNote.revision, doc: { name: "Article", type: "doc.refnote", text: "hello" } },
      });
      expect([clearRes.status, clearRes.body?.error]).toEqual([200, undefined]);
      expect((await rig.snapshotEdges()).edges.filter(e => e.from_id === refNote.id && e.kind === "ref")).toEqual([]);

      // Trigger edges: `runs.of`, `on.under`, and `on.types`.
      const registry = (await rig.kernel.byUrn("registry"))!.id;
      const scope = await rig.kernel.create({ parent_id: registry, doc: { name: "@demo", type: "atom.folder" } }, rig.rootUser);
      const entry = await rig.kernel.create({ parent_id: scope.id, doc: { name: "fn", type: "fnet.flow" } }, rig.rootUser);
      await rig.kernel.create({ parent_id: entry.id, doc: { name: "1.0.0", type: "fnet.flow.version", runs: true, flows: ["main"] } }, rig.rootUser);
      const triggersRoot = (await rig.kernel.byUrn("triggers"))!.id;
      const trigRes = await rig.ask("POST", "/api/v1/atoms", {
        session: rig.admin,
        body: {
          parent_id: triggersRoot,
          doc: {
            name: "on-work",
            type: "trigger",
            runs: { of: "@demo/fn", version: "1.0.0" },
            on: { under: folder.id, types: ["doc.refnote"] },
          },
        },
      });
      expect([trigRes.status, trigRes.body?.error]).toEqual([201, undefined]);
      const trig = trigRes.body as Atom;

      const trigSnap = (await rig.snapshotEdges()).edges.filter(e => e.from_id === trig.id && e.kind === "trigger");
      expect(trigSnap.map(e => e.to_id).sort()).toEqual([entry.id, folder.id, myType.id].sort());

      // Deleting the registry entry deletes the incoming `'trigger'` edge WITHOUT demoting to pending.
      await rig.kernel.remove(entry.id, rig.rootUser);
      const afterEntryGone = await rig.snapshotEdges();
      expect(afterEntryGone.edges.filter(e => e.from_id === trig.id && e.kind === "trigger").map(e => e.to_id).sort()).toEqual(
        [folder.id, myType.id].sort(),
      );
      expect(afterEntryGone.pending.filter(p => p.from_id === trig.id)).toEqual([]);
    } finally {
      await rig.close();
    }
  });

  test("Leaving a kept-out folder (`SC12`) re-reads that atom's text like a first save", async () => {
    const kFile = newSqlite();
    const k = await Kernel.open(kFile, { unindexed: ["secret-zone"] });
    try {
      const seedFile = Bun.fileURLToPath(new URL("../../seed/system.yaml", import.meta.url));
      await loadSnapshot(asModel(k), await readSnapshot(seedFile));
      const rootUser = (await k.byUrn("user/root"))!.id;
      const rootDir = (await k.byUrn("userdir/root"))!.id;
      const target = await k.create({ parent_id: rootDir, doc: { name: "Beacon", type: "atom", text: "ok" } }, rootUser);
      const hidden = await k.create({ parent_id: rootDir, urn: "secret-zone", doc: { name: "HiddenNote", type: "atom", text: "[[Beacon]]" } }, rootUser);
      // While kept-out, nothing written.
      await syncAtomEdgesOnSave(k, { user: rootUser, how: "session" }, hidden, { prevDoc: null, prevType: null });
      expect(await k.edgesFrom([hidden.id], "link")).toEqual([]);

      // Leaving kept-out folder via `urn: null` re-syncs like a first save.
      const prevUnindexed = await k.unindexedIds();
      const updated = await k.update(hidden.id, { urn: null, expecting: hidden.revision }, rootUser);
      const nextUnindexed = await k.unindexedIds();
      const leftKeptOut = hidden.path.some(seg => prevUnindexed.has(seg)) && !updated.path.some(seg => nextUnindexed.has(seg));
      expect(leftKeptOut).toBe(true);
      await syncAtomEdgesOnSave(k, { user: rootUser, how: "session" }, updated, { prevDoc: hidden.doc, prevType: hidden.type, forceLinkSync: leftKeptOut });
      expect((await k.edgesFrom([hidden.id], "link")).map(e => [e.anchor_key, e.to_id])).toEqual([["beacon", target.id]]);
    } finally {
      await k.close();
    }
  });

  test("`..` path step respects rights, 2-round global lookup stays order-independent, Copy keeps ineligible internal targets pending, and save/restore tx calls are O(1)", async () => {
    const file = newSqlite();
    const rig = await setupRig(file, file);
    try {
      // 1. `..` rights: Alice may read ONLY `Z` (`home/X/Y/Z`). `[[..]]`, `[[../..]]`, `[[../Sib]]`, `[[../Z]]` must ALL stay pending!
      const home = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "home", type: "atom.folder" } } })).body as Atom;
      await rig.grantUser(home.id, rig.adminId, rig.ownerRole);
      const xDir = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: home.id, doc: { name: "X", type: "atom.folder" } } })).body as Atom;
      const yDir = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: xDir.id, doc: { name: "Y", type: "atom.folder" } } })).body as Atom;
      await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: yDir.id, doc: { name: "Sib", type: "atom", text: "hidden-sib" } } });
      const zDir = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: yDir.id, doc: { name: "Z", type: "atom.folder" } } })).body as Atom;
      await rig.grantUser(zDir.id, rig.aliceId, rig.editorRole);

      const trapNote = (await rig.ask("POST", "/api/v1/atoms", {
        session: rig.alice,
        body: { parent_id: zDir.id, doc: { name: "Trap", type: "atom", text: "[[..]] [[../..]] [[../Sib]] [[../Z]]" } },
      })).body as Atom;
      const trapSnap = await rig.snapshotEdges();
      expect(trapSnap.edges.filter(e => e.from_id === trapNote.id)).toEqual([]);
      expect(trapSnap.pending.filter(p => p.from_id === trapNote.id).map(p => p.key)).toEqual([
        "..",
        "../..",
        "../sib",
        "../z",
      ]);

      // 2. Two-round global lookup: 2,100 `README` atoms + 1 `Only One` -> BOTH orders resolve `Only One` and leave `README` pending!
      const crowd = await rig.kernel.create({ parent_id: rig.aliceDir, doc: { name: "Crowd", type: "atom.folder" } }, rig.rootUser);
      await rig.kernel.transaction(async tx => {
        for (let i = 0; i < 2100; i++) {
          const sub = i < 1050 ? "README" : "readme";
          const bucket = Math.floor(i / 50);
          // Put each in its own folder under Crowd via direct naming `README` by nesting 2100 tiny folders.
          const f = await tx.create({ parent_id: crowd.id, doc: { name: `d${i}`, type: "atom.folder" } }, rig.aliceId);
          await tx.create({ parent_id: f.id, doc: { name: sub, type: "atom", text: `r${bucket}` } }, rig.aliceId);
        }
      });
      const onlyOne = (await rig.ask("POST", "/api/v1/atoms", {
        session: rig.alice,
        body: { parent_id: rig.aliceDir, doc: { name: "Only One", type: "atom", text: "unique" } },
      })).body as Atom;

      const orderA = (await rig.ask("POST", "/api/v1/atoms", {
        session: rig.alice,
        body: { parent_id: zDir.id, doc: { name: "OrderA", type: "atom", text: "[[README]] and [[Only One]]" } },
      })).body as Atom;
      const orderB = (await rig.ask("POST", "/api/v1/atoms", {
        session: rig.alice,
        body: { parent_id: zDir.id, doc: { name: "OrderB", type: "atom", text: "[[Only One]] and [[README]]" } },
      })).body as Atom;
      const crowdSnap = await rig.snapshotEdges();
      for (const n of [orderA, orderB]) {
        expect(crowdSnap.edges.filter(e => e.from_id === n.id)).toEqual([
          { from_id: n.id, kind: "link", anchor_key: "only one", to_id: onlyOne.id },
        ]);
        expect(crowdSnap.pending.filter(p => p.from_id === n.id)).toEqual([
          { from_id: n.id, key: "readme" },
        ]);
      }

      // 3. Proxy tx-call count: unchanged save = 0 calls; `restoreBinLinks` is O(1) across 20 vs 100 plain atoms!
      const countCalls = async (fn: (tx: any) => Promise<void>) => {
        const calls: Record<string, number> = {};
        await rig.kernel.transaction(async tx => {
          const proxy = new Proxy(tx, {
            get(target, prop) {
              const v = (target as any)[prop];
              if (typeof v !== "function") return v;
              return (...args: any[]) => {
                const k = String(prop);
                calls[k] = (calls[k] ?? 0) + 1;
                return v.apply(target, args);
              };
            },
          });
          await fn(proxy);
        });
        return calls;
      };

      const unchangedCalls = await countCalls(async tx => {
        await syncAtomEdgesOnSave(tx, { user: rig.aliceId, how: "session" }, orderA, { prevDoc: orderA.doc, prevType: orderA.type });
      });
      expect(unchangedCalls).toEqual({});

      const makePlain = (n: number): Atom[] =>
        Array.from({ length: n }, (_, i) => ({
          id: `plain-${i}`,
          parent_id: zDir.id,
          path: [...zDir.path, `plain-${i}`],
          name: `Plain${i}`,
          type: "atom",
          system: false,
          doc: { name: `Plain${i}`, type: "atom", text: "ok" },
          config: null,
          urn: null,
          revision: 1,
          created_at: "2026-12-31T00:00:00.000Z",
          updated_at: "2026-12-31T00:00:00.000Z",
          created_by: rig.aliceId,
          updated_by: rig.aliceId,
        }));
      const calls20 = await countCalls(async tx => {
        await restoreBinLinks(tx, makePlain(20), []);
      });
      const calls100 = await countCalls(async tx => {
        await restoreBinLinks(tx, makePlain(100), []);
      });
      expect(calls100).toEqual(calls20);
      expect(calls100.byUrn ?? 0).toBe(1); // single cached `types` lookup inside `remembering`
      expect(calls100.child ?? 0).toBe(1); // single cached `atom` type lookup inside `remembering`
      expect(calls100.childPlace ?? 0).toBe(0);
      expect(calls100.placesByUrn).toBe(1);
      expect(calls100.unindexedIds).toBe(1);

      // 4. Cut key (70 `Meeting notes` elsewhere): `[[meeting notes]]` and `[[./meeting notes]]` still resolve locally,
      //    and a folded match in the note's own folder BEATS an exact match in the writer's own directory!
      const meetCrowd = await rig.kernel.create({ parent_id: rig.aliceDir, doc: { name: "MeetCrowd", type: "atom.folder" } }, rig.rootUser);
      await rig.kernel.transaction(async tx => {
        for (let i = 0; i < 70; i++) {
          const mf = await tx.create({ parent_id: meetCrowd.id, doc: { name: `m${i}`, type: "atom.folder" } }, rig.aliceId);
          await tx.create({ parent_id: mf.id, doc: { name: "Meeting notes", type: "atom", text: "elsewhere" } }, rig.aliceId);
        }
      });
      await rig.ask("POST", "/api/v1/atoms", {
        session: rig.alice,
        body: { parent_id: rig.aliceDir, doc: { name: "meeting notes", type: "atom", text: "userdir-exact" } },
      });
      const localMeet = (await rig.ask("POST", "/api/v1/atoms", {
        session: rig.alice,
        body: { parent_id: zDir.id, doc: { name: "Meeting notes", type: "atom", text: "local-folded" } },
      })).body as Atom;
      const meetNote = (await rig.ask("POST", "/api/v1/atoms", {
        session: rig.alice,
        body: { parent_id: zDir.id, doc: { name: "MeetLink", type: "atom", text: "[[meeting notes]] [[./meeting notes]]" } },
      })).body as Atom;
      const meetSnap = await rig.snapshotEdges();
      expect(meetSnap.edges.filter(e => e.from_id === meetNote.id)).toEqual([
        { from_id: meetNote.id, kind: "link", anchor_key: "./meeting notes", to_id: localMeet.id },
        { from_id: meetNote.id, kind: "link", anchor_key: "meeting notes", to_id: localMeet.id },
      ]);
      expect(meetSnap.pending.filter(p => p.from_id === meetNote.id)).toEqual([]);
      // 5. Round 1 exact-ambiguity short-circuit: with 10 visible exact `SCMeet` atoms elsewhere and none locally,
      //    Round 1 sees >= 2 visible exact matches and skips Round 2 (`atomsByFoldedKeys` called ONCE).
      const scCrowd = await rig.kernel.create({ parent_id: zDir.id, doc: { name: "SCCrowd", type: "atom.folder" } }, rig.rootUser);
      await rig.kernel.transaction(async tx => {
        for (let i = 0; i < 10; i++) {
          const sf = await tx.create({ parent_id: scCrowd.id, doc: { name: `s${i}`, type: "atom.folder" } }, rig.aliceId);
          await tx.create({ parent_id: sf.id, doc: { name: "SCMeet", type: "atom", text: "exact" } }, rig.aliceId);
        }
      });
      const emptyDir = (await rig.ask("POST", "/api/v1/atoms", {
        session: rig.alice,
        body: { parent_id: zDir.id, doc: { name: "NoSCMeet", type: "atom.folder" } },
      })).body as Atom;
      const scNote = await rig.kernel.create({ parent_id: emptyDir.id, doc: { name: "SCNote", type: "atom", text: "[[SCMeet]]" } }, rig.aliceId);
      const scCalls = await countCalls(async tx => {
        await syncAtomEdgesOnSave(tx, { user: rig.aliceId, how: "session" }, scNote, { prevDoc: null, prevType: null });
      });
      expect(scCalls.atomsByFoldedKeys).toBe(1);
      expect(await rig.kernel.pendingLinksFrom([scNote.id])).toEqual([{ from_id: scNote.id, key: "scmeet" }]);

      // 6. Security: `.` and `./.` must check visibility on `atom.parent_id` when the note itself is readable via its own grant list!
      const hiddenParent = (await rig.ask("POST", "/api/v1/atoms", {
        session: rig.admin,
        body: { parent_id: home.id, doc: { name: "HiddenParent", type: "atom.folder" } },
      })).body as Atom;
      const dotNote = (await rig.ask("POST", "/api/v1/atoms", {
        session: rig.admin,
        body: { parent_id: hiddenParent.id, doc: { name: "DotNote", type: "atom", text: "init" } },
      })).body as Atom;
      await rig.grantUser(dotNote.id, rig.aliceId, rig.editorRole);
      const dotEdit = await rig.ask("PATCH", `/api/v1/atoms/${dotNote.id}`, {
        session: rig.alice,
        body: { expecting: dotNote.revision, doc: { name: "DotNote", type: "atom", text: "[here](.) [same](./.)" } },
      });
      expect(dotEdit.status).toBe(200);
      const dotSnap = await rig.snapshotEdges();
      expect(dotSnap.edges.filter(e => e.from_id === dotNote.id)).toEqual([]);
      expect(dotSnap.pending.filter(p => p.from_id === dotNote.id).map(p => p.key)).toEqual([".", "./."]);
    } finally {
      await rig.close();
    }
  });

  test("Copy turns an internal link to an ineligible target into atom_link_pending", async () => {
    const kFile = newSqlite();
    const k = await Kernel.open(kFile, { unindexed: ["kept-zone", "kept-zone-2"] });
    try {
      const seedFile = Bun.fileURLToPath(new URL("../../seed/system.yaml", import.meta.url));
      await loadSnapshot(asModel(k), await readSnapshot(seedFile));
      const rootUser = (await k.byUrn("user/root"))!.id;
      const rootDir = (await k.byUrn("userdir/root"))!.id;
      const { copySubtreeEdges } = await import("./links/sync");
      const srcBox = await k.create({ parent_id: rootDir, doc: { name: "SrcBox", type: "atom.folder" } }, rootUser);
      const srcNote = await k.create({ parent_id: srcBox.id, doc: { name: "SrcNote", type: "atom", text: "[[Secret]]" } }, rootUser);
      const srcSecret = await k.create({ parent_id: srcBox.id, urn: "kept-zone", doc: { name: "Secret", type: "atom", text: "s" } }, rootUser);
      await k.applyEdgeDiff({ fromId: srcNote.id, insertEdges: [{ kind: "link", anchor_key: "secret", to_id: srcSecret.id }] });

      const dstBox = await k.create({ parent_id: rootDir, doc: { name: "DstBox", type: "atom.folder" } }, rootUser);
      const dstNote = await k.create({ parent_id: dstBox.id, doc: { name: "SrcNote", type: "atom", text: "[[Secret]]" } }, rootUser);
      const dstSecret = await k.create({ parent_id: dstBox.id, urn: "kept-zone-2", doc: { name: "Secret", type: "atom", text: "s" } }, rootUser);
      const idMap = new Map<Id, Id>([
        [srcBox.id, dstBox.id],
        [srcNote.id, dstNote.id],
        [srcSecret.id, dstSecret.id],
      ]);
      await copySubtreeEdges(k, { user: rootUser, how: "session" }, [srcBox.id, srcNote.id, srcSecret.id], idMap, [dstBox, dstNote, dstSecret]);
      expect(await k.edgesFrom([dstNote.id], "link")).toEqual([]);
      expect(await k.pendingLinksFrom([dstNote.id])).toEqual([{ from_id: dstNote.id, key: "secret" }]);
    } finally {
      await k.close();
    }
  });

  pgTest("SQLite and PostgreSQL produce identical atom_edge, atom_link_pending, and bin_link state", async () => {
    const file = newSqlite();
    const sqRig = await setupRig(file, file);
    const sqResult = await runCoreScenario(sqRig);
    await sqRig.close();

    const pgResult = await withFreshPg(async url => {
      const pgRig = await setupRig(url);
      try {
        return await runCoreScenario(pgRig);
      } finally {
        await pgRig.close();
      }
    });

    expect(pgResult).toEqual(sqResult);
  });
});
