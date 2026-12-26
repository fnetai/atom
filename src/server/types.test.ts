// T1 to T13: what a type makes the atoms of it keep, asked of the requests about atoms, by a
// user the test chooses. T14 is the kernel's (contract/rules/types.ts); T15 is that the seed
// and the server's own writes are not asked, which every other test of the server keeps.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Atom, Id, Json, JsonObject } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";

const log: Log = { info: () => {}, error: () => {} };

let atom: Started;
let kernel: Kernel;
let types: Atom;
let work: Atom;
const users: Record<string, Id> = {};

async function ask(method: string, path: string, as: string | undefined, body?: unknown): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { host: `localhost:${atom.port}` };
  if (as !== undefined) headers["x-test-as"] = users[as]!;
  if (body !== undefined) headers["content-type"] = "application/json";
  const answer = await fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await answer.text();
  return { status: answer.status, body: text === "" ? null : JSON.parse(text) };
}

/** A type made by the administrator's request, as T10 asks it. */
async function makeType(name: string, doc: JsonObject = {}, config: JsonObject | null = null): Promise<{ status: number; body: any }> {
  return ask("POST", "/api/v1/atoms", "root", { parent_id: types.id, doc: { name, type: "atom.type", ...doc }, ...(config === null ? {} : { config }) });
}

async function make(parent: Atom | Id | null, doc: JsonObject, config?: JsonObject, as = "root"): Promise<{ status: number; body: any }> {
  const parent_id = parent === null ? null : typeof parent === "string" ? parent : parent.id;
  return ask("POST", "/api/v1/atoms", as, { parent_id, doc, ...(config === undefined ? {} : { config }) });
}

beforeAll(async () => {
  let guestId: Id;
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, {
    askedBy: req => {
      const as = req.headers.get("x-test-as");
      return as === null ? { user: guestId, how: "guest" } : { user: as, how: "token" };
    },
  });
  kernel = atom.kernel;
  guestId = (await kernel.byUrn("user/guest"))!.id;
  users.root = (await kernel.byUrn("user/root"))!.id;
  types = (await kernel.byUrn("types"))!;
  work = await kernel.create({ parent_id: null, doc: { name: "work", type: "atom.folder" } });
  // An editor who may make and read in `work`, and nothing else.
  users.editor = (await kernel.create({ parent_id: (await kernel.byUrn("users"))!.id, doc: { name: "editor@atom.test", type: "atom.user" } })).id;
  const role = await kernel.create({ parent_id: (await kernel.byUrn("roles"))!.id, doc: { name: "editing", type: "atom.role" } });
  for (const permission of ["atom.get", "atom.list", "atom.create", "atom.edit"]) await kernel.create({ parent_id: role.id, doc: { name: (await kernel.byUrn(`permission/${permission}`))!.id, type: "atom.role.permission" } });
  const list = await kernel.create({ parent_id: (await kernel.byUrn("rbac"))!.id, doc: { name: work.id, type: "atom.rbac" } });
  await kernel.create({ parent_id: list.id, doc: { name: users.editor, type: "atom.rbac.user", role_id: role.id } });
  // The administrators own `work`, as they own what a request makes (W21).
  await kernel.create({ parent_id: list.id, doc: { name: (await kernel.byUrn("group/administrators"))!.id, type: "atom.rbac.group", role_id: (await kernel.byUrn("role/owner"))!.id } });
});

afterAll(async () => {
  await atom.stop();
});

