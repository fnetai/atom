// GW1, GW2, GW5, GW6, GW8, GW16, and what GW9 asks when an address is written
// (the-gateway.md): hosts and addresses as the requests about atoms leave them, asked by
// users the test chooses. What a request on a host is answered (GW3, GW4, GW7, GW10 to
// GW15) comes with the part that serves.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AtomError, type Atom, type Id } from "../../contract/model";
import type { Kernel, ReadTx, WriteTx } from "../kernel/kernel";
import type { Scope } from "./asker";
import { isHostName, isPart, isPattern, namesOf, withoutPort } from "./gateway/names";
import { readServes, servesOf } from "./gateway/serves";
import type { Log } from "./serve";
import { ownNames } from "./settings";
import { standingAskers } from "./testing/askers";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";

const log: Log = { info: () => {}, error: () => {} };
const A = "/api/v1/atoms";

let atom: Started;
let kernel: Kernel;
let gateway: Atom;
const users: Record<string, Id> = {};
const roles: Record<string, Id> = {};

type Answer = { status: number; body: any };

/** A server whose requests are asked by whom the test says, the guest when it says nobody. */
async function started(env: Record<string, string> = {}): Promise<Started> {
  let guestId: Id;
  const made = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", ...env }), log, {
    askedBy: standingAskers(() => made.kernel, req => {
      if (req.headers.get("x-test-ended") !== null) throw new AtomError("token.ended");
      const as = req.headers.get("x-test-as");
      if (as === null) return { user: guestId, how: "guest" };
      const token = req.headers.get("x-test-token");
      if (token === null) return { user: as, how: "token" };
      const said = JSON.parse(token) as Partial<Scope>;
      return { user: as, how: "token", scope: { token: "a-token", permissions: said.permissions ?? [], atoms: said.atoms ?? null } };
    }),
  });
  guestId = (await made.kernel.byUrn("user/guest"))!.id;
  return made;
}

