// GR8 (Format 20): HTTP, MCP, zero-oracle, Related rarest-shared-tag, neutrality, and folder_tags tests
// across SQLite and PostgreSQL.

import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Atom, Id } from "../../contract/model";
import { parsePostgresUrl } from "../kernel/pg-url";
import { readTagNotes, readTags, withLinkBounds } from "./links/read";
import { start, type Started } from "./start";
import { testSettings } from "./testing/settings";
import type { Log } from "./serve";

const PASSWORD = "a long enough password";
const ADMIN_PASSWORD = "the administrator's own password";
const TEST_KEY = "66".repeat(32);
const log: Log = { info: () => {}, error: () => {} };
const PG_URL = process.env.AVIOOS_TEST_POSTGRES?.trim() ?? "";
const pgTest = PG_URL ? test : test.skip;

const tempRoot = mkdtempSync(join(tmpdir(), "atom-tags-test-"));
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
  adminId: Id;
  aliceId: Id;
  bobId: Id;
  aliceDir: Id;
  admin: Session;
  alice: Session;
  bob: Session;
  editorRole: Id;
  viewerRole: Id;
  ask: (method: string, path: string, opts?: { body?: unknown; session?: Session; token?: string }) => Promise<Answer>;
  mcpInit: (token: string) => Promise<string>;
  mcpCall: (token: string, sessionId: string, name: string, args: Record<string, unknown>) => Promise<any>;
  makeToken: (session: Session, perms: string[], atoms?: Id[] | null, opts?: { exact?: boolean }) => Promise<string>;
  grantUser: (atomId: Id, userId: Id, roleId: Id) => Promise<void>;
  makeNote: (session: Session, parentId: Id, name: string, tags: string[], body?: string) => Promise<Atom>;
  close: () => Promise<void>;
}

let seq = 0;
const newSqlite = () => join(tempRoot, `tags-${++seq}.sqlite`);

