// GW3, GW4, GW7, GW13 and the order of GW15 (the-gateway.md): what a request that comes
// under a host of the gateway is answered, as far as a redirect. The files of a version
// (GW9 to GW12) and `served` (GW14) are asked in gateway-files.test.ts.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect } from "node:net";
import type { Atom, Id, NewAtom } from "../../contract/model";
import type { Kernel, ReadTx } from "../kernel/kernel";
import type { Asker, Scope } from "./asker";
import { nameUnder } from "./gateway/names";
import { goesTo } from "./gateway/redirect";
import { ASKED_AT_MOST, PARTS_DEEP, servingOf } from "./gateway/walk";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { makeSession } from "./store/sessions";
import { makeToken } from "./store/tokens";

const log: Log = { info: () => {}, error: () => {} };
const A = "/api/v1/atoms";
const UNKNOWN = { error: "address.unknown" };

let atom: Started;
let kernel: Kernel;
let gateway: Atom;
const users: Record<string, Id> = {};
const roles: Record<string, Id> = {};

type Answer = { status: number; headers: Headers; text: string; body: any };

/** A request under a name (none: Atom's own), as a user (none: the guest), with a token's scope when one is given. */
async function ask(name: string | null, path: string, more: { method?: string; as?: string; token?: Partial<Scope>; headers?: Record<string, string>; body?: unknown; on?: Started } = {}): Promise<Answer> {
  const on = more.on ?? atom;
  const headers: Record<string, string> = { host: name === null ? `localhost:${on.port}` : name.includes(":") ? name : `${name}:${on.port}`, ...more.headers };
  if (more.as !== undefined) headers["x-test-as"] = users[more.as] ?? more.as;
  if (more.token !== undefined) headers["x-test-token"] = JSON.stringify(more.token);
  if (more.body !== undefined) headers["content-type"] = "application/json";
  const answer = await fetch(`http://127.0.0.1:${on.port}${path}`, { method: more.method ?? "GET", headers, body: more.body === undefined ? undefined : JSON.stringify(more.body), redirect: "manual" });
  const text = await answer.text();
  let body: unknown = null;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: answer.status, headers: answer.headers, text, body };
}

/** A request written byte for byte, for what a client would not send: the status and the headers of its answer. */
function raw(lines: string[], on: Started = atom): Promise<{ status: number; headers: Record<string, string>; text: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(on.port, "127.0.0.1");
    let got = "";
    socket.on("connect", () => socket.write(Buffer.from(`${lines.join("\r\n")}\r\nConnection: close\r\n\r\n`, "latin1")));
    socket.on("data", piece => (got += piece.toString("latin1")));
    socket.on("error", reject);
    socket.on("close", () => {
      const [head = "", ...rest] = got.split("\r\n\r\n");
      const [first = "", ...fields] = head.split("\r\n");
      resolve({ status: Number(first.split(" ")[1] ?? 0), headers: Object.fromEntries(fields.map(field => [field.slice(0, field.indexOf(":")).toLowerCase(), field.slice(field.indexOf(":") + 1).trim()])), text: rest.join("\r\n\r\n") });
    });
  });
}

const tested = (kernel: () => Kernel) =>
  (async (req: Request): Promise<Asker> => {
    const as = req.headers.get("x-test-as");
    if (as === null) return { user: (await kernel().byUrn("user/guest"))!.id, how: "guest" };
    const token = req.headers.get("x-test-token");
    if (token === null) return { user: as, how: "token" };
    const said = JSON.parse(token) as Partial<Scope>;
    return { user: as, how: "token", scope: { token: "a-token", permissions: said.permissions ?? [], atoms: said.atoms ?? null } };
  }) as unknown as (req: Request) => Asker;

const made = (parent: Atom | Id, doc: Record<string, unknown>, as: Id = users.root!): Promise<Atom> => kernel.create({ parent_id: typeof parent === "string" ? parent : parent.id, doc: doc as NewAtom["doc"] }, as);
const host = (name: string, serves?: unknown) => made(gateway, { name, type: "gateway.host", ...(serves === undefined ? {} : { serves }) });
const address = (parent: Atom | Id, name: string, serves?: unknown) => made(parent, { name, type: "gateway.address", ...(serves === undefined ? {} : { serves }) });
const to = (where: string, more: Record<string, unknown> = {}) => ({ redirect: { to: where, ...more } });

