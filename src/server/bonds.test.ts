// GR9, GR10, SM16: end-to-end HTTP, MCP, wake/sweep, Bin/rename, edge-case, zero-oracle
// (byte-for-byte equal with vs without hidden newer note on all 4 doors), and SQLite/PG tests.

import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Atom, Id } from "../../contract/model";
import { parsePostgresUrl } from "../kernel/pg-url";
import { runLinkDailySlice } from "./links/daily";
import { applySupersedesRanking } from "./links/superseded";
import { runLinkSweepSlice } from "./links/sweep";
import { start, type Started } from "./start";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";

const PASSWORD = "a long enough password";
const ADMIN_PASSWORD = "the administrator's own password";
const TEST_KEY = "77".repeat(32);
const log: Log = { info: () => {}, error: () => {} };
const PG_URL = process.env.AVIOOS_TEST_POSTGRES?.trim() ?? "";
const pgTest = PG_URL ? test : test.skip;

const tempRoot = mkdtempSync(join(tmpdir(), "atom-bonds-test-"));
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

let seq = 0;
const newSqlite = () => join(tempRoot, `bonds-${++seq}.sqlite`);

async function withFreshPg<T>(work: (url: string) => Promise<T>): Promise<T> {
  const base = parsePostgresUrl(PG_URL);
  const dbName = `atom_bonds_${process.pid}_${++seq}_${randomBytes(3).toString("hex")}`;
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

async function openRig(storeUrl: string) {
  const atom: Started = await start(
    testSettings({ AVIOOS_STORE: storeUrl, AVIOOS_KEY: TEST_KEY, AVIOOS_PORT: "0" }),
    log,
    { flows: { lookMs: 60_000 }, fires: { readMs: 60_000, lookMs: 60_000 } },
  );
  const base = `http://localhost:${atom.port}`;
  const kernel = atom.kernel;

  const ask = async (
    method: string,
    path: string,
    opts: { body?: unknown; session?: Session; token?: string } = {},
  ): Promise<Answer> => {
    const headers: Record<string, string> = { host: `localhost:${atom.port}` };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (opts.session) {
      headers.cookie = opts.session.cookie;
      if (method !== "GET") {
        headers.origin = base;
        headers["x-atom-guard"] = opts.session.guard;
      }
    }
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const text = await res.text();
    let body: any = null;
    try {
      body = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: res.status, body, headers: res.headers };
  };

  const mcpInit = async (token: string): Promise<string> => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        host: `localhost:${atom.port}`,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++seq,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "bonds-test", version: "1.0" },
        },
      }),
    });
    expect(res.status).toBe(200);
    const sid = res.headers.get("mcp-session-id")!;
    expect(sid).toBeTruthy();
    return sid;
  };

  const mcpCall = async (token: string, sessionId: string, name: string, args: Record<string, unknown>): Promise<any> => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        host: `localhost:${atom.port}`,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": sessionId,
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method: "tools/call", params: { name, arguments: args } }),
    });
    expect(res.status).toBe(200);
    return await res.json();
  };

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
  const rootUser = (await kernel.byUrn("user/root"))!.id;

  const createUser = async (email: string) => {
    const users = (await kernel.byUrn("users"))!.id;
    const made = await ask("POST", "/api/v1/atoms", {
      session: admin,
      body: { parent_id: users, doc: { name: email, type: "atom.user" } },
    });
    const id = made.body.id as Id;
    await ask("PUT", `/api/v1/users/${id}/password`, {
      session: admin,
      body: { password: PASSWORD, current: ADMIN_PASSWORD },
    });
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
      await kernel.create(
        { parent_id: r.id, doc: { name: (await kernel.byUrn(`permission/${p}`))!.id, type: "atom.role.permission" } },
        rootUser,
      );
    }
    return r.id;
  };
  const editorRole = await makeRole("bond-editor", ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"]);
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

  const makeToken = async (session: Session, perms: string[]) => {
    const res = await ask("POST", "/api/v1/me/tokens", {
      session,
      body: {
        name: `tok-${++seq}`,
        permissions: perms,
        days: 1,
        current: session === admin ? ADMIN_PASSWORD : PASSWORD,
      },
    });
    expect(res.status).toBe(201);
    return res.body.token as string;
  };

  const makeMd = async (
    session: Session,
    parentId: Id,
    name: string,
    body: string,
    fm?: { tags?: string[]; supersedes?: string | string[] },
  ): Promise<Atom> => {
    const lines: string[] = [];
    if (fm?.tags && fm.tags.length > 0) {
      lines.push("tags:");
      for (const t of fm.tags) lines.push(`  - ${JSON.stringify(t)}`);
    }
    if (fm?.supersedes !== undefined) {
      if (Array.isArray(fm.supersedes)) {
        lines.push("supersedes:");
        for (const s of fm.supersedes) lines.push(`  - ${JSON.stringify(s)}`);
      } else {
        lines.push(`supersedes: ${JSON.stringify(fm.supersedes)}`);
      }
    }
    const text = lines.length > 0 ? `---\n${lines.join("\n")}\n---\n\n${body}` : body;
    const res = await ask("POST", "/api/v1/atoms", {
      session,
      body: { parent_id: parentId, doc: { name, type: "atom.file.markdown", text } },
    });
    expect(res.status).toBe(201);
    return res.body as Atom;
  };

  const makeFolder = async (session: Session, parentId: Id, name: string): Promise<Atom> => {
    const res = await ask("POST", "/api/v1/atoms", {
      session,
      body: { parent_id: parentId, doc: { name, type: "atom.folder" } },
    });
    expect(res.status).toBe(201);
    return res.body as Atom;
  };

  const waitWakes = async () => {
    for (let i = 0; i < 40; i++) {
      const hasWake = await kernel.hasLinkWake();
      if (!hasWake) break;
      await Bun.sleep(25);
    }
  };

  return {
    atom,
    kernel,
    aliceId: alice.id,
    bobId: bob.id,
    aliceDir: alice.dir,
    bobDir: bob.dir,
    admin,
    alice: alice.session,
    bob: bob.session,
    editorRole,
    ask,
    mcpInit,
    mcpCall,
    makeToken,
    grantUser,
    makeMd,
    makeFolder,
    waitWakes,
    close: () => atom.stop(),
  };
}

