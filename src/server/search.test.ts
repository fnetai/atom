// SC8 to SC11 (the-shell-screens.md): `POST /api/v1/search`, a person's search by name, over
// what they may see as Files shows it; refused to the guest and to a token that names atoms.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import type { Asker, Scope } from "./asker";
import { guardOf } from "./secrets";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";

const log: Log = { info: () => {}, error: () => {} };
const S = "/api/v1/search";

type Answer = { status: number; headers: Headers; body: any };

let atom: Started;
let kernel: Kernel;
let guest: Id;
let root: Id;
let alice: Id;
let work: Id;
let clockMs = 1_700_000_000_000;

const tested = (req: Request): Asker => {
  const as = req.headers.get("x-test-as");
  if (as === null) return { user: guest, how: "guest" };
  const session = req.headers.get("x-test-session");
  if (session !== null) return { user: as, how: "session", session };
  const said = JSON.parse(req.headers.get("x-test-token") ?? "{}") as Partial<Scope>;
  return { user: as, how: "token", scope: { token: "a-token", permissions: said.permissions ?? [], atoms: said.atoms ?? null } };
};

async function ask(body: unknown, more: { as?: Id; token?: Partial<Scope>; session?: string; guard?: boolean; method?: string; raw?: string } = {}): Promise<Answer> {
  const headers: Record<string, string> = { host: `localhost:${atom.port}`, "content-type": "application/json" };
  if (more.as !== undefined) headers["x-test-as"] = more.as;
  if (more.session !== undefined) {
    headers["x-test-session"] = more.session;
    if (more.guard !== false) headers["x-atom-guard"] = guardOf(atom.gate.key, more.session);
  }
  if (more.token !== undefined) headers["x-test-token"] = JSON.stringify(more.token);
  const answer = await fetch(`http://127.0.0.1:${atom.port}${S}`, { method: more.method ?? "POST", headers, body: more.method === "GET" ? undefined : (more.raw ?? JSON.stringify(body)) });
  const text = await answer.text();
  let parsed: unknown = text;
  try {
    parsed = text === "" ? null : JSON.parse(text);
  } catch {}
  return { status: answer.status, headers: answer.headers, body: parsed };
}

const as = (user: Id) => ({ as: user, session: `session-of-${user}` });
const names = async (q: string, who: Id = alice) => (await ask({ q }, as(who))).body.atoms.map((found: { name: string }) => found.name);

beforeAll(async () => {
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, { askedBy: tested, flows: { now: () => clockMs } });
  kernel = atom.kernel;
  guest = (await kernel.byUrn("user/guest"))!.id;
  root = (await kernel.byUrn("user/root"))!.id;
  alice = (await kernel.create({ parent_id: (await kernel.byUrn("users"))!.id, doc: { name: "alice@atom.test", type: "atom.user" } })).id;
  // alice may get what is in `work`; `private` is no one's she may see. Root, an administrator, sees both.
  const role = await kernel.create({ parent_id: (await kernel.byUrn("roles"))!.id, doc: { name: "finder", type: "atom.role" } });
  await kernel.create({ parent_id: role.id, doc: { name: (await kernel.byUrn("permission/atom.get"))!.id, type: "atom.role.permission" } });
  work = (await kernel.create({ parent_id: null, doc: { name: "work", type: "atom.folder" } })).id;
  const hidden = (await kernel.create({ parent_id: null, doc: { name: "private", type: "atom.folder" } })).id;
  for (const [place, users] of [
    [work, [alice, root]],
    [hidden, [root]],
  ] as const) {
    const list = await kernel.create({ parent_id: (await kernel.byUrn("rbac"))!.id, doc: { name: place, type: "atom.rbac" } });
    for (const user of users) await kernel.create({ parent_id: list.id, doc: { name: user, type: "atom.rbac.user", role_id: role.id } });
  }
  const year = (await kernel.create({ parent_id: work, doc: { name: "2026", type: "atom.folder" } })).id;
  for (const name of ["Quarterly Report", "Işık Ölçümleri"]) await kernel.create({ parent_id: year, doc: { name, type: "atom" } });
  await kernel.create({ parent_id: hidden, doc: { name: "Quarterly Secrets", type: "atom" } });
  // A plain atom below a system folder: a token that does not name system.get may not get its way.
  await kernel.create({ parent_id: (await kernel.byUrn("system"))!.id, doc: { name: "Nested Report", type: "atom" } });
});

afterAll(async () => {
  await atom.stop();
});

