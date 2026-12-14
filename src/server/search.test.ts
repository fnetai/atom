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
import { readSettings } from "./settings";
import { start, type Started } from "./start";

const log: Log = { info: () => {}, error: () => {} };
const S = "/api/v1/search";

type Answer = { status: number; headers: Headers; body: any };

let atom: Started;
let kernel: Kernel;
let root: Id;
let alice: Id;
let work: Id;

const tested = (req: Request): Asker => {
  const as = req.headers.get("x-test-as");
  if (as === null) return { user: kernel.byUrn("user/guest")!.id, how: "guest" };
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
  atom = await start(readSettings({ ATOM_STORE: ":memory:", ATOM_PORT: "0" }), log, { askedBy: tested });
  kernel = atom.kernel;
  root = kernel.byUrn("user/root")!.id;
  alice = kernel.create({ parent_id: kernel.byUrn("users")!.id, doc: { name: "alice@atom.test", type: "atom.user" } }).id;
  // alice may get what is in `work`; `private` is no one's she may see. Root, an administrator, sees both.
  const role = kernel.create({ parent_id: kernel.byUrn("roles")!.id, doc: { name: "finder", type: "atom.role" } });
  kernel.create({ parent_id: role.id, doc: { name: kernel.byUrn("permission/atom.get")!.id, type: "atom.role.permission" } });
  work = kernel.create({ parent_id: null, doc: { name: "work", type: "atom.folder" } }).id;
  const hidden = kernel.create({ parent_id: null, doc: { name: "private", type: "atom.folder" } }).id;
  for (const [place, users] of [
    [work, [alice, root]],
    [hidden, [root]],
  ] as const) {
    const list = kernel.create({ parent_id: kernel.byUrn("rbac")!.id, doc: { name: place, type: "atom.rbac" } });
    for (const user of users) kernel.create({ parent_id: list.id, doc: { name: user, type: "atom.rbac.user", role_id: role.id } });
  }
  const year = kernel.create({ parent_id: work, doc: { name: "2026", type: "atom.folder" } }).id;
  for (const name of ["Quarterly Report", "Işık Ölçümleri"]) kernel.create({ parent_id: year, doc: { name, type: "atom" } });
  kernel.create({ parent_id: hidden, doc: { name: "Quarterly Secrets", type: "atom" } });
  // A plain atom below a system folder: a token that does not name system.get may not get its way.
  kernel.create({ parent_id: kernel.byUrn("system")!.id, doc: { name: "Nested Report", type: "atom" } });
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
    expect(report).toMatchObject({ name: "Quarterly Report", type: "atom", names: ["work", "2026", "Quarterly Report"] });
    expect(report.path).toHaveLength(3);
    expect(report.path[0]).toBe(work);
    expect(Object.keys(report).sort()).toEqual(["id", "name", "names", "path", "type"]);
  });

  test("SC10 only what the one who asks may see; the root sees more", async () => {
    expect(await names("quarterly")).toEqual(["Quarterly Report"]);
    expect(await names("quarterly", root)).toEqual(["Quarterly Report", "Quarterly Secrets"]);
  });

  test("SC8 SC10 UX9 in one's own directory: found though user.directories may not be got, its way from the directory, by a session and by a token of one's own; root's directory, a system atom, still asks system.get of a token", async () => {
    // alice's directory, made with alice as a request makes one (A48): an atom.user.directory under user.directories.
    const directories = kernel.byUrn("userdirs")!.id;
    const mine = kernel.create({ parent_id: directories, doc: { name: alice, type: "atom.user.directory" } }).id;
    const list = kernel.create({ parent_id: kernel.byUrn("rbac")!.id, doc: { name: mine, type: "atom.rbac" } });
    kernel.create({ parent_id: list.id, doc: { name: alice, type: "atom.rbac.user", role_id: kernel.child(kernel.byUrn("roles")!.id, "finder")!.id } });
    const notes = kernel.create({ parent_id: mine, doc: { name: "zebra notes", type: "atom.folder" } }).id;
    const plan = kernel.create({ parent_id: notes, doc: { name: "zebra plan", type: "atom" } }).id;
    const found = (await ask({ q: "zebra plan" }, as(alice))).body.atoms;
    expect(found).toEqual([{ id: plan, name: "zebra plan", type: "atom", path: [mine, notes, plan], names: [alice, "zebra notes", "zebra plan"] }]);
    // A token of hers that names atom.get and no atoms finds it too, without system.get.
    expect((await ask({ q: "zebra plan" }, { as: alice, token: { permissions: ["atom.get"] } })).body.atoms.map((atom: { id: Id }) => atom.id)).toEqual([plan]);
    // A request cannot name where to start: anything else in the body is refused.
    expect((await ask({ q: "zebra plan", from: kernel.byUrn("system")!.id }, as(alice))).status).toBe(400);
    // Root's directory is marked system in the seed: it is itself asked, so a token without system.get finds nothing in it.
    const rootsOwn = kernel.byUrn("userdir/root")!.id;
    kernel.create({ parent_id: rootsOwn, doc: { name: "zebra of root", type: "atom" } });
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
    for (const body of [{}, { q: "" }, { q: "   " }, { q: "x".repeat(101) }, { q: "a\u0000b" }, { q: "ab", limit: 0 }, { q: "ab", limit: 51 }, { q: "ab", limit: 1.5 }, { q: "ab", more: 1 }, { q: 5 }, [], "q"]) {
      expect([body, (await ask(body, as(alice))).body]).toEqual([body, { error: "input.invalid" }]);
    }
    expect((await ask(null, { ...as(alice), raw: "{" })).body).toEqual({ error: "input.invalid" });
    expect((await ask({ q: "a".repeat(70 * 1024) }, as(alice))).status).toBe(413);
    expect((await ask({ q: "r", limit: 1 }, as(root))).body.atoms).toHaveLength(1);
    // Asked another way than POST: the request is not there that way.
    expect((await ask(undefined, { ...as(alice), method: "GET" })).status).toBe(405);
  });
});

describe("an index made wrong answers no secret (SC10)", () => {
  test("SC10 a name of a secret folder's atom that got into the index is not answered, to an administrator either", async () => {
    const folder = mkdtempSync(join(tmpdir(), "atom-search-"));
    try {
      const file = join(folder, "atom.db");
      const other = await start(readSettings({ ATOM_STORE: file, ATOM_PORT: "0", ATOM_KEY_FILE: join(folder, "atom.key") }), log, { askedBy: tested });
      try {
        const k = other.kernel;
        const session = k.create({ parent_id: k.byUrn("sessions")!.id, doc: { name: "a1b2c3d4e5f60718", type: "atom" } });
        // As a wrong index would hold it: a key of its name.
        const db = new Database(file);
        db.run("insert into name_key (word, key, id) values (0, 'a1b2c3d4e5f60718', ?)", [session.id]);
        db.close();
        const rootOf = k.byUrn("user/root")!.id;
        expect(k.findAs(rootOf, "atom.get", "a1b2c3d4").atoms.map(found => found.id)).toContain(session.id);
        const headers = { host: `localhost:${other.port}`, "content-type": "application/json", "x-test-as": rootOf, "x-test-session": "s", "x-atom-guard": guardOf(other.gate.key, "s") };
        const answered = await (await fetch(`http://127.0.0.1:${other.port}${S}`, { method: "POST", headers, body: JSON.stringify({ q: "a1b2c3d4" }) })).json();
        expect(answered).toEqual({ atoms: [], more: false });
      } finally {
        await other.stop();
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