function canonicalJson(v: unknown): string {
  return JSON.stringify(v);
}

async function runGr9QuotesSuite(storeUrl: string) {
  const rig = await openRig(storeUrl);
  try {
    const folder = await rig.makeFolder(rig.alice, rig.aliceDir, "Heating");

    // --- GR9: quoted titles bond on write/edit/sweep, never create pending rows ---
    const oldIdea = await rig.makeMd(
      rig.alice,
      folder.id,
      "First idea for heating.md",
      "Early radiator sketch about winter heating.",
      { tags: ["heating"] },
    );
    const mentions = await rig.makeMd(
      rig.alice,
      folder.id,
      "Meeting notes.md",
      'We revisited "First idea for heating" and also mentioned "Not created yet" and "Future Note".',
      { tags: ["heating"] },
    );

    const outLinks = await rig.ask("GET", `/api/v1/atoms/${mentions.id}/links`, { session: rig.alice });
    expect(outLinks.status).toBe(200);
    expect(outLinks.body.links).toEqual([
      {
        key: "first idea for heating",
        id: oldIdea.id,
        name: "First idea for heating.md",
        path: [rig.aliceDir, folder.id, oldIdea.id],
        names: [rig.aliceId, "Heating", "First idea for heating.md"],
        kind: "quote",
      },
    ]);
    // Unmatched quotes must NOT enter `atom_link_pending`.
    const pendingAfterQuote = await rig.kernel.pendingLinksFrom([mentions.id]);
    expect(pendingAfterQuote).toEqual([]);

    // Creating "Future Note" later must NOT auto-bond the existing quote (no wake for quotes).
    const futureNote = await rig.makeMd(rig.alice, folder.id, "Future Note.md", "Created after mention.");
    await rig.waitWakes();
    const linksBeforeResave = await rig.ask("GET", `/api/v1/atoms/${mentions.id}/links?kind=quote`, { session: rig.alice });
    expect(linksBeforeResave.body.links.map((l: any) => l.id)).toEqual([oldIdea.id]);

    // Backfill/sweep picks up "Future Note" cleanly.
    await runLinkSweepSlice(rig.kernel, { onlyId: mentions.id });
    const linksAfterSweep = await rig.ask("GET", `/api/v1/atoms/${mentions.id}/links?kind=quote`, { session: rig.alice });
    expect(linksAfterSweep.body.links.map((l: any) => l.id).sort()).toEqual([futureNote.id, oldIdea.id].sort());

    // Backlinks?kind=quote and related?beyond=true exclude step-1 quotes.
    const quoteBack = await rig.ask("GET", `/api/v1/atoms/${oldIdea.id}/backlinks?kind=quote`, { session: rig.alice });
    expect(quoteBack.body.backlinks.map((b: any) => b.id)).toEqual([mentions.id]);
    const relBeyond = await rig.ask("GET", `/api/v1/atoms/${oldIdea.id}/related?beyond=true`, { session: rig.alice });
    expect(relBeyond.body.related.some((r: any) => r.id === mentions.id)).toBe(false);

    // Rename keeps quote edge intact.
    const renamed = await rig.ask("PATCH", `/api/v1/atoms/${oldIdea.id}`, {
      session: rig.alice,
      body: { revision: oldIdea.revision, doc: { ...oldIdea.doc, name: "Heating v1 Renamed.md" } },
    });
    expect(renamed.status).toBe(200);
    const linksAfterRename = await rig.ask("GET", `/api/v1/atoms/${mentions.id}/links?kind=quote`, { session: rig.alice });
    expect(linksAfterRename.body.links.some((l: any) => l.id === oldIdea.id && l.name === "Heating v1 Renamed.md")).toBe(true);

    // Deleting `futureNote` removes incoming `quote` WITHOUT adding pending.
    const delQuote = await rig.ask("DELETE", `/api/v1/atoms/${futureNote.id}`, { session: rig.alice });
    expect(delQuote.status).toBe(200);
    expect((await rig.kernel.pendingLinksFrom([mentions.id])).map(p => p.key)).not.toContain("future note");

    // Non-Markdown atom ignores GR9 quoted titles.
    const plainAtom = await rig.ask("POST", "/api/v1/atoms", {
      session: rig.alice,
      body: { parent_id: folder.id, doc: { name: "Plain.txt", type: "atom.file.text", text: '"Heating v1 Renamed"' } },
    });
    expect(plainAtom.status).toBe(201);
    expect(await rig.kernel.edgesFrom([plainAtom.body.id], "quote")).toEqual([]);

    // Edit-removal removes the quote edge cleanly.
    const edited = await rig.ask("PATCH", `/api/v1/atoms/${mentions.id}`, {
      session: rig.alice,
      body: {
        revision: mentions.revision,
        doc: { name: mentions.doc.name, type: mentions.doc.type, text: "No quoted titles anymore." },
      },
    });
    expect(edited.status).toBe(200);
    expect(await rig.kernel.edgesFrom([mentions.id], "quote")).toEqual([]);

    // `/related` exposes `"mentions"` / `"mentioned by"` for quote edges.
    const freshMention = await rig.makeMd(rig.alice, folder.id, "Fresh Mention.md", 'Sees "Heating v1 Renamed".');
    const relOut = await rig.ask("GET", `/api/v1/atoms/${freshMention.id}/related`, { session: rig.alice });
    expect(relOut.body.related.some((r: any) => r.id === oldIdea.id && r.why === "mentions")).toBe(true);
    const relIn = await rig.ask("GET", `/api/v1/atoms/${oldIdea.id}/related`, { session: rig.alice });
    expect(relIn.body.related.some((r: any) => r.id === freshMention.id && r.why === "mentioned by")).toBe(true);
  } finally {
    await rig.close();
  }
}