describe("server: the types", () => {
  test("T1 an atom's type is one there is; T12 its name and the permissions are asked first; T13 the refusal says the type", async () => {
    expect(await make(work, { name: "x", type: "no.such.type" })).toEqual({ status: 400, body: { error: "type.unknown", type: "no.such.type" } });
    // T12: a doc without a name is still atom.name_required, and what may not be done still permission.denied.
    expect((await make(work, { type: "no.such.type" })).body.error).toBe("atom.name_required");
    // So is a config that is not one (R13), and one too large.
    expect((await make(work, { name: "x", type: "no.such.type" }, "x" as never)).body.error).toBe("input.invalid");
    expect((await make(work, { name: "x", type: "no.such.type" }, { big: "x".repeat(1_100_000) })).body.error).toBe("atom.too_large");
    expect((await make((await kernel.byUrn("system"))!.id, { name: "x", type: "no.such.type" }, undefined, "editor")).body.error).toBe("atom.not_found");
    const outside = await kernel.create({ parent_id: null, doc: { name: "outside-t1", type: "atom.folder" } });
    expect((await make(outside, { name: "x", type: "no.such.type" }, undefined, "editor")).status).toBe(404);
    // Seen but not to be made in: the permission is what is answered, not the type.
    const looking = await kernel.create({ parent_id: (await kernel.byUrn("roles"))!.id, doc: { name: "looking-t1", type: "atom.role" } });
    await kernel.create({ parent_id: looking.id, doc: { name: (await kernel.byUrn("permission/atom.get"))!.id, type: "atom.role.permission" } });
    const seen = await kernel.create({ parent_id: null, doc: { name: "seen-t1", type: "atom.folder" } });
    const seenList = await kernel.create({ parent_id: (await kernel.byUrn("rbac"))!.id, doc: { name: seen.id, type: "atom.rbac" } });
    await kernel.create({ parent_id: seenList.id, doc: { name: users.editor!, type: "atom.rbac.user", role_id: looking.id } });
    expect((await make(seen, { name: "x", type: "no.such.type" }, undefined, "editor")).body).toEqual({ error: "permission.denied", permission: "atom.create" });
    // A type there is, but not right under `types`, is no type; nor one that is not well formed.
    await kernel.create({ parent_id: work.id, doc: { name: "t1.elsewhere", type: "atom.type" } });
    expect((await make(work, { name: "x", type: "t1.elsewhere" })).body.error).toBe("type.unknown");
    await kernel.create({ parent_id: types.id, doc: { name: "t1.broken", type: "atom.type", paths: [{ name: "x", type: "no-kind" }] } });
    expect((await make(work, { name: "x", type: "t1.broken" })).body.error).toBe("type.unknown");
    // A change of the doc of an atom whose type is not there asks it too.
    const orphan = await kernel.create({ parent_id: work.id, doc: { name: "orphan", type: "t1.gone" } });
    expect((await ask("PATCH", `/api/v1/atoms/${orphan.id}`, "root", { doc: { ...orphan.doc, note: "x" } })).body).toEqual({ error: "type.unknown", type: "t1.gone" });
  });

  test("T3 T4 a field a type names is there unless optional, and of its kind, found among own keys and never in a list", async () => {
    expect((await makeType("t3.note", { paths: [{ name: "title", type: "string" }, { name: "meta.count", type: "number", optional: true }, { name: "on", type: "bool", optional: true }, { name: "tags", type: "list", optional: true }, { name: "more", type: "object", optional: true }] })).status).toBe(201);
    expect(await make(work, { name: "a", type: "t3.note" })).toEqual({ status: 400, body: { error: "type.refused", rule: "T3", field: "title" } });
    expect((await make(work, { name: "b", type: "t3.note", title: null })).body).toMatchObject({ rule: "T3", field: "title" });
    expect((await make(work, { name: "c", type: "t3.note", title: "ok" })).status).toBe(201);
    for (const [field, value] of [["title", 7], ["on", "yes"], ["tags", {}], ["more", []]] as [string, Json][]) {
      expect([field, (await make(work, { name: `k-${field}`, type: "t3.note", title: "t", [field]: value })).body]).toEqual([field, { error: "type.refused", rule: "T4", field }]);
    }
    expect((await make(work, { name: "d", type: "t3.note", title: "t", meta: { count: "many" } })).body).toMatchObject({ rule: "T4", field: "meta.count" });
    // A path that meets a list, or anything but an object, finds nothing: the optional field is not there.
    expect((await make(work, { name: "e", type: "t3.note", title: "t", meta: [{ count: "many" }] })).status).toBe(201);
    expect((await make(work, { name: "f", type: "t3.note", title: "t", meta: "text" })).status).toBe(201);
    // Nor does a path go into a list by its places.
    expect((await makeType("t4.first", { paths: [{ name: "items.0", type: "string" }] })).status).toBe(201);
    expect((await make(work, { name: "i", type: "t4.first", items: ["x"] })).body).toMatchObject({ rule: "T3", field: "items.0" });
    // Own keys only: a name a JSON object has from elsewhere is not there.
    expect((await makeType("t4.proto", { paths: [{ name: "constructor", type: "object" }] })).status).toBe(201);
    expect((await make(work, { name: "g", type: "t4.proto" })).body).toMatchObject({ rule: "T3", field: "constructor" });
    // A field a type does not name is free.
    expect((await make(work, { name: "h", type: "t3.note", title: "t", anything: { at: "all" } })).status).toBe(201);
  });

  test("T5 a reference holds the id of an atom there is, of its type or one extending it, asked whatever the asker may see", async () => {
    expect((await makeType("t5.target")).status).toBe(201);
    expect((await makeType("t5.special", { extends: "t5.target" })).status).toBe(201);
    expect((await makeType("t5.pointer", { paths: [{ name: "to", type: "t5.target", ref: true }, { name: "any", type: "atom", ref: true, optional: true }] })).status).toBe(201);
    const target = (await make(work, { name: "target", type: "t5.target" })).body;
    const special = (await make(work, { name: "special", type: "t5.special" })).body;
    expect((await make(work, { name: "p1", type: "t5.pointer", to: target.id })).status).toBe(201);
    expect((await make(work, { name: "p2", type: "t5.pointer", to: special.id, any: work.id })).status).toBe(201);
    // No atom, or one of another type: one answer, which does not tell them apart.
    const missing = await make(work, { name: "p3", type: "t5.pointer", to: "not-an-id" });
    const other = await make(work, { name: "p4", type: "t5.pointer", to: work.id });
    expect(missing.body).toEqual({ error: "type.refused", rule: "T5", field: "to" });
    expect(other.body).toEqual(missing.body);
    // Asked whether or not the asker may see what it names: the editor sees nothing outside `work`.
    const hidden = await kernel.create({ parent_id: null, doc: { name: "hidden", type: "t5.target" } });
    expect((await make(work, { name: "p5", type: "t5.pointer", to: hidden.id }, undefined, "editor")).status).toBe(201);
  });

  test("T2 a type extends one other; its paths, its validations and its count are the extended one's too; a chain ends within eight", async () => {
    expect((await makeType("t2.base", { paths: [{ name: "base", type: "string" }] }, { validations: [{ type: "count", count: 2, scope: "global" }] })).status).toBe(201);
    expect((await makeType("t2.more", { extends: "t2.base", paths: [{ name: "more", type: "string" }] })).status).toBe(201);
    expect((await make(work, { name: "m1", type: "t2.more", more: "m" })).body).toMatchObject({ rule: "T3", field: "base" });
    expect((await make(work, { name: "m1", type: "t2.more", more: "m", base: "b" })).status).toBe(201);
    // The count of the base counts the atoms of the types that extend it.
    expect((await make(work, { name: "b1", type: "t2.base", base: "b" })).status).toBe(201);
    expect((await make(work, { name: "b2", type: "t2.base", base: "b" })).body).toEqual({ error: "type.refused", rule: "T7", type: "t2.base" });
    expect((await make(work, { name: "m2", type: "t2.more", more: "m", base: "b" })).body).toEqual({ error: "type.refused", rule: "T7", type: "t2.base" });
    // A chain that comes back on itself, or goes past eight, is refused when it is written.
    expect((await makeType("t2.self", { extends: "t2.self" })).body).toMatchObject({ error: "type.refused", rule: "T2" });
    let below = "t2.c0";
    expect((await makeType(below)).status).toBe(201);
    for (let i = 1; i <= 8; i++) {
      expect([i, (await makeType(`t2.c${i}`, { extends: below })).status]).toEqual([i, 201]);
      below = `t2.c${i}`;
    }
    expect((await makeType("t2.c9", { extends: below })).body).toMatchObject({ rule: "T2" });
    // Nor does a change of a type make another's chain longer: t2.c1 cannot come to extend more.
    const c1 = (await kernel.child(types.id, "t2.c1"))!;
    expect((await makeType("t2.top")).status).toBe(201);
    expect((await ask("PATCH", `/api/v1/atoms/${(await kernel.child(types.id, "t2.c0"))!.id}`, "root", { doc: { name: "t2.c0", type: "atom.type", extends: "t2.top" } })).body).toMatchObject({ rule: "T2" });
    expect(c1.doc.extends).toBe("t2.c0");
    // A type extended in a loop by what T15 does not ask adds nothing past the loop.
    expect((await make(work, { name: "deep", type: below })).status).toBe(201);
  });

  test("T6 an atom lies where its type and its parent let it; an atom's own childs narrows; a move and a type change are asked", async () => {
    expect((await makeType("t6.box")).status).toBe(201);
    expect((await makeType("t6.leaf", {}, { validations: [{ type: "type", parents: [{ name: "t6.box" }] }] })).status).toBe(201);
    expect((await ask("PATCH", `/api/v1/atoms/${(await kernel.child(types.id, "t6.box"))!.id}`, "root", { doc: { name: "t6.box", type: "atom.type" }, config: { validations: [{ type: "type", childs: [{ name: "t6.leaf" }] }] } })).status).toBe(200);
    const box = (await make(work, { name: "box", type: "t6.box" })).body;
    expect((await make(work, { name: "leaf", type: "t6.leaf" })).body).toEqual({ error: "type.refused", rule: "T6", type: "t6.leaf" });
    expect((await make(null, { name: "leaf-root", type: "t6.leaf" })).body).toMatchObject({ rule: "T6" });
    const leaf = (await make(box, { name: "leaf", type: "t6.leaf" })).body;
    expect(leaf.parent_id).toBe(box.id);
    expect((await make(box, { name: "folder", type: "atom.folder" })).body).toEqual({ error: "type.refused", rule: "T6", type: "atom.folder" });
    // A move is asked where the atom would lie.
    expect((await ask("POST", `/api/v1/atoms/${leaf.id}/move`, "root", { parent_id: work.id })).body).toMatchObject({ rule: "T6" });
    // An atom says for itself which children it holds, narrowing its type's.
    const narrow = (await make(work, { name: "narrow", type: "atom.folder" }, { validations: [{ type: "type", childs: [{ name: "t6.box" }] }] })).body;
    expect((await make(narrow.id, { name: "plain", type: "atom" })).body).toMatchObject({ rule: "T6", type: "atom" });
    expect((await make(narrow.id, { name: "box", type: "t6.box" })).status).toBe(201);
    // A type change is asked of the atom's children: box holds a leaf, which lies under a box only.
    expect((await ask("PATCH", `/api/v1/atoms/${box.id}`, "root", { doc: { name: "box", type: "atom.folder" } })).body).toMatchObject({ rule: "T6", type: "atom.folder" });
    // And past a hundred types of children, no type change at all.
    const crowded = await kernel.create({ parent_id: work.id, doc: { name: "crowded", type: "atom.folder" } });
    for (let i = 0; i < 101; i++) await kernel.create({ parent_id: crowded.id, doc: { name: `c${i}`, type: `t6.kind${i}` } });
    expect((await ask("PATCH", `/api/v1/atoms/${crowded.id}`, "root", { doc: { name: "crowded", type: "atom" } })).body).toMatchObject({ rule: "T6" });
  });

  test("T7 a count is over the whole store, and a type change into it is counted", async () => {
    expect((await makeType("t7.one", {}, { validations: [{ type: "count", count: 1, scope: "global" }] })).status).toBe(201);
    expect((await make(work, { name: "first", type: "t7.one" })).status).toBe(201);
    const elsewhere = await kernel.create({ parent_id: work.id, doc: { name: "t7-elsewhere", type: "atom.folder" } });
    expect((await make(elsewhere, { name: "second", type: "t7.one" })).body).toEqual({ error: "type.refused", rule: "T7", type: "t7.one" });
    const plain = (await make(work, { name: "plain7", type: "atom" })).body;
    expect((await ask("PATCH", `/api/v1/atoms/${plain.id}`, "root", { doc: { name: "plain7", type: "t7.one" } })).body).toMatchObject({ rule: "T7" });
  });

  test("T8 a change asks the whole doc it then has; an atom already there is not refused until a change asks it; a move asks only where it lies", async () => {
    expect((await makeType("t8.thing")).status).toBe(201);
    const thing = (await make(work, { name: "thing", type: "t8.thing" })).body;
    // The type comes to name a field the atom does not have.
    const type = (await kernel.child(types.id, "t8.thing"))!;
    expect((await ask("PATCH", `/api/v1/atoms/${type.id}`, "root", { doc: { name: "t8.thing", type: "atom.type", paths: [{ name: "title", type: "string" }] } })).status).toBe(200);
    // Still there, and moved without being asked its fields.
    expect(await kernel.get(thing.id)).not.toBeNull();
    const shelf = await kernel.create({ parent_id: work.id, doc: { name: "shelf", type: "atom.folder" } });
    expect((await ask("POST", `/api/v1/atoms/${thing.id}/move`, "root", { parent_id: shelf.id })).status).toBe(200);
    // A change of another field asks the whole doc: refused until it brings the title.
    expect((await ask("PATCH", `/api/v1/atoms/${thing.id}`, "root", { doc: { name: "thing", type: "t8.thing", note: "x" } })).body).toMatchObject({ rule: "T3", field: "title" });
    expect((await ask("PATCH", `/api/v1/atoms/${thing.id}`, "root", { doc: { name: "thing", type: "t8.thing", note: "x", title: "now" } })).status).toBe(200);
    // A change of the config asks it too.
    expect((await ask("PATCH", `/api/v1/atoms/${thing.id}`, "root", { config: { paths: [{ name: "extra", type: "string" }] } })).body).toMatchObject({ rule: "T3", field: "extra" });
  });

  test("T9 the type of an atom may change, to a type there is, asked as if made", async () => {
    expect((await makeType("t9.titled", { paths: [{ name: "title", type: "string" }] })).status).toBe(201);
    const plain = (await make(work, { name: "plain9", type: "atom" })).body;
    expect((await ask("PATCH", `/api/v1/atoms/${plain.id}`, "root", { doc: { name: "plain9", type: "no.such" } })).body.error).toBe("type.unknown");
    expect((await ask("PATCH", `/api/v1/atoms/${plain.id}`, "root", { doc: { name: "plain9", type: "t9.titled" } })).body).toMatchObject({ rule: "T3" });
    expect((await ask("PATCH", `/api/v1/atoms/${plain.id}`, "root", { doc: { name: "plain9", type: "t9.titled", title: "t" } })).status).toBe(200);
  });

  test("T10 a type is well formed when written, and one in use or named keeps its name, its place and its type", async () => {
    for (const [label, doc, config] of [
      ["a kind it does not know", { paths: [{ name: "x", type: "text" }] }, null],
      ["a reference to no type", { paths: [{ name: "x", type: "no.type", ref: true }] }, null],
      ["a name with an empty part", { paths: [{ name: "a..b", type: "string" }] }, null],
      ["a flag that is not true or false", { paths: [{ name: "x", type: "string", optional: "yes" }] }, null],
      ["extends no type", { extends: "no.type" }, null],
      ["more than a hundred paths", { paths: Array.from({ length: 101 }, (_, i) => ({ name: `f${i}`, type: "string" })) }, null],
      ["a count of none", {}, { validations: [{ type: "count", count: 0, scope: "global" }] }],
      ["a count past a thousand", {}, { validations: [{ type: "count", count: 1001, scope: "global" }] }],
      ["a count not global", {}, { validations: [{ type: "count", count: 1, scope: "local" }] }],
      ["childs of no type", {}, { validations: [{ type: "type", childs: [{ name: "no.type" }] }] }],
      ["a validation of no shape", {}, { validations: [{ type: "unique" }] }],
      ["a doc past 64 KiB", { big: "x".repeat(70_000) }, null],
    ] as [string, JsonObject, JsonObject | null][]) {
      expect([label, (await makeType(`t10.bad-${label.replace(/\W+/g, "-")}`, doc, config)).body]).toMatchObject([label, { error: "type.refused" }]);
    }
    // A type that atoms are of keeps its name, its place, its type, and stays.
    expect((await makeType("t10.used")).status).toBe(201);
    const used = (await kernel.child(types.id, "t10.used"))!;
    expect((await make(work, { name: "one", type: "t10.used" })).status).toBe(201);
    expect((await ask("PATCH", `/api/v1/atoms/${used.id}`, "root", { doc: { name: "t10.renamed", type: "atom.type" } })).body).toEqual({ error: "type.refused", rule: "T10", type: "t10.used" });
    expect((await ask("PATCH", `/api/v1/atoms/${used.id}`, "root", { doc: { name: "t10.used", type: "atom.folder" } })).body).toMatchObject({ rule: "T10" });
    expect((await ask("POST", `/api/v1/atoms/${used.id}/move`, "root", { parent_id: work.id })).body).toMatchObject({ rule: "T10" });
    expect((await ask("DELETE", `/api/v1/atoms/${used.id}`, "root")).body).toMatchObject({ rule: "T10" });
    // So does one another type names.
    expect((await makeType("t10.named")).status).toBe(201);
    expect((await makeType("t10.naming", { paths: [{ name: "n", type: "t10.named", ref: true, optional: true }] })).status).toBe(201);
    expect((await ask("DELETE", `/api/v1/atoms/${(await kernel.child(types.id, "t10.named"))!.id}`, "root")).body).toMatchObject({ rule: "T10", type: "t10.named" });
    // A type nothing uses or names may go.
    expect((await makeType("t10.free")).status).toBe(201);
    expect((await ask("DELETE", `/api/v1/atoms/${(await kernel.child(types.id, "t10.free"))!.id}`, "root")).status).toBe(200);
    // An atom that becomes a type by a move is asked as one.
    const outside = await kernel.create({ parent_id: work.id, doc: { name: "t10.moved", type: "atom.type", extends: "no.type" } });
    expect((await ask("POST", `/api/v1/atoms/${outside.id}/move`, "root", { parent_id: types.id })).body).toMatchObject({ rule: "T10" });
    // An atom's own config is asked when it is written: childs only, each a type there is.
    expect((await make(work, { name: "own1", type: "atom.folder" }, { validations: [{ type: "type", parents: [{ name: "atom.folder" }] }] })).body).toMatchObject({ rule: "T10", field: "config.validations" });
    expect((await make(work, { name: "own2", type: "atom.folder" }, { validations: [{ type: "type", childs: [{ name: "no.type" }] }] })).body).toMatchObject({ rule: "T10" });
    expect((await make(work, { name: "own3", type: "atom.folder" }, { paths: [{ name: "x", type: "text" }] })).body).toMatchObject({ rule: "T10", field: "config.paths" });
    // At most a thousand types.
    const room = 1000 - (await kernel.children(types.id, { limit: 1000 })).atoms.filter(a => a.type === "atom.type").length;
    for (let i = 0; i < room; i++) await kernel.create({ parent_id: types.id, doc: { name: `t10.filler${i}`, type: "atom.type" } });
    expect((await makeType("t10.one-too-many")).body).toMatchObject({ rule: "T10" });
    for (let i = 0; i < room; i++) await kernel.remove((await kernel.child(types.id, `t10.filler${i}`))!.id);
  });

  test("T11 Atom's own types keep their name, place and type; atom and atom.type are not changed at all", async () => {
    const user = (await kernel.byUrn("type/atom.user"))!;
    expect((await ask("PATCH", `/api/v1/atoms/${user.id}`, "root", { doc: { ...user.doc, name: "atom.person" } })).body).toEqual({ error: "atom.kept" });
    expect((await ask("POST", `/api/v1/atoms/${user.id}/move`, "root", { parent_id: work.id })).body.error).toBe("atom.kept");
    expect((await ask("DELETE", `/api/v1/atoms/${(await kernel.byUrn("type/atom.user.totp"))!.id}`, "root")).body.error).toBe("atom.kept");
    // What it says may change, as any type's.
    expect((await ask("PATCH", `/api/v1/atoms/${user.id}`, "root", { doc: { ...user.doc, paths: [{ name: "off", type: "bool", optional: true }] } })).status).toBe(200);
    for (const urn of ["type/atom", "type/atom.type"]) {
      const base = (await kernel.byUrn(urn))!;
      expect([urn, (await ask("PATCH", `/api/v1/atoms/${base.id}`, "root", { doc: { ...base.doc, note: "x" } })).body.error]).toEqual([urn, "atom.kept"]);
    }
  });

  test("A49 the administrators rename a user's directory to put it away: its name is not asked as a reference", async () => {
    const people = (await kernel.byUrn("users"))!;
    const made = await make(people, { name: "leaving@atom.test", type: "atom.user" });
    expect(made.status).toBe(201);
    const directory = (await kernel.child((await kernel.byUrn("userdirs"))!.id, made.body.id))!;
    expect((await ask("PATCH", `/api/v1/atoms/${directory.id}`, "root", { doc: { ...directory.doc, name: "put-away" } })).status).toBe(200);
  });

  test("T7 T10 every type is read, to the end of the pages of types, however large they are; T10 a list of validations has at most ten entries", async () => {
    const big = "x".repeat(60_000);
    for (let i = 0; i < 70; i++) await kernel.create({ parent_id: types.id, doc: { name: `pg.pad${String(i).padStart(2, "0")}`, type: "atom.type", pad: big }, config: { pad: big } });
    try {
      // Named by a type on a later page, a type stays.
      expect((await makeType("pg.base")).status).toBe(201);
      expect((await makeType("zz.pg.child", { extends: "pg.base" })).status).toBe(201);
      expect((await ask("DELETE", `/api/v1/atoms/${(await kernel.child(types.id, "pg.base"))!.id}`, "root")).body).toMatchObject({ rule: "T10", type: "pg.base" });
      // A count counts the atoms of a type that extends it, on a later page.
      expect((await makeType("pg.count", {}, { validations: [{ type: "count", count: 1, scope: "global" }] })).status).toBe(201);
      expect((await makeType("zz.pg.sub", { extends: "pg.count" })).status).toBe(201);
      expect((await make(work, { name: "sub", type: "zz.pg.sub" })).status).toBe(201);
      expect((await make(work, { name: "counted", type: "pg.count" })).body).toMatchObject({ rule: "T7", type: "pg.count" });
      // An atom's own config names a type on a later page.
      expect((await make(work, { name: "naming", type: "atom.folder" }, { validations: [{ type: "type", childs: [{ name: "zz.pg.sub" }] }] })).status).toBe(201);
    } finally {
      for (let i = 0; i < 70; i++) await kernel.remove((await kernel.child(types.id, `pg.pad${String(i).padStart(2, "0")}`))!.id);
    }
    const eleven = Array.from({ length: 11 }, () => ({ type: "type", childs: [{ name: "atom" }] }));
    expect((await make(work, { name: "many", type: "atom.folder" }, { validations: eleven })).body).toMatchObject({ rule: "T10", field: "config.validations" });
    expect((await makeType("pg.many", {}, { validations: eleven })).body).toMatchObject({ rule: "T10" });
  });

  test("T6 asking where an atom lies reads each type once: the most an atom may say is asked quickly", async () => {
    // A chain of eight, each with a hundred references to many types, and a folder whose own ten lists name a hundred types each.
    for (let i = 0; i < 100; i++) await kernel.create({ parent_id: types.id, doc: { name: `q.t${i}`, type: "atom.type" } });
    let below: string | null = null;
    for (let i = 0; i <= 8; i++) {
      const paths = Array.from({ length: 100 }, (_, j) => ({ name: `r${j}`, type: `q.t${j}`, ref: true, optional: true }));
      await kernel.create({ parent_id: types.id, doc: { name: `q.h${i}`, type: "atom.type", paths, ...(below === null ? {} : { extends: below }) } });
      below = `q.h${i}`;
    }
    const lists = Array.from({ length: 10 }, () => ({ type: "type", childs: [...Array.from({ length: 99 }, (_, j) => ({ name: `q.t${j}` })), { name: "q.h8" }] }));
    const holder = (await make(work, { name: "quick", type: "atom.folder" }, { validations: lists })).body;
    const began = performance.now();
    expect((await make(holder.id, { name: "leaf", type: "q.h8" })).status).toBe(201);
    expect(performance.now() - began).toBeLessThan(1000);
  });

  test("T2 T7 T8 T10 T11 T12 what each sentence says, one case each", async () => {
    // T7: a count of two takes two, not three; a type change within the counted chain adds nothing.
    expect((await makeType("g.base", {}, { validations: [{ type: "count", count: 2, scope: "global" }] })).status).toBe(201);
    expect((await makeType("g.more", { extends: "g.base" })).status).toBe(201);
    const one = (await make(work, { name: "g1", type: "g.base" })).body;
    expect((await make(work, { name: "g2", type: "g.more" })).status).toBe(201);
    expect((await make(work, { name: "g3", type: "g.base" })).body).toMatchObject({ rule: "T7", type: "g.base" });
    expect((await ask("PATCH", `/api/v1/atoms/${one.id}`, "root", { doc: { name: "g1", type: "g.more" } })).status).toBe(200);
    expect((await makeType("g.three", {}, { validations: [{ type: "count", count: 3, scope: "global" }] })).status).toBe(201);
    for (let i = 0; i < 3; i++) expect((await make(work, { name: `three${i}`, type: "g.three" })).status).toBe(201);
    expect((await make(work, { name: "three3", type: "g.three" })).body).toMatchObject({ rule: "T7", type: "g.three" });
    // T2: paths come through a chain of more than one `extends`; `atom`'s too, for every type.
    expect((await makeType("g.a", { paths: [{ name: "deep", type: "string" }] })).status).toBe(201);
    expect((await makeType("g.b", { extends: "g.a" })).status).toBe(201);
    expect((await makeType("g.c", { extends: "g.b" })).status).toBe(201);
    expect((await make(work, { name: "c", type: "g.c" })).body).toMatchObject({ rule: "T3", field: "deep" });
    expect((await make(work, { name: "sys", type: "atom.folder", system: "yes" })).body).toMatchObject({ rule: "T4", field: "system" });
    // T2: eight `extends` past an explicit `atom`, `atom` not counted.
    let below = "atom";
    for (let i = 0; i <= 8; i++) {
      expect([i, (await makeType(`g.e${i}`, { extends: below })).status]).toEqual([i, 201]);
      below = `g.e${i}`;
    }
    expect((await makeType("g.e9", { extends: below })).body).toMatchObject({ rule: "T2" });
    // T2: a loop written by what T15 does not ask does not refuse a type that has nothing to do with it.
    await kernel.create({ parent_id: types.id, doc: { name: "g.loop1", type: "atom.type", extends: "g.loop2" } });
    await kernel.create({ parent_id: types.id, doc: { name: "g.loop2", type: "atom.type", extends: "g.loop1" } });
    expect((await makeType("g.unrelated")).status).toBe(201);
    // T8: what an atom says for itself is asked when written, not again with each change of the doc.
    const own = (await make(work, { name: "own", type: "atom.folder" }, { validations: [{ type: "type", childs: [{ name: "g.goes" }] }] })).body;
    expect(own).toMatchObject({ error: "type.refused", rule: "T10", field: "config.validations" });
    await kernel.create({ parent_id: types.id, doc: { name: "g.goes", type: "atom.type" } });
    const keeps = (await make(work, { name: "keeps", type: "atom.folder" }, { validations: [{ type: "type", childs: [{ name: "g.goes" }] }] })).body;
    await kernel.remove((await kernel.child(types.id, "g.goes"))!.id);
    expect((await ask("PATCH", `/api/v1/atoms/${keeps.id}`, "root", { doc: { name: "keeps", type: "atom.folder", note: "x" } })).status).toBe(200);
    // T8: a change of an atom's own childs does not ask its children again.
    const holder = (await make(work, { name: "holder", type: "atom.folder" })).body;
    expect((await make(holder.id, { name: "plain", type: "atom.folder" })).status).toBe(201);
    expect((await ask("PATCH", `/api/v1/atoms/${holder.id}`, "root", { config: { validations: [{ type: "type", childs: [{ name: "t6.box" }] }] } })).status).toBe(200);
    // T6: a type change asks the parent, and the children against what the new type holds.
    const lone = (await make(work, { name: "lone", type: "atom" })).body;
    expect((await ask("PATCH", `/api/v1/atoms/${lone.id}`, "root", { doc: { name: "lone", type: "t6.leaf" } })).body).toMatchObject({ rule: "T6", type: "t6.leaf" });
    const parentOfFolder = (await make(work, { name: "pf", type: "atom.folder" })).body;
    await make(parentOfFolder.id, { name: "inner", type: "atom.folder" });
    expect((await ask("PATCH", `/api/v1/atoms/${parentOfFolder.id}`, "root", { doc: { name: "pf", type: "t6.box" } })).body).toMatchObject({ rule: "T6", type: "t6.box" });
    // T6: a type atom's validations are about its atoms, not the type atom's own children.
    expect((await make((await kernel.child(types.id, "t6.box"))!.id, { name: "a-place", type: "atom.folder" })).status).toBe(201);
    // T10: an atom that becomes a type by changing its type is asked as one; caps of config and names.
    const becoming = await kernel.create({ parent_id: types.id, doc: { name: "g.becoming", type: "atom.folder" } });
    expect((await ask("PATCH", `/api/v1/atoms/${becoming.id}`, "root", { doc: { name: "g.becoming", type: "atom.type", extends: "no.type" } })).body).toMatchObject({ rule: "T10" });
    expect((await makeType("g.bigconfig", {}, { big: "x".repeat(70_000) })).body).toMatchObject({ rule: "T10" });
    expect((await makeType("g.manynames", {}, { validations: [{ type: "type", childs: Array.from({ length: 101 }, () => ({ name: "atom" })) }] })).body).toMatchObject({ rule: "T10" });
    // T10: a type a type names in its childs or parents stays.
    expect((await makeType("g.held")).status).toBe(201);
    expect((await makeType("g.holder", {}, { validations: [{ type: "type", childs: [{ name: "g.held" }] }] })).status).toBe(201);
    expect((await ask("DELETE", `/api/v1/atoms/${(await kernel.child(types.id, "g.held"))!.id}`, "root")).body).toMatchObject({ rule: "T10", type: "g.held" });
    // T11: Atom's own type keeps its type.
    const user = (await kernel.byUrn("type/atom.user"))!;
    expect((await ask("PATCH", `/api/v1/atoms/${user.id}`, "root", { doc: { ...user.doc, type: "atom.folder" } })).body.error).toBe("atom.kept");
    // T12: a change, a move and a removal answer what may not be done before what the types say.
    const seen = (await kernel.children(null, { limit: 1000 })).atoms.find(a => a.name === "seen-t1")!;
    const odd = await kernel.create({ parent_id: seen.id, doc: { name: "odd", type: "g.nothing" } });
    expect((await ask("PATCH", `/api/v1/atoms/${odd.id}`, "editor", { doc: { name: "odd", type: "g.nothing", x: 1 } })).body).toEqual({ error: "permission.denied", permission: "atom.edit" });
    expect((await ask("POST", `/api/v1/atoms/${odd.id}/move`, "editor", { parent_id: work.id })).body.error).toBe("permission.denied");
    // A move the types would refuse too (into a box that holds leaves only) answers the permission first.
    const leafBox = (await make(work, { name: "leaf-box", type: "t6.box" })).body;
    expect((await ask("POST", `/api/v1/atoms/${odd.id}/move`, "editor", { parent_id: leafBox.id })).body.error).toBe("permission.denied");
    // T12: on a change too, the config is read (R13) before the types.
    const odd2 = await kernel.create({ parent_id: work.id, doc: { name: "odd2", type: "g.nothing" } });
    expect((await ask("PATCH", `/api/v1/atoms/${odd2.id}`, "root", { config: "x" })).body.error).toBe("input.invalid");
    // T10: an atom's own config is asked when a change writes it.
    expect((await ask("PATCH", `/api/v1/atoms/${keeps.id}`, "root", { config: { validations: [{ type: "type", parents: [{ name: "atom.folder" }] }] } })).body).toMatchObject({ rule: "T10", field: "config.validations" });
    expect((await ask("DELETE", `/api/v1/atoms/${odd.id}`, "editor")).body.error).toBe("permission.denied");
  });
});
