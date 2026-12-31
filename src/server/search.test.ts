// SC8 to SC11, SR14 (the-shell-screens.md, the-search.md): `POST /api/v1/search`, search by name and
// text over what the caller may see; refused to the guest and to an app frame token (SH10, SH18);
// place-scoped personal tokens and agents search within their live places (SR14).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import { withSearchBounds } from "../kernel/search-rank";
import type { Asker, Scope } from "./asker";
import { guardOf } from "./secrets";
import type { Log } from "./serve";
import { standingAskers } from "./testing/askers";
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
  return {
    user: as,
    how: "token",
    scope: {
      token: "a-token",
      permissions: said.permissions ?? [],
      atoms: said.atoms ?? null,
      ...(said.exact !== undefined ? { exact: said.exact } : {}),
      ...(said.app !== undefined ? { app: said.app } : {}),
    },
  };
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
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, { askedBy: standingAskers(() => atom.kernel, tested), flows: { now: () => clockMs } });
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
    // SR13: `first_in` inside one's own directory resolves ancestors from `mine` down.
    const inNotes = await ask({ q: "zebra", first_in: notes }, as(alice));
    expect(inNotes.status).toBe(200);
    expect(inNotes.body.inside).toBe(1);
    expect(inNotes.body.atoms[0].path).toEqual([mine, notes, plan]);
    const inMine = await ask({ q: "zebra", first_in: mine }, as(alice));
    expect(inMine.status).toBe(200);
    expect(inMine.body.inside).toBe(2);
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

  test("SC8, SR14 the guest and an app frame token are refused; a token without atom.get too; place-scoped tokens and unbound tokens answer within scope", async () => {
    expect((await ask({ q: "quart" })).body).toEqual({ error: "permission.denied", permission: "atom.get" });
    // SH10, SH18: app frame token stays refused even when naming atom.get.
    expect((await ask({ q: "quart" }, { as: alice, token: { permissions: ["atom.get"], atoms: [work], app: { id: "app-1", place: work, mode: "read" } } })).body).toEqual({ error: "permission.denied", permission: "atom.get" });
    // SR14: personal token bound to `work` succeeds and clips path/names to `work`.
    const boundRes = await ask({ q: "quart" }, { as: alice, token: { permissions: ["atom.get"], atoms: [work] } });
    expect(boundRes.status).toBe(200);
    expect(boundRes.body.atoms).toHaveLength(1);
    expect(boundRes.body.atoms[0].path[0]).toBe(work);
    expect(boundRes.body.atoms[0].names).toEqual(["work", "2026", "Quarterly Report"]);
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

    // SC10, SC11, SR11: non-visible rows do not consume the 1,000-row visible budget.
    // visible rows DO share the 1,000-row budget across names and text together.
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
    // Rows alice may not see do not count against her 1,000.
    expect(sharedBoundRes.body.atoms.map((a: any) => a.name)).toEqual(["visible-text-last"]);
    expect(sharedBoundRes.body.more).toBe(false);
    // For root (who CAN see all 998 names + 5 newer text rows), the shared 1,000-row visible bound stops before visible-text-last with more: true!
    const rootBoundRes = await ask({ q: "sharedcap", in: "all" }, as(root));
    expect(rootBoundRes.status).toBe(200);
    expect(rootBoundRes.body.atoms.length).toBe(20);
    expect(rootBoundRes.body.more).toBe(true);
    // With `in: "text"`, the 998 name rows are not read, so the visible text atom IS found for alice!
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
      const other = await start(testSettings({ AVIOOS_STORE: file, AVIOOS_PORT: "0", AVIOOS_KEY_FILE: join(folder, "atom.key") }), log, { askedBy: standingAskers(() => other.kernel, tested) });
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
        const poisonedName = (db.query("select count(*) as n from name_row where id = ?").get(session.id) as { n: number }).n;
        const poisonedText = (db.query("select count(*) as n from atom_text_row where id = ?").get(session.id) as { n: number }).n;
        db.close();
        expect([poisonedName, poisonedText]).toEqual([1, 1]);
        const rootOf = (await k.byUrn("user/root"))!.id;
        // Both kernel findAs and HTTP /api/v1/search exclude secret folders even when poisoned into the index.
        expect((await k.findAs(rootOf, "atom.get", "a1b2c3d4")).atoms.map(found => found.id)).toEqual([]);
        expect((await k.findAs(rootOf, "atom.get", "leakedsecrettext")).atoms.map(found => found.id)).toEqual([]);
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

describe("POST /api/v1/search with first_in (SR13, SR11, SR12, W3, W14)", () => {
  test("SR13: inside first, second part equals unscoped minus subtree, folder itself in second part, non-folder valid, malformed refused", async () => {
    clockMs += 5000;
    const focusFolder = (await kernel.create({ parent_id: work, doc: { name: "Focus5aReport", type: "atom.folder" } })).id;
    const focusChild = (await kernel.create({ parent_id: focusFolder, doc: { name: "Focus5aReport Inside", type: "atom" } })).id;
    const focusDoc = (await kernel.create({ parent_id: focusFolder, doc: { name: "Inside Only Item", type: "atom" } })).id;
    const outsideDoc = (await kernel.create({ parent_id: work, doc: { name: "Focus5aReport Outside", type: "atom" } })).id;
    try {
      // Unscoped search unchanged (no `inside` / `inside_more`).
      const plain = await ask({ q: "Focus5aReport" }, as(alice));
      expect(plain.status).toBe(200);
      expect(Object.keys(plain.body).sort()).toEqual(["atoms", "more"]);

      // Scoped search: inside first, then outside (including `focusFolder` itself).
      const scoped = await ask({ q: "Focus5aReport", first_in: focusFolder }, as(alice));
      expect(scoped.status).toBe(200);
      expect(Object.keys(scoped.body).sort()).toEqual(["atoms", "inside", "inside_more", "more"]);
      expect(scoped.body.inside).toBe(1);
      expect(scoped.body.inside_more).toBe(false);
      expect(scoped.body.atoms[0].id).toBe(focusChild);
      const restIds = scoped.body.atoms.slice(scoped.body.inside).map((a: { id: Id }) => a.id);
      const expectedRest = plain.body.atoms.map((a: { id: Id }) => a.id).filter((id: Id) => id !== focusChild);
      expect(restIds).toEqual(expectedRest);
      expect(restIds).toContain(focusFolder);
      expect(restIds).toContain(outsideDoc);

      // Independent `limit` applies to each part separately.
      const limited = await ask({ q: "Focus5aReport", first_in: focusFolder, limit: 1 }, as(alice));
      expect(limited.status).toBe(200);
      expect(limited.body.inside).toBe(1);
      expect(limited.body.atoms).toHaveLength(2);
      expect(limited.body.more).toBe(true);

      // Readable non-folder atom is valid -> inside: 0, inside_more: false.
      const leaf = await ask({ q: "Focus5aReport", first_in: focusDoc }, as(alice));
      expect(leaf.status).toBe(200);
      expect(leaf.body.inside).toBe(0);
      expect(leaf.body.inside_more).toBe(false);

      // Malformed `first_in` -> 400 input.invalid.
      for (const bad of ["", 123, null, ["x"], "bad\u0000id"]) {
        const res = await ask({ q: "quart", first_in: bad }, as(alice));
        expect([bad, res.status, res.body.error]).toEqual([bad, 400, "input.invalid"]);
      }
    } finally {
      await kernel.remove(focusFolder);
      await kernel.remove(outsideDoc);
    }
  });

  test("SR13, W3, W14, A33, AG3: refusals are one 404 before any search runs; tokens and agents enforced; 11th request is 429", async () => {
    clockMs += 5000;
    const privFolder = (await kernel.create({ parent_id: null, doc: { name: "Priv5a", type: "atom.folder" } })).id;
    const rbac = (await kernel.byUrn("rbac"))!.id;
    const privList = (await kernel.create({ parent_id: rbac, doc: { name: privFolder, type: "atom.rbac" } })).id;
    const sysFolder = (await kernel.byUrn("system"))!.id;
    const sessionsFolder = (await kernel.byUrn("sessions"))!.id;
    const secretGrantList = (await kernel.create({ parent_id: rbac, doc: { name: sessionsFolder, type: "atom.rbac" } })).id;
    const signInFolder = (await kernel.byUrn("settings/sign-in"))!.id;

    // Passing a 101-char `q` (> FIND_TEXT_MOST) returns 400 ONLY if `findAs` was called, whereas refusing `first_in` BEFORE `findAs` returns 404!
    const tooLong = "a".repeat(101);
    const missingRes = await ask({ q: tooLong, first_in: "no-such-id-0" }, as(alice));
    const privRes = await ask({ q: tooLong, first_in: privFolder }, as(alice));
    const privListRes = await ask({ q: tooLong, first_in: privList }, as(alice));
    const secretRes = await ask({ q: tooLong, first_in: sessionsFolder }, as(root));
    const govSecretRes = await ask({ q: tooLong, first_in: secretGrantList }, as(root));
    for (const [label, res] of [
      ["missing", missingRes],
      ["unreadable", privRes],
      ["unreadable-list", privListRes],
      ["secret", secretRes],
      ["governed-secret", govSecretRes],
    ] as const) {
      expect([label, res.status, res.body]).toEqual([label, 404, { error: "atom.not_found" }]);
    }

    // SR14: place-scoped personal token succeeds; app frame token stays refused 403.
    const boundOk = await ask({ q: "quart", first_in: work }, { as: alice, token: { permissions: ["atom.get"], atoms: [work] } });
    expect(boundOk.status).toBe(200);
    expect(boundOk.body.inside).toBe(1);
    const appRefused = await ask(
      { q: "quart", first_in: work },
      { as: alice, token: { permissions: ["atom.get"], atoms: [work], app: { id: "app-1", place: work, mode: "read" } } },
    );
    expect([appRefused.status, appRefused.body]).toEqual([403, { error: "permission.denied", permission: "atom.get" }]);

    // Unbound token without `system.get` -> 404 on `system`; with `system.get` -> 200.
    const noSys = await ask({ q: "nested", first_in: sysFolder }, { as: root, token: { permissions: ["atom.get"] } });
    expect([noSys.status, noSys.body]).toEqual([404, { error: "atom.not_found" }]);
    const withSys = await ask({ q: "nested", first_in: sysFolder }, { as: root, token: { permissions: ["atom.get", "system.get"] } });
    expect(withSys.status).toBe(200);

    // Agent with `settings/sign-in` gets 404 before searching (proven via `tooLong`).
    // Also verify an unreadable parent above a granted subfolder returns 404.
    const parentUnreadable = (await kernel.create({ parent_id: null, doc: { name: "UnreadableParent5a", type: "atom.folder" } })).id;
    const childGranted = (await kernel.create({ parent_id: parentUnreadable, doc: { name: "GrantedChild5a", type: "atom.folder" } })).id;
    const pList = (await kernel.create({ parent_id: rbac, doc: { name: parentUnreadable, type: "atom.rbac" } })).id;
    const cList = (await kernel.create({ parent_id: rbac, doc: { name: childGranted, type: "atom.rbac" } })).id;
    const finderRole = (await kernel.child((await kernel.byUrn("roles"))!.id, "finder"))!;
    const cGrant = (await kernel.create({ parent_id: cList, doc: { name: alice, type: "atom.rbac.user", role_id: finderRole.id } })).id;
    try {
      const childUnderHiddenParent = await ask({ q: tooLong, first_in: childGranted }, as(alice));
      expect([childUnderHiddenParent.status, childUnderHiddenParent.body]).toEqual([404, { error: "atom.not_found" }]);
    } finally {
      if (await kernel.get(cGrant)) await kernel.remove(cGrant);
      if (await kernel.get(parentUnreadable)) await kernel.remove(parentUnreadable);
      if (await kernel.get(cList)) await kernel.remove(cList);
      if (await kernel.get(pList)) await kernel.remove(pList);
    }

    let agRootId: Id = "";
    const agentSignIn = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, {
      askedBy: () => ({
        user: agRootId,
        how: "token",
        scope: { token: "ag-tok", permissions: ["atom.get", "system.get"], atoms: null },
        agent: { id: "ag-1", owner: agRootId },
      }),
    });
    try {
      const k2 = agentSignIn.kernel;
      agRootId = (await k2.byUrn("user/root"))!.id;
      const agWork = (await k2.create({ parent_id: null, doc: { name: "AgWork", type: "atom.folder" } })).id;
      const agRbac = (await k2.byUrn("rbac"))!.id;
      const agOwner = (await k2.byUrn("role/owner"))!.id;
      const agList = (await k2.create({ parent_id: agRbac, doc: { name: agWork, type: "atom.rbac" } })).id;
      await k2.create({ parent_id: agList, doc: { name: agRootId, type: "atom.rbac.user", role_id: agOwner } });
      const agSignIn = (await k2.byUrn("settings/sign-in"))!.id;
      const rSignIn = await fetch(`http://127.0.0.1:${agentSignIn.port}${S}`, {
        method: "POST",
        headers: { host: `localhost:${agentSignIn.port}`, "content-type": "application/json" },
        body: JSON.stringify({ q: tooLong, first_in: agSignIn }),
      });
      expect([rSignIn.status, await rSignIn.json()]).toEqual([404, { error: "atom.not_found" }]);
      const rOk = await fetch(`http://127.0.0.1:${agentSignIn.port}${S}`, {
        method: "POST",
        headers: { host: `localhost:${agentSignIn.port}`, "content-type": "application/json" },
        body: JSON.stringify({ q: "AgWork", first_in: agWork }),
      });
      expect(rOk.status).toBe(200);
    } finally {
      await agentSignIn.stop();
    }

    // One `first_in` search counts as 1 toward SR11's 10/s limit (10 pass, 11th is 429).
    clockMs += 5000;
    const rateUser = (await kernel.create({ parent_id: (await kernel.byUrn("users"))!.id, doc: { name: "rate5a@atom.test", type: "atom.user" } })).id;
    const list = (await kernel.child(rbac, work))!;
    const role = (await kernel.child((await kernel.byUrn("roles"))!.id, "finder"))!;
    const grant = (await kernel.create({ parent_id: list.id, doc: { name: rateUser, type: "atom.rbac.user", role_id: role.id } })).id;
    try {
      for (let i = 0; i < 10; i++) {
        expect((await ask({ q: "quart", first_in: work }, as(rateUser))).status).toBe(200);
      }
      const eleventh = await ask({ q: "quart", first_in: work }, as(rateUser));
      expect(eleventh.status).toBe(429);
      expect(eleventh.body.error).toBe("search.too_many");
    } finally {
      if (await kernel.get(grant)) await kernel.remove(grant);
      if (await kernel.get(rateUser)) await kernel.remove(rateUser);
      if (await kernel.get(privFolder)) await kernel.remove(privFolder);
      if (await kernel.get(privList)) await kernel.remove(privList);
    }
    void signInFolder;
  });

  test("SR13: > 1,000 matches outside + 1 inside found (name and text); 1,000/1,001 descendants and hidden subfolder match", async () => {
    clockMs += 5000;
    const insideDir = (await kernel.create({ parent_id: work, doc: { name: "InsideSmall", type: "atom.folder" } })).id;
    const hiddenSub = (await kernel.create({ parent_id: insideDir, doc: { name: "HiddenInSmall", type: "atom.folder" } })).id;
    const floodDir = (await kernel.create({ parent_id: work, doc: { name: "FloodOutside", type: "atom.folder" } })).id;
    const rbac = (await kernel.byUrn("rbac"))!.id;
    // Empty grant list on `hiddenSub` hides it from `alice`.
    const hiddenList = (await kernel.create({ parent_id: rbac, doc: { name: hiddenSub, type: "atom.rbac" } })).id;
    try {
      await kernel.transaction(async tx => {
        for (let i = 0; i < 1005; i++) {
          await tx.create({ parent_id: floodDir, doc: { name: `flood5a-${i}.txt`, type: "atom.file.text", text: "floodneedle5a outside" } });
        }
      });
      const hit = (await kernel.create({ parent_id: insideDir, doc: { name: "flood5a-inside.txt", type: "atom.file.text", text: "floodneedle5a inside" } })).id;
      const hiddenHit = (await kernel.create({ parent_id: hiddenSub, doc: { name: "flood5a-hidden.txt", type: "atom.file.text", text: "floodneedle5a hidden" } })).id;

      const byName = await ask({ q: "flood5a", first_in: insideDir, in: "names" }, as(alice));
      expect(byName.status).toBe(200);
      expect(byName.body.inside).toBe(1);
      expect(byName.body.inside_more).toBe(false);
      expect(byName.body.atoms[0].id).toBe(hit);
      expect(byName.body.atoms.map((a: { id: Id }) => a.id)).not.toContain(hiddenHit);

      const byText = await ask({ q: "floodneedle5a", first_in: insideDir, in: "text" }, as(alice));
      expect(byText.status).toBe(200);
      expect(byText.body.inside).toBe(1);
      expect(byText.body.inside_more).toBe(false);
      expect(byText.body.atoms[0].id).toBe(hit);
      expect(byText.body.atoms.map((a: { id: Id }) => a.id)).not.toContain(hiddenHit);

      // Closed subfolder crossing 999 -> 1,000 hidden atoms still finds `hit` on both sides (name and text).
      const boundary = (await kernel.create({ parent_id: work, doc: { name: "Boundary1k", type: "atom.folder" } })).id;
      const boundaryHidden = (await kernel.create({ parent_id: boundary, doc: { name: "BoundaryHidden", type: "atom.folder" } })).id;
      const bList = (await kernel.create({ parent_id: rbac, doc: { name: boundaryHidden, type: "atom.rbac" } })).id;
      try {
        await kernel.transaction(async tx => {
          for (let i = 0; i < 999; i++) {
            await tx.create({ parent_id: boundaryHidden, doc: { name: `bh-${i}`, type: "atom" } });
          }
        });
        const bHit = (await kernel.create({ parent_id: boundary, doc: { name: "flood5a-boundary.txt", type: "atom.file.text", text: "floodneedle5a boundary" } })).id;
        for (const [q, within] of [["flood5a", "names"], ["floodneedle5a", "text"]] as const) {
          const at1000 = await ask({ q, first_in: boundary, in: within }, as(alice));
          expect([at1000.status, at1000.body.inside, at1000.body.inside_more, at1000.body.atoms[0]?.id]).toEqual([200, 1, false, bHit]);
        }

        await kernel.create({ parent_id: boundaryHidden, doc: { name: "bh-999", type: "atom" } });
        for (const [q, within] of [["flood5a", "names"], ["floodneedle5a", "text"]] as const) {
          const at1001 = await ask({ q, first_in: boundary, in: within }, as(alice));
          expect([at1001.status, at1001.body.inside, at1001.body.inside_more, at1001.body.atoms[0]?.id]).toEqual([200, 1, false, bHit]);
        }

        // Large visible folder (1,001+ visible atoms) with a match inside and outside finds inside in slice 1.
        await kernel.transaction(async tx => {
          for (let i = 0; i < 1001; i++) {
            await tx.create({ parent_id: boundary, doc: { name: `bv-${i}`, type: "atom" } });
          }
        });
        const largeIn = (await kernel.create({ parent_id: boundary, doc: { name: "large5a-match", type: "atom" } })).id;
        const largeOut = (await kernel.create({ parent_id: floodDir, doc: { name: "large5a-match", type: "atom" } })).id;
        const largeRes = await ask({ q: "large5a-match", first_in: boundary, in: "names" }, as(alice));
        expect(largeRes.status).toBe(200);
        expect(largeRes.body.inside).toBe(1);
        expect(largeRes.body.inside_more).toBe(false);
        expect(largeRes.body.atoms[0].id).toBe(largeIn);
        expect(largeRes.body.atoms.slice(0, largeRes.body.inside).map((a: { id: Id }) => a.id)).not.toContain(largeOut);
        expect(largeRes.body.atoms.slice(largeRes.body.inside).map((a: { id: Id }) => a.id)).toContain(largeOut);

        // SR13: inside matches beyond `limit` set `inside_more: true` and never spill into the second part.
        const ck6Folder = (await kernel.create({ parent_id: work, doc: { name: "ck6 folder", type: "atom.folder" } })).id;
        try {
          const ck6A = (await kernel.create({ parent_id: ck6Folder, doc: { name: "ck6 a", type: "atom" } })).id;
          await kernel.create({ parent_id: ck6Folder, doc: { name: "ck6 bb", type: "atom" } });
          await kernel.create({ parent_id: ck6Folder, doc: { name: "ck6 ccc", type: "atom" } });
          const cutRes = await ask({ q: "ck6", first_in: ck6Folder, limit: 1 }, as(alice));
          expect(cutRes.status).toBe(200);
          expect(cutRes.body.atoms.map((a: { id: Id }) => a.id)).toEqual([ck6A, ck6Folder]);
          expect(cutRes.body.inside).toBe(1);
          expect(cutRes.body.inside_more).toBe(true);
          expect(cutRes.body.more).toBe(false);
        } finally {
          await kernel.remove(ck6Folder);
        }
      } finally {
        await kernel.remove(boundary);
        if (await kernel.get(bList)) await kernel.remove(bList);
      }
    } finally {
      await kernel.remove(insideDir);
      await kernel.remove(floodDir);
      if (await kernel.get(hiddenList)) await kernel.remove(hiddenList);
    }
  });

  test("SC10, SC11: search follows SR11's bounds and keeps hits when stopped", async () => {
    const typesId = (await kernel.byUrn("types"))!.id;
    const rbacId = (await kernel.byUrn("rbac"))!.id;
    const roleId = (await kernel.byUrn("role/owner"))!.id;
    const noteType = await kernel.create({
      parent_id: typesId,
      doc: { name: "sc10.hidnote", type: "atom.type", paths: [{ name: "body", type: "string", optional: true, search: true }] },
    });
    const priv = await kernel.create({ parent_id: null, doc: { name: "sc10-priv", type: "atom.folder" } });
    const privList = await kernel.create({ parent_id: rbacId, doc: { name: priv.id, type: "atom.rbac", system: true } });
    await kernel.create({ parent_id: privList.id, doc: { name: root, type: "atom.rbac.user", role_id: roleId, system: true } });
    const shared = await kernel.create({ parent_id: null, doc: { name: "sc10-shared", type: "atom.folder" } });
    const sharedList = await kernel.create({ parent_id: rbacId, doc: { name: shared.id, type: "atom.rbac", system: true } });
    await kernel.create({ parent_id: sharedList.id, doc: { name: alice, type: "atom.rbac.user", role_id: roleId, system: true } });
    await kernel.create({ parent_id: sharedList.id, doc: { name: root, type: "atom.rbac.user", role_id: roleId, system: true } });

    try {
      // a) Matches outside scope (name + text): 0 visible returns { atoms: [], more: false }; 1 visible returns that atom with more: false.
      await kernel.transaction(async tx => {
        for (let i = 0; i < 1005; i++) {
          await tx.create({ parent_id: priv.id, doc: { name: `quietmark-${String(i).padStart(4, "0")}`, type: "sc10.hidnote", body: "quietmark" } });
        }
      });
      clockMs += 5000;
      expect((await ask({ q: "quietmark", in: "all" }, as(alice))).body).toEqual({ atoms: [], more: false });
      const vis = await kernel.create({ parent_id: work, doc: { name: "quietmark-visible", type: "sc10.hidnote", body: "quietmark" } });
      try {
        for (const within of ["all", "names", "text"] as const) {
          clockMs += 5000;
          const r = await ask({ q: "quietmark", in: within }, as(alice));
          expect([within, r.body.atoms.map((a: { name: string }) => a.name), r.body.more]).toEqual([within, ["quietmark-visible"], false]);
        }
      } finally {
        await kernel.remove(vis.id);
      }

      // b) 1,000 closed siblings + 1 visible atom in a shared folder -> visible atom is found with more: false.
      await kernel.transaction(async tx => {
        for (let i = 0; i < 999; i++) {
          const x = await tx.create({ parent_id: shared.id, doc: { name: `sec-${String(i).padStart(4, "0")}`, type: "atom" } });
          await tx.create({ parent_id: rbacId, doc: { name: x.id, type: "atom.rbac", system: true } });
        }
        const plan = await tx.create({ parent_id: shared.id, doc: { name: "sec plan", type: "atom" } });
        await tx.create({ parent_id: rbacId, doc: { name: plan.id, type: "atom.rbac", system: true } });
      });
      const secQ = await kernel.create({ parent_id: shared.id, doc: { name: "sec Q", type: "atom" } });
      try {
        clockMs += 5000;
        const r = await ask({ q: "sec", in: "names" }, as(alice));
        expect(r.body.atoms.map((a: { name: string }) => a.name)).toEqual(["sec Q"]);
        expect(r.body.more).toBe(false);
      } finally {
        await kernel.remove(secQ.id);
      }

      // c) More than 2,000 closed permission answers in Alice's places stops the scan with more: true while keeping visible hits (also tested on both kernels in search-places-tests.ts).
      const capDir = await kernel.create({ parent_id: shared.id, doc: { name: "capdir", type: "atom.folder" } });
      try {
        for (let start = 0; start < 2_005; start += 500) {
          const end = Math.min(2_005, start + 500);
          await kernel.transaction(async tx => {
            for (let i = start; i < end; i++) {
              const x = await tx.create({ parent_id: capDir.id, doc: { name: `capprobe ${String(i).padStart(5, "0")}`, type: "sc10.hidnote", body: "captext" } });
              await tx.create({ parent_id: rbacId, doc: { name: x.id, type: "atom.rbac", system: true } });
            }
          });
        }
        // Hits found before the bound are kept.
        const capVisName = await kernel.create({ parent_id: capDir.id, doc: { name: "capprobe !", type: "atom" } });
        // Hits found before the bound are kept.
        const capVisText = await kernel.create({ parent_id: capDir.id, doc: { name: "unrelated-note", type: "sc10.hidnote", body: "captext" } });
        try {
          clockMs += 5000;
          const rNames = await ask({ q: "capprobe", in: "names" }, as(alice));
          expect(rNames.body.more).toBe(true);
          expect(rNames.body.atoms.map((a: { id: string }) => a.id)).toEqual([capVisName.id]);

          clockMs += 5000;
          const rText = await ask({ q: "captext", in: "text" }, as(alice));
          expect(rText.body.more).toBe(true);
          expect(rText.body.atoms.map((a: { id: string }) => a.id)).toEqual([capVisText.id]);
        } finally {
          await kernel.remove(capVisText.id);
          await kernel.remove(capVisName.id);
        }
      } finally {
        await kernel.remove(capDir.id);
      }
    } finally {
      if (await kernel.get(shared.id)) await kernel.remove(shared.id);
      if (await kernel.get(sharedList.id)) await kernel.remove(sharedList.id);
      if (await kernel.get(priv.id)) await kernel.remove(priv.id);
      if (await kernel.get(privList.id)) await kernel.remove(privList.id);
      if (await kernel.get(noteType.id)) await kernel.remove(noteType.id);
    }
  });
});

describe("POST /api/v1/search place-scoped and per-principal rate (SR11, SR14, AG2, AG17)", () => {
  test("SR14: clipping, overlap dedup, empty places, live AG2 revocation, first_in ancestor 404 / self allowed, exact mode, outside invariance", async () => {
    clockMs += 5000;
    const rbacId = (await kernel.byUrn("rbac"))!.id;
    const role = (await kernel.child((await kernel.byUrn("roles"))!.id, "finder"))!.id;
    const hiddenParent = (await kernel.create({ parent_id: null, doc: { name: "HiddenAncSR14", type: "atom.folder" } })).id;
    await kernel.create({ parent_id: rbacId, doc: { name: hiddenParent, type: "atom.rbac" } });
    const placeA = (await kernel.create({ parent_id: hiddenParent, doc: { name: "PlaceASR14", type: "atom.folder" } })).id;
    const placeASub = (await kernel.create({ parent_id: placeA, doc: { name: "SubASR14", type: "atom.folder" } })).id;
    const hitA = (await kernel.create({ parent_id: placeASub, doc: { name: "PlaceNeedleSR14 Alpha", type: "atom" } })).id;
    const placeB = (await kernel.create({ parent_id: null, doc: { name: "PlaceNeedleSR14 Beta", type: "atom.folder" } })).id;
    const hitB = (await kernel.create({ parent_id: placeB, doc: { name: "PlaceNeedleSR14 BetaChild", type: "atom" } })).id;
    const listA = (await kernel.create({ parent_id: rbacId, doc: { name: placeA, type: "atom.rbac" } })).id;
    const grantA = (await kernel.create({ parent_id: listA, doc: { name: alice, type: "atom.rbac.user", role_id: role } })).id;
    const listB = (await kernel.create({ parent_id: rbacId, doc: { name: placeB, type: "atom.rbac" } })).id;
    const grantB = (await kernel.create({ parent_id: listB, doc: { name: alice, type: "atom.rbac.user", role_id: role } })).id;
    const outsideDir = (await kernel.create({ parent_id: work, doc: { name: "OutsideSR14", type: "atom.folder" } })).id;

    try {
      // Overlapping places dedup; path/names clipped at placeA (never revealing hiddenParent!).
      const res = await ask({ q: "PlaceNeedleSR14" }, { as: alice, token: { permissions: ["atom.get"], atoms: [placeA, placeASub, placeB] } });
      expect(res.status).toBe(200);
      expect(res.body.atoms.map((a: { id: Id }) => a.id).sort()).toEqual([hitA, hitB, placeB].sort());
      const itemA = res.body.atoms.find((a: { id: Id }) => a.id === hitA);
      expect(itemA.path).toEqual([placeA, placeASub, hitA]);
      expect(itemA.names).toEqual(["PlaceASR14", "SubASR14", "PlaceNeedleSR14 Alpha"]);
      expect(itemA.path).not.toContain(hiddenParent);

      // Empty `scope.atoms: []`: 200 empty, 400 on malformed q, 404 with first_in.
      const emptyRes = await ask({ q: "PlaceNeedleSR14" }, { as: alice, token: { permissions: ["atom.get"], atoms: [] } });
      expect([emptyRes.status, emptyRes.body]).toEqual([200, { atoms: [], more: false }]);
      expect((await ask({ q: "" }, { as: alice, token: { permissions: ["atom.get"], atoms: [] } })).status).toBe(400);
      expect((await ask({ q: "PlaceNeedleSR14", first_in: placeA }, { as: alice, token: { permissions: ["atom.get"], atoms: [] } })).status).toBe(404);

      // `first_in` ancestor of allowed place -> 404 BEFORE index/length check (proven via 101 chars > FIND_TEXT_MOST).
      const tooLong = "a".repeat(101);
      expect((await ask({ q: tooLong, first_in: hiddenParent }, { as: alice, token: { permissions: ["atom.get"], atoms: [placeA] } })).status).toBe(404);
      // `first_in` outside allowed places -> 404 BEFORE length check.
      expect((await ask({ q: tooLong, first_in: work }, { as: alice, token: { permissions: ["atom.get"], atoms: [placeA] } })).status).toBe(404);

      // `first_in` on allowed place itself -> 200, descendants in part 1, place itself in part 2.
      const selfRes = await ask({ q: "PlaceNeedleSR14", first_in: placeB }, { as: alice, token: { permissions: ["atom.get"], atoms: [placeA, placeB] } });
      expect(selfRes.status).toBe(200);
      expect(selfRes.body.inside).toBe(1);
      expect(selfRes.body.atoms[0].id).toBe(hitB);
      expect(selfRes.body.atoms.slice(1).map((a: { id: Id }) => a.id)).toContain(placeB);

      // `exact: true` non-app token: exact atoms only, path [id], names [name], first_in on exact -> inside: 0, child -> 404.
      const exactRes = await ask({ q: "PlaceNeedleSR14" }, { as: alice, token: { permissions: ["atom.get"], atoms: [placeA, placeB], exact: true } });
      expect(exactRes.status).toBe(200);
      expect(exactRes.body.atoms.map((a: { id: Id }) => a.id)).toEqual([placeB]);
      expect(exactRes.body.atoms[0].path).toEqual([placeB]);
      expect(exactRes.body.atoms[0].names).toEqual(["PlaceNeedleSR14 Beta"]);
      const exactFirstIn = await ask({ q: "PlaceNeedleSR14", first_in: placeB }, { as: alice, token: { permissions: ["atom.get"], atoms: [placeB], exact: true } });
      expect(exactFirstIn.status).toBe(200);
      expect(exactFirstIn.body.inside).toBe(0);
      expect(exactFirstIn.body.inside_more).toBe(false);
      expect(exactFirstIn.body.atoms.map((a: { id: Id }) => a.id)).toEqual([placeB]);
      expect((await ask({ q: tooLong, first_in: hitB }, { as: alice, token: { permissions: ["atom.get"], atoms: [placeB], exact: true } })).status).toBe(404);

      // Outside matches (50 matching atoms) change neither results, order, more, nor inside_more.
      clockMs += 5000;
      const base = await ask({ q: "PlaceNeedleSR14", first_in: placeA }, { as: alice, token: { permissions: ["atom.get"], atoms: [placeA, placeB] } });
      await kernel.transaction(async tx => {
        for (let i = 0; i < 50; i++) {
          await tx.create({ parent_id: outsideDir, doc: { name: `PlaceNeedleSR14 Out-${i}`, type: "atom" } });
        }
      });
      const afterOut = await ask({ q: "PlaceNeedleSR14", first_in: placeA }, { as: alice, token: { permissions: ["atom.get"], atoms: [placeA, placeB] } });
      expect(afterOut.body).toEqual(base.body);

      // Live AG2 revocation: removing alice's grant on placeB drops placeB immediately and makes first_in on it 404.
      await kernel.remove(grantB);
      const afterRevoke = await ask({ q: "PlaceNeedleSR14" }, { as: alice, token: { permissions: ["atom.get"], atoms: [placeA, placeB] } });
      expect(afterRevoke.status).toBe(200);
      expect(afterRevoke.body.atoms.map((a: { id: Id }) => a.id)).toEqual([hitA]);
      expect((await ask({ q: tooLong, first_in: placeB }, { as: alice, token: { permissions: ["atom.get"], atoms: [placeA, placeB] } })).status).toBe(404);
    } finally {
      for (const id of [grantA, grantB, listA, listB, hiddenParent, placeB, outsideDir]) {
        if (await kernel.get(id)) await kernel.remove(id);
      }
    }
  });

  test("SR11, AG17: per-principal search rate limit counts each agent apart from its owner; settings/sign-in excluded for agent place", async () => {
    let tNow = 1_700_000_500_000;
    let ownerId: Id = "";
    let mode: "owner" | "agent1" | "agent2" = "owner";
    let signInId: Id = "";
    const srv = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, {
      flows: { now: () => tNow },
      askedBy: () =>
        mode === "owner"
          ? { user: ownerId, how: "session", session: "s-owner" }
          : {
              user: ownerId,
              how: "token",
              scope: {
                token: `tok-${mode}`,
                permissions: ["atom.get", "system.get"],
                atoms: signInId ? [signInId] : null,
              },
              agent: { id: mode, owner: ownerId },
            },
    });
    try {
      const k2 = srv.kernel;
      ownerId = (await k2.byUrn("user/root"))!.id;
      signInId = (await k2.byUrn("settings/sign-in"))!.id;
      const post = async (who: typeof mode, body: unknown) => {
        mode = who;
        const headers: Record<string, string> = { host: `localhost:${srv.port}`, "content-type": "application/json" };
        if (who === "owner") headers["x-atom-guard"] = guardOf(srv.gate.key, "s-owner");
        const r = await fetch(`http://127.0.0.1:${srv.port}${S}`, { method: "POST", headers, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json() as any };
      };

      // Even with settings/sign-in in agent1's scope.atoms, agent1 finds nothing and gets 404 on first_in.
      const signInEmpty = await post("agent1", { q: "sign-in" });
      expect([signInEmpty.status, signInEmpty.body]).toEqual([200, { atoms: [], more: false }]);
      const signInFirstIn = await post("agent1", { q: "sign-in", first_in: signInId });
      expect([signInFirstIn.status, signInFirstIn.body]).toEqual([404, { error: "atom.not_found" }]);

      // agent1 hits 10/s -> 429 search.too_many, while owner AND agent2 still succeed in the exact same instant!
      tNow += 5000;
      for (let i = 0; i < 10; i++) {
        expect((await post("agent1", { q: "sign-in" })).status).toBe(200);
      }
      const eleventh = await post("agent1", { q: "sign-in" });
      expect(eleventh.status).toBe(429);
      expect(eleventh.body.error).toBe("search.too_many");

      expect((await post("owner", { q: "types" })).status).toBe(200);
      expect((await post("agent2", { q: "sign-in" })).status).toBe(200);
    } finally {
      await srv.stop();
    }
  });

  test("SR15 strict filters: under, mutual exclusion with first_in, non-oracle 404, type parity, strict updated_since, and first_in combo", async () => {
    const rbacId = (await kernel.byUrn("rbac"))!.id;
    const rolesId = (await kernel.byUrn("roles"))!.id;
    const permGetId = (await kernel.byUrn("permission/atom.get"))!.id;
    const typesId = (await kernel.byUrn("types"))!.id;
    const role = await kernel.create({ parent_id: rolesId, doc: { name: "sr15-http-reader", type: "atom.role" } });
    await kernel.create({ parent_id: role.id, doc: { name: permGetId, type: "atom.role.permission" } });
    await kernel.create({ parent_id: typesId, doc: { name: "sr15.note", type: "atom.type" } });
    await kernel.create({ parent_id: typesId, doc: { name: "sr15.subnote", type: "atom.type", extends: "sr15.note" } });
    await kernel.create({ parent_id: typesId, doc: { name: "sr15.hiddenonly", type: "atom.type" } });

    const rootA = (await kernel.create({ parent_id: work, doc: { name: "SR15NeedleFolder", type: "atom.folder" } })).id;
    const insideNote = (await kernel.create({ parent_id: rootA, doc: { name: "SR15Needle InsideNote", type: "sr15.note" } })).id;
    const insideSub = (await kernel.create({ parent_id: rootA, doc: { name: "SR15Needle InsideSub", type: "sr15.subnote" } })).id;
    const outsideNote = (await kernel.create({ parent_id: work, doc: { name: "SR15Needle OutsideNote", type: "sr15.note" } })).id;
    const hiddenFolder = (await kernel.create({ parent_id: null, doc: { name: "SR15Hidden", type: "atom.folder" } })).id;
    const hiddenList = (await kernel.create({ parent_id: rbacId, doc: { name: hiddenFolder, type: "atom.rbac" } })).id;
    const hiddenNote = (await kernel.create({ parent_id: hiddenFolder, doc: { name: "SR15Needle Hidden", type: "sr15.hiddenonly" } })).id;
    try {
      clockMs += 5000;
      const tooLong = "a".repeat(101);
      // `under` + `first_in` refused with 400.
      expect((await ask({ q: "SR15Needle", under: rootA, first_in: rootA }, as(alice))).status).toBe(400);
      // Malformed `under`, `type`, `updated_since` refused with 400.
      expect((await ask({ q: "SR15Needle", under: "" }, as(alice))).status).toBe(400);
      expect((await ask({ q: "SR15Needle", type: "" }, as(alice))).status).toBe(400);
      expect((await ask({ q: "SR15Needle", type: "bad\u0007type" }, as(alice))).status).toBe(400);
      expect((await ask({ q: "SR15Needle", type: "x".repeat(256) }, as(alice))).status).toBe(400);
      expect((await ask({ q: "SR15Needle", updated_since: "2026-02-30T00:00:00Z" }, as(alice))).status).toBe(400);
      expect((await ask({ q: "SR15Needle", updated_since: "2026-03-01T00:00:00" }, as(alice))).status).toBe(400);

      // Non-oracle 404 before length check for missing, unreadable, and outside-place `under`.
      expect((await ask({ q: tooLong, under: "nonexistent-sr15" }, as(alice))).status).toBe(404);
      expect((await ask({ q: tooLong, under: hiddenFolder }, as(alice))).status).toBe(404);
      expect((await ask({ q: tooLong, under: work }, { as: alice, token: { permissions: ["atom.get"], atoms: [rootA] } })).status).toBe(404);

      // `under` searches strictly below target (excludes target itself) and returns { atoms, more } without inside/inside_more.
      const underRes = await ask({ q: "SR15Needle", under: rootA }, as(alice));
      expect(underRes.status).toBe(200);
      expect("inside" in underRes.body).toBe(false);
      expect("inside_more" in underRes.body).toBe(false);
      expect(underRes.body.atoms.map((a: { id: Id }) => a.id).sort()).toEqual([insideNote, insideSub].sort());

      // `exact: true` self `under` returns empty.
      const exactSelf = await ask({ q: "SR15Needle", under: rootA }, { as: alice, token: { permissions: ["atom.get"], atoms: [rootA], exact: true } });
      expect([exactSelf.status, exactSelf.body]).toEqual([200, { atoms: [], more: false }]);

      // Exact type (no subtypes), unknown type, truly hidden type, and `atom.rbac` return empty parity.
      const typed = await ask({ q: "SR15Needle", under: rootA, type: "sr15.note" }, as(alice));
      expect(typed.status).toBe(200);
      expect(typed.body.atoms.map((a: { id: Id }) => a.id)).toEqual([insideNote]);
      for (const emptyType of ["no.such.type", "atom.rbac", "sr15.hiddenonly"]) {
        const res = await ask({ q: "SR15Needle", type: emptyType }, as(alice));
        expect([res.status, res.body]).toEqual([200, { atoms: [], more: false }]);
      }

      // Tight timezone-offset millisecond boundary using `insideNote`'s actual `updated_at`.
      clockMs += 5000;
      const insideMs = Date.parse((await kernel.get(insideNote))!.updated_at);
      const exactOffset = new Date(insideMs + 7_200_000).toISOString().replace("Z", "+02:00");
      const plus1Offset = new Date(insideMs + 1 + 7_200_000).toISOString().replace("Z", "+02:00");
      const atExact = await ask({ q: "SR15Needle", under: rootA, type: "sr15.note", updated_since: exactOffset }, as(alice));
      expect(atExact.body.atoms.map((a: { id: Id }) => a.id)).toEqual([insideNote]);
      const atPlus1 = await ask({ q: "SR15Needle", under: rootA, type: "sr15.note", updated_since: plus1Offset }, as(alice));
      expect(atPlus1.body).toEqual({ atoms: [], more: false });

      // `first_in` + `type` + `updated_since` applies to both parts.
      const combo = await ask({ q: "SR15Needle", first_in: rootA, type: "sr15.note", updated_since: exactOffset }, as(alice));
      expect(combo.status).toBe(200);
      expect(combo.body.inside).toBe(1);
      expect(combo.body.atoms.map((a: { id: Id }) => a.id)).toEqual([insideNote, outsideNote]);
      expect(combo.body.atoms.map((a: { id: Id }) => a.id)).not.toContain(hiddenNote);
    } finally {
      for (const id of [hiddenNote, hiddenList, hiddenFolder, insideNote, insideSub, outsideNote, rootA, role.id]) {
        if (await kernel.get(id)) await kernel.remove(id);
      }
    }
  });

  test("SR16: HTTP search returns heading for Markdown matches only and shares one rankBudget across first_in", async () => {
    const folder = (await kernel.create({ parent_id: work, doc: { name: "sr16-http-folder", type: "atom.folder" } })).id;
    const sub = (await kernel.create({ parent_id: folder, doc: { name: "sr16-http-sub", type: "atom.folder" } })).id;
    const md = (parent: Id, name: string, text: string) =>
      kernel.create({
        parent_id: parent,
        doc: {
          name,
          type: "atom.file.markdown",
          content_type: "text/markdown",
          encoding: "utf-8",
          size: Buffer.byteLength(text, "utf8"),
          sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
          text,
        },
      });
    const txt = (parent: Id, name: string, text: string) =>
      kernel.create({
        parent_id: parent,
        doc: {
          name,
          type: "atom.file.text",
          content_type: "text/plain",
          encoding: "utf-8",
          size: Buffer.byteLength(text, "utf8"),
          sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
          text,
        },
      });

    const far = "filler ".repeat(14);
    const created: Id[] = [sub, folder];
    try {
      const mdHead = (await md(sub, "head.md", "## SR16 Prism Guide\n\nDetails inside.")).id;
      created.unshift(mdHead);
      const mdEmpty = (await md(sub, "empty.md", "## SR16 Prism Empty\n\n## Next\n\nLater.")).id;
      created.unshift(mdEmpty);
      const mdPre = (await md(folder, "pre.md", "Preamble mentioning sr16prismpre.\n\n## Later\n\nBody.")).id;
      created.unshift(mdPre);
      const plain = (await txt(folder, "plain.txt", "# SR16 Prism Guide\n\nPlain text.")).id;
      created.unshift(plain);

      // Markdown text hit carries heading + heading_matched and heading-free passage; name hit and plain text hit omit both.
      clockMs += 5000;
      const rText = await ask({ q: "sr16 prism guide", in: "text" }, as(alice));
      expect(rText.status).toBe(200);
      const hitMd = rText.body.atoms.find((a: { id: Id }) => a.id === mdHead);
      const hitTxt = rText.body.atoms.find((a: { id: Id }) => a.id === plain);
      expect(hitMd?.heading).toBe("SR16 Prism Guide");
      expect(hitMd?.heading_matched?.map(([s, e]: [number, number]) => hitMd.heading.slice(s, e))).toEqual(["SR16", "Prism", "Guide"]);
      expect(hitMd?.passage).toBe("Details inside.");
      expect(hitMd?.matched).toEqual([]);
      expect("heading" in (hitTxt ?? {})).toBe(false);
      expect("heading_matched" in (hitTxt ?? {})).toBe(false);

      // Section without body before next heading returns passage: "" and matched: [].
      const rEmpty = await ask({ q: "sr16 prism empty", in: "text" }, as(alice));
      expect(rEmpty.status).toBe(200);
      const hitEmpty = rEmpty.body.atoms.find((a: { id: Id }) => a.id === mdEmpty);
      expect(hitEmpty?.heading).toBe("SR16 Prism Empty");
      expect(hitEmpty?.heading_matched?.map(([s, e]: [number, number]) => hitEmpty.heading.slice(s, e))).toEqual(["SR16", "Prism", "Empty"]);
      expect(hitEmpty?.passage).toBe("");
      expect(hitEmpty?.matched).toEqual([]);

      const rName = await ask({ q: "head.md", in: "names" }, as(alice));
      expect(rName.status).toBe(200);
      const nameHit = rName.body.atoms.find((a: { id: Id }) => a.id === mdHead);
      expect("heading" in (nameHit ?? {})).toBe(false);
      expect("heading_matched" in (nameHit ?? {})).toBe(false);

      const rPre = await ask({ q: "sr16prismpre", in: "text" }, as(alice));
      expect(rPre.status).toBe(200);
      const preHit = rPre.body.atoms.find((a: { id: Id }) => a.id === mdPre);
      expect("heading" in (preHit ?? {})).toBe(false);
      expect("heading_matched" in (preHit ?? {})).toBe(false);

      // first_in shares ONE rankBudget across both parts.
      const outOld = (await md(folder, "out-old.md", "## Zircon Relay\n\nOlder heading.")).id;
      created.unshift(outOld);
      await Bun.sleep(2);
      const outNew = (await md(folder, "out-new.md", `zircon ${far} relay.`)).id;
      created.unshift(outNew);
      await Bun.sleep(2);
      const inHit = (await md(sub, "in-hit.md", "## Zircon Relay\n\nInside heading.")).id;
      created.unshift(inHit);

      clockMs += 5000;
      const shared = await withSearchBounds({ rankDocsMost: 1 }, () =>
        ask({ q: "zircon relay", in: "text", first_in: sub }, as(alice)),
      );
      expect(shared.status).toBe(200);
      expect(shared.body.inside).toBe(1);
      // Part 1 consumed the 1-doc budget, so Part 2 keeps recency order [outNew, outOld].
      expect(shared.body.atoms.map((a: { id: Id }) => a.id)).toEqual([inHit, outNew, outOld]);

      // SR6, SR16, SR17: English word-form match in heading (band 0) beats exact body match (band 2), with full real written words in heading_matched and matched.
      const formMd = (await md(folder, "e2-form.md", "## Deployment Checklist\n\nWe deployed services cleanly.")).id;
      created.unshift(formMd);
      await Bun.sleep(2);
      const exactMd = (await md(folder, "e2-exact.md", "Deploying checklist notes.")).id;
      created.unshift(exactMd);

      clockMs += 5000;
      const rForm = await ask({ q: "deploying checklist", in: "text" }, as(alice));
      expect(rForm.status).toBe(200);
      expect(rForm.body.atoms.map((a: { id: Id }) => a.id)).toEqual([formMd, exactMd]);
      const formHit = rForm.body.atoms[0]!;
      expect(formHit.found).toBe("text");
      expect(formHit.heading).toBe("Deployment Checklist");
      expect(formHit.heading_matched.map(([s, e]: [number, number]) => formHit.heading.slice(s, e))).toEqual(["Deployment", "Checklist"]);
      expect(formHit.passage).toBe("We deployed services cleanly.");
      expect(formHit.matched.map(([s, e]: [number, number]) => formHit.passage.slice(s, e))).toEqual(["deployed"]);
      expect("partial" in rForm.body).toBe(false);

      // SR6, SC7: zero-hit partial fallback returns partial: true and optional HTTP-only name_matched; 2-word query omits partial.
      const partialMd = (await md(folder, "backup-guide.md", "## Offline schedule\n\nTest restore weekly.")).id;
      created.unshift(partialMd);
      clockMs += 5000;
      const rTwo = await ask({ q: "offline nonexistentword", in: "all" }, as(alice));
      expect(rTwo.status).toBe(200);
      expect(rTwo.body.atoms).toEqual([]);
      expect("partial" in rTwo.body).toBe(false);

      const rPart = await ask({ q: "offline backup schedule restore playbook", in: "all" }, as(alice));
      expect(rPart.status).toBe(200);
      expect(rPart.body.partial).toBe(true);
      const pHit = rPart.body.atoms.find((a: { id: Id }) => a.id === partialMd)!;
      expect(pHit.found).toBe("text");
      expect(pHit.name_matched.map(([s, e]: [number, number]) => pHit.name.slice(s, e))).toEqual(["backup"]);
      expect(pHit.heading_matched.map(([s, e]: [number, number]) => pHit.heading.slice(s, e))).toEqual(["Offline", "schedule"]);
      expect(pHit.matched.map(([s, e]: [number, number]) => pHit.passage.slice(s, e))).toEqual(["restore"]);

      // SR13, SR6: first_in decides partial fallback for both parts together; partial inside never steals budget from full outside.
      const fiSub = (await kernel.create({ parent_id: folder, doc: { name: "fi-part-sub", type: "atom.folder" } })).id;
      created.unshift(fiSub);
      await kernel.transaction(async tx => {
        for (let i = 0; i < 100; i++) {
          const text = "cobalt harbor filler";
          const a = await tx.create({
            parent_id: fiSub,
            doc: {
              name: `fi-part-${i}.md`,
              type: "atom.file.markdown",
              content_type: "text/markdown",
              encoding: "utf-8",
              size: Buffer.byteLength(text, "utf8"),
              sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
              text,
            },
          });
          created.unshift(a.id);
        }
      });
      const fiBestOut = (await md(folder, "fi-best-out.md", "## Cobalt harbor lantern\n\nFull heading match.")).id;
      created.unshift(fiBestOut);
      for (let i = 0; i < 30; i++) {
        await Bun.sleep(1);
        const w = (await md(folder, `fi-weak-out-${i}.md`, `cobalt ${far} harbor ${far} lantern`)).id;
        created.unshift(w);
      }
      clockMs += 5000;
      const rFiOutFull = await ask({ q: "cobalt harbor lantern", limit: 5, first_in: fiSub }, as(alice));
      expect(rFiOutFull.status).toBe(200);
      expect("partial" in rFiOutFull.body).toBe(false);
      expect(rFiOutFull.body.inside).toBe(0);
      expect(rFiOutFull.body.atoms[0]?.id).toBe(fiBestOut);

      // Full inside + partial outside -> inside full match only, outside empty, partial absent.
      const fiFullIn = (await md(fiSub, "fi-full-in.md", "jade compass beacon")).id;
      created.unshift(fiFullIn);
      const fiPartOut = (await md(folder, "fi-part-out.md", "jade compass only")).id;
      created.unshift(fiPartOut);
      clockMs += 5000;
      const rFiInFull = await ask({ q: "jade compass beacon", limit: 5, first_in: fiSub }, as(alice));
      expect(rFiInFull.status).toBe(200);
      expect("partial" in rFiInFull.body).toBe(false);
      expect(rFiInFull.body.inside).toBe(1);
      expect(rFiInFull.body.atoms.map((a: { id: Id }) => a.id)).toEqual([fiFullIn]);

      // Partial in both parts (no full match anywhere) -> both returned with partial: true.
      const fiBothIn = (await md(fiSub, "fi-both-in.md", "amber quartz drift")).id;
      created.unshift(fiBothIn);
      const fiBothOut = (await md(folder, "fi-both-out.md", "amber quartz drift")).id;
      created.unshift(fiBothOut);
      clockMs += 5000;
      const rFiBothPart = await ask({ q: "amber quartz drift missingword", limit: 5, first_in: fiSub }, as(alice));
      expect(rFiBothPart.status).toBe(200);
      expect(rFiBothPart.body.partial).toBe(true);
      expect(rFiBothPart.body.inside).toBe(1);
      expect(rFiBothPart.body.atoms.map((a: { id: Id }) => a.id)).toEqual([fiBothIn, fiBothOut]);

      // SR13, SR6: 100 below-threshold notes in focused folder do not hide an outside 4-of-5 partial match.
      const fiSubLow = (await kernel.create({ parent_id: folder, doc: { name: "fi-low-sub", type: "atom.folder" } })).id;
      created.unshift(fiSubLow);
      await kernel.transaction(async tx => {
        for (let i = 0; i < 100; i++) {
          const text = `p1aalpha remark ${i}`;
          const a = await tx.create({
            parent_id: fiSubLow,
            doc: {
              name: `fi-low-${i}.md`,
              type: "atom.file.markdown",
              content_type: "text/markdown",
              encoding: "utf-8",
              size: Buffer.byteLength(text, "utf8"),
              sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
              text,
            },
          });
          created.unshift(a.id);
        }
      });
      const fiHighOut = (await md(folder, "fi-high-out.md", "p1aalpha p1abeta p1agamma p1adelta")).id;
      created.unshift(fiHighOut);
      clockMs += 5000;
      const rFiHighOut = await ask({ q: "p1aalpha p1abeta p1agamma p1adelta p1aeps", limit: 10, first_in: fiSubLow }, as(alice));
      expect(rFiHighOut.status).toBe(200);
      expect(rFiHighOut.body.partial).toBe(true);
      expect(rFiHighOut.body.inside).toBe(0);
      expect(rFiHighOut.body.inside_more).toBe(false);
      expect(rFiHighOut.body.more).toBe(false);
      expect(rFiHighOut.body.atoms.map((a: { id: Id }) => a.id)).toEqual([fiHighOut]);
    } finally {
      for (const id of created) {
        if (await kernel.get(id)) await kernel.remove(id);
      }
    }
  });
});