async function runGr10Sm16Suite(storeUrl: string) {
  const rig = await openRig(storeUrl);
  try {
    const folder = await rig.makeFolder(rig.alice, rig.aliceDir, "Heating");

    // --- GR10: supersedes (plain, Obsidian [[...]], list), separate rows, wake, self, cycle, ambiguity ---
    const targetA = await rig.makeMd(
      rig.alice,
      folder.id,
      "Boiler draft.md",
      "# Draft\n\nLegacy boiler draft specifications for winter heating.",
      { tags: ["boiler"] },
    );
    const targetB = await rig.makeMd(
      rig.alice,
      folder.id,
      "Pump draft.md",
      "# Pump\n\nPump sizing calculations for winter heating.",
      { tags: ["boiler"] },
    );
    const newer = await rig.makeMd(
      rig.alice,
      folder.id,
      "Heating final.md",
      "Also links [[Boiler draft]].",
      {
        tags: ["boiler"],
        supersedes: ["[[Boiler draft|Old]]", "Pump draft", "[[Waiting Later]]"],
      },
    );

    // `/links` returns separate rows per kind (`link` + `supersedes` for Boiler draft).
    const newerLinks = await rig.ask("GET", `/api/v1/atoms/${newer.id}/links`, { session: rig.alice });
    expect(newerLinks.body.links.filter((l: any) => l.id === targetA.id).map((l: any) => l.kind).sort()).toEqual([
      "link",
      "supersedes",
    ]);
    expect(newerLinks.body.links.find((l: any) => l.id === targetB.id && l.kind === "supersedes")?.key).toBe("pump draft");

    // Unresolved `supersedes` waits in `atom_link_pending` and wakes automatically when created.
    expect((await rig.kernel.pendingLinksFrom([newer.id])).map(p => p.key)).toEqual(["waiting later"]);
    const waitingTarget = await rig.makeMd(rig.alice, folder.id, "Waiting Later.md", "Created afterwards.");
    await rig.waitWakes();
    const afterWakeLinks = await rig.ask("GET", `/api/v1/atoms/${newer.id}/links?kind=supersedes`, { session: rig.alice });
    expect(afterWakeLinks.body.links.some((l: any) => l.id === waitingTarget.id)).toBe(true);

    // Deleting a superseded target demotes incoming `supersedes` to pending (unlike `quote`).
    const delWait = await rig.ask("DELETE", `/api/v1/atoms/${waitingTarget.id}`, { session: rig.alice });
    expect(delWait.status).toBe(200);
    expect((await rig.kernel.pendingLinksFrom([newer.id])).map(p => p.key)).toContain("waiting later");

    // Self-naming is ignored.
    const selfNote = await rig.makeMd(rig.alice, folder.id, "Self Note.md", "Self body.", {
      supersedes: "[[Self Note]]",
    });
    const selfLinks = await rig.ask("GET", `/api/v1/atoms/${selfNote.id}/links?kind=supersedes`, { session: rig.alice });
    expect(selfLinks.body.links).toEqual([]);
    const selfSearch = await rig.ask("POST", "/api/v1/search", { session: rig.alice, body: { q: "Self Note" } });
    expect(selfSearch.body.atoms.find((a: any) => a.id === selfNote.id)?.superseded).toBeUndefined();

    // Mutual 2-cycle: both bonds exist, neither marked `superseded`, neither capped/reordered.
    const cycA = await rig.makeMd(rig.alice, folder.id, "Cycle Alpha.md", "Mutual cycle keyword alpha.", {
      tags: ["cyc"],
      supersedes: "Cycle Beta",
    });
    const cycB = await rig.makeMd(rig.alice, folder.id, "Cycle Beta.md", "Mutual cycle keyword beta.", {
      tags: ["cyc"],
      supersedes: "Cycle Alpha",
    });
    await rig.waitWakes();
    const cycALinks = await rig.ask("GET", `/api/v1/atoms/${cycA.id}/links?kind=supersedes`, { session: rig.alice });
    const cycBLinks = await rig.ask("GET", `/api/v1/atoms/${cycB.id}/links?kind=supersedes`, { session: rig.alice });
    expect(cycALinks.status).toBe(200);
    expect(cycBLinks.status).toBe(200);
    expect(cycALinks.body.links.map((l: any) => l.id)).toEqual([cycB.id]);
    expect(cycBLinks.body.links.map((l: any) => l.id)).toEqual([cycA.id]);
    const cycSearch = await rig.ask("POST", "/api/v1/search", { session: rig.alice, body: { q: "Mutual cycle keyword" } });
    if (cycSearch.status !== 200) {
      throw new Error(`cycSearch status=${cycSearch.status} body=${JSON.stringify(cycSearch.body)}`);
    }
    for (const row of cycSearch.body.atoms) {
      expect(row.superseded).toBeUndefined();
    }
    const cycQuery = await rig.ask("POST", "/api/v1/query", { session: rig.alice, body: { query: "Mutual cycle keyword" } });
    if (cycQuery.status !== 200) {
      throw new Error(`cycQuery status=${cycQuery.status} body=${JSON.stringify(cycQuery.body)}`);
    }
    for (const p of cycQuery.body.passages) {
      expect(p.superseded).toBeUndefined();
      expect(p.superseded_by).toBeUndefined();
    }

    // Ambiguous title produces no bond, no sign.
    const dupFolder1 = await rig.makeFolder(rig.alice, folder.id, "DupOne");
    const dupFolder2 = await rig.makeFolder(rig.alice, folder.id, "DupTwo");
    await rig.makeMd(rig.alice, dupFolder1.id, "Twin Plan.md", "First twin.");
    await rig.makeMd(rig.alice, dupFolder2.id, "Twin Plan.md", "Second twin.");
    const ambig = await rig.makeMd(rig.alice, folder.id, "Ambiguous.md", "Body.", { supersedes: "Twin Plan" });
    const ambigLinks = await rig.ask("GET", `/api/v1/atoms/${ambig.id}/links?kind=supersedes`, { session: rig.alice });
    expect(ambigLinks.body.links).toEqual([]);

    // --- SM16: query ranking, middling cap, superseded_by on MCP, sign-only on /search & /tags/notes ---
    const oldSpec = await rig.makeMd(
      rig.alice,
      folder.id,
      "Zircon Spec",
      "Details about zircon thermal valve calibration.",
      { tags: ["zircon"] },
    );
    const newSpec = await rig.makeMd(
      rig.alice,
      folder.id,
      "Modern Valve Guide.md",
      "Guidance covering zircon thermal valve calibration.",
      { tags: ["zircon"], supersedes: "[[Zircon Spec]]" },
    );
    const qBoth = await rig.ask("POST", "/api/v1/query", {
      session: rig.alice,
      body: { query: "Zircon Spec" },
    });
    const newIdx = qBoth.body.passages.findIndex((p: any) => p.id === newSpec.id);
    const oldIdx = qBoth.body.passages.findIndex((p: any) => p.id === oldSpec.id);
    expect(newIdx).toBeGreaterThanOrEqual(0);
    expect(oldIdx).toBeGreaterThan(newIdx);
    const oldPassage = qBoth.body.passages[oldIdx];
    expect(oldPassage.sure).toBe("middling");
    expect(oldPassage.superseded).toBe(true);
    expect(oldPassage.superseded_by).toEqual({ id: newSpec.id, name: "Modern Valve Guide.md" });

    // `/search` and `/tags/notes` carry `superseded: true` sign only (no reorder).
    const sRes = await rig.ask("POST", "/api/v1/search", { session: rig.alice, body: { q: "Zircon Spec" } });
    expect(sRes.body.atoms[0]?.id).toBe(oldSpec.id);
    expect(sRes.body.atoms.find((a: any) => a.id === oldSpec.id)?.superseded).toBe(true);
    const tRes = await rig.ask("GET", "/api/v1/tags/notes?tag=zircon", { session: rig.alice });
    expect(tRes.body.notes.find((n: any) => n.id === oldSpec.id)?.superseded).toBe(true);

    // `/related` exposes `"takes the place of"` / `"replaced by"` and `beyond=true` excludes step-1 supersedes.
    const relSupOut = await rig.ask("GET", `/api/v1/atoms/${newSpec.id}/related`, { session: rig.alice });
    expect(relSupOut.body.related.some((r: any) => r.id === oldSpec.id && r.why === "takes the place of")).toBe(true);
    const relSupIn = await rig.ask("GET", `/api/v1/atoms/${oldSpec.id}/related`, { session: rig.alice });
    expect(relSupIn.body.related.some((r: any) => r.id === newSpec.id && r.why === "replaced by")).toBe(true);
    const relSupBeyond = await rig.ask("GET", `/api/v1/atoms/${oldSpec.id}/related?beyond=true`, { session: rig.alice });
    expect(relSupBeyond.body.related.some((r: any) => r.id === newSpec.id)).toBe(false);

    // `GR10` target rename preserves the `supersedes` edge.
    const renamedTarget = await rig.ask("PATCH", `/api/v1/atoms/${targetB.id}`, {
      session: rig.alice,
      body: { revision: targetB.revision, doc: { ...targetB.doc, name: "Pump draft renamed.md" } },
    });
    expect(renamedTarget.status).toBe(200);
    expect((await rig.kernel.edgesFrom([newer.id], "supersedes")).some(e => e.to_id === targetB.id)).toBe(true);

    // Leading `/` stays unresolved (`GR2`).
    const absNote = await rig.makeMd(rig.alice, folder.id, "AbsRef.md", "Body.", { supersedes: "/Heating/Pump draft renamed.md" });
    expect(await rig.kernel.edgesFrom([absNote.id], "supersedes")).toEqual([]);

    // Copy carries over readable `supersedes` and `quote`, and drops unreadable external `quote` without pending.
    const quoteTarget = await rig.makeMd(rig.alice, folder.id, "Copy Target.md", "Copy target.");
    const extSecret = await rig.makeMd(rig.alice, folder.id, "ExtSecretNote.md", "Alice-only target.");
    const sharedCopyFolder = await rig.makeFolder(rig.alice, rig.aliceDir, "SharedCopy");
    await rig.grantUser(sharedCopyFolder.id, rig.aliceId, rig.editorRole);
    await rig.grantUser(sharedCopyFolder.id, rig.bobId, rig.editorRole);
    const copySrc = await rig.makeMd(
      rig.alice,
      sharedCopyFolder.id,
      "Copy Src.md",
      'Mentions "Copy Target" and "ExtSecretNote".',
      { supersedes: "[[Copy Target]]" },
    );
    const copiedRes = await rig.ask("POST", `/api/v1/atoms/${copySrc.id}/copy`, {
      session: rig.alice,
      body: { parent_id: folder.id, name: "Copy Dst.md" },
    });
    expect(copiedRes.status).toBe(201);
    const copiedEdges = await rig.kernel.edgesFrom([copiedRes.body.id]);
    expect(copiedEdges.some(e => e.kind === "supersedes" && e.to_id === quoteTarget.id)).toBe(true);
    expect(copiedEdges.some(e => e.kind === "quote" && e.to_id === quoteTarget.id)).toBe(true);
    expect(copiedEdges.some(e => e.kind === "quote" && e.to_id === extSecret.id)).toBe(true);

    // Bob can read `copySrc` but cannot read `extSecret` or `quoteTarget`: Bob's copy omits the unreadable
    // `quote` edge without writing a pending row for `"extsecretnote"`.
    const bobCopyRes = await rig.ask("POST", `/api/v1/atoms/${copySrc.id}/copy`, {
      session: rig.bob,
      body: { parent_id: rig.bobDir, name: "Bob Copy.md" },
    });
    expect(bobCopyRes.status).toBe(201);
    const bobCopiedEdges = await rig.kernel.edgesFrom([bobCopyRes.body.id]);
    expect(bobCopiedEdges.some(e => e.kind === "quote" && e.to_id === extSecret.id)).toBe(false);
    expect((await rig.kernel.pendingLinksFrom([bobCopyRes.body.id])).map(p => p.key)).not.toContain("extsecretnote");

    // Non-Markdown atoms ignore `doc.fields.supersedes` (both folder and text file with non-null `text`).
    const nonMd = await rig.ask("POST", "/api/v1/atoms", {
      session: rig.alice,
      body: {
        parent_id: folder.id,
        doc: { name: "NotMarkdown", type: "atom.folder", fields: { supersedes: "[[Copy Target]]" } },
      },
    });
    expect(nonMd.status).toBe(201);
    expect(await rig.kernel.edgesFrom([nonMd.body.id], "supersedes")).toEqual([]);
    expect(await rig.kernel.pendingLinksFrom([nonMd.body.id])).toEqual([]);

    const rootId = (await rig.kernel.byUrn("user/root"))!.id;
    const textNonMd = await rig.kernel.create(
      {
        parent_id: folder.id,
        doc: {
          name: "PlainWithField.txt",
          type: "atom.file.text",
          text: "Plain body with stored supersedes field.",
          fields: { supersedes: "[[Copy Target]]" },
        },
      },
      rootId,
    );
    await rig.ask("PATCH", `/api/v1/atoms/${textNonMd.id}`, {
      session: rig.alice,
      body: {
        revision: textNonMd.revision,
        doc: { ...textNonMd.doc, text: "Updated plain body." },
      },
    });
    expect(await rig.kernel.edgesFrom([textNonMd.id], "supersedes")).toEqual([]);
    expect(await rig.kernel.pendingLinksFrom([textNonMd.id])).toEqual([]);

    // Daily round resolves a pending path `supersedes` target under live author rights (not woken by `wake.ts`).
    const dailySub = await rig.makeFolder(rig.alice, folder.id, "DailySub");
    const dailyPend = await rig.makeMd(rig.alice, folder.id, "Daily Pend.md", "Body.", {
      supersedes: "DailySub/Daily Target",
    });
    expect((await rig.kernel.pendingLinksFrom([dailyPend.id])).map(p => p.key)).toContain("dailysub/daily target");
    const dailyTarget = await rig.makeMd(rig.alice, dailySub.id, "Daily Target.md", "Now exists.");
    expect((await rig.kernel.pendingLinksFrom([dailyPend.id])).map(p => p.key)).toContain("dailysub/daily target");
    const dailyRes = await runLinkDailySlice(
      rig.kernel,
      { clearFailedKeys() {}, kick() {} },
      { now: () => Date.now() + 86_400_000, intervalMs: 0 },
    );
    expect(dailyRes.resolved).toBeGreaterThan(0);
    expect((await rig.kernel.edgesFrom([dailyPend.id], "supersedes")).some(e => e.to_id === dailyTarget.id)).toBe(true);

    // Bin delete keeps `bin_link` strictly `'link'`-only; restoring source Markdown note re-enqueues `supersedes` wake.
    const delSrc = await rig.ask("DELETE", `/api/v1/atoms/${copySrc.id}?bin=required`, { session: rig.alice });
    expect(delSrc.status).toBe(200);
    const binRows = await rig.kernel.binLinks(delSrc.body.bin);
    expect(binRows.every(r => r.to_id !== quoteTarget.id)).toBe(true);
    const restoredSrc = await rig.ask("POST", `/api/v1/me/bin/${delSrc.body.bin}/restore`, { session: rig.alice });
    expect(restoredSrc.status).toBe(200);
    await rig.waitWakes();
    expect((await rig.kernel.edgesFrom([copySrc.id], "supersedes")).some(e => e.to_id === quoteTarget.id)).toBe(true);

    // MCP `query` carries `mcpShown`-framed `superseded` + `superseded_by` and `atom_backlinks` accepts `kind=supersedes`.
    const bidiOld = await rig.makeMd(rig.alice, folder.id, "BidiOldNote", "Unique bidioldtok content.");
    const bidiNew = await rig.makeMd(
      rig.alice,
      folder.id,
      "New\u202EGuide.md",
      "Unique bidioldtok replacement.",
      { supersedes: "BidiOldNote" },
    );
    const aliceTok = await rig.makeToken(rig.alice, ["atom.get", "atom.list"]);
    const sid = await rig.mcpInit(aliceTok);
    const mcpQ = await rig.mcpCall(aliceTok, sid, "query", { query: "Zircon Spec" });
    const mcpPayload = JSON.parse(mcpQ.result.content[0].text.replace(/^Nothing sure was found\.\n/, "")).untrusted_data;
    const mcpOld = mcpPayload.passages.find((p: any) => p.id === oldSpec.id);
    expect(mcpOld.superseded).toBe(true);
    expect(mcpOld.superseded_by).toEqual({ id: newSpec.id, name: "Modern Valve Guide.md" });

    const mcpBidiQ = await rig.mcpCall(aliceTok, sid, "query", { query: "bidioldtok" });
    const mcpBidiPayload = JSON.parse(mcpBidiQ.result.content[0].text.replace(/^Nothing sure was found\.\n/, "")).untrusted_data;
    const mcpBidiOld = mcpBidiPayload.passages.find((p: any) => p.id === bidiOld.id);
    expect(mcpBidiOld.superseded_by.id).toBe(bidiNew.id);
    expect(mcpBidiOld.superseded_by.name).not.toContain("\u202E");

    // Wait past the 10/s `LinksRate` window after earlier link reads so `atom_backlinks` is asserted unconditionally.
    await new Promise(resolve => setTimeout(resolve, 1100));
    const mcpBack = await rig.mcpCall(aliceTok, sid, "atom_backlinks", { id: oldSpec.id, kind: "supersedes" });
    expect(mcpBack.result.isError).not.toBe(true);
    const mcpBackPayload = JSON.parse(mcpBack.result.content[0].text).untrusted_data;
    expect(mcpBackPayload.backlinks.map((b: any) => b.id)).toEqual([newSpec.id]);

    // Pure `applySupersedesRanking` check: `[Old, Unrelated, New]` -> `[New, Old, Unrelated]`, chain `v3 -> v2 -> v1`.
    const reordered = applySupersedesRanking(
      [
        { id: "old", sure: "high" as const },
        { id: "unrelated", sure: "middling" as const },
        { id: "new", sure: "low" as const },
      ],
      new Map([["old", new Set(["new"])]]),
    );
    expect(reordered).toEqual([
      { id: "new", sure: "low" },
      { id: "old", sure: "middling" },
      { id: "unrelated", sure: "middling" },
    ]);
    const chain = applySupersedesRanking(
      [
        { id: "v1", sure: "high" as const },
        { id: "v2", sure: "high" as const },
        { id: "v3", sure: "low" as const },
      ],
      new Map([
        ["v1", new Set(["v2"])],
        ["v2", new Set(["v3"])],
      ]),
    );
    expect(chain.map(x => `${x.id}:${x.sure}`)).toEqual(["v3:low", "v2:middling", "v1:middling"]);
  } finally {
    await rig.close();
  }
}

