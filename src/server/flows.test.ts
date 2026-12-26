// F1 to F4 and what F13 says of `served` (the-flows-atom-runs.md): what may run. A version is
// let run by an administrator, with proof, after its file was looked at; an address that
// runs a flow is written by an administrator; and which version an address runs now. A run,
// in a process of its own, is `flows-run.test.ts`.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { AtomError, type Atom, type Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import { FILE_BYTES, fit, IMPORT_BYTES, notBuns, Unfit } from "./flows/fit";
import { ranBy } from "./gateway/flow";
import { readServes, servesOf, type Flow } from "./gateway/serves";
import type { Opened } from "./gateway/unpacked";
import { archive } from "./registry/files/testing";
import { newest, since } from "./record/testing";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";

const PASSWORD = "a long enough password";
const ADMIN_PASSWORD = "the administrator's own password";
const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };
const A = "/api/v1/atoms";
const R = "/api/v1/registry";
const SHOP = "@acme/shop";
const HOST_FILE = "package/dist/host/esm/index.js";

let atom: Started;
let kernel: Kernel;
let from = "127.0.30.1";
let tests = 0;
const ids: Record<string, Id> = {};

interface Answer {
  status: number;
  body: any;
  headers: Headers;
}

interface Session {
  cookie: string;
  guard: string;
}

let admin: Session;
let second: Session;
let maker: Session;

async function ask(method: string, path: string, options: { body?: unknown; session?: Session; token?: string; host?: string; headers?: Record<string, string> } = {}): Promise<Answer> {
  const headers: Record<string, string> = { host: options.host === undefined ? `localhost:${atom.port}` : `${options.host}:${atom.port}`, "x-forwarded-for": from, ...options.headers };
  const raw = options.body instanceof Uint8Array;
  if (options.body !== undefined && !raw) headers["content-type"] = "application/json";
  if (options.session) {
    headers.origin = atom.origin;
    headers.cookie = options.session.cookie;
    if (method !== "GET" && headers["x-atom-guard"] === undefined) headers["x-atom-guard"] = options.session.guard;
  }
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
  const answer = await fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers, body: options.body === undefined ? undefined : raw ? (options.body as never) : JSON.stringify(options.body) });
  const text = await answer.text();
  let body: unknown = null;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: answer.status, body, headers: answer.headers };
}

async function signIn(name: string, password = PASSWORD): Promise<Session> {
  const answer = await ask("POST", "/api/v1/sign-in/password", { body: { name, password } });
  expect([name, answer.status]).toEqual([name, 200]);
  const cookie = answer.headers.getSetCookie().find(set => !/^(__Host-)?avioos-known/.test(set))!;
  return { cookie: cookie.split(";")[0]!, guard: answer.body.guard };
}

/** A token of the session's user, made with its proof. */
async function tokenFor(session: Session, spec: Record<string, unknown>, current: string): Promise<string> {
  const made = await ask("POST", "/api/v1/me/tokens", { session, body: { current, name: "a program", ...spec } });
  expect([made.status, made.body.error]).toEqual([201, undefined]);
  return made.body.token;
}

/** What the files of a version are: the file Atom is to run, and others that are not fit to. */
const FILES: Record<string, string> = {
  [HOST_FILE]: 'import fs from "node:fs";\nimport path from "path";\nimport { Database } from "bun:sqlite";\nimport { file } from "bun";\nexport default class Engine { flow(name) { return { run: async params => ({ name, params, fs: typeof fs, path: typeof path, Database: typeof Database, file: typeof file }) }; } }\n',
  "package/bad/package.js": 'import fs from "node:fs";\nimport pad from "left-pad";\nexport default pad;\n',
  "package/bad/again.js": 'export { a } from "re-exported";\n',
  "package/bad/requires.js": 'const it = require("required");\nexport default it;\n',
  "package/bad/dynamic.js": 'export default await import("asked-for-later");\n',
  "package/bad/beside.js": 'import "./chunk.js";\nexport default 1;\n',
  "package/bad/broken.js": "this is not ( a module\n",
  "package/bad/long.js": `import x from "${"€".repeat(200)}";\nexport default x;\n`,
  "package/fine/hashbang.js": '#!/usr/bin/env bun\nimport fs from "node:fs";\nexport default class Engine {}\n',
  "package/bad/hashbang.js": '#!/usr/bin/env bun\nimport pad from "left-pad";\nexport default pad;\n',
  "package/fine/carried.js": 'import WebSocket from "ws";\nimport { fetch } from "undici";\nexport default class Engine {}\n',
  "package/fine/computed.js": 'const name = ["left", "pad"].join("-");\nexport default class Engine { async load() { return import(name); } }\n',
  "package/fine/empty.js": "",
  // What loads another way than F3 reads: each names what it loads, and none is seen.
  "package/fine/unseen.js": 'import { createRequire } from "node:module";\nexport default class Engine {\n  a() { return import.meta.require("one"); }\n  b() { return createRequire(import.meta.url)("two"); }\n  c() { return new Worker("./three.js"); }\n  d() { return module.require("four"); }\n  e() { return require.resolve("five"); }\n}\n',
  "package/package.json": '{"name":"shop"}',
};

/** A version published by the maker, with an archive of its own: the files above and one that says the version. */
async function published(version: string, more: Record<string, string> = {}): Promise<string> {
  const sent = archive(Object.entries({ ...FILES, "package/VERSION": version, ...more }).map(([path, content]) => ({ path, content })));
  expect((await ask("PUT", `${R}/${SHOP}/files/${sent.digest}`, { session: maker, body: sent.bytes })).status).toBeLessThan(202);
  expect((await ask("PUT", `${R}/${SHOP}/${version}`, { session: maker, body: { kind: "fnet.flow", files: { build: sent.digest } } })).status).toBe(201);
  return sent.digest;
}

const runs = (version: string, body: Record<string, unknown>, by: { session?: Session; token?: string } = { session: admin }) => ask("PUT", `${R}/${SHOP}/${version}/runs`, { ...by, body });
/** Let a version run, as the first administrator, with its proof. */
const letRun = async (version: string, flows = ["main", "quote"], file = HOST_FILE) => {
  const said = await runs(version, { runs: true, file, flows, current: ADMIN_PASSWORD });
  expect([version, said.status, said.body.error]).toEqual([version, 200, undefined]);
  return said;
};
const mark = (version: string): Promise<Atom | null> => kernel.child(ids.entry!, `runs:${version}`);
const served = (at: string, session = admin) => ask("GET", `/api/v1/gateway/served?at=${encodeURIComponent(at)}`, { session });
const flow = (more: Record<string, unknown> = {}) => ({ flow: { of: SHOP, ...more } });
/** An address made by a request about atoms. */
const address = (parent: Id, name: string, serves: unknown, by: { session?: Session; token?: string } = { session: admin }) => ask("POST", A, { ...by, body: { parent_id: parent, doc: { name, type: "gateway.address", serves } } });