/** A grant list of its own for an atom, with the administrators in it, and the grants given. */
async function listed(on: Atom | Id, ...grants: [Id, string, ("user" | "group")?][]): Promise<Atom> {
  const id = typeof on === "string" ? on : on.id;
  const lists = (await kernel.byUrn("rbac"))!;
  const list = (await kernel.child(lists.id, id)) ?? (await kernel.create({ parent_id: lists.id, doc: { name: id, type: "atom.rbac" } }));
  const admins = (await kernel.byUrn("group/administrators"))!.id;
  if ((await kernel.child(list.id, admins)) === null) await kernel.create({ parent_id: list.id, doc: { name: admins, type: "atom.rbac.group", role_id: roles.owner! } });
  for (const [to_, role, kind] of grants) await kernel.create({ parent_id: list.id, doc: { name: to_, type: `atom.rbac.${kind ?? "user"}`, role_id: roles[role]! } });
  return list;
}

beforeAll(async () => {
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, { askedBy: tested(() => kernel), askedOnHost: tested(() => kernel) });
  kernel = atom.kernel;
  gateway = (await kernel.byUrn("gateway"))!;
  users.root = (await kernel.byUrn("user/root"))!.id;
  users.guest = (await kernel.byUrn("user/guest"))!.id;
  const usersFolder = (await kernel.byUrn("users"))!.id;
  for (const name of ["alice", "bob"]) users[name] = (await ask(null, A, { method: "POST", as: "root", body: { parent_id: usersFolder, doc: { name: `${name}@atom.test`, type: "atom.user" } } })).body.id;
  roles.owner = (await kernel.byUrn("role/owner"))!.id;
  roles.visitor = (await kernel.byUrn("role/visitor"))!.id;
});

afterAll(async () => {
  await atom.stop();
});