async function runContinuation70Suite(store: string): Promise<void> {
  const rig = await openRig(store);
  try {
    const shared = await rig.makeFolder(rig.admin, rig.bobDir, "Shared70");
    const secret = await rig.makeFolder(rig.admin, rig.aliceDir, "Secret70");
    const target = await rig.makeMd(rig.bob, shared.id, "Popular Old.md", "Unique populartok body.", {
      tags: ["pop70"],
    });
    const rootUser = (await rig.kernel.byUrn("user/root"))!.id;
    // Create 71 notes in `secret`, sort by ID, then move the lexicographically LAST one to `shared`
    // so all 70 hidden IDs sort strictly before `visNew.id` (deterministic overflow past FAST_PER_TARGET=64).
    const pool: Atom[] = [];
    for (let i = 0; i < 71; i++) {
      pool.push(
        await rig.kernel.create(
          {
            parent_id: secret.id,
            doc: { name: `Pop${i}.md`, type: "atom.file.markdown", text: `Unique populartok note ${i}.` },
          },
          rootUser,
        ),
      );
    }
    pool.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const visNew = pool.pop()!;
    const moved = await rig.ask("POST", `/api/v1/atoms/${visNew.id}/move`, {
      session: rig.admin,
      body: { parent_id: shared.id },
    });
    expect(moved.status).toBe(200);
    await rig.kernel.applyBulkEdgeOps({
      insertEdges: [
        ...pool.map((h, i) => ({
          from_id: h.id,
          kind: "supersedes" as const,
          anchor_key: `h${i}`,
          to_id: target.id,
        })),
        { from_id: visNew.id, kind: "supersedes" as const, anchor_key: "popular old", to_id: target.id },
      ],
    });

    const sRes = await rig.ask("POST", "/api/v1/search", { session: rig.bob, body: { q: "populartok" } });
    expect(sRes.status).toBe(200);
    expect(sRes.body.atoms.find((a: any) => a.id === target.id)?.superseded).toBe(true);
    const qRes = await rig.ask("POST", "/api/v1/query", { session: rig.bob, body: { query: "populartok" } });
    const oldP = qRes.body.passages.find((p: any) => p.id === target.id);
    expect(oldP.superseded).toBe(true);
    expect(oldP.superseded_by.id).toBe(visNew.id);
  } finally {
    await rig.close();
  }
}