/** A grant list of its own for an atom, with the administrators in it, and one user given a role. */
async function granted(on: Id, user: Id, role: string): Promise<void> {
  const lists = (await kernel.byUrn("rbac"))!;
  const list = (await kernel.child(lists.id, on)) ?? (await kernel.create({ parent_id: lists.id, doc: { name: on, type: "atom.rbac" } }));
  const administrators = (await kernel.byUrn("group/administrators"))!.id;
  if ((await kernel.child(list.id, administrators)) === null) await kernel.create({ parent_id: list.id, doc: { name: administrators, type: "atom.rbac.group", role_id: (await kernel.byUrn("role/owner"))!.id } });
  await kernel.create({ parent_id: list.id, doc: { name: user, type: "atom.rbac.user", role_id: (await kernel.byUrn(`role/${role}`))!.id } });
}

const members = async () => (await kernel.byUrn("group/administrators/members"))!.id;
const administers = async (user: Id, is: boolean) => {
  const m = await members();
  const there = await kernel.child(m, user);
  if (is && there === null) await kernel.create({ parent_id: m, doc: { name: user, type: "atom.group.member" } });
  if (!is && there !== null) await kernel.remove(there.id);
};

beforeAll(async () => {
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_FRONT: "127.0.0.1" }), log);
  kernel = atom.kernel;
  const code = lines.findLast(line => line.startsWith("the setup code: "))!.slice("the setup code: ".length);
  const setup = await ask("POST", "/api/v1/setup", { body: { code, name: "admin@atom.test", password: ADMIN_PASSWORD } });
  ids.admin = setup.body.user.id;
  admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
  const usersFolder = (await kernel.byUrn("users"))!.id;
  for (const name of ["second", "counted", "maker", "other"]) {
    const made = await ask("POST", A, { session: admin, body: { parent_id: usersFolder, doc: { name: `${name}@atom.test`, type: "atom.user" } } });
    ids[name] = made.body.id;
    expect((await ask("PUT", `/api/v1/users/${made.body.id}/password`, { session: admin, body: { password: PASSWORD, current: ADMIN_PASSWORD } })).status).toBe(200);
  }
  await administers(ids.second!, true);
  // An administrator whose tries a test uses up.
  await administers(ids.counted!, true);
  second = await signIn("second@atom.test");
  // The maker publishes: who makes a scope holds `role/owner` on it (G9), and so may take its versions back.
  await granted((await kernel.byUrn("registry"))!.id, ids.maker!, "publisher");
  maker = await signIn("maker@atom.test");
  for (const version of ["1.0.0", "1.1.0", "1.2.0", "3.0.0"]) ids[`digest ${version}`] = await published(version);
  // A version without an archive.
  expect((await ask("PUT", `${R}/${SHOP}/2.0.0`, { session: maker, body: { kind: "fnet.flow" } })).status).toBe(201);
  const scope = (await kernel.child((await kernel.byUrn("registry"))!.id, "@acme"))!;
  ids.entry = (await kernel.child(scope.id, "shop"))!.id;
  // A host of the administrators', and one the maker may write under.
  const gw = (await kernel.byUrn("gateway"))!.id;
  for (const name of ["api", "makers"]) {
    const made = await ask("POST", A, { session: admin, body: { parent_id: gw, doc: { name: `${name}.localhost`, type: "gateway.host" } } });
    expect(made.status).toBe(201);
    ids[`${name}.localhost`] = made.body.id;
  }
  await granted(ids["makers.localhost"]!, ids.maker!, "owner");
});

afterAll(async () => {
  await atom.stop();
});

beforeEach(() => {
  from = `127.0.30.${++tests}`;
});

