// G1 to G15, G22 and G23 (the-registry.md): what the registry's requests answer, asked by
// users the test chooses. What a version's files are (G16 to G21) is asked in files.test.ts.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Atom, Id } from "../../contract/model";
import type { Kernel, ReadTx, WriteTx } from "../kernel/kernel";
import type { Scope } from "./asker";
import { VERSIONS_AT_MOST } from "./registry/places";
import type { Log } from "./serve";
import { standingAskers } from "./testing/askers";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";

const log: Log = { info: () => {}, error: () => {} };
const R = "/api/v1/registry";

let atom: Started;
let kernel: Kernel;
let registry: Atom;
const users: Record<string, Id> = {};
const roles: Record<string, Id> = {};

type Answer = { status: number; body: any };

/** A request as a user (none: the guest), with a token's scope when one is given (A33). */
async function ask(method: string, path: string, as?: string, body?: unknown, token?: Partial<Scope>): Promise<Answer> {
  const headers: Record<string, string> = { host: `localhost:${atom.port}` };
  if (as !== undefined) headers["x-test-as"] = users[as]!;
  if (token !== undefined) headers["x-test-token"] = JSON.stringify(token);
  if (body !== undefined) headers["content-type"] = "application/json";
  const answer = await fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await answer.text();
  return { status: answer.status, body: text === "" ? null : JSON.parse(text) };
}

const publish = (name: string, version: string, as: string | undefined, body: unknown = { kind: "fnet.flow" }, token?: Partial<Scope>) =>
  ask("PUT", `${R}/${name}/${version}`, as, body, token);
const read = (name: string, what: string, as?: string, token?: Partial<Scope>) => ask("GET", `${R}/${name}/${encodeURIComponent(what)}`, as, undefined, token);
const can = async (name: string, as?: string, token?: Partial<Scope>) => (await ask("GET", `${R}/${name}/can`, as, undefined, token)).body;

/** A grant, made as the server makes its own: a list for the atom when it has none, and the grant in it. */
async function grant(on: Atom | Id, to: Id, role: string, kind: "user" | "group" = "user"): Promise<Atom> {
  const id = typeof on === "string" ? on : on.id;
  const lists = (await kernel.byUrn("rbac"))!;
  let list = await kernel.child(lists.id, id);
  if (list === null) {
    list = await kernel.create({ parent_id: lists.id, doc: { name: id, type: "atom.rbac" } });
    await kernel.create({ parent_id: list.id, doc: { name: (await kernel.byUrn("group/administrators"))!.id, type: "atom.rbac.group", role_id: roles.owner! } });
  }
  return kernel.create({ parent_id: list.id, doc: { name: to, type: `atom.rbac.${kind}`, role_id: roles[role]! } });
}

const scopeOf = (name: string) => kernel.child(registry.id, name);
const entryOf = async (scope: string, name: string) => kernel.child((await scopeOf(scope))!.id, name);
const versionOf = async (scope: string, name: string, version: string) => kernel.child((await entryOf(scope, name))!.id, version);

beforeAll(async () => {
  let guestId: Id;
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, {
    askedBy: standingAskers(() => atom.kernel, req => {
      const as = req.headers.get("x-test-as");
      if (as === null) return { user: guestId, how: "guest" };
      const token = req.headers.get("x-test-token");
      // A session, to ask what a change with one carries (W11).
      if (req.headers.get("x-test-session") !== null) return { user: as, how: "session", session: "a-session" };
      if (token === null) return { user: as, how: "token" };
      const said = JSON.parse(token) as Partial<Scope>;
      return { user: as, how: "token", scope: { token: "a-token", permissions: said.permissions ?? [], atoms: said.atoms ?? null } };
    }),
  });
  kernel = atom.kernel;
  guestId = (await kernel.byUrn("user/guest"))!.id;
  users.root = (await kernel.byUrn("user/root"))!.id;
  registry = (await kernel.byUrn("registry"))!;
  const usersFolder = (await kernel.byUrn("users"))!.id;
  for (const name of ["alice", "bob", "carol", "dave", "erin", "frank"]) users[name] = (await kernel.create({ parent_id: usersFolder, doc: { name: `${name}@atom.test`, type: "atom.user" } })).id;
  roles.owner = (await kernel.byUrn("role/owner"))!.id;
  roles.publisher = (await kernel.byUrn("role/publisher"))!.id;
  // The seed's other roles hold nothing: a role that reads, and one that reads and edits.
  const rolesFolder = (await kernel.byUrn("roles"))!.id;
  for (const [role, permissions] of [["reader", ["atom.get"]], ["editor", ["atom.get", "atom.edit"]], ["creator", ["atom.create"]]] as const) {
    const made = await kernel.create({ parent_id: rolesFolder, doc: { name: `registry-test-${role}`, type: "atom.role" } });
    for (const permission of permissions) await kernel.create({ parent_id: made.id, doc: { name: (await kernel.byUrn(`permission/${permission}`))!.id, type: "atom.role.permission" } });
    roles[role] = made.id;
  }
  // G8: who else may make a scope is a grant of role/publisher on `registry`: alice and carol.
  await grant(registry, users.alice!, "publisher");
  await grant(registry, users.carol!, "publisher");
});

afterAll(async () => {
  await atom.stop();
});