describe("POST /api/v1/search (SC8 to SC11)", () => {
  test("SC8 a person's search: the atoms best first, each with its way from its root by ids and by names", async () => {
    const found = await ask({ q: "quart" }, as(alice));
    expect(found.status).toBe(200);
    expect([found.headers.get("cache-control"), found.headers.get("x-content-type-options")]).toEqual(["no-store", "nosniff"]);
    expect(found.body.more).toBe(false);
    expect(found.body.atoms).toHaveLength(1);
    const [report] = found.body.atoms;
    expect(report).toMatchObject({ name: "Quarterly Report", type: "atom", names: ["work", "2026", "Quarterly Report"], found: "name", matched: [[0, 5]] });
    expect(report.path).toHaveLength(3);
    expect(report.path[0]).toBe(work);
    expect(Object.keys(report).sort()).toEqual(["found", "id", "matched", "name", "names", "path", "type"]);
  });

  test("SC10 only what the one who asks may see; the root sees more", async () => {
    expect(await names("quarterly")).toEqual(["Quarterly Report"]);
    expect(await names("quarterly", root)).toEqual(["Quarterly Report", "Quarterly Secrets"]);
  });

  test("SC10 UX9 (#261) admin search never returns ID-named internal atoms (grants, role permissions, group members, user directories)", async () => {
    clockMs += 5000;
    const forbiddenTypes = new Set([
      "atom.rbac",
      "atom.rbac.user",
      "atom.rbac.group",
      "atom.role.permission",
      "atom.group.member",
      "atom.user.directory",
    ]);
    const permId = (await kernel.byUrn("permission/atom.get"))!.id;
    const adminGroupId = (await kernel.byUrn("group/administrators"))!.id;
    const role = await kernel.create({ parent_id: (await kernel.byUrn("roles"))!.id, doc: { name: "search-id-role", type: "atom.role" } });
    await kernel.create({ parent_id: role.id, doc: { name: "OMbjBvXRRtys", type: "atom.role.permission" } });
    try {
      for (const q of ["o", "OMbjBvXRRtys", "OMbjBvXRRtyz", work, alice, root, permId, adminGroupId, "52"]) {
        clockMs += 200;
        const res = await ask({ q, limit: 50 }, as(root));
        expect(res.status).toBe(200);
        const leaked = res.body.atoms.filter((a: { type: string }) => forbiddenTypes.has(a.type));
        expect([q, leaked]).toEqual([q, []]);
      }
      clockMs += 2000;
    } finally {
      await kernel.remove(role.id);
    }
  });

  test("SC8 SC10 UX9 in one's own directory: found though user.directories may not be got, its way from the directory, by a session and by a token of one's own; root's directory, a system atom, still asks system.get of a token", async () => {
    // alice's directory, made with alice as a request makes one (A48): an atom.user.directory under user.directories.
    const directories = (await kernel.byUrn("userdirs"))!.id;
    const mine = (await kernel.create({ parent_id: directories, doc: { name: alice, type: "atom.user.directory" } })).id;
    const list = await kernel.create({ parent_id: (await kernel.byUrn("rbac"))!.id, doc: { name: mine, type: "atom.rbac" } });
    await kernel.create({ parent_id: list.id, doc: { name: alice, type: "atom.rbac.user", role_id: (await kernel.child((await kernel.byUrn("roles"))!.id, "finder"))!.id } });
    const notes = (await kernel.create({ parent_id: mine, doc: { name: "zebra notes", type: "atom.folder" } })).id;
    const plan = (await kernel.create({ parent_id: notes, doc: { name: "zebra plan", type: "atom" } })).id;
    const found = (await ask({ q: "zebra plan" }, as(alice))).body.atoms;
    expect(found).toEqual([{ id: plan, name: "zebra plan", type: "atom", path: [mine, notes, plan], names: [alice, "zebra notes", "zebra plan"], found: "name", matched: [[0, 10]] }]);
    // A token of hers that names atom.get and no atoms finds it too, without system.get.
    expect((await ask({ q: "zebra plan" }, { as: alice, token: { permissions: ["atom.get"] } })).body.atoms.map((atom: { id: Id }) => atom.id)).toEqual([plan]);
    // A request cannot name where to start: anything else in the body is refused.
    expect((await ask({ q: "zebra plan", from: (await kernel.byUrn("system"))!.id }, as(alice))).status).toBe(400);
    // Root's directory is marked system in the seed: it is itself asked, so a token without system.get finds nothing in it.
    const rootsOwn = (await kernel.byUrn("userdir/root"))!.id;
    await kernel.create({ parent_id: rootsOwn, doc: { name: "zebra of root", type: "atom" } });
    expect((await ask({ q: "zebra of root" }, { as: root, token: { permissions: ["atom.get"] } })).body.atoms).toEqual([]);
    // W15: root's /me names its directory, marked system as it is.
    const me = await fetch(`http://127.0.0.1:${atom.port}/api/v1/me`, { headers: { host: `localhost:${atom.port}`, "x-test-as": root, "x-test-session": `session-of-${root}` } });
    expect(((await me.json()) as { directory: Id }).directory).toBe(rootsOwn);
    const byRoot = (await ask({ q: "zebra of root" }, as(root))).body.atoms;
    expect(byRoot.map((atom: { names: string[] }) => atom.names)).toEqual([[root, "zebra of root"]]);
  });

  test("SC9 Turkish's I, ı, İ and i are one letter, as a person types them", async () => {
    for (const q of ["ışık", "IŞIK", "işık", "ölçüm"]) expect([q, await names(q)]).toEqual([q, ["Işık Ölçümleri"]]);
  });

  test("SC8 the guest and a token that names atoms are refused; a token without atom.get too; one of the user's own answers as the user, with less", async () => {
    expect((await ask({ q: "quart" })).body).toEqual({ error: "permission.denied", permission: "atom.get" });
    expect((await ask({ q: "quart" }, { as: alice, token: { permissions: ["atom.get"], atoms: [work] } })).body).toEqual({ error: "permission.denied", permission: "atom.get" });
    expect((await ask({ q: "quart" }, { as: alice, token: { permissions: ["atom.list"] } })).status).toBe(403);
    const byToken = await ask({ q: "quart" }, { as: alice, token: { permissions: ["atom.get"] } });
    expect([byToken.status, byToken.body.atoms.map((found: { name: string }) => found.name)]).toEqual([200, ["Quarterly Report"]]);
    // A33: a token that does not name system.get finds no system atom, as it could get none; the session does.
    expect(await names("types", root)).toContain("types");
    const tokenOfRoot = await ask({ q: "types" }, { as: root, token: { permissions: ["atom.get"] } });
    expect(tokenOfRoot.body.atoms.map((found: { name: string }) => found.name)).not.toContain("types");
    // Nor a plain atom whose way goes through a system atom; and what it may not get is not counted either.
    expect(await names("nested report", root)).toEqual(["Nested Report"]);
    expect((await ask({ q: "nested report" }, { as: root, token: { permissions: ["atom.get"] } })).body).toEqual({ atoms: [], more: false });
    const both = await ask({ q: "nested report" }, { as: root, token: { permissions: ["atom.get", "system.get"] } });
    expect(both.body.atoms.map((found: { names: string[] }) => found.names)).toEqual([["system", "Nested Report"]]);
  });

  test("W11 a session's search carries the guard", async () => {
    expect((await ask({ q: "quart" }, { ...as(alice), guard: false })).body).toEqual({ error: "request.forged" });
  });

  test("SC8 what is looked for is 1 to 100 characters with no control character, and limit 1 to 50; nothing else is said", async () => {
    clockMs += 2000;
    for (const body of [{}, { q: "" }, { q: "   " }, { q: "x".repeat(101) }, { q: "a\u0000b" }, { q: "ab", limit: 0 }, { q: "ab", limit: 51 }, { q: "ab", limit: 1.5 }, { q: "ab", in: "both" }, { q: "ab", more: 1 }, { q: 5 }, [], "q"]) {
      clockMs += 200;
      expect([body, (await ask(body, as(alice))).body]).toEqual([body, { error: "input.invalid" }]);
    }
    clockMs += 2000;
    expect((await ask(null, { ...as(alice), raw: "{" })).body).toEqual({ error: "input.invalid" });
    expect((await ask({ q: "a".repeat(70 * 1024) }, as(alice))).status).toBe(413);
    expect((await ask({ q: "r", limit: 1 }, as(root))).body.atoms).toHaveLength(1);
    // Asked another way than POST: the request is not there that way.
    expect((await ask(undefined, { ...as(alice), method: "GET" })).status).toBe(405);
  });

  test("SR6 SR8 SR11 SR12 in parameter, UTF-16 matched over decomposed accents & emoji, bounded/cut/stale passages, hidden text excluded, and 429 search.too_many on 11th search/s", async () => {
    clockMs += 5000;
    // Create a searchable type via HTTP API (verifying SR4 T10 validation too)
    const typesId = (await kernel.byUrn("types"))!.id;
    const postAtom = async (body: unknown): Promise<{ status: number; body: any }> => {
      const headers = { host: `localhost:${atom.port}`, "content-type": "application/json", "x-test-as": root, "x-test-session": "s-root", "x-atom-guard": guardOf(atom.gate.key, "s-root") };
      const r = await fetch(`http://127.0.0.1:${atom.port}/api/v1/atoms`, { method: "POST", headers, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() };
    };
    // SR4: invalid search flags refused (`400 type.refused`) — including `search: false` on number/ref and Atom's own `type/` types
    for (const badPaths of [
      [{ name: "n", type: "number", search: true }],
      [{ name: "n", type: "number", search: false }],
      [{ name: "r", type: "atom", ref: true, search: true }],
      [{ name: "r", type: "atom", ref: true, search: false }],
      [{ name: "s", type: "string", search: "yes" }],
    ]) {
      const bad = await postAtom({ parent_id: typesId, doc: { name: "bad.search", type: "atom.type", paths: badPaths } });
      expect([bad.status, bad.body.error]).toEqual([400, "type.refused"]);
    }
    // SR4: atom's own config.paths may not say search (true or false)
    const rootsOwnDir = (await kernel.byUrn("userdir/root"))!.id;
    for (const val of [true, false]) {
      const badOwn = await postAtom({ parent_id: rootsOwnDir, doc: { name: "bad-own", type: "atom" }, config: { paths: [{ name: "x", type: "string", optional: true, search: val }] } });
      expect([badOwn.status, badOwn.body.error]).toEqual([400, "type.refused"]);
    }
    // SR4, T11: Atom's own `type/` types cannot mark `search: true` via PATCH
    const folderType = (await kernel.byUrn("type/atom.folder"))!;
    const patchHeaders = { host: `localhost:${atom.port}`, "content-type": "application/json", "x-test-as": root, "x-test-session": "s-root", "x-atom-guard": guardOf(atom.gate.key, "s-root") };
    const patchBuiltIn = await fetch(`http://127.0.0.1:${atom.port}/api/v1/atoms/${folderType.id}`, {
      method: "PATCH",
      headers: patchHeaders,
      body: JSON.stringify({ doc: { ...folderType.doc, paths: [{ name: "note", type: "string", optional: true, search: true }] } }),
    });
    expect(patchBuiltIn.status).toBe(400);
    expect((await patchBuiltIn.json() as any).error).toBe("type.refused");

    // Valid searchable type
    const createdType = await postAtom({
      parent_id: typesId,
      doc: { name: "sr6.note", type: "atom.type", paths: [{ name: "body", type: "string", optional: true, search: true }] },
    });
    expect(createdType.status).toBe(201);

    // Decomposed accent + emoji in name (UTF-16 offsets)
    const decompName = "🎉 cafe\u0301 plan";
    const decomp = await kernel.create({ parent_id: work, doc: { name: decompName, type: "atom" } });
    const decompHit = (await ask({ q: "cafe", in: "names" }, as(alice))).body.atoms.find((a: any) => a.id === decomp.id);
    expect(decompHit.found).toBe("name");
    expect(decompHit.matched).toEqual([[3, 8]]);
    expect(decompName.slice(decompHit.matched[0][0], decompHit.matched[0][1])).toBe("cafe\u0301");

    // Long text for passage bounds (<= 160 code points, `…` counted, cut at words) + UTF-16 emoji & accent in passage
    const longLead = "introductory word ".repeat(14);
    const longTail = " trailing context".repeat(14);
    const bodyText = `${longLead}🎉 cafe\u0301 lantern beacon${longTail}`;
    const note = await kernel.create({ parent_id: work, doc: { name: "field-log", type: "sr6.note", body: bodyText } });
    // Hidden text atom containing same words must never be answered
    const hiddenFolder = (await kernel.child(null, "private"))!.id;
    const secretNote = await kernel.create({ parent_id: hiddenFolder, doc: { name: "hidden-log", type: "sr6.note", body: "cafe lantern beacon secret" } });

    const textRes = await ask({ q: "cafe beacon", in: "text", limit: 1 }, as(alice));
    expect(textRes.status).toBe(200);
    // SR12: hidden `secretNote` is neither answered nor counted (so with limit: 1 and 1 visible match, more is false!)
    expect(textRes.body.more).toBe(false);
    expect(textRes.body.atoms.map((a: any) => a.id)).toEqual([note.id]);
    const hit = textRes.body.atoms[0];
    expect(hit.found).toBe("text");
    expect(typeof hit.passage).toBe("string");
    expect([...hit.passage].length).toBeLessThanOrEqual(160);
    expect(hit.passage.startsWith("…")).toBe(true);
    expect(hit.passage.endsWith("…")).toBe(true);
    expect(hit.matched.length).toBe(2);
    expect(hit.passage.slice(hit.matched[0][0], hit.matched[0][1])).toBe("cafe\u0301");
    expect(hit.passage.slice(hit.matched[1][0], hit.matched[1][1])).toBe("beacon");

    // `in: "names"` excludes text-only match; `in: "text"` excludes name-only match
    expect((await ask({ q: "lantern", in: "names" }, as(alice))).body.atoms).toEqual([]);
    expect((await ask({ q: "Quarterly", in: "text" }, as(alice))).body.atoms).toEqual([]);

    // SR8 stale passage: the sweep is held until the search has answered, so that this does not depend on which of the two is first.
    await atom.sweeper.drain();
    const sweepBatch = kernel.sweepBatch;
    let letSweep = () => {};
    const maySweep = new Promise<void>(resolve => (letSweep = resolve));
    kernel.sweepBatch = async options => {
      await maySweep;
      return sweepBatch.call(kernel, options);
    };
    const staleType = await kernel.create({ parent_id: typesId, doc: { name: "sr6.stale", type: "atom.type", paths: [{ name: "a", type: "string", optional: true, search: true }] } });
    const staleAtom = await kernel.create({ parent_id: work, doc: { name: "stale-atom", type: "sr6.stale", a: "oldtoken", b: "newfield ".repeat(30) } });
    // Change type paths to `b`: staleAtom is still in `atom_text` under "oldtoken", while today's text is `b` ("newfield ...")!
    await kernel.update(staleType.id, { doc: { name: "sr6.stale", type: "atom.type", paths: [{ name: "b", type: "string", optional: true, search: true }] } });
    const staleRes = await ask({ q: "oldtoken", in: "text" }, as(alice));
    kernel.sweepBatch = sweepBatch;
    letSweep();
    const sh = staleRes.body.atoms.find((a: any) => a.id === staleAtom.id);
    expect(sh).toBeDefined();
    expect(sh.matched).toEqual([]);
    expect([...sh.passage].length).toBeLessThanOrEqual(160);
    expect(sh.passage.startsWith("newfield")).toBe(true);
    expect(sh.passage.endsWith("…")).toBe(true);
    await atom.sweeper.drain();

    // SR11: the 1,000-row index bound is shared across names and text together (998 hidden names + 5 hidden text rows exhaust the budget before the visible text atom)
    clockMs += 5000;
    const boundIds: string[] = [];
    await kernel.transaction(async tx => {
      for (let i = 0; i < 998; i++) {
        boundIds.push((await tx.create({ parent_id: hiddenFolder, doc: { name: `sharedcap ${String(i).padStart(4, "0")}`, type: "atom" } })).id);
      }
      // Visible text atom written earlier (older rowid in atom_text), followed by 5 newer hidden text atoms
      boundIds.push((await tx.create({ parent_id: work, doc: { name: "visible-text-last", type: "sr6.note", body: "sharedcap" } })).id);
      for (let i = 0; i < 5; i++) {
        boundIds.push((await tx.create({ parent_id: hiddenFolder, doc: { name: `hid-text-${i}`, type: "sr6.note", body: "sharedcap" } })).id);
      }
    });
    const sharedBoundRes = await ask({ q: "sharedcap", in: "all" }, as(alice));
    expect(sharedBoundRes.status).toBe(200);
    // 998 rows spent on name begins tier leaves only 2 rows for text tier -> hits 2 newer hidden text rows -> stops before visible text atom with more: true!
    expect(sharedBoundRes.body).toEqual({ atoms: [], more: true });
    // With `in: "text"`, the 998 name rows are not read, so the visible text atom IS found!
    const textOnlyBoundRes = await ask({ q: "sharedcap", in: "text" }, as(alice));
    expect(textOnlyBoundRes.body.atoms.map((a: any) => a.name)).toEqual(["visible-text-last"]);
    await kernel.transaction(async tx => {
      for (const id of boundIds) await tx.remove(id);
    });

    // SR11: 11th search in one second by one user across two sessions and a token -> 429 search.too_many with Retry-After and wait
    clockMs += 5000;
    for (let i = 0; i < 4; i++) expect((await ask({ q: "quart" }, { as: alice, session: "sess-a" })).status).toBe(200);
    for (let i = 0; i < 4; i++) expect((await ask({ q: "quart" }, { as: alice, session: "sess-b" })).status).toBe(200);
    for (let i = 0; i < 2; i++) expect((await ask({ q: "quart" }, { as: alice, token: { permissions: ["atom.get"] } })).status).toBe(200);
    const eleventh = await ask({ q: "quart" }, { as: alice, session: "sess-a" });
    expect(eleventh.status).toBe(429);
    expect(eleventh.body).toEqual({ error: "search.too_many", wait: 1 });
    expect(eleventh.headers.get("retry-after")).toBe("1");
    // Another user is unaffected
    expect((await ask({ q: "quart" }, as(root))).status).toBe(200);
    // After 1 second, alice can search again
    clockMs += 1001;
    expect((await ask({ q: "quart" }, { as: alice, session: "sess-a" })).status).toBe(200);

    await kernel.remove(decomp.id);
    await kernel.remove(note.id);
    await kernel.remove(secretNote.id);
    await kernel.remove(staleAtom.id);
    await kernel.remove(staleType.id);
    await kernel.remove(createdType.body.id);
  });
});

describe("an index made wrong answers no secret (SC10)", () => {
  test("SC10 a name of a secret folder's atom that got into the index is not answered, to an administrator either", async () => {
    const folder = mkdtempSync(join(tmpdir(), "atom-search-"));
    try {
      const file = join(folder, "atom.db");
      const other = await start(testSettings({ AVIOOS_STORE: file, AVIOOS_PORT: "0", AVIOOS_KEY_FILE: join(folder, "atom.key") }), log, { askedBy: tested });
      try {
        const k = other.kernel;
        const session = await k.create({ parent_id: (await k.byUrn("sessions"))!.id, doc: { name: "a1b2c3d4e5f60718", type: "atom" } });
        // As a wrong index would hold it: keys of its name, deletion keys, trigrams, and body text.
        const db = new Database(file);
        db.run("insert into name_key (word, key, id) values (0, 'a1b2c3d4e5f60718', ?)", [session.id]);
        db.run("insert into name_key (word, key, id) values (2, 'a1b2c3d4e5f60718', ?)", [session.id]);
        db.run("insert into name_del (del, id) values ('a1b2c3d4e5f60718', ?)", [session.id]);
        const putName = db.query("insert into name_text (name, plain) values ('a1b2c3d4e5f60718', 'a1b2c3d4e5f60718')").run();
        db.run("insert into name_row (id, row) values (?, ?)", [session.id, Number(putName.lastInsertRowid)]);
        const put = db.query("insert into atom_text (body) values ('leakedsecrettext')").run();
        db.run("insert into atom_text_row (id, row) values (?, ?)", [session.id, Number(put.lastInsertRowid)]);
        db.close();
        const rootOf = (await k.byUrn("user/root"))!.id;
        expect((await k.findAs(rootOf, "atom.get", "a1b2c3d4")).atoms.map(found => found.id)).toContain(session.id);
        expect((await k.findAs(rootOf, "atom.get", "leakedsecrettext")).atoms.map(found => found.id)).toContain(session.id);
        const headers = { host: `localhost:${other.port}`, "content-type": "application/json", "x-test-as": rootOf, "x-test-session": "s", "x-atom-guard": guardOf(other.gate.key, "s") };
        const answered = await (await fetch(`http://127.0.0.1:${other.port}${S}`, { method: "POST", headers, body: JSON.stringify({ q: "a1b2c3d4" }) })).json();
        expect(answered).toEqual({ atoms: [], more: false });
        const answeredNear = await (await fetch(`http://127.0.0.1:${other.port}${S}`, { method: "POST", headers, body: JSON.stringify({ q: "a1b2c3d4e5f60719" }) })).json();
        expect(answeredNear).toEqual({ atoms: [], more: false });
        const answeredText = await (await fetch(`http://127.0.0.1:${other.port}${S}`, { method: "POST", headers, body: JSON.stringify({ q: "leakedsecrettext" }) })).json();
        expect(answeredText).toEqual({ atoms: [], more: false });
      } finally {
        await other.stop();
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