describe("flows: a version is let run (F2)", () => {
  test("F2 an administrator says it with proof, and it is kept beside the version as a mark that says the file and the flows", async () => {
    const before = (await kernel.child(ids.entry!, "1.0.0"))!;
    const said = await runs("1.0.0", { runs: true, file: HOST_FILE, flows: ["main", "quote"], current: ADMIN_PASSWORD });
    expect(said.status).toBe(200);
    expect(Object.keys(said.body).sort()).toEqual(["entry", "scope", "version"]);
    expect(said.body.version.runs).toEqual({ file: HOST_FILE, flows: ["main", "quote"] });
    const kept = (await mark("1.0.0"))!;
    expect({ type: kept.type, doc: kept.doc, by: kept.updated_by }).toEqual({ type: "registry.mark", doc: { name: "runs:1.0.0", type: "registry.mark", file: HOST_FILE, flows: ["main", "quote"] }, by: ids.admin! });
    // The version's own atom stays as it was published.
    expect(await kernel.child(ids.entry!, "1.0.0")).toEqual(before);
    // A version answers it, read alone and in the list; one that was not let run says false.
    expect((await ask("GET", `${R}/${SHOP}/1.0.0`, { session: maker })).body.version.runs).toEqual({ file: HOST_FILE, flows: ["main", "quote"] });
    const listed = (await ask("GET", `${R}/${SHOP}`, { session: maker })).body.versions as { version: string; runs: unknown }[];
    expect(Object.fromEntries(listed.map(version => [version.version, version.runs]))).toEqual({ "3.0.0": false, "2.0.0": false, "1.2.0": false, "1.1.0": false, "1.0.0": { file: HOST_FILE, flows: ["main", "quote"] } });
    // G22: the mark is an atom read as any, so whoever reads the version reads what it was let run: the registry answers no less.
    await granted(ids.entry!, ids.other!, "publisher");
    const reader = await signIn("other@atom.test");
    expect((await ask("GET", `${R}/${SHOP}/1.0.0`, { session: reader })).body.version.runs).toEqual({ file: HOST_FILE, flows: ["main", "quote"] });
    const asAtom = await ask("GET", `${A}/${ids.entry!}/child/runs:1.0.0`, { session: reader });
    expect([asAtom.status, asAtom.body.doc]).toEqual([200, kept.doc]);
    await kernel.remove((await kernel.child((await kernel.byUrn("rbac"))!.id, ids.entry!))!.id);
  });

  test("F2 it is asked of a member of the administrators and of nobody else; what may not be seen is not there", async () => {
    const say = { runs: true, file: HOST_FILE, flows: ["main"] };
    // The maker made the scope and holds everything on it: not this.
    expect(await runs("1.1.0", { ...say, current: PASSWORD }, { session: maker }).then(a => [a.status, a.body])).toEqual([403, { error: "permission.denied", permission: "flow.run" }]);
    expect(await runs("1.1.0", { runs: false }, { session: maker }).then(a => [a.status, a.body])).toEqual([403, { error: "permission.denied", permission: "flow.run" }]);
    // Who may not get the entry, and the guest: it is not there.
    const other = await signIn("other@atom.test");
    expect(await runs("1.1.0", { ...say, current: PASSWORD }, { session: other }).then(a => [a.status, a.body])).toEqual([404, { error: "atom.not_found" }]);
    expect(await runs("1.1.0", say, {}).then(a => [a.status, a.body])).toEqual([404, { error: "atom.not_found" }]);
    // A version that is not there, to an administrator.
    expect(await runs("9.9.9", { ...say, current: ADMIN_PASSWORD }).then(a => [a.status, a.body])).toEqual([404, { error: "atom.not_found" }]);
    // The guest is nobody's member to be asked as: were it put among the administrators, it would see the entry and still not say it (G8).
    const guest = (await kernel.byUrn("user/guest"))!.id;
    await administers(guest, true);
    expect(await runs("1.1.0", say, {}).then(a => [a.status, a.body])).toEqual([403, { error: "permission.denied", permission: "flow.run" }]);
    expect(await address(ids["api.localhost"]!, "by-the-guest", flow(), {}).then(a => [a.status, a.body])).toEqual([403, { error: "permission.denied", permission: "flow.run" }]);
    await administers(guest, false);
    // W11: a browser's change with a session carries the guard Atom gave that session.
    const forged = await ask("PUT", `${R}/${SHOP}/1.1.0/runs`, { session: admin, body: { ...say, current: ADMIN_PASSWORD }, headers: { "x-atom-guard": "not the guard" } });
    expect([forged.status, forged.body]).toEqual([403, { error: "request.forged" }]);
    expect(await mark("1.1.0")).toBeNull();
  });

  test("F2 A27 in a session it carries proof in the same request; a wrong one counts; taking it back carries none", async () => {
    const say = { runs: true, file: HOST_FILE, flows: ["main"] };
    expect(await runs("1.1.0", say).then(a => [a.status, a.body])).toEqual([401, { error: "sign_in.again" }]);
    expect(await runs("1.1.0", { ...say, current: "not the password" }).then(a => [a.status, a.body])).toEqual([401, { error: "sign_in.again" }]);
    // A proof that is no ticket.
    expect(await runs("1.1.0", { ...say, proof: "no ticket" }).then(a => [a.status, a.body])).toEqual([401, { error: "sign_in.again" }]);
    expect(await mark("1.1.0")).toBeNull();
    // A15: tries are counted with those of signing in as that user: after five failures the next waits, the right one too.
    const counted = await signIn("counted@atom.test");
    from = "127.0.31.1";
    for (let i = 0; i < 5; i++) expect((await runs("1.1.0", { ...say, current: "not the password" }, { session: counted })).status).toBe(401);
    const sixth = await runs("1.1.0", { ...say, current: PASSWORD }, { session: counted });
    expect([sixth.status, sixth.body.error, typeof sixth.body.wait, sixth.headers.get("retry-after") !== null]).toEqual([429, "sign_in.too_many", "number", true]);
    expect(await mark("1.1.0")).toBeNull();
    // The right proof clears what was counted of the first administrator.
    from = "127.0.31.2";
    const before = await newest(kernel);
    expect((await runs("1.1.0", { ...say, current: ADMIN_PASSWORD })).status).toBe(200);
    expect((await runs("1.1.0", { runs: false })).status).toBe(200);
    // C3 (the-record-of-changes.md): the mark that lets a version run is made, and taken away, in the name of the administrator who asked.
    expect((await since(kernel, before)).map(change => [change.kind, change.name, change.by])).toEqual([
      ["created", "runs:1.1.0", ids.admin!],
      ["removed", "runs:1.1.0", ids.admin!],
    ]);
  });

  test("F2 nobody the 403 refuses is asked for proof or counted", async () => {
    const say = { runs: true, file: HOST_FILE, flows: ["main"], current: "not the password" };
    for (let i = 0; i < 8; i++) expect((await runs("1.1.0", say, { session: maker })).status).toBe(403);
    // The maker's own tries are not used up: its password still proves it, at once.
    const token = await ask("POST", "/api/v1/me/tokens", { session: maker, body: { current: PASSWORD, name: "after eight", permissions: ["atom.get"] } });
    expect(token.status).toBe(201);
  });

  test("F2 A33 by a token: one of an administrator that names flow.run and reaches the entry, without proof", async () => {
    const say = { runs: true, file: HOST_FILE, flows: ["main"] };
    const denied = [403, { error: "permission.denied", permission: "flow.run" }];
    // An administrator's token that does not name it, whatever else it names.
    const without = await tokenFor(admin, { permissions: ["atom.get", "atom.edit", "atom.create", "atom.delete"] }, ADMIN_PASSWORD);
    expect(await runs("1.2.0", say, { token: without }).then(a => [a.status, a.body])).toEqual(denied);
    expect(await runs("1.2.0", { runs: false }, { token: without }).then(a => [a.status, a.body])).toEqual(denied);
    // One that names it and is bound to atoms the entry is not below: to it the entry is not there (A33, W3).
    const elsewhere = await tokenFor(admin, { permissions: ["flow.run", "atom.get"], atoms: [(await kernel.byUrn("gateway"))!.id] }, ADMIN_PASSWORD);
    expect(await runs("1.2.0", say, { token: elsewhere }).then(a => [a.status, a.body])).toEqual([404, { error: "atom.not_found" }]);
    // The maker's token names it too: a permission is named by whoever makes a token, and held by no role.
    const makers = await tokenFor(maker, { permissions: ["flow.run", "atom.get", "atom.edit"] }, PASSWORD);
    expect(await runs("1.2.0", say, { token: makers }).then(a => [a.status, a.body])).toEqual(denied);
    expect(await mark("1.2.0")).toBeNull();
    // An administrator's that names it, bound to the entry: said, and taken back.
    const named = await tokenFor(admin, { permissions: ["flow.run", "atom.get"], atoms: [ids.entry!] }, ADMIN_PASSWORD);
    const said = await runs("1.2.0", say, { token: named });
    expect([said.status, said.body.version.runs]).toEqual([200, { file: HOST_FILE, flows: ["main"] }]);
    expect((await mark("1.2.0"))!.updated_by).toBe(ids.admin!);
    expect((await runs("1.2.0", { runs: false }, { token: named })).body.version.runs).toBe(false);
    expect(await mark("1.2.0")).toBeNull();
  });

  test("F2 what is said is a body of its own keys: a file that is a path of an archive, 1 to 64 flows each once", async () => {
    const invalid = [400, "input.invalid"];
    const bodies: Record<string, unknown>[] = [
      { runs: "yes", file: HOST_FILE, flows: ["main"] },
      { file: HOST_FILE, flows: ["main"] },
      { runs: true, flows: ["main"] },
      { runs: true, file: HOST_FILE },
      { runs: true, file: "", flows: ["main"] },
      { runs: true, file: "/package/index.js", flows: ["main"] },
      { runs: true, file: "package/../index.js", flows: ["main"] },
      { runs: true, file: "package/dist/", flows: ["main"] },
      { runs: true, file: 7, flows: ["main"] },
      { runs: true, file: HOST_FILE, flows: [] },
      { runs: true, file: HOST_FILE, flows: "main" },
      { runs: true, file: HOST_FILE, flows: ["main", "main"] },
      { runs: true, file: HOST_FILE, flows: [""] },
      { runs: true, file: HOST_FILE, flows: ["a\nb"] },
      { runs: true, file: HOST_FILE, flows: ["x".repeat(129)] },
      // 65 characters of two bytes each: it is the bytes that are counted.
      { runs: true, file: HOST_FILE, flows: ["ü".repeat(65)] },
      { runs: true, file: HOST_FILE, flows: [7] },
      { runs: true, file: HOST_FILE, flows: Array.from({ length: 65 }, (_, i) => `flow-${i}`) },
      { runs: true, file: HOST_FILE, flows: ["main"], more: 1 },
      // Taking it back says nothing else: neither what ran, nor a proof.
      { runs: false, file: HOST_FILE },
      { runs: false, flows: ["main"] },
      { runs: false, current: ADMIN_PASSWORD },
    ];
    for (const body of bodies) expect([JSON.stringify(body).slice(0, 60), ...(await runs("1.2.0", { current: ADMIN_PASSWORD, ...body }).then(a => [a.status, a.body.error]))]).toEqual([JSON.stringify(body).slice(0, 60), ...invalid]);
    // What is said is asked before what may be seen: of a version nobody may see, too.
    expect((await runs("1.2.0", { runs: "yes" }, {})).status).toBe(400);
    expect((await ask("PUT", `${R}/${SHOP}/not-a-version/runs`, { session: admin, body: { runs: false } })).status).toBe(400);
    // The longest that is one: 64 flows of 128 bytes.
    const most = Array.from({ length: 64 }, (_, i) => `${i}`.padStart(128, "f"));
    expect((await runs("1.2.0", { runs: true, file: HOST_FILE, flows: most, current: ADMIN_PASSWORD })).status).toBe(200);
    expect((await runs("1.2.0", { runs: false })).status).toBe(200);
  });

  test("F2 said again as it is by who said it last changes nothing; by another, or with other flows, the mark says what was said then", async () => {
    await letRun("3.0.0", ["main"]);
    const first = (await mark("3.0.0"))!;
    await letRun("3.0.0", ["main"]);
    expect(await mark("3.0.0")).toEqual(first);
    // Another administrator says the same: the mark is theirs from then on.
    expect((await runs("3.0.0", { runs: true, file: HOST_FILE, flows: ["main"], current: PASSWORD }, { session: second })).status).toBe(200);
    const afterSecond = (await mark("3.0.0"))!;
    expect({ id: afterSecond.id, by: afterSecond.updated_by, doc: afterSecond.doc }).toEqual({ id: first.id, by: ids.second!, doc: first.doc });
    // The first says other flows, and another file.
    const other = await runs("3.0.0", { runs: true, file: "package/fine/computed.js", flows: ["quote", "pay"], current: ADMIN_PASSWORD });
    expect(other.body.version.runs).toEqual({ file: "package/fine/computed.js", flows: ["quote", "pay"] });
    const afterOther = (await mark("3.0.0"))!;
    expect({ id: afterOther.id, by: afterOther.updated_by }).toEqual({ id: first.id, by: ids.admin! });
    // The order of the flows is part of what is said.
    await letRun("3.0.0", ["pay", "quote"], "package/fine/computed.js");
    expect((await mark("3.0.0"))!.doc.flows).toEqual(["pay", "quote"]);
    // Taken back, the mark is gone; taken back again, nothing changes.
    for (let i = 0; i < 2; i++) {
      const back = await runs("3.0.0", { runs: false });
      expect([back.status, back.body.version.runs]).toEqual([200, false]);
      expect(await mark("3.0.0")).toBeNull();
    }
  });

  test("F2 G22 a mark is the registry's: a request about atoms neither makes, changes nor removes one", async () => {
    await letRun("3.0.0", ["main"]);
    const kept = (await mark("3.0.0"))!;
    expect((await ask("POST", A, { session: admin, body: { parent_id: ids.entry!, doc: { name: "runs:1.2.0", type: "registry.mark", file: HOST_FILE, flows: ["main"] } } })).body).toEqual({ error: "atom.kept" });
    expect((await ask("PATCH", `${A}/${kept.id}`, { session: admin, body: { doc: { ...kept.doc, flows: ["main", "more"] } } })).body).toEqual({ error: "atom.kept" });
    expect((await ask("DELETE", `${A}/${kept.id}`, { session: admin })).body).toEqual({ error: "atom.kept" });
    expect(await mark("3.0.0")).toEqual(kept);
    expect(await mark("1.2.0")).toBeNull();
    await runs("3.0.0", { runs: false });
  });

  test("G4 a version's doc does not say runs: it is Atom's to answer", async () => {
    const refused = await ask("PUT", `${R}/${SHOP}/4.0.0`, { session: maker, body: { kind: "fnet.flow", doc: { runs: { file: HOST_FILE, flows: ["main"] } } } });
    expect([refused.status, refused.body.error]).toEqual([400, "input.invalid"]);
  });
});