describe("server: the gateway answers", () => {
  test("GW3 a request is the gateway's by its Host, and then nothing of the API is there", async () => {
    await host("gw3.localhost", to("/elsewhere"));
    // Under Atom's own name the API answers, and no address is served.
    expect((await ask(null, "/health")).body).toEqual({ up: true, store: true });
    // SH1: and a path that is not the API's is the shell's page; no address is served there either.
    expect((await ask(null, "/api/v1/elsewhere")).body).toEqual({ error: "path.unknown" });
    expect((await ask(null, "/elsewhere")).body).not.toHaveProperty("error");
    // Under a host, the paths of the API are paths as any other, whatever the method.
    for (const [method, path] of [["GET", "/health"], ["GET", "/api/v1/me"], ["POST", A], ["PUT", "/api/v1/registry/@a/b/1.0.0"], ["OPTIONS", A], ["DELETE", `${A}/x`], ["HEAD", "/health"]] as const) {
      const answered = await ask("gw3.localhost", path, { method, headers: { origin: "https://app.example.com" } });
      expect({ method, path, status: answered.status, location: answered.headers.get("location") }).toEqual({ method, path, status: 302, location: "/elsewhere" });
      // No other origin is answered about, no cookie is set, and nothing is read as anything else.
      expect([...answered.headers.keys()].filter(key => key.startsWith("access-control-") || key === "set-cookie" || key === "vary")).toEqual([]);
      expect(answered.headers.get("x-content-type-options")).toBe("nosniff");
    }
    // The name is the header's, in any case, with any port or none.
    for (const header of ["GW3.Localhost", "gw3.localhost", "gw3.localhost:1", "gw3.localhost:65535", `GW3.LOCALHOST:${atom.port}`]) {
      expect({ header, status: (await raw(["GET /x HTTP/1.1", `Host: ${header}`])).status }).toEqual({ header, status: 302 });
    }
    // A name the settings let, without a host of that name: nothing serves there.
    expect(await ask("nobody.localhost", "/")).toMatchObject({ status: 404, body: UNKNOWN });
    expect((await ask("nobody.localhost", "/")).headers.get("cache-control")).toBe("no-store");
    // Any other name, and a Host that is no name, is not Atom's to answer.
    const misdirected = ["gw3.example.com", "a.gw3.localhost", "localhost:1", "localhost", "gw3.localhost.", "gw3.localhost:0", "gw3.localhost:04280", "gw3.localhost:65536", "gw3.localhost:", "gw3.localhost:80:80", "u@gw3.localhost", "gw3.localhost, gw3.localhost", "gw3.localhost/x", "127.0.0.1:1", "[::1]:1", ""];
    for (const header of misdirected) {
      const answered = await raw(["GET / HTTP/1.1", `Host: ${header}`]);
      expect({ header, status: answered.status, text: answered.text }).toEqual({ header, status: 421, text: JSON.stringify({ error: "request.misdirected" }) });
    }
    // RFC 9112 §3.2: two Host header lines are rejected at the HTTP/1.1 parser layer (400) before
    // the handler runs; a single Host with two comma-separated names is covered above (421).
    expect((await raw(["GET / HTTP/1.1", "Host: gw3.localhost", "Host: gw3.localhost"])).status).toBe(400);
    // Unregistered HTTP methods are rejected at the HTTP/1.1 parser layer (501); registered ones reach the gateway.
    expect((await raw(["BREW / HTTP/1.1", "Host: gw3.localhost"])).status).toBe(501);
    expect((await raw(["PROPFIND / HTTP/1.1", "Host: gw3.localhost"])).status).toBe(302);
    expect((await raw(["GET / HTTP/1.0"])).status).toBe(421);
    expect(["gw3.localhost:80", "GW3.Localhost", "a.b:65535"].map(nameUnder)).toEqual(["gw3.localhost", "gw3.localhost", "a.b"]);
    expect(["localhost", "gw3.localhost:080", "gw3.localhost:65536", "gw3.localhost.", "a b.localhost", "[::1]:80", ":80"].map(nameUnder)).toEqual([null, null, null, null, null, null, null]);
    // A17: where a request comes from is found as for the API.
    expect(await ask("gw3.localhost", "/", { headers: { "x-forwarded-for": "203.0.113.9" } })).toMatchObject({ status: 400, body: { error: "request.forwarded" } });
  });

  test("GW3, W13 under a host no other origin is answered about, though the settings name it", async () => {
    const other = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_ORIGINS: "https://app.example.com" }), log);
    try {
      const k = other.kernel;
      await k.create({ parent_id: (await k.byUrn("gateway"))!.id, doc: { name: "w13.localhost", type: "gateway.host", serves: to("/served") } }, (await k.byUrn("user/root"))!.id);
      const origin = { origin: "https://app.example.com" };
      // The API tells a named origin that it may read, and that its answers differ by `Origin`.
      const api = await ask(null, "/health", { on: other, headers: origin });
      expect({ allow: api.headers.get("access-control-allow-origin"), vary: api.headers.get("vary") }).toEqual({ allow: "https://app.example.com", vary: "Origin" });
      // Under a host: a redirect, nothing that serves, a token that is unknown, a request that says where it was forwarded from, and a question before a request.
      const cases: [string, string, Record<string, string>, number][] = [
        ["GET", "w13.localhost", {}, 302], ["GET", "nobody.localhost", {}, 404], ["GET", "w13.localhost", { authorization: "Bearer atom_nothing" }, 401],
        ["GET", "w13.localhost", { "x-forwarded-for": "203.0.113.9" }, 400], ["OPTIONS", "w13.localhost", { "access-control-request-method": "PUT" }, 302], ["OPTIONS", "nobody.localhost", { "access-control-request-method": "PUT" }, 404],
      ];
      for (const [method, name, headers, status] of cases) {
        const answered = await ask(name, "/api/v1/atoms", { on: other, method, headers: { ...origin, ...headers } });
        expect({ method, name, status: answered.status, said: [...answered.headers.keys()].filter(key => key.startsWith("access-control-") || key === "vary") }).toEqual({ method, name, status, said: [] });
        expect(answered.headers.get("x-content-type-options")).toBe("nosniff");
        if (status >= 400) expect({ cache: answered.headers.get("cache-control"), type: answered.headers.get("content-type") }).toEqual({ cache: "no-store", type: "application/json;charset=utf-8" });
      }
      // A name that is nobody's is still answered as it was: not the gateway's, and it says it differs by `Origin`.
      expect((await ask("w13.example.com", "/", { on: other, headers: origin })).headers.get("vary")).toBe("Origin");
    } finally {
      await other.stop();
    }
  });

  test("GW2, GW3 a name of Atom's own is never the gateway's, on any port, whatever the store holds", async () => {
    const other = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_HOSTS: "atom.example.com:8443", AVIOOS_ORIGINS: "https://app.example.com", AVIOOS_GATEWAY_HOSTS: "*.example.com" }), log);
    try {
      const k = other.kernel;
      const root = (await k.byUrn("user/root"))!.id;
      const gw = (await k.byUrn("gateway"))!.id;
      // Written past the requests about atoms, as a snapshot could: hosts named as Atom itself and as an origin that reads its answers.
      for (const name of ["atom.example.com", "app.example.com", "shop.example.com", "hello.localhost"]) await k.create({ parent_id: gw, doc: { name, type: "gateway.host", serves: to("/served") } }, root);
      const under = async (header: string) => (await raw(["GET /health HTTP/1.1", `Host: ${header}`], other)).status;
      // Under its own name, as the settings say it, Atom is the API.
      expect(await under("atom.example.com:8443")).toBe(200);
      // Under that name on another port, or none, nothing answers: not the API, and never the gateway.
      for (const header of ["atom.example.com", "atom.example.com:443", `atom.example.com:${other.port}`, "app.example.com", "app.example.com:444"]) expect({ header, status: await under(header) }).toEqual({ header, status: 421 });
      // A name the settings let is the gateway's; one they do not let is not, though a host is there.
      expect(await under("shop.example.com")).toBe(302);
      expect(await under("hello.localhost")).toBe(421);
    } finally {
      await other.stop();
    }
  });

  test("GW3, GW7 on a host a request is asked by its token or by the guest, and its cookie is not read", async () => {
    // Atom as it asks by itself: a real token and a real session.
    const real = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log);
    try {
      const k = real.kernel;
      const root = (await k.byUrn("user/root"))!.id;
      const under = (await k.byUrn("gateway"))!.id;
      const open = await k.create({ parent_id: under, doc: { name: "open.localhost", type: "gateway.host", serves: to("/open") } }, root);
      const closed = await k.create({ parent_id: under, doc: { name: "closed.localhost", type: "gateway.host", serves: to("/closed") } }, root);
      const lists = (await k.byUrn("rbac"))!;
      const list = await k.create({ parent_id: lists.id, doc: { name: closed.id, type: "atom.rbac" } });
      await k.create({ parent_id: list.id, doc: { name: (await k.byUrn("group/administrators"))!.id, type: "atom.rbac.group", role_id: (await k.byUrn("role/owner"))!.id } });
      const on = (name: string, headers: Record<string, string> = {}) => ask(name, "/", { on: real, headers });
      const bearer = async (permissions: string[], atoms: Id[] | null = null) => ({ authorization: `Bearer ${(await makeToken(k, root, { label: "t", permissions, atoms, days: 1 })).token}` });

      // The guest opens what is public, and not what has a list of its own that does not say so.
      expect((await on("open.localhost")).status).toBe(302);
      expect(await on("closed.localhost")).toMatchObject({ status: 404, body: UNKNOWN });
      // A session's cookie is not read: under a host its user is the guest, and no cookie is set or cleared.
      const session = (await makeSession(k, root, "password")).token;
      const cookie = { cookie: `${real.gate.cookie}=${session}` };
      expect((await ask(null, "/api/v1/me", { on: real, headers: cookie })).body).toMatchObject({ guest: false });
      expect(await on("closed.localhost", cookie)).toMatchObject({ status: 404, body: UNKNOWN });
      expect((await on("closed.localhost", { cookie: `${real.gate.cookie}=nothing-atom-knows` })).status).toBe(404);
      expect((await on("open.localhost", cookie)).headers.get("set-cookie")).toBeNull();
      // A token opens with the permissions and on the atoms it names (A33).
      expect((await on("closed.localhost", await bearer(["address.open"]))).headers.get("location")).toBe("/closed");
      expect((await on("closed.localhost", await bearer(["address.open"], [closed.id]))).status).toBe(302);
      expect((await on("closed.localhost", await bearer(["address.open"], [under]))).status).toBe(302);
      expect((await on("closed.localhost", await bearer(["address.open"], [open.id]))).status).toBe(404);
      // One that does not name `address.open` opens nothing, a public address neither.
      expect((await on("closed.localhost", await bearer(["atom.get", "atom.edit"]))).status).toBe(404);
      expect((await on("open.localhost", await bearer(["atom.get"]))).status).toBe(404);
      expect((await on("open.localhost", await bearer(["address.open"]))).status).toBe(302);
      // A token that is unknown or ended is answered so, whatever is asked, and not as the guest (W10).
      expect(await on("open.localhost", { authorization: "Bearer atom_nothing" })).toMatchObject({ status: 401, body: { error: "token.unknown" } });
      expect(await on("nobody.localhost", { authorization: "Bearer atom_nothing" })).toMatchObject({ status: 401, body: { error: "token.unknown" } });
      expect((await on("other.example.com", { authorization: "Bearer atom_nothing" })).status).toBe(421);
    } finally {
      await real.stop();
    }
  });

  test("GW4, GW5 the deepest address that serves is asked, each part a name byte for byte", async () => {
    const h = await host("gw4.localhost", to("/at-host"));
    const guide = await address(h, "guide", to("/at-guide"));
    const start_ = await address(guide, "start");
    await address(start_, "now", to("/at-now"));
    await address(h, "Guide", to("/at-Guide"));
    await address(h, "über", to("/at-uber"));
    await address(h, "a b", to("/at-space"));
    await address(h, "%41", to("/at-percent"));
    const at = async (path: string) => (await ask("gw4.localhost", path)).headers.get("location");

    expect(await at("/")).toBe("/at-host");
    expect(await at("/guide")).toBe("/at-guide");
    expect(await at("/guide/")).toBe("/at-guide");
    // An atom on the way that says no `serves` hides nothing: what is above it is asked.
    expect(await at("/guide/start")).toBe("/at-guide");
    expect(await at("/guide/start/now")).toBe("/at-now");
    expect(await at("/guide/start/now/and/more")).toBe("/at-now");
    expect(await at("/guide/other")).toBe("/at-guide");
    expect(await at("/nothing/guide")).toBe("/at-host");
    // A part is the child of that name and no other.
    expect(await at("/Guide")).toBe("/at-Guide");
    expect(await at("/GUIDE")).toBe("/at-host");
    // Its percent-encoding is taken off once, as UTF-8.
    expect(await at("/%67uide")).toBe("/at-guide");
    expect(await at("/%C3%BCber")).toBe("/at-uber");
    expect(await at("/a%20b")).toBe("/at-space");
    expect(await at("/%2541")).toBe("/at-percent");
    expect(await at("/%41")).toBe("/at-host");
    expect(await at("/%2567uide")).toBe("/at-host");
    // What is no part names no child: the way ends above it.
    for (const path of ["/guide%2Fstart/now", "/%E0%A4%A/x", "/gu%00ide", "//guide", "/guide//start/now"]) {
      const answered = await raw([`GET ${path} HTTP/1.1`, "Host: gw4.localhost"]);
      expect({ path, location: answered.headers.location }).toEqual({ path, location: path.startsWith("/guide/") ? "/at-guide" : "/at-host" });
    }
    // Bytes that are not UTF-8 reach Atom as U+FFFD, which no address is named by.
    expect((await raw(["GET /\xfcber HTTP/1.1", "Host: gw4.localhost"])).headers.location).toBe("/at-host");
    // `.` and `..` are taken out of the path as a browser does, and a `\` is a `/`.
    for (const [path, location] of [["/x/../guide", "/at-guide"], ["/guide/./start/now", "/at-now"], ["/guide/start/now/..", "/at-guide"], ["/guide\\start\\now", "/at-now"], ["/x/%2e%2e/guide", "/at-guide"]] as const) {
      expect({ path, location: (await raw([`GET ${path} HTTP/1.1`, "Host: gw4.localhost"])).headers.location }).toEqual({ path, location });
    }

    // At most 32 parts name addresses.
    const deep = await host("deep.localhost", to("/depth-0"));
    let last: Atom = deep;
    for (let depth = 1; depth <= PARTS_DEEP + 1; depth++) last = await address(last, "d", to(`/depth-${depth}`));
    const down = (parts: number) => ask("deep.localhost", "/d".repeat(parts));
    expect((await down(PARTS_DEEP)).headers.get("location")).toBe(`/depth-${PARTS_DEEP}`);
    expect((await down(PARTS_DEEP + 1)).headers.get("location")).toBe(`/depth-${PARTS_DEEP}`);

    // Only a host's type right under `gateway`, and addresses' types below it, are on the way.
    await made(gateway, { name: "folder.localhost", type: "atom.folder", serves: to("/never") });
    expect(await ask("folder.localhost", "/")).toMatchObject({ status: 404, body: UNKNOWN });
    const inner = await made(h, { name: "folder", type: "atom.folder", serves: to("/never") });
    await address(inner, "below", to("/never"));
    expect(await at("/folder")).toBe("/at-host");
    expect(await at("/folder/below")).toBe("/at-host");
    // Where none serves: nothing.
    const bare = await host("bare.localhost");
    await address(bare, "a");
    for (const path of ["/", "/a", "/a/b"]) expect({ path, ...(await ask("bare.localhost", path)) }).toMatchObject({ path, status: 404, body: UNKNOWN });
    // A `serves` Atom cannot read serves nothing, as if none were said.
    await address(h, "wrong", { proxy: { to: "http://127.0.0.1/" } });
    await address(h, "wrong-to", to("nowhere"));
    expect(await at("/wrong")).toBe("/at-host");
    expect(await at("/wrong-to")).toBe("/at-host");
  });

  test("GW4, GW7 an address opens to who holds address.open, and one that may not be opened covers its path", async () => {
    const h = await host("gw7.localhost", to("/public/", { rest: true }));
    const priv = await address(h, "private", to("/secret"));
    await address(priv, "inner", to("/inner"));
    const shared = await address(priv, "shared", to("/shared"));
    await listed(priv, [users.alice!, "visitor"]);
    await listed(shared, [(await kernel.byUrn("group/unauthenticated"))!.id, "visitor", "group"], [(await kernel.byUrn("group/authenticated"))!.id, "visitor", "group"]);
    const at = async (path: string, as?: string, token?: Partial<Scope>) => {
      const answered = await ask("gw7.localhost", path, { as, token });
      return answered.status === 302 ? answered.headers.get("location") : answered.status;
    };

    // Public where nothing says otherwise: the guest and anyone signed in.
    expect(await at("/x")).toBe("/public/x");
    expect(await at("/x", "bob")).toBe("/public/x");
    // A list of its own decides alone (P4): alice and the administrators open it, the guest and bob do not.
    expect(await at("/private", "alice")).toBe("/secret");
    expect(await at("/private", "root")).toBe("/secret");
    expect(await at("/private/inner", "alice")).toBe("/inner");
    // What may not be opened is as a name nobody made: what is above answers, as it would of any path.
    expect(await at("/private")).toBe("/public/private");
    expect(await at("/private", "bob")).toBe("/public/private");
    expect(await at("/private/inner")).toBe("/public/private/inner");
    expect(await at("/nobody-made-this")).toBe("/public/nobody-made-this");
    // Below it, an address with a list that says so is public again.
    expect(await at("/private/shared")).toBe("/shared");
    expect(await at("/private/shared", "bob")).toBe("/shared");
    // A token within what it names.
    expect(await at("/private", "alice", { permissions: ["address.open"] })).toBe("/secret");
    expect(await at("/private", "alice", { permissions: ["atom.get"] })).toBe(404);
    expect(await at("/private", "alice", { permissions: ["address.open"], atoms: [shared.id] })).toBe(404);

    // What is above is told that its path is covered: it has nothing of its own there (files answer no file, GW10).
    const way = async (path: string, user: Id) => {
      const serving = await servingOf(kernel, { user, how: "token" }, gateway, h, path.slice(1).split("/"));
      return serving === null ? null : { at: serving.atom.name, covered: serving.covered, left: serving.left };
    };
    expect(await way("/private/x", users.guest!)).toEqual({ at: "gw7.localhost", covered: true, left: ["private", "x"] });
    expect(await way("/private/inner", users.guest!)).toEqual({ at: "gw7.localhost", covered: true, left: ["private", "inner"] });
    expect(await way("/private/x", users.alice!)).toEqual({ at: "private", covered: false, left: ["x"] });
    expect(await way("/nobody-made-this/x", users.guest!)).toEqual({ at: "gw7.localhost", covered: false, left: ["nobody-made-this", "x"] });
    expect(await way("/private/shared/x", users.guest!)).toEqual({ at: "shared", covered: false, left: ["x"] });
    // Where nothing above may be opened either, the answer is the one of a host nobody made.
    const closed = await host("closed7.localhost", to("/closed"));
    await listed(closed);
    const hidden = await ask("closed7.localhost", "/");
    const absent = await ask("nobody7.localhost", "/");
    expect({ status: hidden.status, text: hidden.text, headers: [...hidden.headers.keys()].sort() }).toEqual({ status: absent.status, text: absent.text, headers: [...absent.headers.keys()].sort() });
    expect(hidden).toMatchObject({ status: 404, body: UNKNOWN });
    // What is not there is asked a permission as what may not be opened is: the same number, with the lookups of its own path.
    const asked = async (name: string, path: string) => {
      let count = 0;
      const can = kernel.can.bind(kernel);
      const reading = kernel.reading.bind(kernel);
      const wrap = (tx: ReadTx): ReadTx => ({
        ...tx,
        can: (...args) => (count++, tx.can(...args)),
        reading: work => tx.reading(inner => work(wrap(inner))),
      });
      kernel.can = (...args: Parameters<typeof can>) => (count++, can(...args));
      kernel.reading = work => reading(tx => work(wrap(tx)));
      try {
        await ask(name, path);
      } finally {
        kernel.can = can;
        kernel.reading = reading;
      }
      return count;
    };
    expect(await asked("closed7.localhost", "/")).toBe(await asked("nobody7.localhost", "/"));
    expect(await asked("gw7.localhost", "/private")).toBe(await asked("gw7.localhost", "/nobody-made-this"));
    expect(await asked("gw7.localhost", "/private/inner")).toBe(await asked("gw7.localhost", "/private/nobody-made-this"));
    expect(await asked("gw7.localhost", "/private")).toBeGreaterThan(await asked("gw7.localhost", "/"));
    // How many are asked is said by the path alone: one for the host and one for each part that could name an address, four at most.
    for (const [name, path, count] of [
      ["gw7.localhost", "/", 1], ["nobody7.localhost", "/", 1], ["closed7.localhost", "/", 1],
      ["gw7.localhost", "/private", 2], ["gw7.localhost", "/nobody-made-this", 2], ["nobody7.localhost", "/x", 2],
      ["gw7.localhost", "/private/x", 3], ["gw7.localhost", "/nobody-made-this/x", 3], ["gw7.localhost", "/private/inner", 3], ["gw7.localhost", "/private/shared", 3],
      ["gw7.localhost", "/private/shared/x", 4], ["gw7.localhost", "/a/b/c/d/e/f/g", 4], ["nobody7.localhost", "/a/b/c/d/e/f/g", 4],
      // What is no part of a path ends the count as it ends the way.
      ["gw7.localhost", "/private/", 2], ["gw7.localhost", "/private//x", 2], ["gw7.localhost", "/private/%2F/x", 2],
    ] as const) {
      expect({ name, path, asked: await asked(name, path) }).toEqual({ name, path, asked: count });
    }
    // An address that is there and says no `serves` is asked as a name nobody made.
    const silent = await host("silent.localhost", to("/silent"));
    await address(silent, "plain");
    await listed(await address(silent, "private", to("/secret")));
    const counts = await Promise.all(["/plain", "/nobody-made-this", "/private"].map(path => asked("silent.localhost", path)));
    expect(counts).toEqual([counts[0]!, counts[0]!, counts[0]!]);
    expect((await ask("silent.localhost", "/plain")).headers.get("location")).toBe("/silent");

    // Of the atoms that say `serves`, the four deepest are asked: past them nothing serves, whatever lies above.
    expect(ASKED_AT_MOST).toBe(4);
    const tower = await host("tower.localhost", to("/level-0"));
    let level: Atom = tower;
    const levels: Atom[] = [];
    for (let n = 1; n <= ASKED_AT_MOST + 2; n++) {
      level = await address(level, "l", to(`/level-${n}`));
      await listed(level, [users.alice!, "visitor"]);
      levels.push(level);
    }
    const up = async (parts: number, as?: string) => {
      const answered = await ask("tower.localhost", "/l".repeat(parts), { as });
      return answered.status === 302 ? answered.headers.get("location") : answered.status;
    };
    expect(await up(6, "alice")).toBe("/level-6");
    // The guest opens none of them: below three that may not be opened, the host answers; with more on the way, nothing does.
    expect(await up(1)).toBe("/level-0");
    expect(await up(3)).toBe("/level-0");
    expect(await up(4)).toBe(404);
    expect(await up(6)).toBe(404);
    // A name nobody made is counted as an address that may not be opened: where the four end tells nothing of which it was.
    const missing = async (parts: number) => {
      const answered = await ask("tower.localhost", `${"/l".repeat(parts)}/nobody-made-this`);
      return answered.status === 302 ? answered.headers.get("location") : answered.status;
    };
    expect(await missing(2)).toBe("/level-0");
    expect(await missing(3)).toBe(404);
    // And so is an address that is there and says no `serves`.
    await address(levels[1]!, "plain");
    await address(levels[2]!, "plain");
    expect((await ask("tower.localhost", "/l/l/plain")).headers.get("location")).toBe("/level-0");
    expect((await ask("tower.localhost", "/l/l/l/plain")).status).toBe(404);
    for (const path of ["/l".repeat(6), `${"/l".repeat(6)}/x`, `${"/l".repeat(3)}/x`, "/l".repeat(4)]) expect({ path, asked: await asked("tower.localhost", path) }).toEqual({ path, asked: ASKED_AT_MOST });
    expect(await asked("tower.localhost", "/l/l/x")).toBe(ASKED_AT_MOST);
    expect(await asked("tower.localhost", "/l/x")).toBe(3);
    // An atom that says no `serves` is not counted.
    const quiet = await host("quiet.localhost", to("/quiet"));
    let below: Atom = quiet;
    for (let n = 0; n < 10; n++) below = await address(below, "q");
    expect((await ask("quiet.localhost", "/q".repeat(10))).headers.get("location")).toBe("/quiet");

    // Whatever the method: a method tells nothing of an address that may not be opened.
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS", "HEAD"]) expect({ method, status: (await ask("closed7.localhost", "/", { method })).status }).toEqual({ method, status: 404 });
  });

  test("GW13 a redirect names where to go", async () => {
    const h = await host("gw13.localhost", to("https://example.com/landing?from=atom#top"));
    await address(h, "moved", to("/new/", { status: 301, rest: true }));
    await address(h, "away", to("https://docs.example.com/v2/", { status: 308, rest: true }));
    await address(h, "temp", to("/t", { status: 307 }));
    await address(h, "plain", to("/p"));
    await address(h, "root", to("/", { rest: true }));
    const at = async (path: string, method = "GET") => {
      const answered = await raw([`${method} ${path} HTTP/1.1`, "Host: gw13.localhost"]);
      return answered.status >= 300 && answered.status < 400 ? `${answered.status} ${answered.headers.location}` : `${answered.status} ${answered.text}`;
    };

    // The status said, 302 when none is; where `to` says, as it is written.
    expect(await at("/")).toBe("302 https://example.com/landing?from=atom#top");
    expect(await at("/temp")).toBe("307 /t");
    expect(await at("/plain")).toBe("302 /p");
    // Without `rest` nothing of the request is in it: neither what is left of its path nor its query.
    expect(await at("/plain/more?x=1")).toBe("302 /p");
    // With it, what is left is added as it came, its percent-encoding kept, and then the query.
    expect(await at("/moved")).toBe("301 /new/");
    expect(await at("/moved/")).toBe("301 /new/");
    expect(await at("/moved/a/b.html?x=1&y=%20z")).toBe("301 /new/a/b.html?x=1&y=%20z");
    expect(await at("/moved/a%20b/%C3%BC/%2Fc%3Fd%23e")).toBe("301 /new/a%20b/%C3%BC/%2Fc%3Fd%23e");
    expect(await at("/moved/a/?")).toBe("301 /new/a/");
    expect(await at("/away/guide/start?lang=tr")).toBe("308 https://docs.example.com/v2/guide/start?lang=tr");
    expect(await at("/root/x")).toBe("302 /x");
    // To any method, without a body.
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS", "PATCH"]) expect(await at("/moved/a", method)).toBe("301 /new/a");
    const answered = await ask("gw13.localhost", "/moved/a", { method: "POST", body: { a: 1 } });
    expect({ status: answered.status, text: answered.text, cache: answered.headers.get("cache-control"), type: answered.headers.get("content-type"), sniff: answered.headers.get("x-content-type-options") }).toEqual({ status: 301, text: "", cache: "no-cache", type: null, sniff: "nosniff" });

    // What is left never leads to another host, or above where `to` names.
    const nothing = `404 ${JSON.stringify(UNKNOWN)}`;
    for (const path of ["/root//evil.example/", "/root//evil.example", "/moved//evil.example", "/root/\\evil.example", "/root/\\\\evil.example", "/away//evil.example/x"]) expect({ path, at: await at(path) }).toEqual({ path, at: nothing });
    // What stays below it goes on, encoded as it came.
    expect(await at("/root/%2F%2Fevil.example")).toBe("302 /%2F%2Fevil.example");
    expect(await at("/root/%5Cevil.example")).toBe("302 /%5Cevil.example");
    expect(await at("/root/evil.example/")).toBe("302 /evil.example/");
    expect(await at("/moved/%0d%0aSet-Cookie:%20a=b")).toBe("301 /new/%0d%0aSet-Cookie:%20a=b");
    // The platform takes `..` out before Atom sees the path; what a reader would still take for one does not lead above `to`.
    expect(await at("/moved/../plain")).toBe("302 /p");
    expect(goesTo({ kind: "redirect", to: "/new/", status: 302, rest: true }, "gw13.localhost", ["..", "x"], "")).toBeNull();
    expect(goesTo({ kind: "redirect", to: "/new/", status: 302, rest: true }, "gw13.localhost", ["%2e%2e", "x"], "")).toBeNull();
    expect(goesTo({ kind: "redirect", to: "https://docs.example.com/v2/", status: 302, rest: true }, "gw13.localhost", ["..", "..", "x"], "")).toBeNull();
    expect(goesTo({ kind: "redirect", to: "/new/", status: 302, rest: true }, "gw13.localhost", ["a", "..", "b"], "?q")).toBe("/new/a/../b?q");
    expect(goesTo({ kind: "redirect", to: "/new/", status: 302, rest: true }, "gw13.localhost", ["", "evil.example"], "")).toBeNull();
    expect(goesTo({ kind: "redirect", to: "/new/", status: 302, rest: false }, "gw13.localhost", ["", "evil.example"], "?q")).toBe("/new/");
  });

  test("GW15 what a gateway request is asked, in order", async () => {
    await host("gw15.localhost", to("/x"));
    // The Host, then where it comes from, then who asks, then the address.
    const forwarded = { "x-forwarded-for": "203.0.113.9" };
    expect((await ask("gw15.example.com", "/", { headers: forwarded })).status).toBe(421);
    const real = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log);
    try {
      const unknown = { authorization: "Bearer atom_nothing" };
      expect((await ask("nobody.localhost", "/", { on: real, headers: { ...forwarded, ...unknown } })).body).toEqual({ error: "request.forwarded" });
      expect((await ask("nobody.localhost", "/", { on: real, headers: unknown })).body).toEqual({ error: "token.unknown" });
      expect((await ask("nobody.localhost", "/", { on: real })).body).toEqual(UNKNOWN);
    } finally {
      await real.stop();
    }
  });
});