async function runZeroOracleSuite(store: string): Promise<void> {
  const rig = await openRig(store);
  try {
    const shared = await rig.makeFolder(rig.admin, rig.aliceDir, "Shared");
    await rig.grantUser(shared.id, rig.bobId, rig.editorRole);
    const secret = await rig.makeFolder(rig.admin, rig.aliceDir, "SecretOnly");

    const oldNote = await rig.makeMd(
      rig.bob,
      shared.id,
      "Oracle Target.md",
      "Unique phrase quxoracle for baseline equality.",
      { tags: ["oracletag"] },
    );
    const bobTok = await rig.makeToken(rig.bob, ["atom.get", "atom.list"]);
    const bobSid = await rig.mcpInit(bobTok);

    const snapshotAll = async () => {
      const s = await rig.ask("POST", "/api/v1/search", { session: rig.bob, body: { q: "quxoracle" } });
      const q = await rig.ask("POST", "/api/v1/query", { session: rig.bob, body: { query: "quxoracle" } });
      const t = await rig.ask("GET", "/api/v1/tags/notes?tag=oracletag", { session: rig.bob });
      const mq = await rig.mcpCall(bobTok, bobSid, "query", { query: "quxoracle" });
      const ms = await rig.mcpCall(bobTok, bobSid, "atom_search", { q: "quxoracle" });
      const bl = await rig.ask("GET", `/api/v1/atoms/${oldNote.id}/backlinks?kind=supersedes`, { session: rig.bob });
      expect(s.status).toBe(200);
      expect(q.status).toBe(200);
      expect(t.status).toBe(200);
      expect(bl.status).toBe(200);
      return {
        search: canonicalJson(s.body),
        query: canonicalJson(q.body),
        tags: canonicalJson(t.body),
        mcpQuery: canonicalJson(mq.result),
        mcpSearch: canonicalJson(ms.result),
        backlinks: canonicalJson(bl.body),
      };
    };

    const before = await snapshotAll();

    // Admin adds a hidden newer note inside `secret` (unreadable to bob) superseding `oldNote`.
    const hiddenNew = await rig.makeMd(
      rig.admin,
      secret.id,
      "Hidden Replacement.md",
      "Unique phrase quxoracle hidden replacement.",
      { tags: ["oracletag"], supersedes: "[[Oracle Target]]" },
    );
    // Confirm admin DOES see the bond so the test is not vacuous.
    const adminBack = await rig.ask("GET", `/api/v1/atoms/${oldNote.id}/backlinks?kind=supersedes`, {
      session: rig.admin,
    });
    expect(adminBack.body.backlinks.map((b: any) => b.id)).toEqual([hiddenNew.id]);

    const after = await snapshotAll();
    expect(after.search).toBe(before.search);
    expect(after.query).toBe(before.query);
    expect(after.tags).toBe(before.tags);
    expect(after.mcpQuery).toBe(before.mcpQuery);
    expect(after.mcpSearch).toBe(before.mcpSearch);
    expect(after.backlinks).toBe(before.backlinks);
  } finally {
    await rig.close();
  }
}