describe("flows: what is let run is looked at first (F3)", () => {
  const unfit = (version: string, file: string) => runs(version, { runs: true, file, flows: ["main"], current: ADMIN_PASSWORD }).then(a => [a.status, a.body]);

  test("F3 the file is one of the version's archive, and imports nothing but Bun's own modules by a name written out", async () => {
    // Bun's own, with and without `node:`, are let: the file of the build is.
    expect((await runs("1.2.0", { runs: true, file: HOST_FILE, flows: ["main"], current: ADMIN_PASSWORD })).status).toBe(200);
    // A name made as the file runs is not seen, and an empty file imports nothing.
    // What loads another way than an import, a require or an import() is not seen either: the rule says so.
    for (const file of ["package/fine/computed.js", "package/fine/empty.js", "package/fine/unseen.js"]) expect([file, (await runs("1.2.0", { runs: true, file, flows: ["main"], current: ADMIN_PASSWORD })).status]).toEqual([file, 200]);
    // What is none of the archive: a path it has not, a folder of it, and a version that has no archive.
    for (const file of ["package/dist/host/esm/other.js", "package/dist/host", "package"]) expect([file, ...(await unfit("1.2.0", file))]).toEqual([file, 400, { error: "flow.unfit", field: "file" }]);
    expect(await unfit("2.0.0", HOST_FILE)).toEqual([400, { error: "flow.unfit", field: "file" }]);
    // What is no module.
    expect(await unfit("1.2.0", "package/bad/broken.js")).toEqual([400, { error: "flow.unfit", field: "file" }]);
    // A package, however it is asked for; and a file beside it.
    for (const [file, name] of [["package", "left-pad"], ["again", "re-exported"], ["requires", "required"], ["dynamic", "asked-for-later"], ["beside", "./chunk.js"]]) {
      expect([file, ...(await unfit("1.2.0", `package/bad/${file}.js`))]).toEqual([file, 400, { error: "flow.unfit", field: "imports", import: name }]);
    }
    // A long name is cut to 256 bytes, where a character ends: 85 of three bytes each.
    const long = await unfit("1.2.0", "package/bad/long.js");
    expect(long).toEqual([400, { error: "flow.unfit", field: "imports", import: "€".repeat(85) }]);
    // A first line that says what runs the file is passed over, as `bun` passes over it; what follows it is read.
    expect((await runs("1.2.0", { runs: true, file: "package/fine/hashbang.js", flows: ["main"], current: ADMIN_PASSWORD })).status).toBe(200);
    expect(await unfit("1.2.0", "package/bad/hashbang.js")).toEqual([400, { error: "flow.unfit", field: "imports", import: "left-pad" }]);
    // That line ends where `bun` ends it, at any end of a line the language knows: an import after one of them is read.
    for (const end of ["\n", "\r\n", "\r", "\u2028", "\u2029"]) expect([JSON.stringify(end), notBuns(`#!/usr/bin/env bun${end}import pad from "left-pad";`)]).toEqual([JSON.stringify(end), "left-pad"]);
    // A mark of the byte order before it goes when the file is decoded, and the line after it is read the same.
    const marked = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('#!/x\rimport pad from "left-pad";')]);
    const withMark: Opened = { size: marked.length, files: new Map([["a.js", { at: 0, size: marked.length }]]), folders: new Set(), part: () => marked };
    expect(await fit(withMark, "a.js").then(() => null, error => (error as Unfit).said)).toEqual({ field: "imports", import: "left-pad" });
    // What is on that line is none of the module, to `bun` neither.
    expect(notBuns('#!/x import pad from "left-pad";')).toBeNull();
    expect(notBuns("#!")).toBeNull();
    // The packages Bun carries itself are Bun's own.
    expect((await runs("1.2.0", { runs: true, file: "package/fine/carried.js", flows: ["main"], current: ADMIN_PASSWORD })).status).toBe(200);
    // Refused, it leaves what was said before as it was.
    expect((await mark("1.2.0"))!.doc.file).toBe("package/fine/carried.js");
    await runs("1.2.0", { runs: false });
  });

  test("F3 a file of more than 16 MiB is not let run; the names that are Bun's own", async () => {
    const opened = (size: number, code: string): Opened => ({ size, files: new Map([["a.js", { at: 0, size }]]), folders: new Set(), part: () => new TextEncoder().encode(code) });
    await fit(opened(FILE_BYTES, "export default 1;"), "a.js");
    const refused = await fit(opened(FILE_BYTES + 1, "export default 1;"), "a.js").then(
      () => null,
      error => error,
    );
    expect(refused).toBeInstanceOf(Unfit);
    expect((refused as Unfit).said).toEqual({ field: "file" });
    expect(await fit(opened(10, "export default 1;"), "b.js").then(() => null, error => (error as Unfit).said)).toEqual({ field: "file" });
    // A blob, as a store on disk gives a part.
    await fit({ ...opened(17, ""), part: () => new Blob(["export default 1;"]) }, "a.js");
    expect(await fit({ ...opened(17, ""), part: () => new Blob(['import "x";']) }, "a.js").then(() => null, error => (error as Unfit).said)).toEqual({ field: "imports", import: "x" });
    for (const name of ["node:fs", "fs", "node:path", "bun", "bun:sqlite", "bun:ffi", "node:child_process", "ws", "undici"]) expect([name, notBuns(`import x from ${JSON.stringify(name)};`)]).toEqual([name, null]);
    for (const name of ["left-pad", "@scope/name", "./x.js", "../x.js", "/abs.js", "node:nope", "bun:nope", "https://example.com/x.js", ""]) expect([name, notBuns(`import x from ${JSON.stringify(name)};`)]).toEqual([name, name]);
    // The first that is not Bun's is the one said.
    expect(notBuns('import "node:fs"; import "second"; import "third";')).toBe("second");
    expect(IMPORT_BYTES).toBe(256);
  });

  test("F3 GW12 the file is read out of the archive as it unpacks, and answered as that answers where it cannot be now", async () => {
    const of = atom.unpacked.of;
    const logged = lines.length;
    try {
      for (const [thrown, status, body, retry] of [
        [new AtomError("files.busy", "7"), 429, { error: "files.busy", wait: 7 }, "7"],
        [new AtomError("files.no_space"), 507, { error: "files.no_space" }, null],
      ] as const) {
        atom.unpacked.of = () => Promise.reject(thrown);
        const answer = await runs("1.2.0", { runs: true, file: HOST_FILE, flows: ["main"], current: ADMIN_PASSWORD });
        expect([answer.status, answer.body, answer.headers.get("retry-after")]).toEqual([status, body, retry]);
      }
      // Asked after the proof, and of an administrator alone: nobody else has Atom unpack anything.
      atom.unpacked.of = () => Promise.reject(new Error("asked to unpack"));
      expect((await runs("1.2.0", { runs: true, file: HOST_FILE, flows: ["main"] })).status).toBe(401);
      expect((await runs("1.2.0", { runs: true, file: HOST_FILE, flows: ["main"], current: PASSWORD }, { session: maker })).status).toBe(403);
      // Taking it back reads nothing.
      expect((await runs("1.2.0", { runs: false })).status).toBe(200);
      // Answers, and none a fault of Atom's: nothing was logged.
      expect(lines.slice(logged).filter(line => line.includes("failed"))).toEqual([]);
      // G20: an archive that its version still names and that is not there is a fault of Atom's own, and logged.
      atom.unpacked.of = () => Promise.reject(new AtomError("address.unknown"));
      const fault = await runs("1.2.0", { runs: true, file: HOST_FILE, flows: ["main"], current: ADMIN_PASSWORD });
      expect([fault.status, fault.body]).toEqual([500, { error: "server.failed" }]);
      expect(lines.slice(logged).filter(line => line.includes("failed")).length).toBe(1);
      // G21: an archive goes when its version is withdrawn: one withdrawn while its file was read is answered so, whether the archive went or not.
      await published("7.0.0");
      await published("7.0.1");
      const withdraw = (version: string) => ask("PUT", `${R}/${SHOP}/${version}/withdrawn`, { session: admin, body: { withdrawn: true } });
      atom.unpacked.of = async () => {
        expect((await withdraw("7.0.0")).status).toBe(200);
        throw new AtomError("address.unknown");
      };
      expect(await runs("7.0.0", { runs: true, file: HOST_FILE, flows: ["main"], current: ADMIN_PASSWORD }).then(a => [a.status, a.body])).toEqual([410, { error: "files.withdrawn" }]);
      atom.unpacked.of = async (digest, owner) => {
        expect((await withdraw("7.0.1")).status).toBe(200);
        return of(digest, owner);
      };
      expect(await runs("7.0.1", { runs: true, file: HOST_FILE, flows: ["main"], current: ADMIN_PASSWORD }).then(a => [a.status, a.body])).toEqual([410, { error: "files.withdrawn" }]);
      expect([await mark("7.0.0"), await mark("7.0.1")]).toEqual([null, null]);
    } finally {
      atom.unpacked.of = of;
    }
    expect(await mark("1.2.0")).toBeNull();
  });

  test("F2 a withdrawn version is not let run, and what it was let run before can still be taken back", async () => {
    await published("5.0.0");
    await letRun("5.0.0", ["main"]);
    expect((await ask("PUT", `${R}/${SHOP}/5.0.0/withdrawn`, { session: admin, body: { withdrawn: true } })).status).toBe(200);
    expect(await unfit("5.0.0", HOST_FILE)).toEqual([410, { error: "files.withdrawn" }]);
    // Asked before the file: of one that is not fit, the answer is still that the version is withdrawn.
    expect(await unfit("5.0.0", "package/bad/package.js")).toEqual([410, { error: "files.withdrawn" }]);
    // The proof is asked before it: without one, the answer is the proof's.
    expect((await runs("5.0.0", { runs: true, file: HOST_FILE, flows: ["main"] })).status).toBe(401);
    expect(await mark("5.0.0")).not.toBeNull();
    expect((await runs("5.0.0", { runs: false })).body.version).toMatchObject({ withdrawn: true, runs: false });
  });
});