describe("server: the registry", () => {
  test("the seed has the registry, its types and the role that makes scopes", async () => {
    expect(registry.parent_id).toBeNull();
    expect({ type: registry.type, system: registry.system }).toEqual({ type: "registry", system: false });
    const types = (await kernel.byUrn("types"))!;
    for (const kind of ["fnet.flow", "fnet.node", "fnet.form", "fnet.package", "fnet.resource"]) {
      // G2, G23: a kind extends registry.entry, its versions' type registry.version, and both are Atom's own.
      expect((await kernel.child(types.id, kind))!.doc.extends).toBe("registry.entry");
      expect((await kernel.child(types.id, `${kind}.version`))!.doc.extends).toBe("registry.version");
      expect((await kernel.byUrn(`type/${kind}`))!.name).toBe(kind);
      expect((await kernel.byUrn(`type/${kind}.version`))!.name).toBe(`${kind}.version`);
    }
    for (const type of ["registry", "registry.scope", "registry.entry", "registry.version", "registry.mark"]) expect((await kernel.byUrn(`type/${type}`))!.name).toBe(type);
    // The old layout is gone: no service and no scope type for each kind.
    expect(await kernel.child(types.id, "fnet.flow.service")).toBeNull();
    expect(await kernel.child(types.id, "fnet.flow.scope")).toBeNull();
    expect(await kernel.byUrn("service/fnet.flow")).toBeNull();
    // G8: role/publisher holds atom.create and atom.get, and nothing else.
    const held = await Promise.all((await kernel.children(roles.publisher!, { limit: 100 })).atoms.map(async held => (await kernel.get(held.name))!.name));
    expect(held.sort()).toEqual(["atom.create", "atom.get"]);
    // The administrators own `registry`.
    expect(await kernel.can(users.root!, "atom.share", registry.id)).toBe(true);
    expect(await kernel.can(users.alice!, "atom.share", registry.id)).toBe(false);
    expect(await kernel.can(users.bob!, "atom.get", registry.id)).toBe(false);
  });

  test("G1 a name is @scope/name, of a few characters, read after its percent-encoding is taken off once; look-alike scopes are one", async () => {
    expect((await publish("@g1/one", "1.0.0", "alice")).status).toBe(201);
    // The parts of a name: lower case, digits, `-`, `.`, `_`, beginning with a letter or a digit, 1 to 64 bytes.
    const long = "a".repeat(64);
    expect((await publish(`@${long}/${long}`, "1.0.0", "alice")).status).toBe(201);
    for (const bad of ["g1/one", "@G1/one", "@g1/One", `@${long}a/one`, `@g1/${long}a`, "@-g1/one", "@g1/_one", "@g1/o%20ne", "@g1/on%C3%A9", "@@g1/one", "@g1/o:ne"]) {
      expect({ bad, ...(await publish(bad, "1.0.0", "alice")) }).toEqual({ bad, status: 400, body: { error: "input.invalid" } });
      expect({ bad, status: (await ask("GET", `${R}/${bad}`, "alice")).status }).toEqual({ bad, status: 400 });
      expect({ bad, status: (await ask("GET", `${R}/${bad}/can`, "alice")).status }).toEqual({ bad, status: 400 });
    }
    expect((await ask("PUT", `${R}/g1`, "alice")).body).toEqual({ error: "input.invalid" });
    // Percent-encoding is taken off once: %40 is @, and %2540 is not.
    expect((await read("%40g1/one", "1.0.0", "alice")).status).toBe(200);
    expect((await ask("GET", `${R}/%2540g1/one/1.0.0`, "alice")).status).toBe(400);
    // The scope's atom is named with its @, the entry by its name, under it.
    expect((await scopeOf("@g1"))!.type).toBe("registry.scope");
    expect((await entryOf("@g1", "one"))!.type).toBe("fnet.flow");
    // Two scopes that are the same without their `-`, `.` and `_` are one scope: the second is taken, whoever asks.
    expect((await ask("PUT", `${R}/@my-scope`, "alice")).status).toBe(201);
    for (const alike of ["@myscope", "@my.scope", "@my_scope", "@m-y-s.c_ope"]) {
      expect({ alike, ...(await ask("PUT", `${R}/${alike}`, "carol")) }).toEqual({ alike, status: 409, body: { error: "atom.name_taken" } });
      expect({ alike, ...(await publish(`${alike}/x`, "1.0.0", "carol")) }).toEqual({ alike, status: 409, body: { error: "atom.name_taken" } });
      expect(await scopeOf(alike)).toBeNull();
    }
    expect((await scopeOf("@my-scope"))!.urn).toBe("registry/myscope");
    // A name is one entry of one kind: a flow and a node do not share it.
    expect((await publish("@g1/one", "2.0.0", "alice", { kind: "fnet.node" })).body).toEqual({ error: "registry.kind_mismatch" });
  });

  test("G3 a version is a semantic version, exact", async () => {
    for (const good of ["0.0.0", "1.3.0-rc.1", "999999999999999.0.0", "1.0.0-0", "1.0.0-a.b.c.d.e.f.g.h.i.j", "1.0.0-alpha-1.x-y", "1.0.0-0a"]) {
      expect({ good, status: (await publish("@g3/exact", good, "alice")).status }).toEqual({ good, status: 201 });
      // The version's atom is named as it is written.
      expect((await versionOf("@g3", "exact", good))!.name).toBe(good);
    }
    const bad = ["1.2", "1", "v1.2.3", "1.2.3+build", "1.2.3-rc+build", "01.2.3", "1.02.3", "1.2.03", "1.2.3-RC", "1.2.3-01", "1.2.3-", "1.2.3-a..b", "1.2.3-a_b", "1000000000000000.0.0", "1.0.0-a.b.c.d.e.f.g.h.i.j.k", `1.0.0-${"a".repeat(59)}`, "1.2.3 ", "1.2.x", "latest"];
    for (const version of bad) {
      expect({ version, ...(await publish("@g3/exact", encodeURIComponent(version), "alice")) }).toEqual({ version, status: 400, body: { error: "input.invalid" } });
      expect({ version, status: (await ask("PUT", `${R}/@g3/exact/${encodeURIComponent(version)}/yanked`, "alice", { yanked: true })).status }).toEqual({ version, status: 400 });
    }
    // 64 bytes is a version; one more is not.
    expect((await publish("@g3/exact", `1.0.0-${"a".repeat(58)}`, "alice")).status).toBe(201);
  });

  test("G4 publishing is one request, and whole", async () => {
    const before = (await kernel.children(registry.id, { limit: 1000 })).atoms.length;
    const made = await publish("@g4/login", "1.2.3", "alice", { kind: "fnet.flow", doc: { runtime: "bun", entries: { library: { esm: "dist/index.js" } }, list: [1, "two", null] } });
    expect(made.status).toBe(201);
    const scope = (await scopeOf("@g4"))!;
    const entry = (await entryOf("@g4", "login"))!;
    const version = (await versionOf("@g4", "login", "1.2.3"))!;
    // G12: what is answered of each.
    expect(made.body).toEqual({
      scope: { id: scope.id, name: "@g4" },
      entry: { id: entry.id, name: "login", kind: "fnet.flow" },
      version: { id: version.id, version: "1.2.3", doc: { runtime: "bun", entries: { library: { esm: "dist/index.js" } }, list: [1, "two", null] }, files: {}, yanked: false, withdrawn: false, runs: false, published_at: version.created_at, published_by: users.alice },
    });
    // The version's atom: named by the version, of the type <kind>.version, its doc what was said and what Atom sets.
    expect(version.doc).toEqual({ runtime: "bun", entries: { library: { esm: "dist/index.js" } }, list: [1, "two", null], name: "1.2.3", type: "fnet.flow.version", files: {} });
    expect({ scope: scope.created_by, entry: entry.created_by, version: version.created_by }).toEqual({ scope: users.alice!, entry: users.alice!, version: users.alice! });
    expect((await kernel.children(registry.id, { limit: 1000 })).atoms.length).toBe(before + 1);
    // A key of any name is a key: `__proto__` is kept, answered, and the same when sent again (G6).
    const odd = JSON.parse('{"doc":{"__proto__":{"x":1},"constructor":"c","k":2}}');
    expect((await publish("@g4/login", "1.2.5", "alice", odd)).status).toBe(201);
    const oddRead = await fetch(`http://127.0.0.1:${atom.port}${R}/@g4/login/1.2.5`, { headers: { host: `localhost:${atom.port}`, "x-test-as": users.alice! } });
    expect(await oddRead.text()).toContain('"doc":{"__proto__":{"x":1},"constructor":"c","k":2}');
    expect((await publish("@g4/login", "1.2.5", "alice", odd)).status).toBe(200);
    expect((await publish("@g4/login", "1.2.5", "alice", { doc: { constructor: "c", k: 2 } })).body).toEqual({ error: "version.exists" });
    // Without a doc, a version says nothing of itself.
    expect((await publish("@g4/login", "1.2.4", "alice", {})).body.version.doc).toEqual({});
    // What Atom sets, and `system`, a doc may not hold; nor is a body anything but kind, doc and files.
    for (const key of ["name", "type", "files", "yanked", "withdrawn", "runs", "system"]) {
      expect({ key, ...(await publish("@g4/login", "2.0.0", "alice", { doc: { [key]: "x" } })) }).toEqual({ key, status: 400, body: { error: "input.invalid" } });
    }
    for (const body of [{ doc: [] }, { doc: "x" }, { doc: null }, { kind: 5 }, { kind: "" }, { kind: null }, { files: [] }, { files: { build: "sha256-ABC" } }, { files: { source: `sha256-${"a".repeat(64)}` } }, { contains: ["build"] }]) {
      expect({ said: body, ...(await publish("@g4/login", "2.0.0", "alice", body)) }).toEqual({ said: body, status: 400, body: { error: "input.invalid" } } as never);
    }
    // W9: a body is JSON, and at most 2.5 MiB.
    expect((await publish("@g4/login", "2.0.0", "alice", { doc: { big: "x".repeat(2_700_000) } })).body).toEqual({ error: "atom.too_large" });
    const plain = await fetch(`http://127.0.0.1:${atom.port}${R}/@g4/login/2.0.0`, { method: "PUT", headers: { host: `localhost:${atom.port}`, "x-test-as": users.alice! }, body: "{}" });
    expect(plain.status).toBe(400);
    expect(await versionOf("@g4", "login", "2.0.0")).toBeNull();
    // Refused, it leaves nothing: neither the scope nor the entry it would have made on the way.
    expect((await publish("@g4-nothing/x", "1.0.0", "alice", { kind: "no.such.kind" })).body).toEqual({ error: "registry.kind_unknown" });
    expect(await scopeOf("@g4-nothing")).toBeNull();
    expect((await publish("@g4/nothing", "1.0.0", "alice", { kind: "fnet.flow", files: { build: `sha256-${"a".repeat(64)}` } })).body).toEqual({ error: "files.unknown" });
    expect(await entryOf("@g4", "nothing")).toBeNull();
    // A scope alone: 201, and 200 when it is there and may be got; nothing is made twice.
    const alone = await ask("PUT", `${R}/@g4-alone`, "alice");
    expect(alone).toEqual({ status: 201, body: { scope: { id: (await scopeOf("@g4-alone"))!.id, name: "@g4-alone" } } });
    expect(await ask("PUT", `${R}/@g4-alone`, "alice")).toEqual({ status: 200, body: alone.body });
    // One that is there and may not be got is asked as one that is not there (G7): who may make scopes is told, last, that the name is taken; who may not, what they would be told of a new name.
    expect(await ask("PUT", `${R}/@g4-alone`, "carol")).toEqual({ status: 409, body: { error: "atom.name_taken" } });
    expect((await ask("PUT", `${R}/@g4-alone`, "bob")).status).toBe(404);
    expect((await ask("PUT", `${R}/@g4-never-made`, "bob")).status).toBe(404);
  });

  test("G5 an entry keeps its kind, and has at most ten thousand versions", async () => {
    // The first version says the kind and makes the entry of it.
    expect((await publish("@g5/keeps", "1.0.0", "alice", {})).body).toEqual({ error: "input.invalid" });
    expect(await scopeOf("@g5")).toBeNull();
    expect((await publish("@g5/keeps", "1.0.0", "alice", { kind: "fnet.node" })).status).toBe(201);
    expect((await entryOf("@g5", "keeps"))!.type).toBe("fnet.node");
    // A later one may leave it out, or say it again; one that says another is refused.
    expect((await publish("@g5/keeps", "1.0.1", "alice", {})).body.entry.kind).toBe("fnet.node");
    expect((await versionOf("@g5", "keeps", "1.0.1"))!.type).toBe("fnet.node.version");
    expect((await publish("@g5/keeps", "1.0.2", "alice", { kind: "fnet.node" })).status).toBe(201);
    expect(await publish("@g5/keeps", "1.0.3", "alice", { kind: "fnet.flow" })).toEqual({ status: 409, body: { error: "registry.kind_mismatch" } });
    // What is no kind is said before what is another kind.
    expect((await publish("@g5/keeps", "1.0.3", "alice", { kind: "atom.folder" })).body).toEqual({ error: "registry.kind_unknown" });
    // One version more than ten thousand.
    const entry = (await entryOf("@g5", "keeps"))!;
    await kernel.transaction(async tx => {
      for (let i = 3; i < VERSIONS_AT_MOST - 1; i++) await tx.create({ parent_id: entry.id, doc: { name: `0.0.${i}`, type: "fnet.node.version", files: {} } });
    });
    expect((await can("@g5/keeps", "alice")).publish).toBe(true);
    expect((await publish("@g5/keeps", "9.0.0", "alice", {})).status).toBe(201);
    expect(await publish("@g5/keeps", "9.0.1", "alice", {})).toEqual({ status: 409, body: { error: "atom.too_many" } });
    // G7: a version that is there is said before an entry that is full.
    expect(await publish("@g5/keeps", "9.0.0", "alice", { doc: { other: true } })).toEqual({ status: 409, body: { error: "version.exists" } });
    expect((await can("@g5/keeps", "alice")).publish).toBe(false);
    // The same publish of one that is there is still answered (G6), and a range still reads the highest.
    expect((await publish("@g5/keeps", "9.0.0", "alice", {})).status).toBe(200);
    expect((await read("@g5/keeps", "*", "alice")).body.version.version).toBe("9.0.0");
  }, 60_000);

  test("G6 a version is published once, and the same publish may be sent again", async () => {
    const doc = { runtime: "bun", entries: { library: { esm: "a.js", cjs: "a.cjs" } }, tags: ["a", "b"] };
    const first = await publish("@g6/once", "1.0.0", "alice", { kind: "fnet.flow", doc });
    expect(first.status).toBe(201);
    const revision = (await versionOf("@g6", "once", "1.0.0"))!.revision;
    // The same kind or none, a doc equal as JSON values (keys in any order), the same files: 200, with the version, and nothing changes.
    const again = await publish("@g6/once", "1.0.0", "alice", { doc: { tags: ["a", "b"], entries: { library: { cjs: "a.cjs", esm: "a.js" } }, runtime: "bun" } });
    expect(again).toEqual({ status: 200, body: first.body });
    expect((await publish("@g6/once", "1.0.0", "alice", { kind: "fnet.flow", doc, files: {} })).status).toBe(200);
    expect((await versionOf("@g6", "once", "1.0.0"))!.revision).toBe(revision);
    // Anything else is version.exists: another doc, a list in another order, another kind, a field more, a field fewer.
    for (const other of [{ doc: { ...doc, runtime: "rust" } }, { doc: { ...doc, tags: ["b", "a"] } }, { doc: { ...doc, more: 1 } }, { doc: { runtime: "bun" } }, { doc: {} }, {}]) {
      expect({ other, ...(await publish("@g6/once", "1.0.0", "alice", other)) }).toEqual({ other, status: 409, body: { error: "version.exists" } } as never);
    }
    expect((await publish("@g6/once", "1.0.0", "alice", { kind: "fnet.node", doc })).body).toEqual({ error: "registry.kind_mismatch" });
    expect((await versionOf("@g6", "once", "1.0.0"))!.doc.runtime).toBe("bun");
    // The same files: a version that holds an archive (made here as the registry will make one) is the same publish only with its digest.
    const held = `sha256-${"c".repeat(64)}`;
    await kernel.create({ parent_id: (await entryOf("@g6", "once"))!.id, doc: { name: "1.1.0", type: "fnet.flow.version", files: { build: { digest: held, size: 10, count: 1 } } } }, users.alice!);
    const withFiles = await publish("@g6/once", "1.1.0", "alice", { files: { build: held } });
    expect(withFiles.status).toBe(200);
    expect(withFiles.body.version.files).toEqual({ build: { digest: held, size: 10, count: 1 } });
    expect((await publish("@g6/once", "1.1.0", "alice", {})).body).toEqual({ error: "version.exists" });
    expect((await publish("@g6/once", "1.1.0", "alice", { files: {} })).body).toEqual({ error: "version.exists" });
    // Other files, which are not waiting, are refused before it is said that the version is there (G7).
    expect((await publish("@g6/once", "1.1.0", "alice", { files: { build: `sha256-${"d".repeat(64)}` } })).body).toEqual({ error: "files.unknown" });
    expect((await publish("@g6/once", "1.0.0", "alice", { doc, files: { build: held } })).body).toEqual({ error: "files.unknown" });
    // It is answered with the version as it is now: taken back since.
    expect((await ask("PUT", `${R}/@g6/once/1.0.0/yanked`, "alice", { yanked: true })).status).toBe(200);
    expect((await publish("@g6/once", "1.0.0", "alice", { doc })).body.version.yanked).toBe(true);
    // Who may publish into an entry may get its versions (G9): another owner who sends the same publish is answered the same.
    await grant((await scopeOf("@g6"))!, users.carol!, "owner");
    expect((await publish("@g6/once", "1.0.0", "carol", { doc })).status).toBe(200);
    expect(await publish("@g6/once", "1.0.0", "carol", { doc: { guess: "wrong" } })).toEqual({ status: 409, body: { error: "version.exists" } });
  });

  test("G4, G7 only bun and rust runtimes (or omitted runtime, meaning bun) may be published; node and others are refused 422 registry.runtime_unsupported", async () => {
    // Omitted runtime (means bun), explicit bun, and explicit rust are accepted without mutating doc.
    const omitted = await publish("@g4-rt/app", "1.0.0", "alice", { kind: "fnet.flow", doc: { tags: ["default"] } });
    expect(omitted.status).toBe(201);
    expect(omitted.body.version.doc).toEqual({ tags: ["default"] });

    const bun = await publish("@g4-rt/app", "1.0.1", "alice", { doc: { runtime: "bun" } });
    expect(bun.status).toBe(201);
    expect(bun.body.version.doc).toEqual({ runtime: "bun" });

    const rust = await publish("@g4-rt/app", "1.0.2", "alice", { doc: { runtime: "rust" } });
    expect(rust.status).toBe(201);
    expect(rust.body.version.doc).toEqual({ runtime: "rust" });

    // node, python, unknown strings, empty string, and non-strings are refused 422 with a fixed Bun rebuild hint (W5: never echoing input), leaving nothing written.
    const bad: unknown[] = ["node", "python", "deno", "BUN", "Rust", "", null, 123, true, {}, ["bun"]];
    for (const [i, runtime] of bad.entries()) {
      const answered = await publish("@g4-rt/rejected", `1.0.${i}`, "alice", { kind: "fnet.flow", doc: { runtime } });
      expect({ runtime, status: answered.status, error: answered.body.error }).toEqual({ runtime, status: 422, error: "registry.runtime_unsupported" });
      expect(Object.keys(answered.body).sort()).toEqual(["error", "hint"]);
      expect(typeof answered.body.hint).toBe("string");
      expect((answered.body.hint as string).toLowerCase()).toContain("bun");
      expect((answered.body.hint as string).toLowerCase()).not.toContain("python");
      expect((answered.body.hint as string).toLowerCase()).not.toContain("deno");
    }
    expect(await entryOf("@g4-rt", "rejected")).toBeNull();

    // G7 order: malformed body/files/digest (400 input.invalid) precedes runtime check (422),
    // and runtime check precedes store visibility/permissions/version.exists so unauthorized callers learn nothing of the store.
    expect(await publish("@g4-rt/app", "1.0.0", "alice", { doc: { runtime: "node" }, files: { build: "bad" } })).toEqual({ status: 400, body: { error: "input.invalid" } } as never);
    expect((await publish("@g4-rt/app", "1.0.0", "bob", { doc: { runtime: "node" } })).status).toBe(422);
    expect((await publish("@g4-rt/app", "1.0.0", "alice", { doc: { runtime: "node" } })).status).toBe(422);
  });

  test("G7 what a registry request is, is asked first; what is there, last", async () => {
    expect((await publish("@g7/order", "1.0.0", "alice")).status).toBe(201);
    const needy = await kernel.create({ parent_id: (await kernel.byUrn("types"))!.id, doc: { name: "g7.kind", type: "atom.type", extends: "registry.entry" } });
    await kernel.create({ parent_id: needy.parent_id, doc: { name: "g7.kind.version", type: "atom.type", extends: "registry.version", paths: [{ name: "title", type: "string" }] } });
    const digest = `sha256-${"b".repeat(64)}`;
    // A first version that says no kind is refused where the kind is asked, not first: who sees nothing, or may not create, is not told that the name is new.
    expect((await publish("@g7/new-name", "1.0.0", "bob", {})).body).toEqual({ error: "atom.not_found" });
    expect((await publish("@g7/new-name", "1.0.0", "alice", {})).body).toEqual({ error: "input.invalid" });
    // What the request is comes before what may be seen: bob, who sees nothing of it, is told his version is none.
    expect((await publish("@g7/order", "1.0", "bob")).body).toEqual({ error: "input.invalid" });
    expect((await publish("@g7/order", "1.0.0", "bob", { doc: { name: "x" } })).body).toEqual({ error: "input.invalid" });
    // What the path names is judged before the body is read: a version that is none, with a body too long.
    expect((await publish("@g7/order", "1.0", "alice", { doc: { big: "x".repeat(2_700_000) } })).body).toEqual({ error: "input.invalid" });
    expect((await ask("PUT", `${R}/@g7/order/1.0/yanked`, "alice", { yanked: "x".repeat(70_000) })).body).toEqual({ error: "input.invalid" });
    expect((await ask("PUT", `${R}/@g7/order/1.0.0/yanked`, "alice", { yanked: "x".repeat(70_000) })).body).toEqual({ error: "request.too_large" });
    // Then what may be seen, then the permissions: before the kind, the archive and the type.
    expect((await publish("@g7/order", "1.0.0", "bob", { kind: "no.kind", files: { build: digest } })).body).toEqual({ error: "atom.not_found" });
    await grant((await scopeOf("@g7"))!, users.dave!, "reader");
    expect((await publish("@g7/order", "1.0.0", "dave", { kind: "no.kind", files: { build: digest } })).body).toEqual({ error: "permission.denied", permission: "atom.create" });
    expect((await publish("@g7/new", "1.0.0", "dave", { kind: "no.kind" })).body).toEqual({ error: "permission.denied", permission: "atom.create" });
    expect((await publish("@g7/new", "1.0.0", "dave", {})).body).toEqual({ error: "permission.denied", permission: "atom.create" });
    // What a doc of an atom may be (R13) is asked with the type: after sight and permissions, the kind and the archive.
    const large = { doc: { big: "x".repeat(1_200_000) } };
    expect((await publish("@g7/order", "1.0.1", "bob", large)).body).toEqual({ error: "atom.not_found" });
    expect((await publish("@g7/order", "1.0.1", "dave", large)).body).toEqual({ error: "permission.denied", permission: "atom.create" });
    expect((await publish("@g7/order", "1.0.1", "alice", { kind: "no.kind", ...large })).body).toEqual({ error: "registry.kind_unknown" });
    expect((await publish("@g7/order", "1.0.1", "alice", { files: { build: digest }, ...large })).body).toEqual({ error: "files.unknown" });
    expect(await publish("@g7/order", "1.0.1", "alice", large)).toEqual({ status: 413, body: { error: "atom.too_large" } });
    // Then the kind, before the archive; the archive, before what the kind's type says.
    expect((await publish("@g7/order", "1.0.0", "alice", { kind: "no.kind", files: { build: digest } })).body).toEqual({ error: "registry.kind_unknown" });
    expect((await publish("@g7/order", "1.0.0", "alice", { kind: "fnet.node", files: { build: digest } })).body).toEqual({ error: "registry.kind_mismatch" });
    expect((await publish("@g7/typed", "1.0.0", "alice", { kind: "g7.kind", files: { build: digest } })).body).toEqual({ error: "files.unknown" });
    // What the type says, before what is there: a look-alike scope, a version that is there.
    expect((await ask("PUT", `${R}/@g7.alike`, "alice")).status).toBe(201);
    expect((await publish("@g7alike/typed", "1.0.0", "carol", { kind: "g7.kind" })).body).toEqual({ error: "type.refused", rule: "T3", field: "title" });
    expect((await publish("@g7alike/typed", "1.0.0", "carol", { kind: "g7.kind", doc: { title: "t" } })).body).toEqual({ error: "atom.name_taken" });
    expect((await publish("@g7/typed", "1.0.0", "alice", { kind: "g7.kind", doc: { title: "t" } })).status).toBe(201);
    expect((await publish("@g7/typed", "1.0.0", "alice", { doc: { title: 5 } })).body).toEqual({ error: "type.refused", rule: "T4", field: "title" });
    expect((await publish("@g7/typed", "1.0.0", "alice", { doc: { title: "another" } })).body).toEqual({ error: "version.exists" });
    // An entry that is there and may not be got is asked as one that is not there: erin, who may read the scope and
    // not publish into it, and the guest of a public scope, are answered the same for a hidden entry and for a new name.
    expect((await publish("@g7pub/hidden", "1.0.0", "alice")).status).toBe(201);
    await grant((await scopeOf("@g7pub"))!, users.erin!, "reader");
    await grant((await scopeOf("@g7pub"))!, (await kernel.byUrn("group/unauthenticated"))!.id, "reader", "group");
    await grant((await entryOf("@g7pub", "hidden"))!, users.alice!, "owner");
    for (const as of ["erin", undefined]) {
      for (const name of ["@g7pub/hidden", "@g7pub/no-such"]) {
        expect({ as, name, ...(await publish(name, "9.9.9", as, {})) }).toEqual({ as, name, status: 403, body: { error: "permission.denied", permission: "atom.create" } });
        expect({ as, name, ...(await publish(name, "1.0.0", as)) }).toEqual({ as, name, status: 403, body: { error: "permission.denied", permission: "atom.create" } });
        expect({ as, name, can: await can(name, as) }).toEqual({ as, name, can: { publish: false, runs: false } });
        expect({ as, name, status: (await read(name, "1.0.0", as)).status }).toEqual({ as, name, status: 404 });
      }
    }
    // Who may create in the scope is told, last, that the name is taken (W6): after the kind, the archive and the type.
    await grant((await scopeOf("@g7pub"))!, users.carol!, "publisher");
    expect((await publish("@g7pub/hidden", "9.9.9", "carol", {})).body).toEqual({ error: "input.invalid" });
    expect((await publish("@g7pub/hidden", "9.9.9", "carol", { kind: "no.kind" })).body).toEqual({ error: "registry.kind_unknown" });
    expect((await publish("@g7pub/hidden", "9.9.9", "carol", { kind: "g7.kind" })).body).toEqual({ error: "type.refused", rule: "T3", field: "title" });
    expect(await publish("@g7pub/hidden", "9.9.9", "carol")).toEqual({ status: 409, body: { error: "atom.name_taken" } });
    expect(await publish("@g7pub/hidden", "1.0.0", "carol")).toEqual({ status: 409, body: { error: "atom.name_taken" } });
    expect(await can("@g7pub/hidden", "carol")).toEqual({ publish: false, runs: false });
    expect(await can("@g7pub/no-such", "carol")).toEqual({ publish: true, runs: false });
    expect((await publish("@g7pub/no-such", "1.0.0", "carol")).status).toBe(201);
    // The same of a scope: erin may read `registry` and make no scope; a scope she may not get is, for her, a new name.
    await grant(registry, users.erin!, "reader");
    for (const name of ["@g7", "@g7-no-such-scope"]) {
      expect({ name, ...(await ask("PUT", `${R}/${name}`, "erin")) }).toEqual({ name, status: 403, body: { error: "permission.denied", permission: "atom.create" } });
      expect({ name, ...(await publish(`${name}/x`, "1.0.0", "erin")) }).toEqual({ name, status: 403, body: { error: "permission.denied", permission: "atom.create" } });
    }
    // No refusal tells one who may not see an entry that it, or a version of it, is there: the same answer for what is and what is not.
    for (const name of ["@g7/order", "@g7/not-there", "@g7-not-there/x"]) {
      expect({ name, body: (await publish(name, "1.0.0", "bob")).body }).toEqual({ name, body: { error: "atom.not_found" } });
      expect({ name, body: (await read(name, "1.0.0", "bob")).body }).toEqual({ name, body: { error: "atom.not_found" } });
    }
  });

  test("G8 who may publish is who may create there; the guest does not, whatever it is granted", async () => {
    // A new scope asks atom.create on `registry`, with atom.get there.
    expect((await publish("@g8/first", "1.0.0", "bob")).body).toEqual({ error: "atom.not_found" });
    expect((await ask("PUT", `${R}/@g8`, "bob")).body).toEqual({ error: "atom.not_found" });
    await grant(registry, users.dave!, "reader");
    expect((await ask("PUT", `${R}/@g8`, "dave")).body).toEqual({ error: "permission.denied", permission: "atom.create" });
    expect((await publish("@g8/first", "1.0.0", "dave")).body).toEqual({ error: "permission.denied", permission: "atom.create" });
    expect((await publish("@g8/first", "1.0.0", "alice")).status).toBe(201);
    // role/publisher on `registry` gives nothing in a scope another made: carol makes scopes, and sees nothing of alice's.
    expect((await publish("@g8/first", "1.0.1", "carol")).body).toEqual({ error: "atom.name_taken" });
    expect((await publish("@g8/second", "1.0.0", "carol")).body).toEqual({ error: "atom.name_taken" });
    expect((await scopeOf("@g8"))!.created_by).toBe(users.alice!);
    expect(await entryOf("@g8", "second")).toBeNull();
    expect((await read("@g8/first", "1.0.0", "carol")).status).toBe(404);
    expect(await kernel.can(users.carol!, "atom.share", registry.id)).toBe(false);
    // A new entry asks atom.create on its scope; a new version, on its entry.
    await grant((await scopeOf("@g8"))!, users.dave!, "reader");
    expect((await publish("@g8/second", "1.0.0", "dave")).body).toEqual({ error: "permission.denied", permission: "atom.create" });
    expect((await publish("@g8/first", "1.0.1", "dave")).body).toEqual({ error: "permission.denied", permission: "atom.create" });
    await grant((await entryOf("@g8", "first"))!, users.bob!, "publisher");
    expect((await publish("@g8/first", "1.0.1", "bob")).status).toBe(201);
    expect((await publish("@g8/second", "1.0.0", "bob")).body).toEqual({ error: "atom.not_found" });
    // With atom.get there too (W3): who may create in `registry` and not get it makes no scope, and `can` says so.
    await grant(registry, users.frank!, "creator");
    expect(await kernel.can(users.frank!, "atom.create", registry.id)).toBe(true);
    expect((await ask("PUT", `${R}/@g8-unseen`, "frank")).body).toEqual({ error: "atom.not_found" });
    expect((await publish("@g8-unseen/x", "1.0.0", "frank")).body).toEqual({ error: "atom.not_found" });
    expect(await can("@g8-unseen/x", "frank")).toEqual({ publish: false, runs: false });
    expect(await scopeOf("@g8-unseen")).toBeNull();
    // The guest publishes nothing and makes no scope, though it is granted all an owner is.
    const unauth = (await kernel.byUrn("group/unauthenticated"))!.id;
    await grant(registry, unauth, "owner", "group");
    expect((await ask("GET", `/api/v1/atoms/${registry.id}`)).status).toBe(200);
    expect((await publish("@g8-guest/x", "1.0.0", undefined)).body).toEqual({ error: "permission.denied", permission: "atom.create" });
    expect((await ask("PUT", `${R}/@g8-guest`)).body).toEqual({ error: "permission.denied", permission: "atom.create" });
    expect((await can("@g8-guest/x")).publish).toBe(false);
    expect(await scopeOf("@g8-guest")).toBeNull();
    await kernel.remove((await kernel.child((await kernel.child((await kernel.byUrn("rbac"))!.id, registry.id))!.id, unauth))!.id);
  });

  test("G9 whoever makes a scope owns it, and its grant list stays", async () => {
    expect((await publish("@g9/owned", "1.0.0", "alice")).status).toBe(201);
    const scope = (await scopeOf("@g9"))!;
    const rbac = (await kernel.byUrn("rbac"))!;
    const list = (await kernel.child(rbac.id, scope.id))!;
    const grants = (await kernel.children(list.id, { limit: 100 })).atoms.map(grant => ({ name: grant.name, type: grant.type, role: grant.doc.role_id }));
    // The user who asked, and the administrators (W21), as owners.
    expect(grants.sort((a, b) => (a.type < b.type ? -1 : 1))).toEqual([
      { name: (await kernel.byUrn("group/administrators"))!.id, type: "atom.rbac.group", role: roles.owner! },
      { name: users.alice!, type: "atom.rbac.user", role: roles.owner! },
    ]);
    // Its entries and versions are governed by that list (P21).
    expect(await kernel.governing((await versionOf("@g9", "owned", "1.0.0"))!.id)).toBe(scope.id);
    expect(await kernel.governing((await entryOf("@g9", "owned"))!.id)).toBe(scope.id);
    // The owner shares the scope: carol is an owner too, and publishes.
    expect((await ask("POST", "/api/v1/atoms", "alice", { parent_id: list.id, doc: { name: users.carol, type: "atom.rbac.user", role_id: roles.owner } })).status).toBe(201);
    expect((await publish("@g9/owned", "1.0.1", "carol")).status).toBe(201);
    // The scope's grant list stays while the scope does, whoever asks: so a scope never falls back to what `registry` grants.
    for (const as of ["alice", "carol", "root"]) expect({ as, ...(await ask("DELETE", `/api/v1/atoms/${list.id}`, as)) }).toEqual({ as, status: 409, body: { error: "grant.fixed" } });
    // The grant of the user who made the scope is changed or removed only by a member of the administrators.
    const makers = (await kernel.child(list.id, users.alice!))!;
    const carols = (await kernel.child(list.id, users.carol!))!;
    expect(await ask("DELETE", `/api/v1/atoms/${makers.id}`, "carol")).toEqual({ status: 409, body: { error: "grant.fixed" } });
    expect(await ask("PATCH", `/api/v1/atoms/${makers.id}`, "carol", { doc: { ...makers.doc, role_id: roles.reader } })).toEqual({ status: 409, body: { error: "grant.fixed" } });
    expect(await ask("DELETE", `/api/v1/atoms/${makers.id}`, "alice")).toEqual({ status: 409, body: { error: "grant.fixed" } });
    expect(await kernel.can(users.alice!, "atom.create", scope.id)).toBe(true);
    // Another's grant in that list is the owners' to change and remove, as in any list.
    expect((await ask("DELETE", `/api/v1/atoms/${carols.id}`, "alice")).status).toBe(200);
    expect((await ask("PATCH", `/api/v1/atoms/${makers.id}`, "root", { doc: { ...makers.doc, role_id: roles.editor } })).status).toBe(200);
    expect((await ask("DELETE", `/api/v1/atoms/${makers.id}`, "root")).status).toBe(200);
    // A version has no grant list of its own, and neither has a mark beside it: who may get an entry may get its versions.
    expect((await ask("PUT", `${R}/@g9/owned/1.0.0/yanked`, "root", { yanked: true })).status).toBe(200);
    for (const below of [(await versionOf("@g9", "owned", "1.0.0"))!, (await kernel.child((await entryOf("@g9", "owned"))!.id, "yanked:1.0.0"))!]) {
      expect({ below: below.name, ...(await ask("POST", "/api/v1/atoms", "root", { parent_id: rbac.id, doc: { name: below.id, type: "atom.rbac" } })) }).toEqual({ below: below.name, status: 409, body: { error: "grant.fixed" } });
      expect(await kernel.child(rbac.id, below.id)).toBeNull();
    }
    // A list made for an entry below decides for that one alone (P4): it need not name the owner.
    expect((await publish("@g9b/owned", "1.0.0", "alice")).status).toBe(201);
    const entry = (await entryOf("@g9b", "owned"))!;
    // The owner of the scope makes none for a version either.
    expect((await ask("POST", "/api/v1/atoms", "alice", { parent_id: rbac.id, doc: { name: (await versionOf("@g9b", "owned", "1.0.0"))!.id, type: "atom.rbac" } })).body).toEqual({ error: "grant.fixed" });
    const below = await ask("POST", "/api/v1/atoms", "alice", { parent_id: rbac.id, doc: { name: entry.id, type: "atom.rbac" } });
    expect(below.status).toBe(201);
    expect(await kernel.can(users.alice!, "atom.get", entry.id)).toBe(false);
    expect((await ask("DELETE", `/api/v1/atoms/${below.body.id}`, "root")).status).toBe(200);
  });

  test("G10 a program publishes with a token bound to its scope", async () => {
    expect((await publish("@g10/built", "1.0.0", "alice")).status).toBe(201);
    expect((await ask("PUT", `${R}/@g10-other`, "alice")).status).toBe(201);
    const bound = { permissions: ["atom.create", "atom.get"], atoms: [(await scopeOf("@g10"))!.id] };
    // Into its scope: a new version, a new entry.
    expect((await publish("@g10/built", "1.0.1", "alice", {}, bound)).status).toBe(201);
    expect((await publish("@g10/another", "1.0.0", "alice", { kind: "fnet.node" }, bound)).status).toBe(201);
    expect((await read("@g10/built", "^1", "alice", bound)).body.version.version).toBe("1.0.1");
    expect(await can("@g10/built", "alice", bound)).toEqual({ publish: true, runs: false });
    // Outside it, it reaches nothing: another scope of the same user, and `registry`, so it makes no scope.
    expect((await publish("@g10-other/x", "1.0.0", "alice", { kind: "fnet.flow" }, bound)).body).toEqual({ error: "atom.not_found" });
    expect((await publish("@g10-new/x", "1.0.0", "alice", { kind: "fnet.flow" }, bound)).body).toEqual({ error: "atom.not_found" });
    expect((await ask("PUT", `${R}/@g10-new`, "alice", undefined, bound)).body).toEqual({ error: "atom.not_found" });
    expect(await can("@g10-new/x", "alice", bound)).toEqual({ publish: false, runs: false });
    expect(await scopeOf("@g10-new")).toBeNull();
    // A token that names no permission to create publishes nothing where its user may.
    expect((await publish("@g10/built", "1.0.2", "alice", {}, { permissions: ["atom.get"], atoms: [(await scopeOf("@g10"))!.id] })).body).toEqual({ error: "permission.denied", permission: "atom.create" });
    // A token bound to `registry`, or to nothing, is as much as its user is there: it makes a scope.
    expect((await ask("PUT", `${R}/@g10-by-token`, "alice", undefined, { permissions: ["atom.create", "atom.get"], atoms: [registry.id] })).status).toBe(201);
    expect((await publish("@g10-unbound/x", "1.0.0", "alice", { kind: "fnet.flow" }, { permissions: ["atom.create", "atom.get"] })).status).toBe(201);
    // The owner of a scope a token made is the token's user.
    expect(await kernel.can(users.alice!, "atom.share", (await scopeOf("@g10-by-token"))!.id)).toBe(true);
  });

  test("G11 reading asks atom.get on the entry; a package is public by a grant; can says whether one could publish", async () => {
    expect((await publish("@g11/seen", "1.0.0", "alice")).status).toBe(201);
    expect((await publish("@g11/seen", "1.1.0", "alice")).status).toBe(201);
    // A version that may not be got is not there: by its number, by a range, in a list.
    for (const as of ["bob", undefined]) {
      expect((await read("@g11/seen", "1.0.0", as)).body).toEqual({ error: "atom.not_found" });
      expect((await read("@g11/seen", "*", as)).body).toEqual({ error: "atom.not_found" });
      expect((await ask("GET", `${R}/@g11/seen`, as)).body).toEqual({ error: "atom.not_found" });
    }
    // Public: `unauthenticated` is granted on it (A2). The guest reads, and still publishes nothing.
    await grant((await entryOf("@g11", "seen"))!, (await kernel.byUrn("group/unauthenticated"))!.id, "reader", "group");
    await grant((await entryOf("@g11", "seen"))!, users.alice!, "owner");
    expect((await read("@g11/seen", "^1.0.0")).body.version.version).toBe("1.1.0");
    expect((await ask("GET", `${R}/@g11/seen`)).body.versions.map((version: any) => version.version)).toEqual(["1.1.0", "1.0.0"]);
    // G12: who published is shown to whoever may read the version, the guest too.
    expect((await read("@g11/seen", "1.0.0")).body.version.published_by).toBe(users.alice!);
    expect((await ask("GET", `${R}/@g11/seen`)).body.versions.map((version: any) => version.published_by)).toEqual([users.alice!, users.alice!]);
    expect((await publish("@g11/seen", "1.2.0", undefined)).body).toEqual({ error: "permission.denied", permission: "atom.create" });
    // can: whether the one who asks could publish a new version of that name now.
    expect(await can("@g11/seen", "alice")).toEqual({ publish: true, runs: false });
    expect(await can("@g11/new-entry", "alice")).toEqual({ publish: true, runs: false });
    expect(await can("@g11-new-scope/x", "alice")).toEqual({ publish: true, runs: false });
    expect(await scopeOf("@g11-new-scope")).toBeNull();
    // It asks no permission and refuses nobody: the guest and who sees nothing are answered no, for what is there and what is not.
    for (const name of ["@g11/seen", "@g11/new-entry", "@g11-new-scope/x"]) {
      expect({ name, ...(await ask("GET", `${R}/${name}/can`)) }).toEqual({ name, status: 200, body: { publish: false, runs: false } });
      expect({ name, ...(await ask("GET", `${R}/${name}/can`, "bob")) }).toEqual({ name, status: 200, body: { publish: false, runs: false } });
    }
    // It tells what trying would: carol, who makes scopes, learns that alice's is taken, and a look-alike too.
    expect(await can("@g11/x", "carol")).toEqual({ publish: false, runs: false });
    expect(await can("@g-1.1/x", "carol")).toEqual({ publish: false, runs: false });
    expect(await can("@g11-carols/x", "carol")).toEqual({ publish: true, runs: false });
    // Who may read and not create could not.
    await grant((await scopeOf("@g11"))!, users.dave!, "reader");
    expect(await can("@g11/new-entry", "dave")).toEqual({ publish: false, runs: false });
    // F2: whether a version of that name could be let run: a member of the administrators; with a token, one that names
    // `flow.run` and reaches where the version lies or would.
    for (const name of ["@g11/seen", "@g11/new-entry", "@g11-new-scope/x"]) {
      expect({ name, runs: (await can(name, "root")).runs }).toEqual({ name, runs: true });
      expect({ name, runs: (await can(name, "root", { permissions: ["atom.get", "atom.create"] })).runs }).toEqual({ name, runs: false });
      expect({ name, runs: (await can(name, "root", { permissions: ["flow.run"] })).runs }).toEqual({ name, runs: false });
      expect({ name, runs: (await can(name, "root", { permissions: ["flow.run", "atom.get"] })).runs }).toEqual({ name, runs: true });
    }
    const entry = (await entryOf("@g11", "seen"))!.id;
    expect((await can("@g11/seen", "root", { permissions: ["flow.run", "atom.get"], atoms: [entry] })).runs).toBe(true);
    expect((await can("@g11/seen", "root", { permissions: ["flow.run", "atom.get"], atoms: [(await scopeOf("@g11"))!.id] })).runs).toBe(true);
    expect((await can("@g11/new-entry", "root", { permissions: ["flow.run", "atom.get"], atoms: [entry] })).runs).toBe(false);
    expect((await can("@g11/new-entry", "root", { permissions: ["flow.run", "atom.get"], atoms: [(await scopeOf("@g11"))!.id] })).runs).toBe(true);
    // Who is no administrator could not, whatever it may publish: alice owns the entry.
    expect(await can("@g11/seen", "alice", { permissions: ["flow.run", "atom.create", "atom.get"] })).toEqual({ publish: true, runs: false });
  });

  test("G12 what is answered of a scope, an entry and a version; of a scope that may not be got, its name and nothing else", async () => {
    expect((await publish("@g12/part", "1.0.0", "alice", { kind: "fnet.form", doc: { description: "a form" } })).status).toBe(201);
    const scope = (await scopeOf("@g12"))!;
    const entry = (await entryOf("@g12", "part"))!;
    const version = (await versionOf("@g12", "part", "1.0.0"))!;
    const whole = {
      scope: { id: scope.id, name: "@g12" },
      entry: { id: entry.id, name: "part", kind: "fnet.form" },
      version: { id: version.id, version: "1.0.0", doc: { description: "a form" }, files: {}, yanked: false, withdrawn: false, runs: false, published_at: version.created_at, published_by: users.alice },
    };
    expect((await read("@g12/part", "1.0.0", "alice")).body).toEqual(whole);
    // bob may get the entry, by a grant list of its own, and not its scope: the entry and its versions whole, the scope by its name.
    expect((await read("@g12/part", "1.0.0", "bob")).status).toBe(404);
    await grant(entry, users.bob!, "reader");
    await grant(entry, users.alice!, "owner");
    expect((await read("@g12/part", "1.0.0", "bob")).body).toEqual({ ...whole, scope: { name: "@g12" } });
    expect((await read("@g12/part", "^1", "bob")).body).toEqual({ ...whole, scope: { name: "@g12" } });
    const listed = (await ask("GET", `${R}/@g12/part`, "bob")).body;
    expect(listed).toEqual({ scope: { name: "@g12" }, entry: whole.entry, versions: [whole.version], next: null });
    expect((await ask("GET", `/api/v1/atoms/${scope.id}`, "bob")).status).toBe(404);
  });

  test("G13 an entry answers its versions, highest first, a page at a time", async () => {
    // Published out of order; the order is the precedence of semantic versions, not that of their names.
    const versions = ["1.9.0", "1.10.0", "1.10.0-rc.1", "1.10.0-rc.10", "1.10.0-rc.2", "1.10.0-alpha", "1.10.0-1", "2.0.0-0", "0.9.9", "1.10.0-rc.1.1"];
    for (const version of versions) expect((await publish("@g13/many", version, "alice")).status).toBe(201);
    const ordered = ["2.0.0-0", "1.10.0", "1.10.0-rc.10", "1.10.0-rc.2", "1.10.0-rc.1.1", "1.10.0-rc.1", "1.10.0-alpha", "1.10.0-1", "1.9.0", "0.9.9"];
    const all = await ask("GET", `${R}/@g13/many`, "alice");
    expect(all.status).toBe(200);
    expect(all.body.versions.map((version: any) => version.version)).toEqual(ordered);
    expect(all.body.next).toBeNull();
    expect({ scope: all.body.scope.name, entry: all.body.entry }).toEqual({ scope: "@g13", entry: { id: (await entryOf("@g13", "many"))!.id, name: "many", kind: "fnet.flow" } });
    // Each as G12 says.
    expect(Object.keys(all.body.versions[0]).sort()).toEqual(["doc", "files", "id", "published_at", "published_by", "runs", "version", "withdrawn", "yanked"]);
    // A page at a time: `next` is the version to ask after, and null at the end.
    const read: string[] = [];
    let after: string | null = null;
    let pages = 0;
    do {
      const page: Answer = await ask("GET", `${R}/@g13/many?limit=3${after === null ? "" : `&after=${encodeURIComponent(after)}`}`, "alice");
      expect(page.body.versions.length).toBeLessThanOrEqual(3);
      read.push(...page.body.versions.map((version: any) => version.version));
      after = page.body.next;
      pages++;
    } while (after !== null);
    expect({ read, pages }).toEqual({ read: ordered, pages: 4 });
    // A page that ends with the list says so at once.
    expect((await ask("GET", `${R}/@g13/many?limit=10`, "alice")).body.next).toBeNull();
    expect((await ask("GET", `${R}/@g13/many?limit=9`, "alice")).body.next).toBe("1.9.0");
    // `after` begins below that version, whether or not it is there.
    expect((await ask("GET", `${R}/@g13/many?after=1.10.0-rc.1&limit=2`, "alice")).body.versions.map((version: any) => version.version)).toEqual(["1.10.0-alpha", "1.10.0-1"]);
    expect((await ask("GET", `${R}/@g13/many?after=1.9.5`, "alice")).body.versions.map((version: any) => version.version)).toEqual(["1.9.0", "0.9.9"]);
    expect((await ask("GET", `${R}/@g13/many?after=0.0.1`, "alice")).body).toMatchObject({ versions: [], next: null });
    // 20 unless said; a limit from 1 to 100; an `after` that is a version.
    for (const bad of ["limit=0", "limit=101", "limit=1.5", "limit=x", "limit=", "limit=01", "after=1.0", "after=latest", "after="]) {
      expect({ bad, ...(await ask("GET", `${R}/@g13/many?${bad}`, "alice")) }).toEqual({ bad, status: 400, body: { error: "input.invalid" } });
    }
    expect((await ask("GET", `${R}/@g13/many?limit=100`, "alice")).status).toBe(200);
    const entry = (await entryOf("@g13", "many"))!;
    await kernel.transaction(async tx => {
      for (let i = 0; i < 25; i++) await tx.create({ parent_id: entry.id, doc: { name: `0.1.${i}`, type: "fnet.flow.version", files: {} } });
    });
    const unsaid = (await ask("GET", `${R}/@g13/many`, "alice")).body;
    expect({ length: unsaid.versions.length, next: unsaid.next }).toEqual({ length: 20, next: "0.1.15" });
    // An entry without versions the asker may get, and one that is not there.
    expect((await ask("GET", `${R}/@g13/none`, "alice")).status).toBe(404);
    // A taken back version is listed, and says so.
    expect((await ask("PUT", `${R}/@g13/many/1.10.0/yanked`, "alice", { yanked: true })).status).toBe(200);
    expect((await ask("GET", `${R}/@g13/many?limit=2`, "alice")).body.versions.map((version: any) => [version.version, version.yanked])).toEqual([["2.0.0-0", false], ["1.10.0", true]]);
  });

  test("G13 a page holds at most what a page of atoms does (H19)", async () => {
    expect((await publish("@g13b/large", "1.0.0", "alice")).status).toBe(201);
    const entry = (await entryOf("@g13b", "large"))!;
    const big = "x".repeat(1_000_000);
    await kernel.transaction(async tx => {
      for (let i = 1; i <= 12; i++) await tx.create({ parent_id: entry.id, doc: { name: `2.0.${i}`, type: "fnet.flow.version", files: {}, yanked: false, withdrawn: false, big } });
    });
    const first = (await ask("GET", `${R}/@g13b/large?limit=100`, "alice")).body;
    expect(first.versions.map((version: any) => version.version)).toEqual(["2.0.12", "2.0.11", "2.0.10", "2.0.9", "2.0.8", "2.0.7", "2.0.6", "2.0.5"]);
    expect(first.next).toBe("2.0.5");
    const second = (await ask("GET", `${R}/@g13b/large?limit=100&after=${first.next}`, "alice")).body;
    expect({ versions: second.versions.map((version: any) => version.version), next: second.next }).toEqual({ versions: ["2.0.4", "2.0.3", "2.0.2", "2.0.1", "1.0.0"], next: null });

  }, 60_000);

  test("G14 a range gives the highest version that satisfies it", async () => {
    for (const version of ["1.0.0", "1.2.0", "1.2.3", "1.3.0-rc.1", "2.0.0", "2.1.0-beta.1", "0.5.0"]) expect((await publish("@g14/ranged", version, "alice")).status).toBe(201);
    const given = async (range: string) => {
      const answer = await read("@g14/ranged", range, "alice");
      return answer.status === 200 ? answer.body.version.version : answer.body.error;
    };
    // { scope, entry, version }, as a version read by its number is answered.
    const whole = await read("@g14/ranged", "^1.2", "alice");
    expect(whole.body).toEqual((await read("@g14/ranged", "1.2.3", "alice")).body);
    expect(Object.keys(whole.body)).toEqual(["scope", "entry", "version"]);
    const cases: [string, string][] = [
      ["*", "2.0.0"], ["x", "2.0.0"], ["1", "1.2.3"], ["1.x", "1.2.3"], ["1.2", "1.2.3"], ["1.2.x", "1.2.3"], ["1.2.*", "1.2.3"], ["=1.2.0", "1.2.0"],
      ["^1.0.0", "1.2.3"], ["^1", "1.2.3"], ["~1.2.0", "1.2.3"], ["~1.0", "1.0.0"], ["^0.5", "0.5.0"], ["^0", "0.5.0"], ["~0.5.0", "0.5.0"],
      [">=1.2.0 <2.0.0", "1.2.3"], [">1.2.3", "2.0.0"], ["<1.2", "1.0.0"], ["<=1.2", "1.2.3"], [">1", "2.0.0"], [">=2", "2.0.0"], ["<1", "0.5.0"],
      ["<1.0.0 || >=2.0.0", "2.0.0"], ["<1.0.0||^1.2.0", "1.2.3"], ["0.5.0 || 1.0.0", "1.0.0"], ["^3 || ~1.0.0", "1.0.0"],
      // A prerelease is given only by a range that names a prerelease of the same x.y.z.
      [">=1.3.0-rc.0 <1.3.0", "1.3.0-rc.1"], ["^1.3.0-rc.1", "1.3.0-rc.1"], ["~1.3.0-0", "1.3.0-rc.1"], [">=2.1.0-alpha", "2.1.0-beta.1"], [">2.0.0", "atom.not_found"],
      [">=1.2.3-rc.1", "2.0.0"], ["^2.0.0-0", "2.0.0"], ["1.3", "atom.not_found"], ["1.3.x", "atom.not_found"], [">=1.3.0-rc.2 <1.3.0", "atom.not_found"],
      // No version that satisfies.
      ["^3", "atom.not_found"], [">2.0.0 <2.0.1", "atom.not_found"], ["<*", "atom.not_found"], [">x", "atom.not_found"], ["0.4", "atom.not_found"],
    ];
    for (const [range, version] of cases) expect({ range, given: await given(range) }).toEqual({ range, given: version });
    // What is neither a version nor a range is refused: the platform's reader would take it for a range that everything satisfies.
    const bad = ["not a range", "latest", "v1.2.3", "^v1", "1.2.3 - 2.0.0", "~>1.2", "1.2.3+build", "^1.2.3+build", ">= 1.2.0", "^ 1", "1.0.0  2.0.0", " 1.0.0", "1.0.0 ", "1.0.0 ||", "|| 1.0.0", "1.0.0 |||| 2.0.0", "1.0.0  || 2.0.0", "1.X", "1.x.3", "*.1", "1.2.x-rc", "^01", "1.2.3-RC", ">=<1", "==1", "!1", "1,2", "", "1.0.0 || garbage"];
    for (const range of bad) expect({ range, given: await given(range) }).toEqual({ range, given: range === "" ? "path.unknown" : "input.invalid" });
    expect(Bun.semver.satisfies("1.2.3", "not a range")).toBe(true);
    // At most 256 bytes, and 16 sets.
    const sets = (n: number) => Array.from({ length: n }, (_, i) => `${i}`).join("||");
    expect(await given(sets(16))).toBe("2.0.0");
    expect(await given(sets(17))).toBe("input.invalid");
    expect(await given(`1.0.0${" || 1.0.0".repeat(13)} || ${"1".repeat(1)}.0.0`)).toBe("1.0.0");
    expect(await given(`>=1.0.0 ${"<999999999999999.0.0 ".repeat(11)}<9.0.0`)).toBe("2.0.0");
    expect(await given(`>=1.0.0 ${"<999999999999999.0.0 ".repeat(12)}<9.0.0`)).toBe("input.invalid");
    // `can` and `files` are requests of their own, never a range or a version.
    expect((await ask("GET", `${R}/@g14/ranged/can`, "alice")).body).toEqual({ publish: true, runs: false });
    expect((await ask("GET", `${R}/@g14/ranged/files`, "alice")).body).toEqual({ error: "input.invalid" });
    // A version read by its number is read taken back or not; a range gives none that is taken back or withdrawn.
    expect((await ask("PUT", `${R}/@g14/ranged/2.0.0/yanked`, "alice", { yanked: true })).status).toBe(200);
    expect(await given("*")).toBe("1.2.3");
    expect(await given("2.0.0")).toBe("2.0.0");
    expect(await given("^2")).toBe("atom.not_found");
    expect((await ask("PUT", `${R}/@g14/ranged/1.2.3/withdrawn`, "root", { withdrawn: true })).status).toBe(200);
    expect(await given("^1")).toBe("1.2.0");
    expect((await read("@g14/ranged", "1.2.3", "alice")).body.version.withdrawn).toBe(true);
    expect((await ask("PUT", `${R}/@g14/ranged/2.0.0/yanked`, "alice", { yanked: false })).status).toBe(200);
    expect(await given("*")).toBe("2.0.0");
    // An entry, or a scope, that is not there.
    expect((await read("@g14/none", "*", "alice")).body).toEqual({ error: "atom.not_found" });
    expect((await read("@g14-none/none", "1.0.0", "alice")).body).toEqual({ error: "atom.not_found" });
  });

  test("G15 a version is taken back, or withdrawn; never removed", async () => {
    expect((await publish("@g15/back", "1.0.0", "alice", { kind: "fnet.flow", doc: { runtime: "bun" } })).status).toBe(201);
    expect((await publish("@g15/back", "1.1.0", "alice")).status).toBe(201);
    const path = `${R}/@g15/back/1.1.0`;
    const id = (await versionOf("@g15", "back", "1.1.0"))!.id;
    // Taking back changes `yanked` alone and answers the version; said again, it changes nothing.
    const yanked = await ask("PUT", `${path}/yanked`, "alice", { yanked: true });
    expect(yanked.status).toBe(200);
    expect(yanked.body.version).toMatchObject({ id, version: "1.1.0", yanked: true, withdrawn: false });
    expect(Object.keys(yanked.body)).toEqual(["scope", "entry", "version"]);
    const revision = (await kernel.get(id))!.revision;
    expect((await ask("PUT", `${path}/yanked`, "alice", { yanked: true })).body).toEqual(yanked.body);
    expect((await kernel.get(id))!.revision).toBe(revision);
    // The version's own atom never changes: the mark is an atom beside it, made by who took it back.
    expect((await kernel.get(id))!.doc).toEqual({ name: "1.1.0", type: "fnet.flow.version", files: {} });
    const mark = (await kernel.child((await entryOf("@g15", "back"))!.id, "yanked:1.1.0"))!;
    expect({ type: mark.type, by: mark.created_by, doc: mark.doc }).toEqual({ type: "registry.mark", by: users.alice!, doc: { name: "yanked:1.1.0", type: "registry.mark" } });
    // Still read by its number; no range gives it; it is put back.
    expect((await read("@g15/back", "1.1.0", "alice")).body.version.yanked).toBe(true);
    expect((await read("@g15/back", "^1", "alice")).body.version.version).toBe("1.0.0");
    expect((await ask("PUT", `${path}/yanked`, "alice", { yanked: false })).body.version.yanked).toBe(false);
    expect(await kernel.child((await entryOf("@g15", "back"))!.id, "yanked:1.1.0")).toBeNull();
    expect((await ask("PUT", `${path}/yanked`, "alice", { yanked: false })).body.version.yanked).toBe(false);
    expect((await kernel.get(id))!.revision).toBe(revision);
    expect((await read("@g15/back", "^1", "alice")).body.version.version).toBe("1.1.0");
    // It asks atom.edit on the version; what may not be seen is not there.
    await grant((await scopeOf("@g15"))!, users.dave!, "reader");
    expect((await ask("PUT", `${path}/yanked`, "dave", { yanked: true })).body).toEqual({ error: "permission.denied", permission: "atom.edit" });
    expect((await ask("PUT", `${path}/yanked`, "bob", { yanked: true })).body).toEqual({ error: "atom.not_found" });
    expect((await ask("PUT", `${R}/@g15/back/9.9.9/yanked`, "alice", { yanked: true })).body).toEqual({ error: "atom.not_found" });
    // The guest takes nothing back, whatever it is granted (G8).
    const unauth = (await kernel.byUrn("group/unauthenticated"))!.id;
    await grant((await scopeOf("@g15"))!, unauth, "editor", "group");
    expect((await read("@g15/back", "1.1.0")).status).toBe(200);
    expect((await ask("PUT", `${path}/yanked`, undefined, { yanked: true })).body).toEqual({ error: "permission.denied", permission: "atom.edit" });
    expect((await ask("PUT", `${path}/withdrawn`, undefined, { withdrawn: true })).body).toEqual({ error: "permission.denied", permission: "atom.delete" });
    await kernel.remove((await kernel.child((await kernel.child((await kernel.byUrn("rbac"))!.id, (await scopeOf("@g15"))!.id))!.id, unauth))!.id);
    for (const body of [{}, { yanked: "yes" }, { yanked: 1 }, { yanked: true, more: 1 }, { withdrawn: true }]) {
      expect({ body, answer: (await ask("PUT", `${path}/yanked`, "alice", body)).body }).toEqual({ body, answer: { error: "input.invalid" } } as never);
    }

    // Withdrawing is asked of a member of the administrators and of nobody else, whatever is granted: the owner of the scope does not.
    expect(await kernel.can(users.alice!, "atom.delete", id)).toBe(true);
    expect((await ask("PUT", `${path}/withdrawn`, "alice", { withdrawn: true })).body).toEqual({ error: "permission.denied", permission: "atom.delete" });
    expect((await ask("PUT", `${path}/withdrawn`, "dave", { withdrawn: true })).body).toEqual({ error: "permission.denied", permission: "atom.delete" });
    expect((await ask("PUT", `${path}/withdrawn`, "bob", { withdrawn: true })).body).toEqual({ error: "atom.not_found" });
    expect((await ask("PUT", `${path}/withdrawn`, undefined, { withdrawn: true })).body).toEqual({ error: "atom.not_found" });
    // It is not undone, and is nothing but `{ withdrawn: true }`.
    for (const body of [{ withdrawn: false }, {}, { withdrawn: "yes" }, { withdrawn: true, more: 1 }, { yanked: true }]) {
      expect({ body, answer: (await ask("PUT", `${path}/withdrawn`, "root", body)).body }).toEqual({ body, answer: { error: "input.invalid" } } as never);
    }
    // By a token of an administrator: one that names atom.delete and reaches the entry (A33).
    expect((await ask("PUT", `${path}/withdrawn`, "root", { withdrawn: true }, { permissions: ["atom.get"] })).body).toEqual({ error: "permission.denied", permission: "atom.delete" });
    expect((await ask("PUT", `${path}/withdrawn`, "root", { withdrawn: true }, { permissions: ["atom.get", "atom.delete"], atoms: [(await scopeOf("@g13"))!.id] })).body).toEqual({ error: "atom.not_found" });
    expect(await kernel.child((await entryOf("@g15", "back"))!.id, "withdrawn:1.1.0")).toBeNull();
    const withdrawn = await ask("PUT", `${path}/withdrawn`, "root", { withdrawn: true }, { permissions: ["atom.get", "atom.delete"], atoms: [(await scopeOf("@g15"))!.id] });
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body.version).toMatchObject({ id, withdrawn: true, yanked: false });
    // Who published, and when, is who made the version; who withdrew it is who made the mark. The version is as it was published.
    expect(withdrawn.body.version).toMatchObject({ published_by: users.alice, published_at: (await kernel.get(id))!.created_at });
    expect((await kernel.child((await entryOf("@g15", "back"))!.id, "withdrawn:1.1.0"))!.created_by).toBe(users.root!);
    expect((await kernel.get(id))!.revision).toBe(revision);
    expect((await kernel.get(id))!.doc).toEqual({ name: "1.1.0", type: "fnet.flow.version", files: {} });
    // The version stays, withdrawn, and still says what it held; said again, it changes nothing and answers the version.
    expect((await ask("PUT", `${path}/withdrawn`, "root", { withdrawn: true })).body).toEqual(withdrawn.body);
    expect((await read("@g15/back", "1.1.0", "alice")).body.version).toMatchObject({ withdrawn: true, doc: {} });
    expect((await read("@g15/back", "^1", "alice")).body.version.version).toBe("1.0.0");
    // Its number is never published again: the same publish is answered with the withdrawn version, another is refused.
    expect((await publish("@g15/back", "1.1.0", "alice", {})).body.version.withdrawn).toBe(true);
    expect((await publish("@g15/back", "1.1.0", "alice", { doc: { fixed: true } })).body).toEqual({ error: "version.exists" });
    // A token reaches the entry: one bound to the version alone reaches no request of the registry, which all ask the entry (G11).
    const alone = { permissions: ["atom.get", "atom.edit", "atom.delete"], atoms: [(await versionOf("@g15", "back", "1.0.0"))!.id] };
    expect((await ask("GET", `/api/v1/atoms/${alone.atoms[0]}`, "root", undefined, alone)).status).toBe(200);
    expect((await read("@g15/back", "1.0.0", "root", alone)).body).toEqual({ error: "atom.not_found" });
    expect((await ask("PUT", `${R}/@g15/back/1.0.0/yanked`, "root", { yanked: true }, alone)).body).toEqual({ error: "atom.not_found" });
    expect((await ask("PUT", `${R}/@g15/back/1.0.0/withdrawn`, "root", { withdrawn: true }, alone)).body).toEqual({ error: "atom.not_found" });
    // A mark says who made it and when, as every atom does, to who may list the entry's children; the registry's answers say only that it is there.
    const children = (await ask("GET", `/api/v1/atoms/${(await entryOf("@g15", "back"))!.id}/children`, "alice")).body.atoms;
    expect(children.map((child: Atom) => [child.name, child.type, child.created_by])).toEqual([
      ["1.0.0", "fnet.flow.version", users.alice!],
      ["1.1.0", "fnet.flow.version", users.alice!],
      ["withdrawn:1.1.0", "registry.mark", users.root!],
    ]);
    expect(Object.keys((await read("@g15/back", "1.1.0", "alice")).body.version).sort()).toEqual(["doc", "files", "id", "published_at", "published_by", "runs", "version", "withdrawn", "yanked"]);
    // A session of an administrator withdraws too.
    expect((await ask("PUT", `${R}/@g15/back/1.0.0/withdrawn`, "root", { withdrawn: true })).body.version.withdrawn).toBe(true);
    expect((await read("@g15/back", "*", "alice")).status).toBe(404);
    // Which versions are taken back is known from names alone, however many: an entry whose two thousand highest are, answers the next.
    expect((await publish("@g15/many", "1.0.0", "alice")).status).toBe(201);
    const many = (await entryOf("@g15", "many"))!;
    await kernel.transaction(async tx => {
      for (let i = 1; i <= 2000; i++) {
        await tx.create({ parent_id: many.id, doc: { name: `2.0.${i}`, type: "fnet.flow.version", files: {} } });
        await tx.create({ parent_id: many.id, doc: { name: `${i % 2 === 0 ? "yanked" : "withdrawn"}:2.0.${i}`, type: "registry.mark" } });
      }
    });
    expect((await read("@g15/many", "*", "alice")).body.version.version).toBe("1.0.0");
    expect((await read("@g15/many", "^2", "alice")).status).toBe(404);
    expect((await read("@g15/many", "2.0.2000", "alice")).body.version).toMatchObject({ yanked: true, withdrawn: false });
    expect((await read("@g15/many", "2.0.1999", "alice")).body.version).toMatchObject({ yanked: false, withdrawn: true });
    expect((await ask("GET", `${R}/@g15/many?limit=3`, "alice")).body.versions.map((version: any) => [version.version, version.yanked, version.withdrawn])).toEqual([["2.0.2000", true, false], ["2.0.1999", false, true], ["2.0.1998", true, false]]);
    expect((await ask("PUT", `${R}/@g15/many/2.0.2000/yanked`, "alice", { yanked: false })).status).toBe(200);
    expect((await read("@g15/many", "*", "alice")).body.version.version).toBe("2.0.2000");
    // The marks are not versions: they are not counted as such (G5), listed or read as one.
    expect((await ask("GET", `${R}/@g15/many?limit=100&after=1.0.1`, "alice")).body.versions.map((version: any) => version.version)).toEqual(["1.0.0"]);
    expect((await ask("GET", `${R}/@g15/many/${encodeURIComponent("yanked:2.0.2")}`, "alice")).status).toBe(400);
  }, 60_000);

  test("G11, G13, G14 what is read: one version for a range, the versions of a page, none of an entry that may not be got", async () => {
    // An entry of 1,501 versions, the 1,000 highest taken back.
    expect((await publish("@read/counted", "1.0.0", "alice")).status).toBe(201);
    const entry = (await entryOf("@read", "counted"))!;
    await kernel.transaction(async tx => {
      for (let i = 1; i <= 1500; i++) {
        await tx.create({ parent_id: entry.id, doc: { name: `1.0.${i}`, type: "fnet.flow.version", files: {} } });
        if (i > 500) await tx.create({ parent_id: entry.id, doc: { name: `yanked:1.0.${i}`, type: "registry.mark" } });
      }
    });
    // The versions of that entry that the kernel is asked for, by a request: each is one whole doc read.
    const child = kernel.child.bind(kernel);
    const get = kernel.get.bind(kernel);
    const reading = kernel.reading.bind(kernel);
    const transaction = kernel.transaction.bind(kernel);
    let read: string[] = [];
    const spyChild = (fn: ReadTx["child"]): ReadTx["child"] => (parent_id, name) => {
      if (parent_id === entry.id && /^[0-9]/.test(name)) read.push(name);
      return fn(parent_id, name);
    };
    const spyGet = (fn: ReadTx["get"]): ReadTx["get"] => async id => {
      const atom = await fn(id);
      if (atom !== null && atom.parent_id === entry.id) read.push(atom.name);
      return atom;
    };
    const wrapRead = (tx: ReadTx): ReadTx => ({
      ...tx,
      child: spyChild(tx.child),
      get: spyGet(tx.get),
      reading: work => tx.reading(inner => work(wrapRead(inner))),
    });
    const wrapWrite = (tx: WriteTx): WriteTx => ({
      ...tx,
      child: spyChild(tx.child),
      get: spyGet(tx.get),
      reading: work => tx.reading(inner => work(wrapRead(inner))),
      transaction: (work, by) => tx.transaction(inner => work(wrapWrite(inner)), by),
      tryTransaction: (work, by) => tx.tryTransaction(inner => work(wrapWrite(inner)), by),
    });
    kernel.child = spyChild(child);
    kernel.get = spyGet(get);
    kernel.reading = work => reading(tx => work(wrapRead(tx)));
    kernel.transaction = (work, by) => transaction(tx => work(wrapWrite(tx)), by);
    const reads = async (work: () => Promise<Answer>): Promise<{ status: number; read: string[] }> => {
      read = [];
      const answer = await work();
      return { status: answer.status, read };
    };
    try {
      // G14: a range read reads one version, the one it answers, however many are above it; and none when none satisfies.
      expect(await reads(() => ask("GET", `${R}/@read/counted/%2A`, "alice"))).toEqual({ status: 200, read: ["1.0.500"] });
      expect(await reads(() => ask("GET", `${R}/@read/counted/${encodeURIComponent(">=1.0.400 <1.0.450")}`, "alice"))).toEqual({ status: 200, read: ["1.0.449"] });
      expect(await reads(() => ask("GET", `${R}/@read/counted/%5E2`, "alice"))).toEqual({ status: 404, read: [] });
      expect(await reads(() => ask("GET", `${R}/@read/counted/1.0.1500`, "alice"))).toEqual({ status: 200, read: ["1.0.1500"] });
      // G13: a page reads the versions it gives: not those above `after`, not the one that shows more follow.
      expect(await reads(() => ask("GET", `${R}/@read/counted?limit=3`, "alice"))).toEqual({ status: 200, read: ["1.0.1500", "1.0.1499", "1.0.1498"] });
      expect(await reads(() => ask("GET", `${R}/@read/counted?limit=2&after=1.0.3`, "alice"))).toEqual({ status: 200, read: ["1.0.2", "1.0.1"] });
      expect(await reads(() => ask("GET", `${R}/@read/counted?limit=5&after=1.0.2`, "alice"))).toEqual({ status: 200, read: ["1.0.1", "1.0.0"] });
      // G11: an entry that may not be got costs what one that is not there costs: nothing of it is read.
      for (const as of ["bob", undefined]) {
        expect(await reads(() => ask("GET", `${R}/@read/counted/%2A`, as))).toEqual({ status: 404, read: [] });
        expect(await reads(() => ask("GET", `${R}/@read/counted/1.0.0`, as))).toEqual({ status: 404, read: [] });
        expect(await reads(() => ask("GET", `${R}/@read/counted`, as))).toEqual({ status: 404, read: [] });
      }
      // G15: taking back reads the one version it marks; `can` reads none.
      expect(await reads(() => ask("PUT", `${R}/@read/counted/1.0.500/yanked`, "alice", { yanked: true }))).toEqual({ status: 200, read: ["1.0.500"] });
      expect(await reads(() => ask("GET", `${R}/@read/counted/can`, "alice"))).toEqual({ status: 200, read: [] });
      expect(await reads(() => ask("GET", `${R}/@read/counted/%2A`, "alice"))).toEqual({ status: 200, read: ["1.0.499"] });
    } finally {
      kernel.child = child;
      kernel.get = get;
      kernel.reading = reading;
      kernel.transaction = transaction;
    }
  }, 60_000);

  test("G2 a kind is a type: a new kind is two type atoms, and what a version says is what its type asks", async () => {
    const types = (await kernel.byUrn("types"))!;
    // An administrator makes a kind with the requests about atoms: the registry's code knows no kind by name.
    expect((await ask("POST", "/api/v1/atoms", "root", { parent_id: types.id, doc: { name: "acme.widget", type: "atom.type", extends: "registry.entry" } })).status).toBe(201);
    const versions = await ask("POST", "/api/v1/atoms", "root", {
      parent_id: types.id,
      doc: { name: "acme.widget.version", type: "atom.type", extends: "registry.version", paths: [{ name: "title", type: "string" }, { name: "size.width", type: "number", optional: true }, { name: "made_by", type: "atom.user", ref: true, optional: true }] },
    });
    expect(versions.status).toBe(201);
    // T3 to T5 are asked of the version's doc, and the refusal says the rule and the field (T13).
    expect(await publish("@g2/widget", "1.0.0", "alice", { kind: "acme.widget" })).toEqual({ status: 400, body: { error: "type.refused", rule: "T3", field: "title" } });
    expect((await publish("@g2/widget", "1.0.0", "alice", { kind: "acme.widget", doc: { title: "w", size: { width: "wide" } } })).body).toEqual({ error: "type.refused", rule: "T4", field: "size.width" });
    expect((await publish("@g2/widget", "1.0.0", "alice", { kind: "acme.widget", doc: { title: "w", made_by: "nobody" } })).body).toEqual({ error: "type.refused", rule: "T5", field: "made_by" });
    expect(await scopeOf("@g2")).toBeNull();
    const made = await publish("@g2/widget", "1.0.0", "alice", { kind: "acme.widget", doc: { title: "w", size: { width: 3 }, made_by: users.alice! } });
    expect(made.status).toBe(201);
    expect({ entry: (await entryOf("@g2", "widget"))!.type, version: (await versionOf("@g2", "widget", "1.0.0"))!.type }).toEqual({ entry: "acme.widget", version: "acme.widget.version" });
    // What is no kind: a type that does not extend registry.entry, one whose versions have no type, one whose versions' type extends something else, the bases themselves.
    await kernel.create({ parent_id: types.id, doc: { name: "g2.alone", type: "atom.type", extends: "registry.entry" } });
    await kernel.create({ parent_id: types.id, doc: { name: "g2.wrong", type: "atom.type", extends: "registry.entry" } });
    await kernel.create({ parent_id: types.id, doc: { name: "g2.wrong.version", type: "atom.type" } });
    await kernel.create({ parent_id: types.id, doc: { name: "g2.plain", type: "atom.type" } });
    await kernel.create({ parent_id: types.id, doc: { name: "g2.plain.version", type: "atom.type", extends: "registry.version" } });
    // The base is no kind though a type were named as its versions' would be: a kind extends it.
    await kernel.create({ parent_id: types.id, doc: { name: "registry.entry.version", type: "atom.type", extends: "registry.version" } });
    for (const kind of ["g2.alone", "g2.wrong", "g2.plain", "registry.entry", "registry", "atom.folder", "fnet.flow.version", "no.such.kind"]) {
      expect({ kind, ...(await publish("@g2/none", "1.0.0", "alice", { kind })) }).toEqual({ kind, status: 400, body: { error: "registry.kind_unknown" } });
    }
    // A kind that extends another kind is a kind.
    await kernel.create({ parent_id: types.id, doc: { name: "acme.gadget", type: "atom.type", extends: "acme.widget" } });
    await kernel.create({ parent_id: types.id, doc: { name: "acme.gadget.version", type: "atom.type", extends: "acme.widget.version" } });
    expect((await publish("@g2/gadget", "1.0.0", "alice", { kind: "acme.gadget" })).body).toEqual({ error: "type.refused", rule: "T3", field: "title" });
    expect((await publish("@g2/gadget", "1.0.0", "alice", { kind: "acme.gadget", doc: { title: "g" } })).status).toBe(201);
    // A version is asked once, as it is published: what its type comes to say later is asked of the versions after, and no version stops being read.
    const type = (await kernel.child(types.id, "acme.widget.version"))!;
    await kernel.update(type.id, { doc: { ...type.doc, paths: [{ name: "title", type: "string" }, { name: "license", type: "string" }] } });
    expect((await read("@g2/widget", "1.0.0", "alice")).status).toBe(200);
    expect((await read("@g2/widget", "*", "alice")).body.version.version).toBe("1.0.0");
    expect((await publish("@g2/widget", "1.0.0", "alice", { doc: { title: "w", size: { width: 3 }, made_by: users.alice! } })).status).toBe(200);
    expect((await publish("@g2/widget", "1.1.0", "alice", { doc: { title: "w" } })).body).toEqual({ error: "type.refused", rule: "T3", field: "license" });
    expect((await publish("@g2/widget", "1.1.0", "alice", { doc: { title: "w", license: "MIT" } })).status).toBe(201);
  });

  test("G22 the registry's atoms are read as any atoms, and changed only by the registry", async () => {
    expect((await publish("@g22/kept", "1.0.0", "alice")).status).toBe(201);
    const scope = (await scopeOf("@g22"))!;
    const entry = (await entryOf("@g22", "kept"))!;
    const version = (await versionOf("@g22", "kept", "1.0.0"))!;
    const elsewhere = await kernel.create({ parent_id: null, doc: { name: "g22-elsewhere", type: "atom.folder" } });
    const loose = await kernel.create({ parent_id: elsewhere.id, doc: { name: "2.0.0", type: "fnet.flow.version" } });
    await grant(elsewhere, users.alice!, "owner");
    const kept = { status: 409, body: { error: "atom.kept" } };
    // Whoever asks, also the administrators and the owner: nothing is made, changed, moved or removed at or below `registry`.
    for (const as of ["alice", "root"]) {
      for (const [parent, doc] of [[registry, { name: "@g22-made", type: "registry.scope" }], [scope, { name: "made", type: "fnet.flow" }], [entry, { name: "2.0.0", type: "fnet.flow.version" }], [version, { name: "below", type: "atom" }]] as const) {
        expect({ as, doc, ...(await ask("POST", "/api/v1/atoms", as, { parent_id: parent.id, doc })) }).toEqual({ as, doc, ...kept });
      }
      for (const atom of [registry, scope, entry, version]) {
        expect({ as, atom: atom.name, ...(await ask("PATCH", `/api/v1/atoms/${atom.id}`, as, { doc: { ...atom.doc, description: "changed" } })) }).toEqual({ as, atom: atom.name, ...kept });
        expect({ as, atom: atom.name, ...(await ask("PATCH", `/api/v1/atoms/${atom.id}`, as, { config: { validations: [] } })) }).toEqual({ as, atom: atom.name, ...kept });
        expect({ as, atom: atom.name, ...(await ask("DELETE", `/api/v1/atoms/${atom.id}`, as)) }).toEqual({ as, atom: atom.name, ...kept });
        expect({ as, atom: atom.name, ...(await ask("POST", `/api/v1/atoms/${atom.id}/move`, as, { parent_id: elsewhere.id })) }).toEqual({ as, atom: atom.name, ...kept });
      }
    }
    // Nothing is moved to it either.
    expect(await ask("POST", `/api/v1/atoms/${loose.id}/move`, "root", { parent_id: entry.id })).toEqual(kept);
    expect(await ask("POST", `/api/v1/atoms/${elsewhere.id}/move`, "root", { parent_id: registry.id })).toEqual(kept);
    expect((await kernel.get(version.id))!.revision).toBe(version.revision);
    // Read by the requests about atoms, listed, and shared as any atom is (W16).
    expect((await ask("GET", `/api/v1/atoms/${version.id}`, "alice")).body.doc).toEqual(version.doc);
    expect((await ask("GET", `/api/v1/atoms/${entry.id}/children`, "root")).body.atoms.map((atom: Atom) => atom.name)).toEqual(["1.0.0"]);
    expect((await ask("GET", `/api/v1/atoms/${version.id}`, "bob")).status).toBe(404);
    // A mark is kept as the version is.
    expect((await ask("PUT", `${R}/@g22/kept/1.0.0/yanked`, "alice", { yanked: true })).status).toBe(200);
    const mark = (await kernel.child(entry.id, "yanked:1.0.0"))!;
    for (const as of ["alice", "root"]) {
      expect({ as, ...(await ask("DELETE", `/api/v1/atoms/${mark.id}`, as)) }).toEqual({ as, ...kept });
      expect({ as, ...(await ask("PATCH", `/api/v1/atoms/${mark.id}`, as, { doc: { name: "yanked:9.9.9", type: "registry.mark" } })) }).toEqual({ as, ...kept });
      expect({ as, ...(await ask("POST", "/api/v1/atoms", as, { parent_id: entry.id, doc: { name: "withdrawn:1.0.0", type: "registry.mark" } })) }).toEqual({ as, ...kept });
    }
    expect((await ask("PUT", `${R}/@g22/kept/1.0.0/yanked`, "alice", { yanked: false })).status).toBe(200);
    const list = await ask("POST", "/api/v1/atoms", "alice", { parent_id: (await kernel.byUrn("rbac"))!.id, doc: { name: entry.id, type: "atom.rbac" } });
    expect(list.status).toBe(201);
    // The list decides alone from then on (P4), and names the administrators (W21): they grant in it.
    expect((await ask("POST", "/api/v1/atoms", "alice", { parent_id: list.body.id, doc: { name: users.bob, type: "atom.rbac.user", role_id: roles.reader } })).status).toBe(404);
    expect((await ask("POST", "/api/v1/atoms", "root", { parent_id: list.body.id, doc: { name: users.alice, type: "atom.rbac.user", role_id: roles.owner } })).status).toBe(201);
    expect((await ask("POST", "/api/v1/atoms", "alice", { parent_id: list.body.id, doc: { name: users.bob, type: "atom.rbac.user", role_id: roles.reader } })).status).toBe(201);
    expect((await read("@g22/kept", "1.0.0", "bob")).status).toBe(200);
    // W18: a urn of `registry/` is Atom's, by which a scope is found; a request gives none.
    expect((await ask("POST", "/api/v1/atoms", "root", { parent_id: elsewhere.id, doc: { name: "urned", type: "atom" }, urn: "registry/g22" })).body).toEqual({ error: "atom.urn_invalid" });
  });

  test("G23 the registry's types are Atom's own; a kind whose type stops being one has nothing new published of it", async () => {
    const types = (await kernel.byUrn("types"))!;
    // T11: kept as Atom's own types are: not renamed, moved, retyped or removed.
    for (const name of ["registry", "registry.scope", "registry.entry", "registry.version", "registry.mark", "fnet.flow", "fnet.flow.version", "fnet.resource", "fnet.resource.version"]) {
      const type = (await kernel.child(types.id, name))!;
      expect({ name, urn: type.urn }).toEqual({ name, urn: `type/${name}` });
      expect({ name, ...(await ask("DELETE", `/api/v1/atoms/${type.id}`, "root")) }).toEqual({ name, status: 409, body: { error: "atom.kept" } });
      expect({ name, ...(await ask("PATCH", `/api/v1/atoms/${type.id}`, "root", { doc: { ...type.doc, name: `${name}.renamed` } })) }).toEqual({ name, status: 409, body: { error: "atom.kept" } });
    }
    // A kind an administrator made, then changed so that it extends registry.entry no more.
    await kernel.create({ parent_id: types.id, doc: { name: "g23.kind", type: "atom.type", extends: "registry.entry" } });
    const versions = await kernel.create({ parent_id: types.id, doc: { name: "g23.kind.version", type: "atom.type", extends: "registry.version" } });
    expect((await publish("@g23/was", "1.0.0", "alice", { kind: "g23.kind", doc: { runtime: "bun" } })).status).toBe(201);
    await kernel.update(versions.id, { doc: { name: "g23.kind.version", type: "atom.type" } });
    // Nothing new is published of it, with the kind said or not; `can` says so.
    expect((await publish("@g23/was", "1.0.1", "alice", {})).body).toEqual({ error: "registry.kind_unknown" });
    expect((await publish("@g23/was", "1.0.1", "alice", { kind: "g23.kind" })).body).toEqual({ error: "registry.kind_unknown" });
    expect((await publish("@g23/new", "1.0.0", "alice", { kind: "g23.kind" })).body).toEqual({ error: "registry.kind_unknown" });
    expect(await can("@g23/was", "alice")).toEqual({ publish: false, runs: false });
    // What was published is still read, listed, and taken back.
    expect((await read("@g23/was", "1.0.0", "alice")).body.version.doc).toEqual({ runtime: "bun" });
    expect((await read("@g23/was", "*", "alice")).body.entry.kind).toBe("g23.kind");
    expect((await ask("GET", `${R}/@g23/was`, "alice")).body.versions).toHaveLength(1);
    expect((await publish("@g23/was", "1.0.0", "alice", { doc: { runtime: "bun" } })).status).toBe(200);
    expect((await ask("PUT", `${R}/@g23/was/1.0.0/yanked`, "alice", { yanked: true })).status).toBe(200);
  });

  test("W17 the registry and the grant list the seed gives it stay; A52 a store without the registry says so", async () => {
    const list = (await kernel.byUrn("rbac/registry"))!;
    expect(list.name).toBe(registry.id);
    // Grants are made and removed in it (G8); the list itself, and the administrators' grant in it (W21), are not.
    expect(await ask("DELETE", `/api/v1/atoms/${list.id}`, "root")).toEqual({ status: 409, body: { error: "atom.kept" } });
    expect((await ask("DELETE", `/api/v1/atoms/${(await kernel.child(list.id, (await kernel.byUrn("group/administrators"))!.id))!.id}`, "root")).body).toEqual({ error: "grant.fixed" });
    const granted = await ask("POST", "/api/v1/atoms", "root", { parent_id: list.id, doc: { name: users.bob, type: "atom.rbac.user", role_id: roles.publisher } });
    expect(granted.status).toBe(201);
    expect((await can("@w17-bobs/x", "bob")).publish).toBe(true);
    expect((await ask("DELETE", `/api/v1/atoms/${granted.body.id}`, "root")).status).toBe(200);
    expect((await can("@w17-bobs/x", "bob")).publish).toBe(false);
    for (const [method, path, body] of [["DELETE", "", undefined], ["PATCH", "", { doc: { ...registry.doc, name: "renamed" } }], ["PATCH", "", { urn: null }], ["POST", "/move", { parent_id: null }]] as const) {
      expect({ method, ...(await ask(method, `/api/v1/atoms/${registry.id}${path}`, "root", body)) }).toEqual({ method, status: 409, body: { error: "atom.kept" } });
    }
    // A store that was started before the seed had the registry has none: its registry requests say so, as a fault of the store.
    await kernel.update(registry.id, { urn: null });
    try {
      for (const answer of [await can("@w17/x", "root"), (await publish("@w17/x", "1.0.0", "root")).body, (await read("@w17/x", "1.0.0", "root")).body, (await ask("PUT", `${R}/@w17`, "root")).body]) {
        expect(answer).toEqual({ error: "store.failed" });
      }
      expect((await publish("@w17/x", "1.0.0", "root")).status).toBe(500);
    } finally {
      await kernel.update(registry.id, { urn: "registry" });
    }
    expect((await can("@w17/x", "root")).publish).toBe(true);
  });

  test("W10, W11 who asks is found first; a method a path does not take is refused by its name", async () => {
    expect((await ask("POST", `${R}/@w/x/1.0.0`, "alice", {})).status).toBe(405);
    expect((await ask("DELETE", `${R}/@w/x/1.0.0`, "alice")).status).toBe(405);
    expect((await ask("GET", `${R}/@w`, "alice")).status).toBe(405);
    expect((await ask("GET", R, "alice")).body).toEqual({ error: "path.unknown" });
    // W11: a change asked with a session carries the session's guard; without it, it is forged, whatever it would do.
    expect((await publish("@w/guarded", "1.0.0", "alice")).status).toBe(201);
    const session = async (method: string, path: string, body?: unknown) => {
      const answer = await fetch(`http://127.0.0.1:${atom.port}${path}`, {
        method,
        headers: { host: `localhost:${atom.port}`, origin: atom.origin, "x-test-as": users.root!, "x-test-session": "yes", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: answer.status, body: await answer.json() };
    };
    for (const [path, body] of [["@w-forged", undefined], ["@w/guarded/1.0.1", {}], ["@w/guarded/1.0.0/yanked", { yanked: true }], ["@w/guarded/1.0.0/withdrawn", { withdrawn: true }]] as const) {
      expect({ path, ...(await session("PUT", `${R}/${path}`, body)) }).toEqual({ path, status: 403, body: { error: "request.forged" } });
    }
    expect(await scopeOf("@w-forged")).toBeNull();
    expect(await kernel.namesOfChildren((await entryOf("@w", "guarded"))!.id, 10)).toEqual(["1.0.0"]);
    // Reading changes nothing, and carries none.
    expect((await session("GET", `${R}/@w/guarded/can`)).body).toEqual({ publish: true, runs: true });
    expect((await session("GET", `${R}/@w/guarded/1.0.0`)).status).toBe(200);
  });
});