/** A request as a user (none: the guest), with a token's scope when one is given (A33). */
async function ask(method: string, path: string, as?: string, body?: unknown, token?: Partial<Scope>, on: Started = atom): Promise<Answer> {
  const headers: Record<string, string> = { host: `localhost:${on.port}` };
  if (as !== undefined) headers["x-test-as"] = users[as] ?? as;
  if (token !== undefined) headers["x-test-token"] = JSON.stringify(token);
  if (body !== undefined) headers["content-type"] = "application/json";
  const answer = await fetch(`http://127.0.0.1:${on.port}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await answer.text();
  return { status: answer.status, body: text === "" ? null : JSON.parse(text) };
}

const make = (parent: Atom | Id, doc: Record<string, unknown>, as = "root", token?: Partial<Scope>) =>
  ask("POST", A, as, { parent_id: typeof parent === "string" ? parent : parent.id, doc }, token);
const host = (name: string, more: Record<string, unknown> = {}, as = "root") => make(gateway, { name, type: "gateway.host", ...more }, as);
const address = (parent: Atom | Id, name: string, more: Record<string, unknown> = {}, as = "root", token?: Partial<Scope>) =>
  make(parent, { name, type: "gateway.address", ...more }, as, token);
const refused = (field: string) => ({ status: 400, body: { error: "address.refused", field } });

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

const publish = (name: string, version: string, as: string) => ask("PUT", `/api/v1/registry/${name}/${version}`, as, { kind: "fnet.flow" });

beforeAll(async () => {
  atom = await started();
  kernel = atom.kernel;
  users.root = (await kernel.byUrn("user/root"))!.id;
  gateway = (await kernel.byUrn("gateway"))!;
  const usersFolder = (await kernel.byUrn("users"))!.id;
  for (const name of ["alice", "bob", "carol"]) users[name] = (await kernel.create({ parent_id: usersFolder, doc: { name: `${name}@atom.test`, type: "atom.user" } })).id;
  roles.owner = (await kernel.byUrn("role/owner"))!.id;
  roles.publisher = (await kernel.byUrn("role/publisher"))!.id;
  // A role that writes and holds nothing else, as the seed has none.
  const writer = await kernel.create({ parent_id: (await kernel.byUrn("roles"))!.id, doc: { name: "gateway-test-writer", type: "atom.role" } });
  for (const permission of ["atom.get", "atom.create", "atom.edit", "atom.delete"]) await kernel.create({ parent_id: writer.id, doc: { name: (await kernel.byUrn(`permission/${permission}`))!.id, type: "atom.role.permission" } });
  roles.writer = writer.id;
  // alice publishes into the registry and writes under `gateway`; bob writes under `gateway` and holds nothing in the registry.
  await grant((await kernel.byUrn("registry"))!, users.alice!, "publisher");
  await grant(gateway, users.alice!, "writer");
  await grant(gateway, users.bob!, "writer");
  expect((await publish("@acme/hello", "1.0.0", "alice")).status).toBe(201);
});

afterAll(async () => {
  await atom.stop();
});

describe("server: the gateway's atoms", () => {
  test("GW16, GW7 the seed has the gateway, its types, the permission that opens and who holds it", async () => {
    expect(gateway.parent_id).toBeNull();
    expect({ type: gateway.type, system: gateway.system, urn: gateway.urn }).toEqual({ type: "gateway", system: false, urn: "gateway" });
    for (const type of ["gateway", "gateway.host", "gateway.address"]) expect((await kernel.byUrn(`type/${type}`))!.name).toBe(type);
    // The old layout is gone.
    const types = (await kernel.byUrn("types"))!;
    expect(await kernel.child(types.id, "atom.gateway.path")).toBeNull();
    expect(await kernel.child((await kernel.byUrn("apps"))!.id, "atom-gateway")).toBeNull();

    // GW7: `address.open` is a permission there is; role/visitor holds it alone, role/owner holds it too, role/public nothing.
    const open = (await kernel.byUrn("permission/address.open"))!;
    const held = async (role: string) => (await Promise.all((await kernel.children((await kernel.byUrn(role))!.id, { limit: 100 })).atoms.map(async one => (await kernel.get(one.name))!.name))).sort();
    expect(await held("role/visitor")).toEqual(["address.open"]);
    expect(await held("role/owner")).toContain("address.open");
    expect(await held("role/public")).toEqual([]);
    expect(open.type).toBe("atom.permission");

    // The list of `gateway`: the administrators own it; who is signed in and who is not hold role/visitor.
    const list = (await kernel.byUrn("rbac/gateway"))!;
    expect(list.name).toBe(gateway.id);
    const grants = Object.fromEntries(await Promise.all((await kernel.children(list.id, { limit: 100 })).atoms.map(async one => [(await kernel.get(one.name))!.urn, (await kernel.get(String(one.doc.role_id)))!.urn])));
    expect(grants).toMatchObject({ "group/administrators": "role/owner", "group/unauthenticated": "role/visitor", "group/authenticated": "role/visitor" });

    // So the guest and any user who is signed in (A3: made by a request, and so in `authenticated`) open what is under it, and read nothing of it.
    const guest = (await kernel.byUrn("user/guest"))!.id;
    const dave = (await ask("POST", A, "root", { parent_id: (await kernel.byUrn("users"))!.id, doc: { name: "dave@atom.test", type: "atom.user" } })).body.id as Id;
    for (const user of [guest, dave]) {
      expect(await kernel.can(user, "address.open", gateway.id)).toBe(true);
      for (const permission of ["atom.get", "atom.list", "atom.create", "atom.edit"]) expect(await kernel.can(user, permission, gateway.id)).toBe(false);
    }
    expect(await kernel.can(users.root!, "address.open", gateway.id)).toBe(true);
  });

  test("GW7 the guest reads no host and no address through the API, though it may open them", async () => {
    const made = await host("gw7.localhost", { serves: { redirect: { to: "/x" } } });
    expect(made.status).toBe(201);
    expect(await kernel.can((await kernel.byUrn("user/guest"))!.id, "address.open", made.body.id)).toBe(true);
    for (const as of [undefined, "carol"]) {
      expect((await ask("GET", `${A}/${made.body.id}`, as)).status).toBe(404);
      expect((await ask("GET", "/api/v1/urn/gateway", as)).status).toBe(404);
      expect((await ask("GET", `${A}/${gateway.id}/child/gw7.localhost`, as)).status).toBe(404);
    }
    expect((await ask("GET", `${A}/${made.body.id}`, "bob")).status).toBe(200);
  });

  test("GW1, GW16 a host lies under gateway, an address under a host or an address, and nothing else there", async () => {
    const h = await host("gw1.localhost");
    expect(h.status).toBe(201);
    expect({ type: h.body.type, system: h.body.system }).toEqual({ type: "gateway.host", system: false });
    const a = await address(h.body.id, "guide");
    expect(a.status).toBe(201);
    const b = await address(a.body.id, "start");
    expect(b.status).toBe(201);
    expect((await kernel.get(b.body.id))!.parent_id).toBe(a.body.id);

    const t6 = (type: string) => ({ status: 400, body: { error: "type.refused", rule: "T6", type } });
    // `gateway` holds hosts alone; a host and an address hold addresses alone.
    expect(await address(gateway, "guide")).toEqual(t6("gateway.address"));
    expect(await make(gateway, { name: "a-folder", type: "atom.folder" })).toEqual(t6("atom.folder"));
    expect(await make(h.body.id, { name: "inner.localhost", type: "gateway.host" })).toEqual(t6("gateway.host"));
    expect(await make(a.body.id, { name: "a-folder", type: "atom.folder" })).toEqual(t6("atom.folder"));
    // A host is no root, and lies nowhere else.
    const folder = await kernel.create({ parent_id: (await kernel.byUrn("userdir/root"))!.id, doc: { name: "gw1-folder", type: "atom.folder" } });
    expect(await make(folder.id, { name: "elsewhere.localhost", type: "gateway.host" })).toEqual(t6("gateway.host"));
    expect(await make(folder.id, { name: "guide", type: "gateway.address" })).toEqual(t6("gateway.address"));

    // There is one `gateway` in a store (T7).
    expect(await ask("POST", A, "root", { parent_id: null, doc: { name: "gateway-2", type: "gateway" } })).toEqual({ status: 400, body: { error: "type.refused", rule: "T7", type: "gateway" } });

    // Removing one removes what is below it (H12).
    expect((await ask("DELETE", `${A}/${h.body.id}`, "root")).status).toBe(200);
    expect(await kernel.get(b.body.id)).toBeNull();
  });

  test("GW16, W17 the gateway and the grant list the seed gives it stay", async () => {
    for (const [method, path, body] of [["DELETE", "", undefined], ["PATCH", "", { doc: { ...gateway.doc, name: "renamed" } }], ["PATCH", "", { urn: null }], ["POST", "/move", { parent_id: null }]] as const) {
      expect({ method, ...(await ask(method, `${A}/${gateway.id}${path}`, "root", body)) }).toEqual({ method, status: 409, body: { error: "atom.kept" } });
    }
    const list = (await kernel.byUrn("rbac/gateway"))!;
    expect(await ask("DELETE", `${A}/${list.id}`, "root")).toEqual({ status: 409, body: { error: "atom.kept" } });
    // Its types are Atom's own (T11).
    const type = (await kernel.byUrn("type/gateway.host"))!;
    expect(await ask("DELETE", `${A}/${type.id}`, "root")).toEqual({ status: 409, body: { error: "atom.kept" } });
    expect((await ask("PATCH", `${A}/${type.id}`, "root", { doc: { ...type.doc, name: "gateway.other" } })).body).toEqual({ error: "atom.kept" });
  });

  test("GW2 a name: labels of a-z, 0-9 and -, two at least, the last beginning with a letter, without a port", () => {
    for (const name of ["hello.localhost", "a.b", "docs.example.com", "x-1.example.co", "xn--bcher-kva.example", "a".repeat(63) + ".localhost", "1.2.3.a4"]) expect({ name, is: isHostName(name) }).toEqual({ name, is: true });
    const not = [
      "", "localhost", "hello", "Hello.localhost", "hello.localhost.", ".localhost", "a..b", "-a.localhost", "a-.localhost", "a_b.localhost", "hello.localhost:4280",
      // No address of a machine, however it is written.
      "127.0.0.1", "127.1", "1.0x7f", "0x7f.1", "1.2.3.4a".replace("4a", "4"), "[::1]", "::1", "a.1", "a.0x1",
      "a".repeat(64) + ".localhost", `${"a.".repeat(126)}ab`, "hello.localhost/x", "u@hello.localhost", "hello. localhost", "héllo.localhost", "*.localhost",
    ];
    for (const name of not) expect({ name, is: isHostName(name) }).toEqual({ name, is: false });
    expect(isHostName(`${"a.".repeat(125)}abc`)).toBe(true); // 253 bytes
    expect(isHostName(`${"a.".repeat(125)}abcd`)).toBe(false); // 254

    // What the settings may say: a name, or `*.<name>`.
    for (const pattern of ["*.localhost", "*.apps.example.com", "www.example.com"]) expect({ pattern, is: isPattern(pattern) }).toEqual({ pattern, is: true });
    for (const pattern of ["*", "*.", "*.*.localhost", "a.*.localhost", "localhost", "*.127.0.0.1", "*.Example.com", "*.example.com:443", "**.localhost"]) expect({ pattern, is: isPattern(pattern) }).toEqual({ pattern, is: false });

    // A pattern stands for every name that is one label more, and no other; a name of Atom's own is never let.
    const names = namesOf(["*.localhost", "www.example.com", "*.apps.example.com"], ["localhost", "atom.apps.example.com"]);
    for (const name of ["hello.localhost", "www.example.com", "shop.apps.example.com"]) expect({ name, lets: names.lets(name) }).toEqual({ name, lets: true });
    for (const name of ["a.b.localhost", "localhost", "example.com", "x.www.example.com", "apps.example.com", "a.b.apps.example.com", "atom.apps.example.com", "hello.localhostx", "xlocalhost.localhost.evil"]) {
      expect({ name, lets: names.lets(name) }).toEqual({ name, lets: false });
    }
    expect(namesOf([], []).lets("hello.localhost")).toBe(false);

    // A name as `Host` carries it, without its port.
    expect(["localhost:4280", "atom.example.com", "[::1]:4280", "127.0.0.1:80", "[::1]"].map(withoutPort)).toEqual(["localhost", "atom.example.com", "[::1]", "127.0.0.1", "[::1]"]);
  });

  test("GW2 a host is named by a name the settings let: made, renamed, moved or made one by its type", async () => {
    // Unsaid, on this machine without a certificate: the names under localhost.
    expect(atom.kernel).toBe(kernel);
    expect((await host("gw2.localhost")).status).toBe(201);
    for (const name of ["gw2.example.com", "a.b.localhost", "GW2.localhost", "gw2.localhost:4280", "localhost", "127.0.0.1", "gw2.localhost."]) {
      expect({ name, ...(await host(name)) }).toEqual({ name, ...refused("name") });
    }
    // Renamed.
    const made = (await kernel.child(gateway.id, "gw2.localhost"))!;
    expect(await ask("PATCH", `${A}/${made.id}`, "root", { doc: { ...made.doc, name: "gw2.example.com" } })).toEqual(refused("name"));
    expect((await ask("PATCH", `${A}/${made.id}`, "root", { doc: { ...made.doc, name: "gw2b.localhost" } })).status).toBe(200);
    // What the kernel wrote under another name is refused when a request next changes any part of it, or moves it.
    const wrong = await kernel.create({ parent_id: gateway.id, doc: { name: "gw2.example.org", type: "gateway.host" } });
    expect(await ask("PATCH", `${A}/${wrong.id}`, "root", { config: { note: 1 } })).toEqual(refused("name"));
    const other = await kernel.create({ parent_id: gateway.id, doc: { name: "not-a-name", type: "gateway.host" } });
    expect(await ask("PATCH", `${A}/${other.id}`, "root", { doc: { ...other.doc, serves: { redirect: { to: "/" } } } })).toEqual(refused("name"));
    // An atom whose type is changed into a host's is asked the name of a host, as the request leaves it.
    const folder = await kernel.create({ parent_id: gateway.id, doc: { name: "was-a-folder", type: "atom.folder" } });
    expect(await ask("PATCH", `${A}/${folder.id}`, "root", { doc: { name: "was-a-folder", type: "gateway.host" } })).toEqual(refused("name"));
    expect((await kernel.get(folder.id))!.type).toBe("atom.folder");
    expect((await ask("PATCH", `${A}/${folder.id}`, "root", { doc: { name: "was-a-folder.localhost", type: "gateway.host" } })).status).toBe(200);
    // An atom moved into `gateway` is asked it too: the types ask only where it may lie.
    const userdirRoot = (await kernel.byUrn("userdir/root"))!.id;
    const elsewhere = await kernel.create({ parent_id: userdirRoot, doc: { name: "bad name", type: "gateway.host" } });
    expect(await ask("POST", `${A}/${elsewhere.id}/move`, "root", { parent_id: gateway.id })).toEqual(refused("name"));
    expect((await kernel.get(elsewhere.id))!.parent_id).toBe(userdirRoot);
    const named = await kernel.create({ parent_id: userdirRoot, doc: { name: "moved-in.localhost", type: "gateway.host" } });
    expect((await ask("POST", `${A}/${named.id}/move`, "root", { parent_id: gateway.id })).status).toBe(200);
    // A type that extends a host's is a host's (T2): its atoms are asked the same.
    const types = (await kernel.byUrn("types"))!;
    expect((await make(types, { name: "gw2.host", type: "atom.type", extends: "gateway.host" })).status).toBe(201);
    expect(await make(gateway, { name: "NOT A NAME", type: "gw2.host" })).toEqual(refused("name"));
    expect((await make(gateway, { name: "extended.localhost", type: "gw2.host" })).status).toBe(201);
    expect((await make(types, { name: "gw2.address", type: "atom.type", extends: "gateway.address" })).status).toBe(201);
    expect(await make(named.id, { name: "a/b", type: "gw2.address" })).toEqual(refused("name"));
    expect(await make(named.id, { name: "ok", type: "gw2.address", serves: { redirect: {} } })).toEqual(refused("serves.redirect.to"));
  });

  test("GW2 the start settings say the names, and never one of Atom's own", async () => {
    // Unsaid: `*.localhost` where Atom answers this machine only and has no certificate; elsewhere none.
    expect(testSettings({ AVIOOS_STORE: ":memory:" }).gatewayHosts).toEqual(["*.localhost"]);
    expect(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_LISTEN: "0.0.0.0", AVIOOS_PLAIN_HTTP: "yes", AVIOOS_ORIGIN: "http://atom.example.com" }).gatewayHosts).toEqual([]);
    const cert = new URL("./fixtures/localhost.cert.pem", import.meta.url).pathname;
    const key = new URL("./fixtures/localhost.key.pem", import.meta.url).pathname;
    expect(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_CERT: cert, AVIOOS_CERT_KEY: key }).gatewayHosts).toEqual([]);
    expect(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_GATEWAY_HOSTS: "*.apps.example.com, www.example.com" }).gatewayHosts).toEqual(["*.apps.example.com", "www.example.com"]);

    const invalid = (env: Record<string, string>) => {
      try {
        testSettings({ AVIOOS_STORE: ":memory:", ...env });
        return "started";
      } catch (error) {
        return (error as { code?: string }).code;
      }
    };
    for (const said of ["*", "localhost.", "Hello.localhost", "*.localhost:4280", "https://x.example.com", "*.*.example.com", "127.0.0.1"]) expect({ said, is: invalid({ AVIOOS_GATEWAY_HOSTS: said }) }).toEqual({ said, is: "settings.invalid" });
    // A name of Atom's own, of its origin, or of an origin that may read its answers, whatever the port.
    expect(invalid({ AVIOOS_GATEWAY_HOSTS: "atom.example.com", AVIOOS_HOSTS: "atom.example.com:8443" })).toBe("settings.invalid");
    expect(invalid({ AVIOOS_GATEWAY_HOSTS: "atom.example.com", AVIOOS_ORIGIN: "https://atom.example.com:8443" })).toBe("settings.invalid");
    expect(invalid({ AVIOOS_GATEWAY_HOSTS: "app.example.com", AVIOOS_ORIGINS: "https://app.example.com:444" })).toBe("settings.invalid");
    expect(ownNames({ hosts: ["atom.example.com:8443"], origin: "https://id.example.com:444", origins: ["https://app.example.com"] })).toEqual(["localhost", "127.0.0.1", "[::1]", "atom.example.com", "id.example.com", "app.example.com"]);

    // Under a pattern such a name stays what it was: no host is made by it, on any port.
    const other = await started({ AVIOOS_GATEWAY_HOSTS: "*.example.com", AVIOOS_HOSTS: "atom.example.com:8443", AVIOOS_ORIGINS: "https://app.example.com" });
    try {
      const root = (await other.kernel.byUrn("user/root"))!.id;
      const under = (await other.kernel.byUrn("gateway"))!.id;
      const made = (name: string) => ask("POST", A, root, { parent_id: under, doc: { name, type: "gateway.host" } }, undefined, other);
      expect((await made("shop.example.com")).status).toBe(201);
      for (const name of ["atom.example.com", "app.example.com", "hello.localhost"]) expect({ name, ...(await made(name)) }).toEqual({ name, ...refused("name") });
    } finally {
      await other.stop();
    }
  });

  test("GW17 whether the gateway may answer a name is asked of anyone, as a request under it would tell", async () => {
    const other = await started({ AVIOOS_GATEWAY_HOSTS: "*.example.com, www.other.com", AVIOOS_HOSTS: "atom.example.com:8443" });
    try {
      const lets = (name: string, as?: string, token?: Partial<Scope>) => ask("GET", `/api/v1/gateway/lets?name=${encodeURIComponent(name)}`, as, undefined, token, other);
      const root = (await other.kernel.byUrn("user/root"))!.id;
      for (const [name, is] of [["shop.example.com", true], ["www.other.com", true], ["a.b.example.com", false], ["example.com", false], ["atom.example.com", false], ["shop.other.com", false]] as const) {
        expect({ name, ...(await lets(name)) }).toEqual({ name, status: 200, body: { name, lets: is } });
      }
      expect((await lets("shop.example.com", root, { permissions: [] })).body).toEqual({ name: "shop.example.com", lets: true });
      // W10: who asks is found first: a token that ended is answered so, before the name is read.
      const ended = await fetch(`http://127.0.0.1:${other.port}/api/v1/gateway/lets?name=shop.example.com`, { headers: { host: `localhost:${other.port}`, "x-test-ended": "yes" } });
      expect([ended.status, await ended.json()]).toEqual([401, { error: "token.ended" }]);
      // What is no name as GW2 says one: upper case, a port, an address of a machine, nothing.
      for (const name of ["Shop.example.com", "shop.example.com:80", "127.0.0.1", "localhost", ""]) expect({ name, status: (await lets(name)).status }).toEqual({ name, status: 400 });
      expect((await ask("GET", "/api/v1/gateway/lets", undefined, undefined, undefined, other)).body).toEqual({ error: "input.invalid" });
    } finally {
      await other.stop();
    }
  });

  test("GW5 an address is named by one part of a path", async () => {
    const h = (await host("gw5.localhost")).body.id as Id;
    const names = ["guide", "Guide", "a b", "index.html", "üñí", "@acme", "a:b", "%2F", "a".repeat(255), "...", "-", "~user"];
    for (const name of names) {
      expect({ name, part: isPart(name) }).toEqual({ name, part: true });
      expect({ name, status: (await address(h, name)).status }).toEqual({ name, status: 201 });
    }
    // `Guide` and `guide` are two addresses.
    expect((await kernel.child(h, "Guide"))!.id).not.toBe((await kernel.child(h, "guide"))!.id);
    const not = [".", "..", "a/b", "a\\b", "a\nb", "a\u007fb", "a\u0085b", "a\ufffdb", "a\u200bb", "a\u00adb", "\ufeffa", "e\u0301"];
    for (const name of not) {
      expect({ name, part: isPart(name) }).toEqual({ name, part: false });
      expect({ name, ...(await address(h, name)) }).toEqual({ name, ...refused("name") });
    }
    // R13, CL2: NUL in a name is refused by the kernel's rules before the gateway's.
    expect(isPart("a\u0000b")).toBe(false);
    expect(await address(h, "a\u0000b")).toEqual({ status: 400, body: { error: "atom.name_invalid" } });
    expect(isPart("")).toBe(false);
    expect(isPart("a".repeat(256))).toBe(false);
    expect(isPart("\ud800")).toBe(false);
    // Renamed to what is no part.
    const guide = (await kernel.child(h, "guide"))!;
    expect(await ask("PATCH", `${A}/${guide.id}`, "root", { doc: { ...guide.doc, name: "a/b" } })).toEqual(refused("name"));
  });

  test("GW6, GW10, GW13 what an address serves is one thing, each as its rule says", async () => {
    const h = (await host("gw6.localhost")).body.id as Id;
    let n = 0;
    const serving = (serves: unknown, as = "alice") => address(h, `a${n++}`, { serves }, as);

    // Files: a name, a version or a range, and paths in the archive.
    const files = (more: Record<string, unknown> = {}) => ({ files: { of: "@acme/hello", ...more } });
    for (const serves of [
      files(), files({ version: "1.0.0" }), files({ version: "^1.0.0" }), files({ version: ">=1.2.0 <2.0.0 || 3.x" }), files({ version: "*" }),
      files({ folder: "package/dist/app/esm" }), files({ folder: "a", index: "main.html", fallback: "200.html" }), files({ index: "pages/index.html", fallback: "index.html" }),
    ]) expect({ serves, status: (await serving(serves)).status }).toEqual({ serves, status: 201 });
    expect(readServes(files())).toEqual({ kind: "files", scope: "@acme", name: "hello", version: "*", range: expect.anything(), folder: [], index: ["index.html"], fallback: null });
    expect(readServes(files({ version: "1.0.0", folder: "package/dist", fallback: "a/b.html" }))).toEqual({ kind: "files", scope: "@acme", name: "hello", version: "1.0.0", range: null, folder: ["package", "dist"], index: ["index.html"], fallback: ["a", "b.html"] });

    // A redirect: where to, with which status, and whether what is left of the path is added.
    const redirect = (more: Record<string, unknown>) => ({ redirect: more });
    for (const serves of [
      redirect({ to: "/docs/" }), redirect({ to: "/" }), redirect({ to: "https://example.com/a?b=c#d" }), redirect({ to: "http://example.com" }),
      redirect({ to: "/%C3%BC/~a!$&'()*+,;=:@" }), redirect({ to: "http://[::1]:8080/x" }), redirect({ to: "https://example.com/a@b?c=@d#@e" }), redirect({ to: "https://example.com?to=a@b" }), redirect({ to: "https://xn--bcher-kva.example/" }),
      redirect({ to: "/new/", status: 301, rest: true }), redirect({ to: "https://example.com/new/", status: 308, rest: true }), redirect({ to: "/a?b#c", status: 307, rest: false }),
    ]) expect({ serves, status: (await serving(serves, "bob")).status }).toEqual({ serves, status: 201 });
    expect(readServes(redirect({ to: "/docs/" }))).toEqual({ kind: "redirect", to: "/docs/", status: 302, rest: false });

    const wrong: [unknown, string][] = [
      [null, "serves"], ["files", "serves"], [[], "serves"], [{}, "serves"], [{ proxy: {} }, "serves"], [{ files: { of: "@acme/hello" }, redirect: { to: "/" } }, "serves"],
      [{ files: null }, "serves.files"], [{ files: [] }, "serves.files"], [files({ other: 1 }), "serves.files"],
      [{ files: {} }, "serves.files.of"], [files({ of: "acme/hello" }), "serves.files.of"], [files({ of: "@acme" }), "serves.files.of"], [files({ of: "@Acme/hello" }), "serves.files.of"], [files({ of: "@acme/hello/x" }), "serves.files.of"], [files({ of: 1 }), "serves.files.of"],
      [files({ version: 1 }), "serves.files.version"], [files({ version: "" }), "serves.files.version"], [files({ version: "latest" }), "serves.files.version"], [files({ version: "v1.0.0" }), "serves.files.version"], [files({ version: "1.0.0+build" }), "serves.files.version"],
      [files({ folder: "" }), "serves.files.folder"], [files({ folder: "/a" }), "serves.files.folder"], [files({ folder: "a/" }), "serves.files.folder"], [files({ folder: "a/../b" }), "serves.files.folder"], [files({ folder: "a\\b" }), "serves.files.folder"], [files({ folder: 1 }), "serves.files.folder"],
      [files({ index: "" }), "serves.files.index"], [files({ index: "../index.html" }), "serves.files.index"], [files({ index: null }), "serves.files.index"],
      [files({ fallback: "" }), "serves.files.fallback"], [files({ fallback: "a//b" }), "serves.files.fallback"], [files({ fallback: null }), "serves.files.fallback"], [files({ fallback: false }), "serves.files.fallback"],
      [{ redirect: null }, "serves.redirect"], [redirect({ to: "/", other: 1 }), "serves.redirect"],
      [redirect({}), "serves.redirect.to"], [redirect({ to: 1 }), "serves.redirect.to"], [redirect({ to: "" }), "serves.redirect.to"], [redirect({ to: "docs" }), "serves.redirect.to"], [redirect({ to: "//evil.example/" }), "serves.redirect.to"],
      [redirect({ to: "/\\evil.example" }), "serves.redirect.to"], [redirect({ to: "https://example.com\\@evil.example" }), "serves.redirect.to"], [redirect({ to: "/a\nb" }), "serves.redirect.to"], [redirect({ to: "/a\u0000" }), "serves.redirect.to"],
      [redirect({ to: "ftp://example.com/" }), "serves.redirect.to"], [redirect({ to: "javascript:alert(1)" }), "serves.redirect.to"], [redirect({ to: "https://" }), "serves.redirect.to"], [redirect({ to: "https://?a" }), "serves.redirect.to"], [redirect({ to: "http://:80/" }), "serves.redirect.to"], [redirect({ to: "https:example.com" }), "serves.redirect.to"],
      [redirect({ to: `/${"a".repeat(2048)}` }), "serves.redirect.to"],
      // What a `Location` cannot carry as it is, and an address that names a user.
      [redirect({ to: "/\u00fc" }), "serves.redirect.to"], [redirect({ to: "/\u20ac" }), "serves.redirect.to"], [redirect({ to: "/a b" }), "serves.redirect.to"], [redirect({ to: "https://example.com/ " }), "serves.redirect.to"],
      [redirect({ to: "https://\u00fc.example/" }), "serves.redirect.to"], [redirect({ to: "/a\tb" }), "serves.redirect.to"], [redirect({ to: "/a\u007f" }), "serves.redirect.to"],
      [redirect({ to: "https://trusted@evil.example/" }), "serves.redirect.to"], [redirect({ to: "https://a:b@evil.example/" }), "serves.redirect.to"], [redirect({ to: "https://:b@evil.example/" }), "serves.redirect.to"], [redirect({ to: "https://@evil.example/" }), "serves.redirect.to"], [redirect({ to: "https://:@evil.example/" }), "serves.redirect.to"], [redirect({ to: "http://example.com@evil.example" }), "serves.redirect.to"],
      [redirect({ to: "/", status: 303 }), "serves.redirect.status"], [redirect({ to: "/", status: "301" }), "serves.redirect.status"], [redirect({ to: "/", status: 200 }), "serves.redirect.status"],
      [redirect({ to: "/", rest: "yes" }), "serves.redirect.rest"], [redirect({ to: "/", rest: null }), "serves.redirect.rest"],
      // With what is left added, `to` ends with `/` and says no query and no `#`.
      [redirect({ to: "/new", rest: true }), "serves.redirect.to"], [redirect({ to: "/new/?a=1", rest: true }), "serves.redirect.to"], [redirect({ to: "/new?a=/", rest: true }), "serves.redirect.to"], [redirect({ to: "/new/#a/", rest: true }), "serves.redirect.to"],
    ];
    for (const [serves, field] of wrong) {
      // What the type says of `serves` comes first where it is there and no object (T4); a `null` is no field to a type, and is the gateway's to refuse.
      const answered = await serving(serves);
      const typed = serves !== null && (typeof serves !== "object" || Array.isArray(serves));
      if (typed) expect({ serves, ...answered }).toMatchObject({ serves, status: 400, body: { error: "type.refused", rule: "T4", field: "serves" } });
      else expect({ serves, ...answered }).toEqual({ serves, ...refused(field) });
      expect({ serves, read: readServes(serves) }).toEqual({ serves, read: { wrong: field } });
    }
    expect(Buffer.byteLength(`/${"a".repeat(2047)}`)).toBe(2048);
    expect((await serving(redirect({ to: `/${"a".repeat(2047)}` }))).status).toBe(201);

    // A change is asked of the whole doc it then has; and so is a change of type.
    const made = (await serving(redirect({ to: "/x" }))).body;
    expect(await ask("PATCH", `${A}/${made.id}`, "alice", { doc: { ...made.doc, serves: { redirect: { to: "x" } } } })).toEqual(refused("serves.redirect.to"));
    expect((await ask("PATCH", `${A}/${made.id}`, "alice", { doc: { name: made.doc.name, type: made.doc.type } })).status).toBe(200);
    // An atom that is neither a host nor an address says of `serves` what it likes.
    const folder = await kernel.create({ parent_id: (await kernel.byUrn("userdir/root"))!.id, doc: { name: "gw6-folder", type: "atom.folder" } });
    expect((await make(folder.id, { name: "free", type: "atom.folder", serves: "anything" })).status).toBe(201);
    // What reached the store another way and cannot be read serves nothing, as if it said none.
    expect(servesOf({ name: "a", type: "gateway.address", serves: { proxy: {} } })).toBeNull();
    expect(servesOf({ name: "a", type: "gateway.address" })).toBeNull();
    expect(servesOf({ name: "a", type: "gateway.address", serves: { redirect: { to: "/x" } } })).toEqual({ kind: "redirect", to: "/x", status: 302, rest: false });
  });

  test("GW8 who may write an address is who may write its atom; a host is given to others by a grant", async () => {
    const h = (await host("gw8.localhost")).body.id as Id;
    // carol holds nothing under `gateway`: what is there is not there for her.
    expect((await address(h, "x", {}, "carol")).status).toBe(404);
    expect((await host("gw8c.localhost", {}, "carol")).status).toBe(404);
    // A list of its own on the host gives it to her, and decides alone (P4): bob, who wrote under `gateway`, writes there no more.
    await grant(h, users.carol!, "writer");
    expect((await address(h, "x", {}, "carol")).status).toBe(201);
    expect((await address(h, "y", {}, "bob")).status).toBe(404);
    expect((await host("gw8c.localhost", {}, "carol")).status).toBe(404);
    // And nobody opens what is under it but who its list says: it grants role/visitor to nobody.
    const guest = (await kernel.byUrn("user/guest"))!.id;
    expect(await kernel.can(guest, "address.open", h)).toBe(false);
    expect(await kernel.can(users.root!, "address.open", h)).toBe(true);
    // W16: a grant gives no more than its maker holds: the administrators, who own it, give role/visitor; carol, who writes, does not.
    const rbac = (await kernel.byUrn("rbac"))!.id;
    const list = (await kernel.child(rbac, h))!;
    const visitor = (await kernel.byUrn("role/visitor"))!.id;
    const everyone = { name: (await kernel.byUrn("group/unauthenticated"))!.id, type: "atom.rbac.group", role_id: visitor };
    expect((await make(list.id, everyone, "carol")).body).toEqual({ error: "permission.denied", permission: "atom.share" });
    expect((await make(list.id, everyone, "root")).status).toBe(201);
    expect(await kernel.can(guest, "address.open", h)).toBe(true);
    // Who may share what governs an address decides who opens it: a private address whose list is removed is as public as what is above it.
    const priv = (await address(h, "private", {}, "carol")).body.id as Id;
    await grant(priv, users.carol!, "writer");
    expect(await kernel.can(guest, "address.open", priv)).toBe(false);
    const own = (await kernel.child(rbac, priv))!;
    expect((await ask("DELETE", `${A}/${own.id}`, "carol")).body).toEqual({ error: "permission.denied", permission: "atom.share" });
    expect((await ask("DELETE", `${A}/${own.id}`, "root")).status).toBe(200);
    expect(await kernel.can(guest, "address.open", priv)).toBe(true);
    // The guest writes where it is granted to, as anyone: what it wrote serves no more than the guest may get (GW9).
    await grant(h, guest, "writer");
    expect((await ask("POST", A, undefined, { parent_id: h, doc: { name: "by-guest", type: "gateway.address", serves: { redirect: { to: "/" } } } })).status).toBe(201);
    expect(await ask("POST", A, undefined, { parent_id: h, doc: { name: "by-guest-2", type: "gateway.address", serves: { files: { of: "@acme/hello" } } } })).toEqual(refused("serves.files.of"));
  });

  test("GW9 files are of an entry the one who writes may get: made, changed in any part, or moved", async () => {
    const h = (await host("gw9.localhost")).body.id as Id;
    const files = { files: { of: "@acme/hello" } };
    // alice published it and may get it; bob may not, and an entry that is not there is refused the same.
    const made = await address(h, "app", { serves: files }, "alice");
    expect(made.status).toBe(201);
    expect(made.body.updated_by).toBe(users.alice);
    expect(await address(h, "bobs", { serves: files }, "bob")).toEqual(refused("serves.files.of"));
    for (const of of ["@acme/nothing", "@nobody/hello"]) expect({ of, ...(await address(h, "none", { serves: { files: { of } } }, "alice")) }).toEqual({ of, ...refused("serves.files.of") });
    // What is not there is asked as much as what may not be got: the same lookups and one permission, so that the time does not tell them apart.
    const asked = async (of: string, as: string) => {
      const counts = { child: 0, can: 0 };
      const child = kernel.child.bind(kernel);
      const can = kernel.can.bind(kernel);
      const reading = kernel.reading.bind(kernel);
      const transaction = kernel.transaction.bind(kernel);
      const wrapRead = (tx: ReadTx): ReadTx => ({
        ...tx,
        child: (...args) => (counts.child++, tx.child(...args)),
        can: (...args) => (counts.can++, tx.can(...args)),
        reading: work => tx.reading(inner => work(wrapRead(inner))),
      });
      const wrapWrite = (tx: WriteTx): WriteTx => ({
        ...tx,
        child: (...args) => (counts.child++, tx.child(...args)),
        can: (...args) => (counts.can++, tx.can(...args)),
        reading: work => tx.reading(inner => work(wrapRead(inner))),
        transaction: (work, by) => tx.transaction(inner => work(wrapWrite(inner)), by),
        tryTransaction: (work, by) => tx.tryTransaction(inner => work(wrapWrite(inner)), by),
      });
      const serving = { files: { of } };
      // What the request asks before the gateway's check is the same for each: only the check differs.
      kernel.child = (...args: Parameters<typeof child>) => (counts.child++, child(...args));
      kernel.can = (...args: Parameters<typeof can>) => (counts.can++, can(...args));
      kernel.reading = work => reading(tx => work(wrapRead(tx)));
      kernel.transaction = (work, by) => transaction(tx => work(wrapWrite(tx)), by);
      try {
        expect(await address(h, "counted", { serves: serving }, as)).toEqual(refused("serves.files.of"));
      } finally {
        kernel.child = child;
        kernel.can = can;
        kernel.reading = reading;
        kernel.transaction = transaction;
      }
      return counts;
    };
    const kept = await asked("@acme/hello", "bob");
    expect(kept.can).toBeGreaterThan(0);
    expect(await asked("@acme/nothing", "bob")).toEqual(kept);
    expect(await asked("@nobody/hello", "bob")).toEqual(kept);
    expect(await asked("@acme/nothing", "alice")).toEqual(kept);
    // A redirect asks nothing of the registry.
    expect((await address(h, "away", { serves: { redirect: { to: "/app/" } } }, "bob")).status).toBe(201);

    // As the request is asked: a token within what it names (A33).
    const entry = (await kernel.child((await kernel.child((await kernel.byUrn("registry"))!.id, "@acme"))!.id, "hello"))!;
    const permissions = ["atom.get", "atom.create", "atom.edit", "atom.delete"];
    expect(await address(h, "t1", { serves: files }, "alice", { permissions, atoms: [gateway.id] })).toEqual(refused("serves.files.of"));
    expect(await address(h, "t2", { serves: files }, "alice", { permissions: ["atom.create"], atoms: null })).toMatchObject({ status: 404 });
    expect((await address(h, "t3", { serves: files }, "alice", { permissions, atoms: [gateway.id, entry.id] })).status).toBe(201);

    // bob may edit the address: changing any part of it makes him answer for it, and he may not get the entry.
    const app = (await kernel.get(made.body.id))!;
    expect(await ask("PATCH", `${A}/${app.id}`, "bob", { doc: { ...app.doc, note: "mine" } })).toEqual(refused("serves.files.of"));
    expect(await ask("PATCH", `${A}/${app.id}`, "bob", { config: { note: 1 } })).toEqual(refused("serves.files.of"));
    expect(await ask("PATCH", `${A}/${app.id}`, "bob", { urn: "gw9/app" })).toEqual(refused("serves.files.of"));
    // He may make it serve what he may get, or nothing: and then answers for it.
    expect((await kernel.get(app.id))!.updated_by).toBe(users.alice!);
    // Moved, or renamed, by him: refused, as a move records the mover (R10).
    const other = (await address(h, "other", {}, "bob")).body.id as Id;
    expect(await ask("POST", `${A}/${app.id}/move`, "bob", { parent_id: other })).toEqual(refused("serves.files.of"));
    expect(await ask("PATCH", `${A}/${app.id}`, "bob", { doc: { ...app.doc, name: "renamed" } })).toEqual(refused("serves.files.of"));
    expect((await kernel.get(app.id))!.parent_id).toBe(h);
    // By alice: moved, and she is still who wrote it last.
    expect((await ask("POST", `${A}/${app.id}/move`, "alice", { parent_id: other })).status).toBe(200);
    expect({ parent: (await kernel.get(app.id))!.parent_id, by: (await kernel.get(app.id))!.updated_by }).toEqual({ parent: other, by: users.alice! });
    // By an administrator, who may get every entry: moved, and the administrator answers for it from then on.
    expect((await ask("POST", `${A}/${app.id}/move`, "root", { parent_id: h })).status).toBe(200);
    expect((await kernel.get(app.id))!.updated_by).toBe(users.root!);
    // Moving what is above an address asks nothing of it, and leaves who wrote it.
    expect((await ask("POST", `${A}/${app.id}/move`, "alice", { parent_id: other })).status).toBe(200);
    const second = (await host("gw9b.localhost")).body.id as Id;
    expect((await ask("POST", `${A}/${other}/move`, "bob", { parent_id: second })).status).toBe(200);
    expect({ parent: (await kernel.get(other))!.parent_id, by: (await kernel.get(app.id))!.updated_by }).toEqual({ parent: second, by: users.alice! });
    // When bob takes the files off, the address is his.
    expect((await ask("PATCH", `${A}/${app.id}`, "bob", { doc: { name: app.doc.name, type: app.doc.type, serves: { redirect: { to: "/" } } } })).status).toBe(200);
    expect((await kernel.get(app.id))!.updated_by).toBe(users.bob!);
  });

  test("W2, T12 what the gateway asks comes after the permissions and with the types", async () => {
    const h = (await host("w2.localhost")).body.id as Id;
    // carol may not see the host: a wrong name or a wrong serves is not told to her.
    expect((await address(h, "a/b", { serves: 1 }, "carol")).body).toEqual({ error: "atom.not_found" });
    // Who may see and not create is refused by the permission, before the name is asked.
    const reader = await kernel.create({ parent_id: (await kernel.byUrn("roles"))!.id, doc: { name: "gateway-test-reader", type: "atom.role" } });
    await kernel.create({ parent_id: reader.id, doc: { name: (await kernel.byUrn("permission/atom.get"))!.id, type: "atom.role.permission" } });
    roles.reader = reader.id;
    await grant(gateway, users.carol!, "reader");
    expect((await address(h, "a/b", {}, "carol")).body).toEqual({ error: "permission.denied", permission: "atom.create" });
    // A doc without a name is refused as any is (R3), and a type there is not as T1 says.
    expect((await make(h, { type: "gateway.address" })).body.error).toBe("atom.name_required");
    expect((await make(h, { name: "x", type: "gateway.nothing" })).body.error).toBe("type.unknown");
    // What the types say comes before what the gateway asks: a `serves` that is no object is the type's to refuse (T4).
    expect((await address(h, "a/b", { serves: "text" })).body).toEqual({ error: "type.refused", rule: "T4", field: "serves" });
    // And what the kernel asks of an atom comes last: a name that is taken is said after a `serves` that is wrong.
    expect((await address(h, "taken")).status).toBe(201);
    expect(await address(h, "taken", { serves: { redirect: { to: "nowhere" } } })).toEqual(refused("serves.redirect.to"));
    expect((await address(h, "taken", { serves: { redirect: { to: "/" } } })).body).toEqual({ error: "atom.name_taken" });
    // A refusal leaves nothing.
    expect(await address(h, "left", { serves: { redirect: { to: "nowhere" } } })).toEqual(refused("serves.redirect.to"));
    expect(await kernel.child(h, "left")).toBeNull();
  });
});