async function withFreshPg<T>(work: (url: string) => Promise<T>): Promise<T> {
  const base = parsePostgresUrl(PG_URL);
  const dbName = `atom_tags_${process.pid}_${++seq}_${randomBytes(3).toString("hex")}`;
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

async function openRig(storeUrl: string): Promise<Rig> {
  const atom = await start(
    testSettings({ AVIOOS_STORE: storeUrl, AVIOOS_KEY: TEST_KEY, AVIOOS_PORT: "0" }),
    log,
    { flows: { lookMs: 60_000 }, fires: { readMs: 60_000, lookMs: 60_000 } },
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

  const mcpInit = async (token: string): Promise<string> => {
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
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "tags-test", version: "1.0.0" },
        },
      }),
    });
    expect(res.status).toBe(200);
    return res.headers.get("mcp-session-id")!;
  };

  const mcpCall = async (token: string, sessionId: string, name: string, args: Record<string, unknown>) => {
    const res = await fetch(`http://127.0.0.1:${atom.port}/mcp`, {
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
  const adminId = setupRes.body.user.id as Id;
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
  const editorRole = await makeRole("tag-editor", ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"]);
  const viewerRole = await makeRole("tag-viewer", ["atom.get", "atom.list"]);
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

  const makeNote = async (session: Session, parentId: Id, name: string, tags: string[], body = "body") => {
    const fm = tags.length > 0 ? `---\ntags:\n${tags.map(t => `  - ${JSON.stringify(t)}`).join("\n")}\n---\n` : "";
    const res = await ask("POST", "/api/v1/atoms", {
      session,
      body: { parent_id: parentId, doc: { name, type: "atom.file.markdown", text: `${fm}${body}` } },
    });
    expect(res.status).toBe(201);
    return res.body as Atom;
  };

  return {
    atom,
    adminId,
    aliceId: alice.id,
    bobId: bob.id,
    aliceDir: alice.dir,
    admin,
    alice: alice.session,
    bob: bob.session,
    editorRole,
    viewerRole,
    ask,
    mcpInit,
    mcpCall,
    makeToken,
    grantUser,
    makeNote,
    close: () => atom.stop(),
  };
}

async function runZeroOracleAndRelatedScenario(rig: Rig) {
  const shared = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "Shared", type: "atom.folder" } } })).body as Atom;
  const hidden = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "Hidden", type: "atom.folder" } } })).body as Atom;
  await rig.grantUser(shared.id, rig.aliceId, rig.editorRole);
  await rig.grantUser(hidden.id, rig.bobId, rig.editorRole);

  // Alice sees 4 notes in Shared:
  // - a1: Heating, home/boiler, common, İstanbul
  // - a2: #heating, common, rare-pair
  // - a3: common, rare-pair
  // - a4: plain-visible (untagged)
  const a1 = await rig.makeNote(rig.alice, shared.id, "a1.md", ["Heating", "home/boiler", "common", "İstanbul"]);
  const a2 = await rig.makeNote(rig.alice, shared.id, "a2.md", ["#heating", "common", "rare-pair"]);
  const a3 = await rig.makeNote(rig.alice, shared.id, "a3.md", ["common", "rare-pair"]);
  await rig.makeNote(rig.alice, shared.id, "a4.md", []);

  // Hidden notes Alice CANNOT read — try to poison counts, spellings, sort order, and tag discovery!
  for (let i = 0; i < 6; i++) {
    await rig.makeNote(rig.admin, hidden.id, `h${i}.md`, ["HEATING", "secret-only", "SecretCase"]);
  }

  // 1. GET /api/v1/tags: zero-oracle check for Alice.
  const aliceTags = await rig.ask("GET", "/api/v1/tags", { session: rig.alice });
  expect(aliceTags.status).toBe(200);
  expect(aliceTags.body.tags).toEqual([
    { tag: "common", tag_key: "common", count: 3 },
    { tag: "Heating", tag_key: "heating", count: 2 }, // tie 'H' < 'h' among visible; 6 hidden "HEATING" ignored!
    { tag: "rare-pair", tag_key: "rare-pair", count: 2 },
    { tag: "home/boiler", tag_key: "home/boiler", count: 1 },
    { tag: "İstanbul", tag_key: "istanbul", count: 1 },
  ]);

  // 2. Prefix + Turkish folding + leading `#` + slash tag lookup.
  const pref = await rig.ask("GET", "/api/v1/tags?prefix=ist", { session: rig.alice });
  expect(pref.status).toBe(200);
  expect(pref.body.tags).toEqual([{ tag: "İstanbul", tag_key: "istanbul", count: 1 }]);

  const slashNotes = await rig.ask("GET", `/api/v1/tags/notes?tag=${encodeURIComponent("home/boiler")}`, { session: rig.alice });
  expect(slashNotes.status).toBe(200);
  expect(slashNotes.body.tag).toBe("home/boiler");
  expect(slashNotes.body.common).toBe(false);
  expect(slashNotes.body.notes.map((n: any) => n.id)).toEqual([a1.id]);

  // Hidden-only tag returns empty list and caller's own spelling (never "SecretCase").
  const secretNotes = await rig.ask("GET", "/api/v1/tags/notes?tag=secretcase", { session: rig.alice });
  expect(secretNotes.status).toBe(200);
  expect(secretNotes.body.tag).toBe("secretcase");
  expect(secretNotes.body.common).toBe(false);
  expect(secretNotes.body.notes).toEqual([]);

  // Closed `under` folder returns non-oracle 404.
  const closedUnder = await rig.ask("GET", `/api/v1/tags?under=${hidden.id}`, { session: rig.alice });
  expect(closedUnder.status).toBe(404);
  expect(closedUnder.body.error).toBe("atom.not_found");

  // Guest refused with 403.
  const guestRes = await rig.ask("GET", "/api/v1/tags");
  expect(guestRes.status).toBe(403);

  // Place-scoped token (`exact: true`) sees strictly its granted note.
  const exactTok = await rig.makeToken(rig.alice, ["atom.get", "atom.list"], [a1.id], { exact: true });
  const exactTags = await rig.ask("GET", "/api/v1/tags", { token: exactTok });
  expect(exactTags.status).toBe(200);
  expect(exactTags.body.tags.map((t: any) => t.tag_key)).toEqual(["common", "heating", "home/boiler", "istanbul"]);

  // 3. Related rarest shared tag + >50% neutrality strictly over visible notes.
  // For a2: tags are heating (2/4 = 50%, NOT neutral), common (3/4 = 75%, NEUTRAL!), rare-pair (2/4 = 50%, NOT neutral).
  // So a2 relates to a1 via "Heating" (not "common"!), and to a3 via "rare-pair" (not "common"!).
  // Notice hidden's 6 "HEATING" notes must NOT turn heating neutral or change its spelling to "HEATING"!
  const relA2 = await rig.ask("GET", `/api/v1/atoms/${a2.id}/related?beyond=true`, { session: rig.alice });
  expect(relA2.status).toBe(200);
  const byId = new Map<string, any>(relA2.body.related.map((r: any) => [r.id, r]));
  expect(byId.get(a1.id)).toMatchObject({ why: "shares tag", tag: "Heating" });
  expect(byId.get(a3.id)).toMatchObject({ why: "shares tag", tag: "rare-pair" });
  expect(byId.size).toBe(2);

  // Admin sees all 10 notes (4 + 6 hidden): for Admin, "heating" is on 8/10 = 80% -> NEUTRAL, while "common" is 3/10 = 30%!
  const relA2Admin = await rig.ask("GET", `/api/v1/atoms/${a2.id}/related?beyond=true`, { session: rig.admin });
  expect(relA2Admin.status).toBe(200);
  const adminById = new Map<string, any>(relA2Admin.body.related.map((r: any) => [r.id, r]));
  expect(adminById.get(a1.id)).toMatchObject({ why: "shares tag", tag: "common" });
  expect(adminById.get(a3.id)).toMatchObject({ why: "shares tag", tag: "rare-pair" });
  expect(adminById.size).toBe(2);

  // `common` strictly reflects visible markdown notes (matches Related >50% neutrality rule, checked
  // right here while Alice has 4 visible notes and Admin has 10; stays false when budget ends).
  const aliceCommon = await rig.atom.kernel.reading(tx =>
    readTagNotes(tx, { user: rig.aliceId, how: "session" }, "common", { excludeSignIn: false }),
  );
  expect(aliceCommon.common).toBe(true); // 3 of 4 visible notes
  const aliceHeating = await rig.atom.kernel.reading(tx =>
    readTagNotes(tx, { user: rig.aliceId, how: "session" }, "heating", { excludeSignIn: false }),
  );
  expect(aliceHeating.common).toBe(false); // 2 of 4 visible notes (hidden 6 ignored!)
  const adminHeating = await rig.atom.kernel.reading(tx =>
    readTagNotes(tx, { user: rig.adminId, how: "session" }, "heating", { excludeSignIn: false }),
  );
  expect(adminHeating.common).toBe(true); // 8 of 10 visible notes for admin
  const adminCommon = await rig.atom.kernel.reading(tx =>
    readTagNotes(tx, { user: rig.adminId, how: "session" }, "common", { excludeSignIn: false }),
  );
  expect(adminCommon.common).toBe(false); // 3 of 10 visible notes for admin
  const underCommon = await rig.atom.kernel.reading(tx =>
    readTagNotes(tx, { user: rig.aliceId, how: "session" }, "common", { excludeSignIn: false, under: shared.id }),
  );
  expect(underCommon.common).toBe(true); // 3 of 4 visible notes under shared
  const underHeating = await rig.atom.kernel.reading(tx =>
    readTagNotes(tx, { user: rig.aliceId, how: "session" }, "heating", { excludeSignIn: false, under: shared.id }),
  );
  expect(underHeating.common).toBe(false); // 2 of 4 visible notes under shared
  const httpCommon = await rig.ask("GET", "/api/v1/tags/notes?tag=heating", { session: rig.admin });
  expect(httpCommon.status).toBe(200);
  expect(httpCommon.body.common).toBe(true); // 8 of 10 visible notes for admin
  const httpNotCommon = await rig.ask("GET", "/api/v1/tags/notes?tag=common", { session: rig.admin });
  expect(httpNotCommon.status).toBe(200);
  expect(httpNotCommon.body.common).toBe(false); // 3 of 10 visible notes for admin
  await withLinkBounds({ visibleMax: 2 }, async () => {
    const bounded = await rig.atom.kernel.reading(tx =>
      readTagNotes(tx, { user: rig.aliceId, how: "session" }, "common", { excludeSignIn: false }),
    );
    expect(bounded.common).toBe(false);
  });

  // 4. Rarest-tag tie-break: create note sharing both rare-pair (2) and common-ish? Use a new pair.
  await rig.makeNote(rig.alice, shared.id, "extra1.md", ["mid"]);
  await rig.makeNote(rig.alice, shared.id, "extra2.md", ["mid"]);
  const r1 = await rig.makeNote(rig.alice, shared.id, "r1.md", ["mid", "super-rare"]);
  const r2 = await rig.makeNote(rig.alice, shared.id, "r2.md", ["mid", "super-rare"]);
  const relR1 = await rig.ask("GET", `/api/v1/atoms/${r1.id}/related?beyond=true`, { session: rig.alice });
  expect(relR1.status).toBe(200);
  const r2Hit = relR1.body.related.find((r: any) => r.id === r2.id);
  expect(r2Hit).toMatchObject({ why: "shares tag", tag: "super-rare" });

  // 5. MCP `tree` returns visible-only `folder_tags` inside `untrusted_data` (capped at 25), and `atom_related` includes `tag`.
  const tok = await rig.makeToken(rig.alice, ["atom.get", "atom.list"], [shared.id]);
  const sid = await rig.mcpInit(tok);
  const treeRes = await rig.mcpCall(tok, sid, "tree", { id: shared.id, depth: 2 });
  const treeData = treeRes.result.structuredContent;
  expect(treeData.untrusted_data.folder_tags).toBeDefined();
  expect(treeData.untrusted_data.folder_tags.length).toBeLessThanOrEqual(25);
  expect(treeData.untrusted_data.folder_tags.find((t: any) => t.tag === "secret-only")).toBeUndefined();
  expect(treeData.untrusted_data.folder_tags.find((t: any) => t.tag === "Heating")).toEqual({ tag: "Heating", count: 2 });

  const mcpRel = await rig.mcpCall(tok, sid, "atom_related", { id: a2.id, beyond: true });
  expect(mcpRel.result.structuredContent.untrusted_data.related.find((r: any) => r.id === a1.id)).toMatchObject({
    why: "shares tag",
    tag: "Heating",
  });

  // 6. Boundary test: withLinkBounds ensures `more: true` when tag scan cap is hit.
  await withLinkBounds({ tagScanRowsMax: 2 }, async () => {
    const bounded = await rig.atom.kernel.reading(tx =>
      readTags(tx, { user: rig.aliceId, how: "session" }, { excludeSignIn: false }),
    );
    expect(bounded.more).toBe(true);
  });
  await withLinkBounds({ closedFixed: 1 }, async () => {
    const bounded = await rig.atom.kernel.reading(tx =>
      readTagNotes(tx, { user: rig.aliceId, how: "session" }, "heating", { excludeSignIn: false }),
    );
    expect(bounded.notes.every(n => n.id !== hidden.id)).toBe(true);
  });

  // 7. MCP `tree` omits `folder_tags` when folder has no tags.
  const emptyFolder = (await rig.ask("POST", "/api/v1/atoms", { session: rig.alice, body: { parent_id: shared.id, doc: { name: "NoTags", type: "atom.folder" } } })).body as Atom;
  await rig.makeNote(rig.alice, emptyFolder.id, "plain.md", []);
  const emptyTree = await rig.mcpCall(tok, sid, "tree", { id: emptyFolder.id, depth: 2 });
  expect(emptyTree.result.structuredContent.untrusted_data.folder_tags).toBeUndefined();

  // 8. Astral-plane tag (emoji > U+FFFF) must be included in prefix range scans (`\u{10FFFF}`).
  await rig.makeNote(rig.alice, emptyFolder.id, "astral.md", ["x😀"]);
  const astralPref = await rig.ask("GET", "/api/v1/tags?prefix=x", { session: rig.alice });
  expect(astralPref.status).toBe(200);
  expect(astralPref.body.tags).toEqual([{ tag: "x😀", tag_key: "x😀", count: 1 }]);
  // Also exercise wide-road prefix scan (`under` absent, unbound caller forced via `readTags` with `prefix: "x"`).
  const wideAstral = await rig.atom.kernel.reading(tx =>
    readTags(tx, { user: rig.aliceId, how: "session" }, { excludeSignIn: false, prefix: "x" }),
  );
  expect(wideAstral.tags).toEqual([{ tag: "x😀", tag_key: "x😀", count: 1 }]);
}