describe("flows: an address that runs a flow (F1)", () => {
  const refused = (field: string) => [400, { error: "address.refused", field }];
  const denied = [403, { error: "permission.denied", permission: "flow.run" }];

  test("F1 GW6 serves.flow is { of, version?, flow?, methods? } and nothing else", async () => {
    expect(readServes(flow())).toMatchObject({ kind: "flow", scope: "@acme", name: "shop", version: "*", flow: "main", methods: ["POST"] });
    expect(readServes(flow({ version: "^1.0.0", flow: "quote", methods: ["GET", "POST", "PUT", "PATCH", "DELETE"] }))).toMatchObject({ kind: "flow", version: "^1.0.0", flow: "quote", methods: ["GET", "POST", "PUT", "PATCH", "DELETE"] });
    const wrong: [unknown, string][] = [
      [{ flow: "main" }, "serves.flow"],
      [{ flow: { of: SHOP, file: HOST_FILE } }, "serves.flow"],
      [{ flow: { of: SHOP }, files: { of: SHOP } }, "serves"],
      [{ flow: {} }, "serves.flow.of"],
      [flow({ of: "shop" }), "serves.flow.of"],
      [flow({ version: "not a range" }), "serves.flow.version"],
      [flow({ version: 1 }), "serves.flow.version"],
      [flow({ flow: "" }), "serves.flow.flow"],
      [flow({ flow: "a\u0000b" }), "serves.flow.flow"],
      [flow({ flow: "x".repeat(129) }), "serves.flow.flow"],
      [flow({ flow: "ü".repeat(65) }), "serves.flow.flow"],
      [flow({ flow: 1 }), "serves.flow.flow"],
      [flow({ methods: [] }), "serves.flow.methods"],
      [flow({ methods: "POST" }), "serves.flow.methods"],
      [flow({ methods: ["HEAD"] }), "serves.flow.methods"],
      [flow({ methods: ["post"] }), "serves.flow.methods"],
      [flow({ methods: ["POST", "POST"] }), "serves.flow.methods"],
      [flow({ methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] }), "serves.flow.methods"],
    ];
    for (const [serves, field] of wrong) {
      expect([JSON.stringify(serves), readServes(serves)]).toEqual([JSON.stringify(serves), { wrong: field }]);
      // Asked of whoever writes it, an administrator too.
      expect([JSON.stringify(serves), ...(await address(ids["api.localhost"]!, "wrong", serves).then(a => [a.status, a.body]))]).toEqual([JSON.stringify(serves), ...refused(field)]);
    }
    // The longest name of a flow.
    expect(readServes(flow({ flow: "ü".repeat(64) }))).toMatchObject({ flow: "ü".repeat(64) });
    expect(servesOf({ name: "x", type: "gateway.address", serves: flow({ methods: [] }) })).toBeNull();
  });

  test("F1 it is written by a member of the administrators and by nobody else; the shape and the name are asked first, the entry last", async () => {
    // The maker may write under this host, and may get the entry: files there, a flow not.
    expect((await address(ids["makers.localhost"]!, "site", { files: { of: SHOP } }, { session: maker })).status).toBe(201);
    expect(await address(ids["makers.localhost"]!, "run", flow(), { session: maker }).then(a => [a.status, a.body])).toEqual(denied);
    // Before anything of the entry: one that is not there is refused the same.
    expect(await address(ids["makers.localhost"]!, "run", flow({ of: "@none/there" }), { session: maker }).then(a => [a.status, a.body])).toEqual(denied);
    // The shape and the name come first, for anyone: they tell nothing.
    expect(await address(ids["makers.localhost"]!, "run", flow({ methods: ["X"] }), { session: maker }).then(a => [a.status, a.body])).toEqual(refused("serves.flow.methods"));
    expect(await address(ids["makers.localhost"]!, "a/b", flow(), { session: maker }).then(a => [a.status, a.body])).toEqual(refused("name"));
    // An administrator writes it; an entry that is not there is refused last, by its field.
    expect(await address(ids["api.localhost"]!, "none", flow({ of: "@none/there" })).then(a => [a.status, a.body])).toEqual(refused("serves.flow.of"));
    const made = await address(ids["api.localhost"]!, "quote", flow({ version: "^1.0.0", flow: "quote" }));
    expect(made.status).toBe(201);
    ids.quote = made.body.id;
    expect((await kernel.get(ids.quote!))!.updated_by).toBe(ids.admin!);
  });

  test("F1 A33 by a token: one of an administrator that names flow.run, and the entry within what it reaches (GW9)", async () => {
    const writes = ["atom.create", "atom.edit", "atom.get", "atom.delete", "atom.list"];
    const without = await tokenFor(admin, { permissions: writes }, ADMIN_PASSWORD);
    expect(await address(ids["api.localhost"]!, "by-token", flow(), { token: without }).then(a => [a.status, a.body])).toEqual(denied);
    // The same token writes files there: it is the flow that asks more.
    expect((await address(ids["api.localhost"]!, "files-by-token", { files: { of: SHOP } }, { token: without })).status).toBe(201);
    const makers = await tokenFor(maker, { permissions: [...writes, "flow.run"] }, PASSWORD);
    expect(await address(ids["makers.localhost"]!, "by-token", flow(), { token: makers }).then(a => [a.status, a.body])).toEqual(denied);
    // Named, and bound to the gateway alone: the entry is not within it, and is refused as one that is not there.
    const bound = await tokenFor(admin, { permissions: [...writes, "flow.run"], atoms: [(await kernel.byUrn("gateway"))!.id] }, ADMIN_PASSWORD);
    expect(await address(ids["api.localhost"]!, "by-token", flow(), { token: bound }).then(a => [a.status, a.body])).toEqual(refused("serves.flow.of"));
    const named = await tokenFor(admin, { permissions: [...writes, "flow.run"] }, ADMIN_PASSWORD);
    expect((await address(ids["api.localhost"]!, "by-token", flow(), { token: named })).status).toBe(201);
  });

  test("F1 GW6 it is asked of the atom as any request about atoms leaves it: changed, renamed, moved, its type changed", async () => {
    // An administrator's address under the host the maker may write under.
    const made = await address(ids["makers.localhost"]!, "run", flow({ flow: "quote" }));
    expect(made.status).toBe(201);
    const id = made.body.id as Id;
    const doc = (await kernel.get(id))!.doc;
    // The maker may edit, move and remove what is under its host: an address that runs a flow it does not leave as one.
    expect(await ask("PATCH", `${A}/${id}`, { session: maker, body: { doc: { ...doc, name: "renamed" } } }).then(a => [a.status, a.body])).toEqual(denied);
    expect(await ask("PATCH", `${A}/${id}`, { session: maker, body: { doc: { ...doc, serves: flow({ flow: "pay", methods: ["GET"] }) } } }).then(a => [a.status, a.body])).toEqual(denied);
    expect(await ask("PATCH", `${A}/${id}`, { session: maker, body: { config: { note: 1 } } }).then(a => [a.status, a.body])).toEqual(denied);
    const below = (await address(ids["makers.localhost"]!, "below", undefined, { session: maker })).body.id as Id;
    expect(await ask("POST", `${A}/${id}/move`, { session: maker, body: { parent_id: below } }).then(a => [a.status, a.body])).toEqual(denied);
    // An address of its own does not become one by a change.
    expect(await ask("PATCH", `${A}/${below}`, { session: maker, body: { doc: { ...(await kernel.get(below))!.doc, serves: flow() } } }).then(a => [a.status, a.body])).toEqual(denied);
    const afterDenied = (await kernel.get(id))!;
    expect({ doc: afterDenied.doc, parent: afterDenied.parent_id, by: afterDenied.updated_by }).toEqual({ doc, parent: ids["makers.localhost"]!, by: ids.admin! });
    // It may make it serve files, which takes the flow down, and remove it.
    expect((await ask("PATCH", `${A}/${id}`, { session: maker, body: { doc: { ...doc, serves: { files: { of: SHOP } } } } })).status).toBe(200);
    expect((await ask("DELETE", `${A}/${id}`, { session: maker })).status).toBe(200);
    // An administrator changes, renames and moves one.
    const again = (await address(ids["makers.localhost"]!, "run", flow({ flow: "quote" }))).body.id as Id;
    expect((await ask("PATCH", `${A}/${again}`, { session: second, body: { doc: { ...doc, name: "run-2", serves: flow({ flow: "pay" }) } } })).status).toBe(200);
    expect((await ask("POST", `${A}/${again}/move`, { session: second, body: { parent_id: below } })).status).toBe(200);
    expect((await kernel.get(again))!.updated_by).toBe(ids.second!);
    expect((await ask("DELETE", `${A}/${again}`, { session: admin })).status).toBe(200);
  });
});