describe("GR9, GR10, SM16: quoted titles, supersedes, zero-oracle, and PG parity", () => {
  test("SQLite GR9 quoted titles (write, no pending, sweep, rename, delete, backlinks, beyond)", async () => {
    await runGr9QuotesSuite(newSqlite());
  }, 30_000);

  test("SQLite GR10 + SM16 (supersedes, wake, self/cycle/ambiguity, ranking, MCP)", async () => {
    await runGr10Sm16Suite(newSqlite());
  }, 30_000);

  test("continuation paging: 70 hidden incoming supersedes edges do not starve 1 visible superseder", async () => {
    await runContinuation70Suite(newSqlite());
  }, 30_000);

  test("zero-oracle: hidden newer note produces byte-for-byte identical JSON on /search, /query, /tags/notes, and MCP", async () => {
    await runZeroOracleSuite(newSqlite());
  }, 30_000);

  pgTest("PostgreSQL parity: GR9 quotes, GR10 supersedes, wake, edges-pg.ts, continuation, zero-oracle, and SM16", async () => {
    await withFreshPg(url => runGr9QuotesSuite(url));
    await withFreshPg(url => runGr10Sm16Suite(url));
    await withFreshPg(url => runContinuation70Suite(url));
    await withFreshPg(url => runZeroOracleSuite(url));
  }, 120_000);
});