describe("GR8 (Format 20): visible-only tags, Related rarest shared tag, and MCP tree folder_tags", () => {
  test("SQLite: zero-oracle counts/spellings, neutrality, rarest tag, and folder_tags", async () => {
    const rig = await openRig(newSqlite());
    try {
      await runZeroOracleAndRelatedScenario(rig);
    } finally {
      await rig.close();
    }
  }, 30_000);

  test("MCP tree caps folder_tags at 25 and omits when untrusted_data is near 64 KiB", async () => {
    const rig = await openRig(newSqlite());
    try {
      const folder = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "BigTags", type: "atom.folder" } } })).body as Atom;
      await rig.grantUser(folder.id, rig.aliceId, rig.editorRole);
      const tags = Array.from({ length: 30 }, (_, i) => `k${String(i).padStart(2, "0")}`);
      await rig.makeNote(rig.alice, folder.id, "many.md", tags);
      const tok = await rig.makeToken(rig.alice, ["atom.get", "atom.list"], [folder.id]);
      const sid = await rig.mcpInit(tok);
      const res = await rig.mcpCall(tok, sid, "tree", { id: folder.id, depth: 2 });
      const ft = res.result.structuredContent.untrusted_data.folder_tags;
      expect(ft).toHaveLength(25);
      expect(ft[0]).toEqual({ tag: "k00", count: 1 });

      // Near 64 KiB nodes payload (~61 KiB): folder_tags must be omitted WITHOUT truncating nodes.
      const wide = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "Near64K", type: "atom.folder" } } })).body as Atom;
      await rig.grantUser(wide.id, rig.aliceId, rig.editorRole);
      const longBase = "n".repeat(235);
      const madeCount = 108;
      for (let i = 0; i < madeCount; i++) {
        const name = `${longBase}${String(i).padStart(4, "0")}.md`;
        await rig.makeNote(rig.alice, wide.id, name, i === 0 ? ["near-limit"] : []);
      }
      const wTok = await rig.makeToken(rig.alice, ["atom.get", "atom.list"], [wide.id]);
      const wSid = await rig.mcpInit(wTok);
      const wRes = await rig.mcpCall(wTok, wSid, "tree", { id: wide.id, depth: 2, limit: 200 });
      const wData = wRes.result.structuredContent;
      expect(wData.trusted.truncated).toBe(false);
      expect(wData.untrusted_data.nodes).toHaveLength(madeCount);
      expect(wData.untrusted_data.folder_tags).toBeUndefined();
    } finally {
      await rig.close();
    }
  }, 60_000);

  test("tag hitting tagRelatedPerTagMax (100) visible notes is common and makes no Related bond", async () => {
    const rig = await openRig(newSqlite());
    try {
      const folder = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "CommonCap", type: "atom.folder" } } })).body as Atom;
      await rig.grantUser(folder.id, rig.aliceId, rig.editorRole);
      const ids: Id[] = [];
      for (let i = 0; i < 150; i++) {
        const note = await rig.makeNote(rig.alice, folder.id, `n${String(i).padStart(3, "0")}.md`, i < 120 ? ["common-cap"] : []);
        ids.push(note.id);
      }
      const tagRes = await rig.ask("GET", "/api/v1/tags/notes?tag=common-cap&limit=5", { session: rig.alice });
      expect(tagRes.status).toBe(200);
      expect(tagRes.body.common).toBe(true);

      const relRes = await rig.ask("GET", `/api/v1/atoms/${ids[0]!}/related?beyond=true`, { session: rig.alice });
      expect(relRes.status).toBe(200);
      const shareTagHits = (relRes.body.related as Array<{ why: string }>).filter(r => r.why === "shares tag");
      expect(shareTagHits).toEqual([]);

      // Raw-scan truncation below tagRelatedPerTagMax (100) keeps its existing behaviour (still makes bonds).
      await withLinkBounds({ tagRelatedRawMax: 5 }, async () => {
        const rawTruncRel = await rig.ask("GET", `/api/v1/atoms/${ids[0]!}/related?beyond=true`, { session: rig.alice });
        expect(rawTruncRel.status).toBe(200);
        const rawHits = (rawTruncRel.body.related as Array<{ why: string }>).filter(r => r.why === "shares tag");
        expect(rawHits.length).toBeGreaterThan(0);
      });
    } finally {
      await rig.close();
    }
  }, 60_000);

  test("zero-oracle: exact 100 visible notes on a tag match with and without a closed note", async () => {
    const rig = await openRig(newSqlite());
    try {
      const folder = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "CapOracle100", type: "atom.folder" } } })).body as Atom;
      await rig.grantUser(folder.id, rig.aliceId, rig.editorRole);
      const privateRes = await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "CapSecret100", type: "atom.folder" } } });
      expect(privateRes.status).toBe(201);
      const privateFolder = privateRes.body as Atom;
      await rig.grantUser(privateFolder.id, rig.bobId, rig.editorRole);

      const makeClosedBefore = async (name: string, tags: string[], maxVisibleId: string): Promise<void> => {
        for (let attempt = 0; attempt < 40; attempt++) {
          const note = await rig.makeNote(rig.admin, privateFolder.id, `${name}-${attempt}.md`, tags);
          if (note.id < maxVisibleId) return;
          const del = await rig.ask("DELETE", `/api/v1/atoms/${note.id}`, { session: rig.admin });
          expect(del.status).toBe(204);
        }
        throw new Error(`could not generate a closed note id sorting before ${maxVisibleId}`);
      };

      const vis100: Id[] = [];
      for (let i = 0; i < 100; i++) {
        const note = await rig.makeNote(rig.alice, folder.id, `e100-${String(i).padStart(3, "0")}.md`, ["exact100"]);
        vis100.push(note.id);
      }
      const max100 = [...vis100].sort().at(-1)!;
      const before100 = await rig.ask("GET", `/api/v1/atoms/${vis100[0]!}/related?beyond=true&limit=50`, { session: rig.alice });
      expect(before100.status).toBe(200);
      expect(before100.body.more).toBe(true);
      await makeClosedBefore("closed100", ["exact100"], max100);
      const after100 = await rig.ask("GET", `/api/v1/atoms/${vis100[0]!}/related?beyond=true&limit=50`, { session: rig.alice });
      expect(after100.status).toBe(200);
      expect(after100.body).toEqual(before100.body);
    } finally {
      await rig.close();
    }
  }, 60_000);

  test("zero-oracle: exact 99 visible notes on a tag match with and without a closed note", async () => {
    const rig = await openRig(newSqlite());
    try {
      const folder = (await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "CapOracle99", type: "atom.folder" } } })).body as Atom;
      await rig.grantUser(folder.id, rig.aliceId, rig.editorRole);
      const privateRes = await rig.ask("POST", "/api/v1/atoms", { session: rig.admin, body: { parent_id: null, doc: { name: "CapSecret99", type: "atom.folder" } } });
      expect(privateRes.status).toBe(201);
      const privateFolder = privateRes.body as Atom;
      await rig.grantUser(privateFolder.id, rig.bobId, rig.editorRole);

      const makeClosedBefore = async (name: string, tags: string[], maxVisibleId: string): Promise<void> => {
        for (let attempt = 0; attempt < 40; attempt++) {
          const note = await rig.makeNote(rig.admin, privateFolder.id, `${name}-${attempt}.md`, tags);
          if (note.id < maxVisibleId) return;
          const del = await rig.ask("DELETE", `/api/v1/atoms/${note.id}`, { session: rig.admin });
          expect(del.status).toBe(204);
        }
        throw new Error(`could not generate a closed note id sorting before ${maxVisibleId}`);
      };

      const vis99: Id[] = [];
      for (let i = 0; i < 99; i++) {
        const note = await rig.makeNote(rig.alice, folder.id, `e99-${String(i).padStart(3, "0")}.md`, ["exact99"]);
        vis99.push(note.id);
      }
      const max99 = [...vis99].sort().at(-1)!;
      const before99 = await rig.ask("GET", `/api/v1/atoms/${vis99[0]!}/related?beyond=true&limit=50`, { session: rig.alice });
      expect(before99.status).toBe(200);
      expect(before99.body.more).toBe(false);
      await makeClosedBefore("closed99", ["exact99"], max99);
      const after99 = await rig.ask("GET", `/api/v1/atoms/${vis99[0]!}/related?beyond=true&limit=50`, { session: rig.alice });
      expect(after99.status).toBe(200);
      expect(after99.body).toEqual(before99.body);
    } finally {
      await rig.close();
    }
  }, 60_000);

  pgTest("PostgreSQL parity: zero-oracle counts/spellings, neutrality, rarest tag, and folder_tags", async () => {
    await withFreshPg(async url => {
      const rig = await openRig(url);
      try {
        await runZeroOracleAndRelatedScenario(rig);
      } finally {
        await rig.close();
      }
    });
  }, 60_000);
});