describe("flows: which version an address runs (F4, F13)", () => {
  const at = "api.localhost/quote";
  const said = async (where = at, session = admin) => {
    const answer = await served(where, session);
    expect(answer.status).toBe(200);
    const { address: _, open: __, ...rest } = answer.body;
    return rest;
  };
  const yanked = (version: string, is: boolean) => ask("PUT", `${R}/${SHOP}/${version}/yanked`, { session: maker, body: { yanked: is } });

  test("F4 the highest version that satisfies and was let run; publishing runs nothing", async () => {
    // 1.0.0 was let run of main and quote; 1.1.0 and 1.2.0 are published and were not.
    expect(await said()).toEqual({ serves: "flow", version: "1.0.0", flow: "quote" });
    await letRun("1.1.0");
    expect(await said()).toEqual({ serves: "flow", version: "1.1.0", flow: "quote" });
    // A version published after it is not run until it is let.
    await published("1.3.0");
    expect(await said()).toEqual({ serves: "flow", version: "1.1.0", flow: "quote" });
    // One that does not satisfy the range is not run, let or not.
    await letRun("3.0.0");
    expect(await said()).toEqual({ serves: "flow", version: "1.1.0", flow: "quote" });
    await runs("3.0.0", { runs: false });
  });

  test("F4 the flow has to be one the version's runs says", async () => {
    await letRun("1.1.0", ["main"]);
    expect(await said()).toEqual({ serves: "flow", nothing: "flow" });
    await letRun("1.1.0");
    expect(await said()).toEqual({ serves: "flow", version: "1.1.0", flow: "quote" });
  });

  test("F4 a version taken back stops what it runs: the range does not go on to the one before it, and a number does not run it either", async () => {
    expect((await yanked("1.1.0", true)).status).toBe(200);
    // 1.0.0 may run and satisfies; it is not what the address goes to.
    expect(await said()).toEqual({ serves: "flow", nothing: "version" });
    const pinned = (await address(ids["api.localhost"]!, "pinned", flow({ version: "1.1.0", flow: "quote" }))).body.id as Id;
    expect(await said("api.localhost/pinned")).toEqual({ serves: "flow", nothing: "version" });
    // The files of the same version are still served by its number (GW10).
    expect((await address(ids["api.localhost"]!, "its-files", { files: { of: SHOP, version: "1.1.0" } })).status).toBe(201);
    expect(await said("api.localhost/its-files")).toEqual({ serves: "files", version: "1.1.0" });
    // What an administrator does moves an address: taking `runs` back gives the range the one before.
    await runs("1.1.0", { runs: false });
    expect(await said()).toEqual({ serves: "flow", version: "1.0.0", flow: "quote" });
    expect(await said("api.localhost/pinned")).toEqual({ serves: "flow", nothing: "version" });
    // Put back as it was: let run and not taken back, it runs again, by range and by number.
    await letRun("1.1.0");
    expect(await said()).toEqual({ serves: "flow", nothing: "version" });
    expect((await yanked("1.1.0", false)).status).toBe(200);
    expect(await said()).toEqual({ serves: "flow", version: "1.1.0", flow: "quote" });
    expect(await said("api.localhost/pinned")).toEqual({ serves: "flow", version: "1.1.0", flow: "quote" });
    await kernel.remove(pinned);
  });

  test("F4 a withdrawn version does not run, whatever its mark says: the range gives the one before that may", async () => {
    await published("1.4.0");
    await letRun("1.4.0");
    expect(await said()).toEqual({ serves: "flow", version: "1.4.0", flow: "quote" });
    const pinned = (await address(ids["api.localhost"]!, "pinned", flow({ version: "1.4.0", flow: "quote" }))).body.id as Id;
    expect((await ask("PUT", `${R}/${SHOP}/1.4.0/withdrawn`, { session: admin, body: { withdrawn: true } })).status).toBe(200);
    expect(await mark("1.4.0")).not.toBeNull();
    expect(await said()).toEqual({ serves: "flow", version: "1.1.0", flow: "quote" });
    expect(await said("api.localhost/pinned")).toEqual({ serves: "flow", nothing: "version" });
    await kernel.remove(pinned);
  });

  test("F4 a mark counts while who said it last is a member of the administrators and on; another administrator takes it over by saying it again", async () => {
    // The second administrator lets 1.2.0 run.
    expect((await runs("1.2.0", { runs: true, file: HOST_FILE, flows: ["quote"], current: PASSWORD }, { session: second })).status).toBe(200);
    expect(await said()).toEqual({ serves: "flow", version: "1.2.0", flow: "quote" });
    // No administrator any more: what it said lets nothing run, and the range gives the one before that may.
    await administers(ids.second!, false);
    expect(await said()).toEqual({ serves: "flow", version: "1.1.0", flow: "quote" });
    // The mark is still there, and the version still answers what it says.
    expect((await ask("GET", `${R}/${SHOP}/1.2.0`, { session: admin })).body.version.runs).toEqual({ file: HOST_FILE, flows: ["quote"] });
    await administers(ids.second!, true);
    expect(await said()).toEqual({ serves: "flow", version: "1.2.0", flow: "quote" });
    // Switched off, the same.
    const user = (await kernel.get(ids.second!))!;
    await kernel.update(user.id, { doc: { ...user.doc, off: true } });
    expect(await said()).toEqual({ serves: "flow", version: "1.1.0", flow: "quote" });
    // Said again as it is by another administrator, it is theirs and counts.
    await letRun("1.2.0", ["quote"]);
    expect((await mark("1.2.0"))!.updated_by).toBe(ids.admin!);
    expect(await said()).toEqual({ serves: "flow", version: "1.2.0", flow: "quote" });
    await kernel.update(user.id, { doc: user.doc });
    await runs("1.2.0", { runs: false });
  });

  test("F1 the writer is asked again at every request: an administrator still, on, and one who may get the entry", async () => {
    // Written by the second administrator.
    const id = (await address(ids["api.localhost"]!, "theirs", flow({ flow: "quote" }), { session: second })).body.id as Id;
    const theirs = "api.localhost/theirs";
    expect(await said(theirs)).toEqual({ serves: "flow", version: "1.1.0", flow: "quote" });
    await administers(ids.second!, false);
    expect(await said(theirs)).toEqual({ serves: "flow", nothing: "writer" });
    await administers(ids.second!, true);
    const user = (await kernel.get(ids.second!))!;
    await kernel.update(user.id, { doc: { ...user.doc, off: true } });
    expect(await said(theirs)).toEqual({ serves: "flow", nothing: "writer" });
    await kernel.update(user.id, { doc: user.doc });
    expect(await said(theirs)).toEqual({ serves: "flow", version: "1.1.0", flow: "quote" });
    // An address that reached the store another way and names no writer, or one that is no user.
    const addr = (await kernel.get(id))!;
    const serves = servesOf(addr.doc) as Flow;
    expect(await ranBy(kernel, { ...addr, updated_by: null }, serves)).toEqual({ nothing: "writer" });
    expect(await ranBy(kernel, { ...addr, updated_by: ids["api.localhost"]! }, serves)).toEqual({ nothing: "writer" });
    // What is no user answers for nothing, though its id were put among the administrators' members.
    await administers(ids["api.localhost"]!, true);
    expect(await ranBy(kernel, { ...addr, updated_by: ids["api.localhost"]! }, serves)).toEqual({ nothing: "writer" });
    await administers(ids["api.localhost"]!, false);
    // An administrator who may not get the entry: a grant list of the entry's own that the kernel made without them.
    const lists = (await kernel.byUrn("rbac"))!.id;
    const own = await kernel.create({ parent_id: lists, doc: { name: ids.entry!, type: "atom.rbac" } });
    await kernel.create({ parent_id: own.id, doc: { name: ids.maker!, type: "atom.rbac.user", role_id: (await kernel.byUrn("role/owner"))!.id } });
    expect(await kernel.can(ids.second!, "atom.get", ids.entry!)).toBe(false);
    expect(await ranBy(kernel, (await kernel.get(id))!, serves)).toEqual({ nothing: "writer" });
    await kernel.remove(own.id);
    // An entry that is not there any more is the writer's to answer for, too.
    expect(await ranBy(kernel, (await kernel.get(id))!, { ...serves, name: "gone" })).toEqual({ nothing: "writer" });
    expect(await ranBy(kernel, (await kernel.get(id))!, serves)).toMatchObject({ version: "1.1.0", file: HOST_FILE, flow: "quote", digest: ids["digest 1.1.0"]! });
    await kernel.remove(id);
  });

  test("F13 GW14 served says the version and the flow to who may get the entry, and starts nothing", async () => {
    // Someone who may get the address and not the entry is told what it serves, and no more.
    // `role/publisher` holds `atom.get`: on the address alone, that is to get it and nothing of the registry.
    await granted(ids.quote!, ids.other!, "publisher");
    const other = await signIn("other@atom.test");
    const told = await served(at, other);
    expect([told.status, told.body.serves, told.body.version, told.body.flow]).toEqual([200, "flow", undefined, undefined]);
    // That nothing runs is said to them, and not why: why tells of the entry's versions and of what was let run of them.
    await letRun("1.1.0", ["main"]);
    expect((await served(at, other)).body.nothing).toBe("entry");
    expect((await served(at)).body.nothing).toBe("flow");
    await letRun("1.1.0");
    // Asking what an address serves starts nothing.
    expect((await address(ids["api.localhost"]!, "open", flow({ flow: "quote", methods: ["GET", "POST"] }))).status).toBe(201);
    expect((await served("api.localhost/open")).body).toMatchObject({ serves: "flow", version: "1.1.0", flow: "quote", open: { guest: true } });
    expect(atom.flows.size()).toBe(0);
    // A request to it runs the flow (F7: `flows-run.test.ts`), of the file an administrator let run.
    const answer = await ask("POST", "/open", { host: "api.localhost", body: { items: ["tea"] } });
    expect([answer.status, answer.body.name, answer.body.params]).toEqual([200, "quote", { items: ["tea"] }]);
    expect(atom.flows.size()).toBe(1);
  });
});

describe("flows: a store started before the seed had flow.run", () => {
  test("A52 A33 an administrator lets a version run and writes its address in a session; a token cannot name what is not there", async () => {
    // The last test of this file: the permission is taken out of the store, as in one a server started before the seed had it.
    await kernel.remove((await kernel.byUrn("permission/flow.run"))!.id);
    const named = await ask("POST", "/api/v1/me/tokens", { session: admin, body: { current: ADMIN_PASSWORD, name: "names what is not there", permissions: ["flow.run", "atom.get"] } });
    expect([named.status, named.body.error]).toEqual([400, "permission.unknown"]);
    await published("6.0.0");
    const said = await runs("6.0.0", { runs: true, file: HOST_FILE, flows: ["main"], current: ADMIN_PASSWORD });
    expect([said.status, said.body.version.runs]).toEqual([200, { file: HOST_FILE, flows: ["main"] }]);
    expect((await address(ids["api.localhost"]!, "before", flow({ version: "6.0.0" }))).status).toBe(201);
    expect((await served("api.localhost/before")).body).toMatchObject({ serves: "flow", version: "6.0.0", flow: "main" });
  });
});
