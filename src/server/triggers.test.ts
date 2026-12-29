// TR1 to TR14 (the-triggers.md): a trigger is an atom that says when Atom runs a flow by
// itself. What it says and who writes it; that it fires once for each time that is due,
// whichever Atom sees it; what was missed and when it begins; what is asked again; what its
// last firing came to, kept and asked; and what bounds it.

import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError, type Atom, type Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import type { Asker, Scope } from "./asker";
import { archive } from "./registry/files/testing";
import { newest, since } from "./record/testing";
import type { Log } from "./serve";
import { readSettings } from "./settings";
import { standingAskers } from "./testing/askers";
import { start, type Started } from "./start";
import { LOOK_MS, READ_MS } from "./triggers/fire";
import { cameOf, docOf, firingOf } from "./triggers/record";
import { dueBy, EVERY_AT_LEAST, EVERY_AT_MOST, nextAfter, PARAMS_BYTES, readSaid } from "./triggers/said";

const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };
const A = "/api/v1/atoms";
const R = "/api/v1/registry";
const SHOP = "@acme/shop";
const FILE = "package/dist/host/esm/index.js";

/** The time as Atom is held to it: the clock's, and what a test adds. A trigger is written by the store's own clock. */
let ahead = 0;
const now = () => Date.now() + ahead;

type Answer = { status: number; headers: Headers; body: any };

const tested = (of: () => Id) => (req: Request): Asker => {
  const as = req.headers.get("x-test-as");
  if (as === null) return { user: of(), how: "guest" };
  if (req.headers.get("x-test-session") !== null) return { user: as, how: "session", session: "a-session" };
  const token = req.headers.get("x-test-token");
  if (token === null) return { user: as, how: "token" };
  const said = JSON.parse(token) as Partial<Scope>;
  return { user: as, how: "token", scope: { token: "a-token", permissions: said.permissions ?? [], atoms: said.atoms ?? null } };
};

/** The file Atom runs: its flows write down what they were run with, where a test reads it. */
const ENGINE = `
import { appendFileSync } from "node:fs";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export default class Engine {
  constructor(context) { this.context = context; }
  flow(name) {
    const context = this.context;
    const flows = {
      note: async params => { appendFileSync(params.to, JSON.stringify({ params, keys: Object.keys(context).sort(), trigger: context.trigger, signal: context.signal instanceof AbortSignal, pid: process.pid }) + "\\n"); return { thrown: "away" }; },
      nothing: async () => undefined,
      refuse: async params => { throw Object.assign(new Error("secret text"), params); },
      fail: async () => { throw new Error("secret text"); },
      wait: async params => { await sleep(params.ms); appendFileSync(params.to, "waited\\n"); return "waited"; },
      heed: async () => new Promise(resolve => context.signal.addEventListener("abort", () => resolve("stopped"))),
    };
    if (!Object.hasOwn(flows, name)) throw new Error("No flow named " + name);
    return { run: flows[name] };
  }
}
`;
const FLOWS = ["note", "nothing", "refuse", "fail", "wait", "heed", "missing"];
const FILES: Record<string, string> = {
  [FILE]: ENGINE,
  "package/broken.js": 'throw new Error("at its loading");\n',
};

interface Server {
  atom: Started;
  kernel: Kernel;
  root: Id;
  maker: Id;
  entry: Id;
  triggers: Id;
  firings: Id;
}

async function ask(on: Server, method: string, path: string, more: { name?: string; as?: Id; body?: unknown; token?: Partial<Scope>; session?: boolean } = {}): Promise<Answer> {
  const headers: Record<string, string> = { host: more.name === undefined ? `localhost:${on.atom.port}` : `${more.name}:${on.atom.port}` };
  if (more.as !== undefined) headers["x-test-as"] = more.as;
  if (more.token !== undefined) headers["x-test-token"] = JSON.stringify(more.token);
  const raw = more.body instanceof Uint8Array;
  if (more.body !== undefined && !raw) headers["content-type"] = "application/json";
  const answer = await fetch(`http://127.0.0.1:${on.atom.port}${path}`, { method, headers, body: more.body === undefined ? undefined : raw ? (more.body as never) : JSON.stringify(more.body) });
  const text = await answer.text();
  let body: unknown = null;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: answer.status, headers: answer.headers, body };
}

/** A server whose triggers are read and looked at by hand, with a version published and let run. */
async function served(settings: Record<string, string> = {}, files: string | null = null, fires: { readMs?: number; lookMs?: number } = { readMs: 3_600_000, lookMs: 3_600_000 }, publishes = true, clock: () => number = now): Promise<Server> {
  let guest!: Id;
  const atom = await start(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_FLOW_SECONDS: "2", ...(files === null ? {} : { AVIOOS_STORE: join(files, "atom.db"), AVIOOS_KEY_FILE: join(files, "atom.key"), AVIOOS_FILES: join(files, "files") }), ...settings }), log, {
    askedBy: standingAskers(() => atom.kernel, tested(() => guest)),
    askedOnHost: tested(() => guest),
    flows: { now: clock, readyMs: 1500 },
    fires,
  });
  const kernel = atom.kernel;
  guest = (await kernel.byUrn("user/guest"))!.id;
  const root = (await kernel.byUrn("user/root"))!.id;
  const on: Server = { atom, kernel, root, maker: "", entry: "", triggers: (await kernel.byUrn("triggers"))!.id, firings: (await kernel.byUrn("firings"))!.id };
  if (publishes) await publish(on, "1.0.0");
  const scope = await kernel.child((await kernel.byUrn("registry"))!.id, "@acme");
  on.entry = scope === null ? "" : (await kernel.child(scope.id, "shop"))!.id;
  const users = (await kernel.byUrn("users"))!.id;
  on.maker = (await kernel.child(users, "maker@atom.test"))?.id ?? (await ask(on, "POST", A, { as: root, body: { parent_id: users, doc: { name: "maker@atom.test", type: "atom.user" } } })).body.id;
  return on;
}

async function publish(on: Server, version: string, file = FILE, flows = FLOWS): Promise<void> {
  const sent = archive(Object.entries({ ...FILES, "package/VERSION": version }).map(([path, content]) => ({ path, content })));
  expect((await ask(on, "PUT", `${R}/${SHOP}/files/${sent.digest}`, { as: on.root, body: sent.bytes })).status).toBeLessThan(202);
  expect((await ask(on, "PUT", `${R}/${SHOP}/${version}`, { as: on.root, body: { kind: "fnet.flow", files: { build: sent.digest } } })).status).toBe(201);
  const said = await ask(on, "PUT", `${R}/${SHOP}/${version}/runs`, { as: on.root, body: { runs: true, file, flows } });
  expect([version, said.status, said.body.error]).toEqual([version, 200, undefined]);
}

/** Where the flows of a test write down what they were run with. */
const folder = mkdtempSync(join(tmpdir(), "atom-triggers-test-"));
let files = 0;
const notes = (): string => join(folder, `notes-${++files}.jsonl`);
const noted = (file: string): any[] => {
  try {
    return readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => (line.startsWith("{") ? JSON.parse(line) : line));
  } catch {
    return [];
  }
};

/** What a trigger says: the flow `note` of the shop every minute, unless a test says more. */
const doc = (name: string, to: string, more: Record<string, unknown> = {}, runs: Record<string, unknown> = {}) => ({ name, type: "trigger", every: 60, runs: { of: SHOP, flow: "note", params: { to }, ...runs }, ...more });
/** A trigger written by a request about atoms. */
const written = (on: Server, body: Record<string, unknown>, by: { as?: Id; token?: Partial<Scope> } = { as: on.root }) => ask(on, "POST", A, { ...by, body: { parent_id: on.triggers, doc: body } });
async function made(on: Server, name: string, to: string, more: Record<string, unknown> = {}, runs: Record<string, unknown> = {}): Promise<Id> {
  const answer = await written(on, doc(name, to, more, runs));
  expect([name, answer.status, answer.body.error, answer.body.field]).toEqual([name, 201, undefined, undefined]);
  return answer.body.id;
}
const firing = (on: Server, id: Id, as: Id = on.root) => ask(on, "GET", `/api/v1/triggers/${id}/firing`, { as });
const record = (on: Server, id: Id): Promise<Atom | null> => on.kernel.child(on.firings, id);
/** What a trigger's record says, read from the store itself. */
const kept = async (on: Server, id: Id): Promise<Record<string, unknown> | null> => {
  const atom = await record(on, id);
  if (atom === null) return null;
  const { name: _, type: __, said, ...rest } = atom.doc;
  return said === undefined ? rest : { ...rest, name: said };
};
/** The clock is moved to just after the next time a trigger that is due every `every` seconds is due, and the triggers are read and looked at. */
async function passes(on: Server, every = 60, at = 0): Promise<number> {
  const due = nextAfter({ every, at }, now());
  ahead += due - now() + 250;
  await on.atom.fires.read();
  await on.atom.fires.look();
  return due;
}
const iso = (ms: number) => new Date(ms).toISOString();

let main: Server;

beforeAll(async () => {
  main = await served();
});

afterAll(async () => {
  await main.atom.stop();
  rmSync(folder, { recursive: true, force: true });
});

beforeEach(async () => {
  ahead = 0;
  // Each test begins with no trigger on the server they share: what one made does not fire in the next.
  for (const atom of (await main.kernel.children(main.triggers, { limit: 1000 })).atoms) await main.kernel.remove(atom.id);
  await main.atom.fires.read();
});

describe("triggers: what a trigger is (TR1 to TR4)", () => {
  test("TR1 T6 W17 a trigger lies under triggers and nowhere else, and holds nothing; the root is kept", async () => {
    const root = (await main.kernel.get(main.triggers))!;
    expect([root.type, root.urn, root.parent_id]).toEqual(["triggers", "triggers", null]);
    const id = await made(main, "tr1", notes());
    expect((await main.kernel.get(id))!.parent_id).toBe(main.triggers);
    // Elsewhere it is no trigger's place.
    const gateway = (await main.kernel.byUrn("gateway"))!.id;
    const elsewhere = (await ask(main, "POST", A, { as: main.root, body: { parent_id: gateway, doc: doc("tr1-elsewhere", notes()) } })).body;
    expect(elsewhere.error).toBe("type.refused");
    // Nothing lies in a trigger, another trigger neither; and nothing but a trigger lies under the root.
    expect((await ask(main, "POST", A, { as: main.root, body: { parent_id: id, doc: doc("tr1-inside", notes()) } })).body.error).toBe("type.refused");
    expect((await ask(main, "POST", A, { as: main.root, body: { parent_id: id, doc: { name: "a-folder", type: "atom.folder" } } })).body.error).toBe("type.refused");
    expect((await main.kernel.children(id, { limit: 10 })).atoms).toEqual([]);
    expect((await ask(main, "POST", A, { as: main.root, body: { parent_id: main.triggers, doc: { name: "a-folder", type: "atom.folder" } } })).body.error).toBe("type.refused");
    // The root is not removed, moved, renamed or given another type.
    for (const [method, path, body] of [["DELETE", "", undefined], ["PATCH", "", { doc: { ...root.doc, name: "renamed" } }], ["PATCH", "", { doc: { ...root.doc, type: "atom.folder" } }], ["POST", "/move", { parent_id: gateway }]] as const) {
      expect([method, path, (await ask(main, method, `${A}/${main.triggers}${path}`, { as: main.root, body })).body.error]).toEqual([method, path, "atom.kept"]);
    }
  });

  test("TR2 what it runs is said as an address says it: { of, version?, flow?, params? } and nothing else", async () => {
    const to = notes();
    expect(readSaid(doc("x", to))).toMatchObject({ scope: "@acme", name: "shop", version: "*", flow: "note", params: { to }, every: 60, at: 0, off: false });
    expect(readSaid({ name: "x", type: "trigger", every: 60, runs: { of: SHOP } })).toMatchObject({ flow: "main", params: {} });
    expect(readSaid(doc("x", to, { note: "its writer's own" }, { version: "^1.0.0" }))).toMatchObject({ version: "^1.0.0" });
    const wrong: [Record<string, unknown>, string][] = [
      [{ name: "x", type: "trigger", every: 60 }, "runs"],
      [doc("x", to, {}, { more: 1 }), "runs"],
      [{ ...doc("x", to), runs: "main" }, "runs"],
      [{ ...doc("x", to), runs: [] }, "runs"],
      [doc("x", to, {}, { of: "shop" }), "runs.of"],
      [doc("x", to, {}, { of: undefined }), "runs.of"],
      [doc("x", to, {}, { version: "not a range" }), "runs.version"],
      [doc("x", to, {}, { flow: "" }), "runs.flow"],
      [doc("x", to, {}, { flow: "x".repeat(129) }), "runs.flow"],
      [doc("x", to, {}, { params: [] }), "runs.params"],
      [doc("x", to, {}, { params: "text" }), "runs.params"],
      [doc("x", to, {}, { params: null }), "runs.params"],
      // As JSON writes it, in bytes: one more than 64 KiB.
      [doc("x", to, {}, { params: { fill: "x".repeat(PARAMS_BYTES - 10) } }), "runs.params"],
      [doc("x", to, {}, { params: { fill: "ü".repeat((PARAMS_BYTES - 10) / 2) } }), "runs.params"],
    ];
    for (const [body, field] of wrong) {
      expect([JSON.stringify(body).slice(0, 70), readSaid(body as never)]).toEqual([JSON.stringify(body).slice(0, 70), { wrong: field }]);
      expect([JSON.stringify(body).slice(0, 70), ...(await written(main, { ...body, name: "tr2-wrong" }).then(a => [a.status, a.body]))]).toEqual([JSON.stringify(body).slice(0, 70), 400, { error: "trigger.refused", field }]);
    }
    expect(JSON.stringify({ fill: "x".repeat(PARAMS_BYTES - 11) }).length).toBe(PARAMS_BYTES);
    expect(readSaid(doc("x", to, {}, { params: { fill: "x".repeat(PARAMS_BYTES - 11) } }))).not.toHaveProperty("wrong");
  });

  test("TR3 when is every so many seconds, counted from the epoch: a minute to a week, at a second within it", async () => {
    expect([EVERY_AT_LEAST, EVERY_AT_MOST]).toEqual([60, 604_800]);
    const to = notes();
    for (const [more, field] of [[{ every: 59 }, "every"], [{ every: 604_801 }, "every"], [{ every: 60.5 }, "every"], [{ every: "60" }, "every"], [{ every: undefined }, "every"], [{ every: 0 }, "every"], [{ at: 60 }, "at"], [{ at: -1 }, "at"], [{ at: 1.5 }, "at"], [{ at: "0" }, "at"], [{ every: 3600, at: 3600 }, "at"], [{ off: "yes" }, "off"], [{ off: 1 }, "off"], [{ off: null }, "off"]] as const) {
      expect([JSON.stringify(more), ...(await written(main, doc("tr3-wrong", to, more)).then(a => [a.status, a.body]))]).toEqual([JSON.stringify(more), 400, { error: "trigger.refused", field }]);
    }
    for (const more of [{ every: 60 }, { every: 604_800, at: 604_799 }, { every: 3600, at: 3599 }, { every: 86_400, at: 10_800, off: true }, { off: false }]) expect(readSaid(doc("x", to, more))).not.toHaveProperty("wrong");
    // Its times are at + k × every seconds after the epoch, the same for every Atom, and move with nothing.
    const daily = { every: 86_400, at: 10_800 };
    expect(iso(dueBy(daily, Date.parse("2026-12-13T12:00:00Z")))).toBe("2026-12-13T03:00:00.000Z");
    expect(iso(dueBy(daily, Date.parse("2026-12-13T02:59:59.999Z")))).toBe("2026-12-12T03:00:00.000Z");
    expect(iso(dueBy(daily, Date.parse("2026-12-13T03:00:00Z")))).toBe("2026-12-13T03:00:00.000Z");
    expect(iso(nextAfter(daily, Date.parse("2026-12-13T03:00:00Z")))).toBe("2026-12-14T03:00:00.000Z");
    expect(iso(dueBy({ every: 3600, at: 0 }, Date.parse("2026-12-13T12:34:56Z")))).toBe("2026-12-13T12:00:00.000Z");
    expect(iso(dueBy({ every: 60, at: 30 }, Date.parse("2026-12-13T12:34:29Z")))).toBe("2026-12-13T12:33:30.000Z");
  });

  test("TR4 an administrator writes it: asked after the shape, before anything of the entry; a token names flow.run", async () => {
    const to = notes();
    const denied = [403, { error: "permission.denied", permission: "flow.run" }];
    const refused = (field: string) => [400, { error: "trigger.refused", field }];
    // The maker may write under `triggers` by a grant, and may get the entry: a trigger it does not leave.
    const lists = (await main.kernel.byUrn("rbac"))!.id;
    const admins = (await main.kernel.byUrn("group/administrators"))!.id;
    const ownerRole = (await main.kernel.byUrn("role/owner"))!.id;
    for (const on of [main.triggers, main.entry]) {
      const list = (await main.kernel.child(lists, on)) ?? (await main.kernel.create({ parent_id: lists, doc: { name: on, type: "atom.rbac" } }));
      if ((await main.kernel.child(list.id, admins)) === null) await main.kernel.create({ parent_id: list.id, doc: { name: admins, type: "atom.rbac.group", role_id: ownerRole } });
      await main.kernel.create({ parent_id: list.id, doc: { name: main.maker, type: "atom.rbac.user", role_id: ownerRole } });
    }
    expect(await written(main, doc("tr4-maker", to), { as: main.maker }).then(a => [a.status, a.body])).toEqual(denied);
    // The shape first, for anyone; then who writes, before anything of the entry; the entry last.
    expect(await written(main, doc("tr4-maker", to, { every: 1 }), { as: main.maker }).then(a => [a.status, a.body])).toEqual(refused("every"));
    expect(await written(main, doc("tr4-maker", to, {}, { of: "@none/there" }), { as: main.maker }).then(a => [a.status, a.body])).toEqual(denied);
    expect(await written(main, doc("tr4-none", to, {}, { of: "@none/there" })).then(a => [a.status, a.body])).toEqual(refused("runs.of"));
    // The guest; and a token of an administrator that does not name flow.run, and one that does, with the entry outside what it reaches.
    expect((await written(main, doc("tr4-guest", to), {})).status).toBeGreaterThanOrEqual(403);
    const writes = ["atom.create", "atom.edit", "atom.get", "atom.delete", "atom.list"];
    expect(await written(main, doc("tr4-token", to), { as: main.root, token: { permissions: writes } }).then(a => [a.status, a.body])).toEqual(denied);
    expect(await written(main, doc("tr4-token", to), { as: main.maker, token: { permissions: [...writes, "flow.run"] } }).then(a => [a.status, a.body])).toEqual(denied);
    expect(await written(main, doc("tr4-token", to), { as: main.root, token: { permissions: [...writes, "flow.run"], atoms: [main.triggers] } }).then(a => [a.status, a.body])).toEqual(refused("runs.of"));
    expect((await written(main, doc("tr4-token", to), { as: main.root, token: { permissions: [...writes, "flow.run"] } })).status).toBe(201);
    // Asked of the atom as any request leaves it: a change of any part, `off` too, a rename, a move; and a change of type into a trigger's.
    const id = await made(main, "tr4", to);
    const before = (await main.kernel.get(id))!;
    for (const body of [{ doc: { ...before.doc, off: true } }, { doc: { ...before.doc, name: "tr4-renamed" } }, { doc: { ...before.doc, every: 120 } }, { config: { note: 1 } }]) {
      expect([JSON.stringify(body).slice(0, 50), ...(await ask(main, "PATCH", `${A}/${id}`, { as: main.maker, body }).then(a => [a.status, a.body]))]).toEqual([JSON.stringify(body).slice(0, 50), ...denied]);
    }
    expect(await ask(main, "POST", `${A}/${id}/move`, { as: main.maker, body: { parent_id: main.triggers } }).then(a => [a.status, a.body])).toEqual(denied);
    expect(await main.kernel.get(id)).toEqual(before);
    // An administrator changes it, and is who wrote it last.
    const second = (await ask(main, "POST", A, { as: main.root, body: { parent_id: (await main.kernel.byUrn("users"))!.id, doc: { name: "second@atom.test", type: "atom.user" } } })).body.id as Id;
    await main.kernel.create({ parent_id: (await main.kernel.byUrn("group/administrators/members"))!.id, doc: { name: second, type: "atom.group.member" } });
    expect((await ask(main, "PATCH", `${A}/${id}`, { as: second, body: { doc: { ...before.doc, off: true } } })).status).toBe(200);
    expect((await main.kernel.get(id))!.updated_by).toBe(second);
    // Removing is asked as removing any atom is: it stops a firing and starts none.
    expect((await ask(main, "DELETE", `${A}/${id}`, { as: main.maker })).status).toBe(200);
    for (const on of [main.triggers, main.entry]) await main.kernel.remove((await main.kernel.child((await main.kernel.child(lists, on))!.id, main.maker))!.id);
  });
});

describe("triggers: a type that extends a trigger's (T2)", () => {
  test("TR1 TR4 TR5 an atom of a type that extends trigger is a trigger: written by an administrator alone, under triggers, and fired", async () => {
    const one = await served();
    try {
      const to = notes();
      const type = await ask(one, "POST", A, { as: one.root, body: { parent_id: (await one.kernel.byUrn("types"))!.id, doc: { name: "trigger.nightly", type: "atom.type", extends: "trigger" } } });
      expect([type.status, type.body.error]).toEqual([201, undefined]);
      const nightly = { ...doc("of-another-type", to), type: "trigger.nightly" };
      // What a trigger is asked, it is asked: its shape, who writes it, where it lies.
      expect(await written(one, { ...nightly, every: 1 }).then(a => [a.status, a.body])).toEqual([400, { error: "trigger.refused", field: "every" }]);
      const lists = (await one.kernel.byUrn("rbac"))!.id;
      const list = (await one.kernel.child(lists, one.triggers))!;
      await one.kernel.create({ parent_id: list.id, doc: { name: one.maker, type: "atom.rbac.user", role_id: (await one.kernel.byUrn("role/owner"))!.id } });
      expect(await written(one, nightly, { as: one.maker }).then(a => [a.status, a.body])).toEqual([403, { error: "permission.denied", permission: "flow.run" }]);
      expect((await ask(one, "POST", A, { as: one.root, body: { parent_id: (await one.kernel.byUrn("gateway"))!.id, doc: nightly } })).body.error).toBe("type.refused");
      const made = await written(one, nightly);
      expect(made.status).toBe(201);
      // And it fires, and can be asked.
      const due = await passes(one);
      expect(noted(to).map(note => note.trigger)).toEqual([{ id: made.body.id, name: "of-another-type", due: iso(due) }]);
      expect((await firing(one, made.body.id)).body.last).toMatchObject({ due: iso(due), came: "returned" });
      // The type is changed so that it extends a trigger's no more: its atoms stay (T8), are triggers no more, and fire nothing, though none of them was written.
      const kind = (await one.kernel.byUrn("type/trigger.nightly")) ?? (await one.kernel.child((await one.kernel.byUrn("types"))!.id, "trigger.nightly"))!;
      expect((await ask(one, "PATCH", `${A}/${kind.id}`, { as: one.root, body: { doc: { name: "trigger.nightly", type: "atom.type" } } })).status).toBe(200);
      await passes(one);
      expect([noted(to).length, (await firing(one, made.body.id)).status]).toEqual([1, 404]);
    } finally {
      await one.atom.stop();
    }
  });
});

describe("triggers: a firing (TR5 to TR9)", () => {
  test("TR5 TR8 a trigger fires when its time has come: the flow is run with its params, context.trigger and the signal, and no request; what it returns is thrown away", async () => {
    const to = notes();
    const id = await made(main, "tr8", to, {}, { params: { to, full: true } });
    const before = (await main.kernel.get(id))!;
    // TR5: Atom reads the triggers every ten seconds, and looks every second.
    expect([READ_MS, LOOK_MS]).toEqual([10_000, 1000]);
    // Its time has not come: nothing is fired, however often Atom looks.
    await main.atom.fires.read();
    await main.atom.fires.look();
    expect([noted(to), await record(main, id)]).toEqual([[], null]);
    const due = await passes(main);
    expect(noted(to)).toEqual([{ params: { to, full: true }, keys: ["run", "secret", "signal", "trigger", "wait"], trigger: { id, name: "tr8", due: iso(due) }, signal: true, pid: expect.any(Number) }]);
    // Looked at again within the same time, it fires nothing more.
    await main.atom.fires.look();
    await main.atom.fires.read();
    await main.atom.fires.look();
    expect(noted(to).length).toBe(1);
    // TR4: Atom itself never writes the trigger: who wrote it last, and when, is as it was.
    expect(await main.kernel.get(id)).toEqual(before);
    // The next of its times fires it again, in the same process.
    const next = await passes(main);
    expect([next - due, noted(to).map(note => note.trigger.due), noted(to)[1].pid === noted(to)[0].pid]).toEqual([60_000, [iso(due), iso(next)], true]);
  });

  test("TR9 TR10 its record says what the last firing came to, and can be asked", async () => {
    const to = notes();
    const id = await made(main, "tr9", to);
    // Before it ever fired.
    const fresh = (await firing(main, id)).body;
    expect(fresh).toEqual({ trigger: { id }, off: false, next: iso(nextAfter({ every: 60, at: 0 }, now())), last: null });
    const before = await newest(main.kernel);
    const due = await passes(main);
    const kept = (await record(main, id))!;
    expect([kept.type, kept.parent_id, kept.name]).toEqual(["trigger.firing", main.firings, id]);
    // C3 (the-record-of-changes.md): what Atom keeps of a firing is its own write: made at the claim and written again at the end, by nobody.
    expect((await since(main.kernel, before)).filter(change => change.id === kept.id).map(change => [change.kind, change.by])).toEqual([
      ["created", null],
      ["updated", null],
    ]);
    const asked = (await firing(main, id)).body;
    expect(Object.keys(asked.last).sort()).toEqual(["began", "came", "due", "took"]);
    expect({ ...asked, last: { ...asked.last, began: "then", took: typeof asked.last.took } }).toEqual({ trigger: { id }, off: false, next: iso(due + 60_000), last: { due: iso(due), began: "then", took: "number", came: "returned" } });
    expect(Date.parse(asked.last.began)).toBeGreaterThanOrEqual(due);
    // What each kind of end comes to.
    let n = 0;
    const came = async (flow: string, params: Record<string, unknown> = {}) => {
      const other = await made(main, `tr9-${flow}-${++n}`, to, {}, { flow, params });
      await passes(main);
      return (await firing(main, other)).body.last;
    };
    expect(await came("nothing")).toMatchObject({ came: "returned" });
    expect(await came("refuse", { status: 404, name: "item.unknown" })).toMatchObject({ came: "refused", status: 404, name: "item.unknown" });
    expect(await came("refuse", { status: 422 })).toMatchObject({ came: "refused", status: 422 });
    expect(await came("refuse", { status: 500 })).toMatchObject({ came: "failed" });
    expect(await came("fail")).toMatchObject({ came: "failed" });
    expect(await came("missing")).toMatchObject({ came: "unloadable" });
    // A run that does not end in its time: told to stop, and the firing is a timeout.
    const late = await came("heed");
    expect(late.came).toBe("timeout");
    expect(late.took).toBeGreaterThanOrEqual(2000);
    // What a flow came to is in the record and in no log; nothing a failure said is kept.
    expect(lines.filter(line => line.includes("secret") || line.includes("firing a trigger failed"))).toEqual([]);
    expect(JSON.stringify((await main.kernel.children(main.firings, { limit: 1000 })).atoms)).not.toContain("secret");
    // The pool's ends, each placed.
    expect(cameOf({ kind: "value", text: "1" })).toEqual({ came: "returned" });
    expect(cameOf({ kind: "unknown" })).toEqual({ came: "unloadable" });
    for (const outcome of [{ kind: "busy" }, { kind: "files.busy", retry: "1" }, { kind: "files.no_space" }] as const) expect(cameOf(outcome)).toEqual({ came: "busy" });
    expect(firingOf({ ...kept, doc: docOf(id, { due: 1000, began: 2000, took: 5, came: "refused", status: 404, name: "a.b" }) })).toEqual({ due: 1000, began: 2000, took: 5, came: "refused", status: 404, name: "a.b" });
  }, 30_000);

  test("TR6 what was missed is not made up: the latest time is fired once, late; and a trigger begins when it is written", async () => {
    const to = notes();
    const id = await made(main, "tr6", to);
    // A time that had come before it was written is not fired, however late Atom looks: its first firing is the next of its times.
    await main.atom.fires.read();
    await main.atom.fires.look();
    expect(noted(to)).toEqual([]);
    // No Atom looked for an hour: sixty of its times passed. One is fired, the last.
    ahead += 3_600_000;
    const last = dueBy({ every: 60, at: 0 }, now());
    await main.atom.fires.read();
    await main.atom.fires.look();
    expect(noted(to).map(note => note.trigger.due)).toEqual([iso(last)]);
    await main.atom.fires.look();
    expect(noted(to).length).toBe(1);
    // Changing any part of it begins it anew: the time that came before the change is not fired, though the clock has passed it.
    await passes(main);
    expect(noted(to).length).toBe(2);
    ahead += 60_000;
    const stale = dueBy({ every: 60, at: 0 }, now());
    // Written by the store's own clock, which this test's clock is far ahead of: so written before that time; made to say a time after it.
    const atom = (await main.kernel.get(id))!;
    await main.kernel.update(id, { doc: { ...atom.doc, at: 1 } });
    const moved = (await main.kernel.get(id))!;
    expect(Date.parse(moved.updated_at)).toBeLessThan(stale);
    await main.atom.fires.read();
    await main.atom.fires.look();
    // Its time is now a second later than the one that had come: fired, as it was written before it.
    expect(noted(to).map(note => note.trigger.due).at(-1)).toBe(iso(dueBy({ every: 60, at: 1 }, now())));
  });

  test("TR6 a trigger written in or after the moment of its time is not fired for it; switched off it fires nothing, and on again it begins anew", async () => {
    // The system's own time is moved here, so that the store writes by the same clock as Atom looks by.
    const real = Date.now();
    const at = (ms: number) => setSystemTime(new Date(ms));
    const one = await served();
    try {
      const to = notes();
      const every = { every: 60, at: 0 };
      const look = async () => {
        await one.atom.fires.read();
        await one.atom.fires.look();
        return noted(to).length;
      };
      // Written half a second after one of its times: that time is not fired, however late Atom looks before the next.
      const first = nextAfter(every, real);
      at(first + 500);
      const id = await made(one, "tr6-written", to);
      expect(await look()).toBe(0);
      at(first + 59_000);
      expect(await look()).toBe(0);
      at(first + 59_000);
      // Its next time is after its writing: fired.
      at(first + 60_250);
      expect(await look()).toBe(1);
      // Switched off, its times fire nothing.
      const atom = (await one.kernel.get(id))!;
      expect((await ask(one, "PATCH", `${A}/${id}`, { as: one.root, body: { doc: { ...atom.doc, off: true } } })).status).toBe(200);
      expect((await firing(one, id)).body).toMatchObject({ off: true, next: null });
      at(first + 120_250);
      expect(await look()).toBe(0 + 1);
      at(first + 180_250);
      expect(await look()).toBe(1);
      // On again, half a second after a time that came while it was off: that time is not fired, though nothing was fired for it.
      at(first + 180_500);
      expect((await ask(one, "PATCH", `${A}/${id}`, { as: one.root, body: { doc: { ...atom.doc, off: false } } })).status).toBe(200);
      expect(await look()).toBe(1);
      at(first + 239_000);
      expect(await look()).toBe(1);
      // Its next time is its first firing again.
      at(first + 240_250);
      expect(await look()).toBe(2);
      expect(noted(to).map(note => note.trigger.due)).toEqual([iso(first + 60_000), iso(first + 240_000)]);
      // Renamed, it begins anew the same way: the time that had come is not fired.
      at(first + 300_500);
      expect((await ask(one, "PATCH", `${A}/${id}`, { as: one.root, body: { doc: { ...atom.doc, name: "tr6-renamed" } } })).status).toBe(200);
      expect(await look()).toBe(2);
      // Written in the very moment of one of its times: not before it, and so not fired for it either.
      at(first + 600_000);
      const exact = await made(one, "tr6-in-the-moment", notes());
      expect(Date.parse((await one.kernel.get(exact))!.updated_at)).toBe(first + 600_000);
      at(first + 630_000);
      await look();
      expect(await record(one, exact)).toBeNull();
      at(first + 660_250);
      await look();
      expect(await kept(one, exact)).toMatchObject({ due: iso(first + 660_000), came: "returned" });
    } finally {
      setSystemTime();
      await one.atom.stop();
    }
  });

  test("TR7 at each firing it is asked again what may run: the writer, the version, the flow", async () => {
    const one = await served();
    try {
      const to = notes();
      const id = await made(one, "tr7", to, {}, { version: "^1.0.0" });
      // Read from the store itself: whoever is no administrator for a moment may not ask.
      const why = async (): Promise<any> => {
        await passes(one);
        return await kept(one, id);
      };
      expect((await why()).came).toBe("returned");
      // The one who wrote it is no administrator any more: the time is claimed, and nothing is run: no process is asked for it at all.
      const member = (await one.kernel.child((await one.kernel.byUrn("group/administrators/members"))!.id, one.root))!;
      await one.kernel.remove(member.id);
      const run = one.atom.flows.run;
      let asked = 0;
      one.atom.flows.run = (...all) => (asked++, run(...all));
      const none = await why();
      one.atom.flows.run = run;
      expect([none.came, none.why, none.took, asked]).toEqual(["nothing", "writer", 0, 0]);
      await one.kernel.create({ parent_id: member.parent_id!, doc: member.doc });
      expect((await why()).came).toBe("returned");
      // The version is taken back: nothing runs, and no version before it is gone on to.
      const said = (version: string, body: Record<string, unknown>, what: string) => ask(one, "PUT", `${R}/${SHOP}/${version}/${what}`, { as: one.root, body });
      await said("1.0.0", { yanked: true }, "yanked");
      expect(await why()).toMatchObject({ came: "nothing", why: "version" });
      await said("1.0.0", { yanked: false }, "yanked");
      // Its `runs` no more says that flow.
      await said("1.0.0", { runs: true, file: FILE, flows: ["nothing"] }, "runs");
      expect(await why()).toMatchObject({ came: "nothing", why: "flow" });
      await said("1.0.0", { runs: true, file: FILE, flows: FLOWS }, "runs");
      expect((await why()).came).toBe("returned");
      expect(noted(to).length).toBe(3);
      // To who may get the trigger and not the entry, why tells nothing of the entry's versions; nor does a refusal's status and name.
      const lists = (await one.kernel.byUrn("rbac"))!.id;
      const list = (await one.kernel.child(lists, one.triggers))!;
      await one.kernel.create({ parent_id: list.id, doc: { name: one.maker, type: "atom.rbac.user", role_id: (await one.kernel.byUrn("role/publisher"))!.id } });
      await said("1.0.0", { yanked: true }, "yanked");
      await why();
      expect((await firing(one, id, one.maker)).body.last).toMatchObject({ came: "nothing", why: "entry" });
      expect((await firing(one, id)).body.last).toMatchObject({ came: "nothing", why: "version" });
      await said("1.0.0", { yanked: false }, "yanked");
      const refuses = await made(one, "tr7-refuses", to, {}, { flow: "refuse", params: { status: 409, name: "is.taken" } });
      await passes(one);
      expect((await firing(one, refuses)).body.last).toMatchObject({ came: "refused", status: 409, name: "is.taken" });
      const told = (await firing(one, refuses, one.maker)).body.last;
      expect([told.came, "status" in told, "name" in told]).toEqual(["refused", false, false]);
    } finally {
      await one.atom.stop();
    }
  });

  test("TR7 F6 it is asked again before a process is started and once the file loaded, of the trigger too", async () => {
    const one = await served();
    try {
      const to = notes();
      const id = await made(one, "tr7-again", to);
      const of = one.atom.unpacked.of;
      const during = async (meanwhile: () => Promise<unknown> | unknown) => {
        one.atom.unpacked.of = async (digest, owner) => {
          await meanwhile();
          return of(digest, owner);
        };
        try {
          await passes(one);
        } finally {
          one.atom.unpacked.of = of;
        }
        // The process that was started is sent no run; the next look of the flows ends what may run no more.
        ahead += 400_000;
        await one.atom.flows.look();
        ahead -= 400_000;
        return (await firing(one, id)).body.last;
      };
      // The trigger is switched off while its file is unpacked: claimed, and nothing run.
      const atom = (await one.kernel.get(id))!;
      expect(await during(() => one.kernel.update(id, { doc: { ...atom.doc, off: true } }))).toMatchObject({ came: "nothing", why: "trigger" });
      expect(noted(to)).toEqual([]);
      // Its version's `runs` is taken back meanwhile.
      await one.kernel.update(id, { doc: atom.doc });
      ahead += 61_000;
      expect(await during(() => ask(one, "PUT", `${R}/${SHOP}/1.0.0/runs`, { as: one.root, body: { runs: false } }))).toMatchObject({ came: "nothing", why: "version" });
      await ask(one, "PUT", `${R}/${SHOP}/1.0.0/runs`, { as: one.root, body: { runs: true, file: FILE, flows: FLOWS } });
      // It is removed meanwhile: nothing is run, and its record goes when the triggers are next read.
      ahead += 61_000;
      one.atom.unpacked.of = async (digest, owner) => {
        await one.kernel.remove(id);
        return of(digest, owner);
      };
      try {
        await passes(one);
      } finally {
        one.atom.unpacked.of = of;
      }
      expect(noted(to)).toEqual([]);
      expect(await record(one, id)).not.toBeNull();
      await one.atom.fires.read();
      expect(await record(one, id)).toBeNull();
    } finally {
      await one.atom.stop();
    }
  });

  test("TR9 a run that outlasted the next time leaves the record to the firing after it", async () => {
    const one = await served({ AVIOOS_FLOW_SECONDS: "10" });
    try {
      const to = notes();
      const id = await made(one, "tr9-long", to, {}, { flow: "wait", params: { to, ms: 1200 } });
      const first = nextAfter({ every: 60, at: 0 }, now());
      ahead += first - now() + 250;
      await one.atom.fires.read();
      const running = one.atom.fires.look();
      await Bun.sleep(300);
      expect((await firing(one, id)).body.last).toMatchObject({ due: iso(first), came: "running", took: null });
      // Its next time comes while the first run is on its way: claimed and begun beside it.
      ahead += 60_000;
      const second = one.atom.fires.look();
      await Bun.sleep(300);
      expect((await firing(one, id)).body.last).toMatchObject({ due: iso(first + 60_000), came: "running" });
      // The first run ends: the record is the second firing's, and is left as it is.
      await running;
      expect((await firing(one, id)).body.last).toMatchObject({ due: iso(first + 60_000), came: "running", took: null });
      await second;
      expect((await firing(one, id)).body.last).toMatchObject({ due: iso(first + 60_000), came: "returned" });
      expect(noted(to)).toEqual(["waited", "waited"]);
    } finally {
      await one.atom.stop();
    }
  });

  test("TR8 TR12 a firing takes a place as a request's run does: where there is none it is busy, and it is not tried again", async () => {
    const one = await served({ AVIOOS_FLOWS: "1", AVIOOS_FLOW_SECONDS: "10" });
    try {
      const to = notes();
      // Another file's process has a run on its way, and Atom keeps one process.
      const other = archive(Object.entries({ "package/other.js": "export default class Engine { flow() { return { run: async params => { await new Promise(resolve => setTimeout(resolve, params.ms)); return 1; } }; } }\n" }).map(([path, content]) => ({ path, content })));
      await ask(one, "PUT", `${R}/@acme/other/files/${other.digest}`, { as: one.root, body: other.bytes });
      await ask(one, "PUT", `${R}/@acme/other/1.0.0`, { as: one.root, body: { kind: "fnet.flow", files: { build: other.digest } } });
      expect((await ask(one, "PUT", `${R}/@acme/other/1.0.0/runs`, { as: one.root, body: { runs: true, file: "package/other.js", flows: ["main"] } })).status).toBe(200);
      const host = (await ask(one, "POST", A, { as: one.root, body: { parent_id: (await one.kernel.byUrn("gateway"))!.id, doc: { name: "api.localhost", type: "gateway.host", serves: { flow: { of: "@acme/other" } } } } })).body.id;
      expect(typeof host).toBe("string");
      const held = ask(one, "POST", "/", { name: "api.localhost", body: { ms: 1500 } });
      await Bun.sleep(300);
      const id = await made(one, "tr8-busy", to);
      await passes(one);
      expect((await firing(one, id)).body.last).toMatchObject({ came: "busy" });
      expect((await held).status).toBe(200);
      // It is over: looked at again within the same time, with a place free now, it is not tried again.
      await one.atom.fires.look();
      await one.atom.fires.read();
      await one.atom.fires.look();
      expect([noted(to), (await firing(one, id)).body.last.came]).toEqual([[], "busy"]);
      // The next time that is due is the next firing.
      await passes(one);
      expect([noted(to).length, (await firing(one, id)).body.last.came]).toEqual([1, "returned"]);
    } finally {
      await one.atom.stop();
    }
  }, 20_000);
});

describe("triggers: several Atoms, clocks, and what Atom cannot read (TR5, TR11)", () => {
  test("TR5 of several Atoms on one store one fires a time; the others find it claimed", async () => {
    const store = mkdtempSync(join(tmpdir(), "atom-triggers-store-"));
    const first = await served({}, store);
    const second = await served({}, store, undefined, false);
    try {
      const to = notes();
      const id = await made(first, "tr5-two", to);
      for (let round = 0; round < 3; round++) {
        const due = nextAfter({ every: 60, at: 0 }, now());
        ahead += due - now() + 250;
        await first.atom.fires.read();
        await second.atom.fires.read();
        // Both look in the same moment.
        await Promise.all([first.atom.fires.look(), second.atom.fires.look()]);
        expect([round, noted(to).length, noted(to).at(-1).trigger.due]).toEqual([round, round + 1, iso(due)]);
        expect((await firing(second, id)).body.last).toMatchObject({ due: iso(due), came: "returned" });
      }
      // No failure of the one that lost: nothing was logged.
      expect(lines.filter(line => line.includes("firing a trigger failed"))).toEqual([]);
    } finally {
      await first.atom.stop();
      await second.atom.stop();
      rmSync(store, { recursive: true, force: true });
    }
  }, 20_000);

  test("TR5 TR6 clocks that disagree stop a trigger and say so; they never make it fire more", async () => {
    const store = mkdtempSync(join(tmpdir(), "atom-triggers-clocks-"));
    // Two Atoms on one store: the second's clock is three minutes behind the first's.
    const first = await served({}, store);
    const behind = await served({}, store, undefined, false, () => now() - 180_000);
    try {
      const to = notes();
      const id = await made(first, "tr5-clock", to);
      // Written long before, by either clock.
      ahead += 600_000;
      const due = await passes(first);
      expect(noted(to).length).toBe(1);
      const logged = lines.length;
      // To the second, the record says a time after its now: it is not moved back, and nothing is fired, however often it looks.
      for (let i = 0; i < 3; i++) {
        await behind.atom.fires.read();
        await behind.atom.fires.look();
      }
      expect([noted(to).length, (await kept(first, id))!.due]).toEqual([1, iso(due)]);
      // Said once for that trigger, as the record is more than a period ahead of it; and once still when its next time comes and the record is still ahead.
      const ahead_ = (from: number) => lines.slice(from).filter(line => line.includes(id) && line.includes("was fired for a time")).length;
      expect(ahead_(logged)).toBe(1);
      ahead += 60_000;
      await behind.atom.fires.read();
      await behind.atom.fires.look();
      expect([noted(to).length, ahead_(logged)]).toEqual([1, 1]);
      ahead -= 60_000;
      // Its clock comes to that time: still claimed. And to the next: it fires that one.
      ahead += 180_000;
      await behind.atom.fires.read();
      await behind.atom.fires.look();
      expect(noted(to).length).toBe(1);
      ahead += 60_000;
      await behind.atom.fires.look();
      expect([noted(to).length, (await kept(first, id))!.due]).toEqual([2, iso(due + 60_000)]);
      // A trigger the first writes now says, to the second, that it was written after its now by more than its period: nothing there until its clock has passed that, said once.
      ahead = 0;
      const other = await made(first, "tr5-written", to);
      const before = lines.length;
      for (let i = 0; i < 2; i++) {
        await behind.atom.fires.read();
        await behind.atom.fires.look();
      }
      expect([await kept(first, other), lines.slice(before).filter(line => line.includes(other) && line.includes("says it was written after now")).length]).toEqual([null, 1]);
      // An Atom whose clock is less than a period behind waits the same, and has nothing to say: that much is within what clocks do.
      const near = await served({}, store, undefined, false, () => now() - 20_000);
      try {
        const third = await made(first, "tr5-near", to);
        // Written long before, by either clock.
        ahead += 600_000;
        const fired = await passes(first, 60);
        const said = lines.length;
        await near.atom.fires.read();
        await near.atom.fires.look();
        // Of this trigger: the others of this test were fired by clocks this test moved back.
        expect([(await kept(first, third))!.due, lines.slice(said).filter(line => line.includes(third))]).toEqual([iso(fired), []]);
      } finally {
        await near.atom.stop();
      }
    } finally {
      await first.atom.stop();
      await behind.atom.stop();
      rmSync(store, { recursive: true, force: true });
    }
  }, 20_000);

  test("TR11 what Atom cannot read fires nothing; what came past the requests fires as it says, and one that names no writer runs nothing", async () => {
    const one = await served();
    try {
      const to = notes();
      // Written by the kernel, past TR2 to TR4.
      const unread = await one.kernel.create({ parent_id: one.triggers, doc: { name: "unreadable", type: "trigger", every: 5, runs: { of: SHOP } } }, one.root);
      const byRoot = await one.kernel.create({ parent_id: one.triggers, doc: doc("by-root", to) }, one.root);
      const byNobody = await one.kernel.create({ parent_id: one.triggers, doc: doc("by-nobody", to) });
      const byMaker = await one.kernel.create({ parent_id: one.triggers, doc: doc("by-maker", to) }, one.maker);
      await passes(one);
      expect([noted(to).map(note => note.trigger.name), await record(one, unread.id)]).toEqual([["by-root"], null]);
      expect((await firing(one, unread.id)).body).toEqual({ trigger: { id: unread.id }, off: false, next: null, last: null });
      // Claimed, and nothing run: nobody answers for it.
      for (const id of [byNobody.id, byMaker.id]) expect((await firing(one, id)).body.last).toMatchObject({ came: "nothing", why: "writer" });
      expect((await firing(one, byRoot.id)).body.last.came).toBe("returned");
      // Written by an administrator, it runs.
      expect((await ask(one, "PATCH", `${A}/${byNobody.id}`, { as: one.root, body: { doc: { ...byNobody.doc, at: 0 } } })).status).toBe(200);
      // Its writing was by the store's clock, behind this test's: before the time that is due next.
      await passes(one);
      expect(noted(to).map(note => note.trigger.name).sort()).toEqual(["by-nobody", "by-root", "by-root"]);
    } finally {
      await one.atom.stop();
    }
  });

  test("TR1 TR11 there are at most 1,000 triggers; where more lie there, the first 1,000 by the bytes of their names are read", async () => {
    const one = await served();
    try {
      const to = notes();
      // 999 written past the requests, as a snapshot would: one that sorts first, and 998 that are off.
      const said = (name: string) => ({ name, type: "trigger", every: 60, off: true, runs: { of: SHOP } });
      await one.kernel.transaction(async tx => {
        await tx.create({ parent_id: one.triggers, doc: doc("a-first", to) }, one.root);
        for (let i = 0; i < 998; i++) await tx.create({ parent_id: one.triggers, doc: said(`t${String(i).padStart(4, "0")}`) }, one.root);
      });
      // The thousandth is written by a request; one more is refused, as the type says a count (T7).
      expect((await written(one, doc("t9-the-thousandth", to))).status).toBe(201);
      const more = await written(one, doc("one-more", to));
      expect([more.status, more.body.error]).toEqual([400, "type.refused"]);
      // One more arrives another way, and sorts after all the others: the 1,001st by name.
      const past = await one.kernel.create({ parent_id: one.triggers, doc: doc("u-past-them", to) }, one.root);
      await passes(one);
      // The first and the thousandth by name are read and fire; the one after them is not.
      expect(noted(to).map(note => note.trigger.name).sort()).toEqual(["a-first", "t9-the-thousandth"]);
      expect((await firing(one, past.id)).body).toMatchObject({ off: false, next: null, last: null });
      expect(typeof (await firing(one, (await one.kernel.child(one.triggers, "t9-the-thousandth"))!.id)).body.next).toBe("string");
    } finally {
      await one.atom.stop();
    }
  }, 30_000);

  test("TR11 TR12 H19 every trigger is read, however long what they say: more than a page of atoms holds", async () => {
    const one = await served();
    try {
      // 160 triggers of 60 KiB of params each: more than nine mebibytes, where a page of atoms ends at eight.
      const fill = "x".repeat(60 * 1024);
      await one.kernel.transaction(async tx => {
        for (let i = 0; i < 160; i++) await tx.create({ parent_id: one.triggers, doc: { name: `long-${String(i).padStart(3, "0")}`, type: "trigger", every: 60, runs: { of: SHOP, flow: "nothing", params: { fill } } } }, one.root);
      });
      // An entry that many of them name is read once in the look that claims their times.
      let ofTheEntry = 0;
      await one.kernel.transaction(async tx => {
        for (let i = 0; i < 5; i++) await tx.create({ parent_id: one.triggers, doc: { name: `ranged-${i}`, type: "trigger", every: 60, runs: { of: SHOP, version: "^1.0.0", flow: "nothing" } } }, one.root);
      });
      const before = one.kernel.transaction.bind(one.kernel);
      let inTheClaim = 0;
      one.kernel.transaction = (work, by) =>
        before(async tx => {
          const from = ofTheEntry;
          const names = tx.namesOfChildren.bind(tx);
          const wrapped = {
            ...tx,
            namesOfChildren: (parent: Id | null, limit: number, after?: string) => {
              if (parent === one.entry) ofTheEntry++;
              return names(parent, limit, after);
            },
          };
          const result = await work(wrapped);
          inTheClaim = Math.max(inTheClaim, ofTheEntry - from);
          return result;
        }, by);
      await passes(one);
      one.kernel.transaction = before;
      // Every one of them was claimed: each has its record, whatever came of its run where sixteen have a place.
      expect((await one.kernel.namesOfChildren(one.firings, 1000)).length).toBe(165);
      expect(inTheClaim).toBe(1);
    } finally {
      await one.atom.stop();
    }
  }, 30_000);
});

describe("triggers: firing stops as Atom does, the request, and the seed (TR10, TR13, TR14)", () => {
  test("TR10 W3 the request answers who may get the trigger; an id that names none, and one that may not be got, are not there alike", async () => {
    const id = await made(main, "tr10", notes());
    expect((await firing(main, id)).status).toBe(200);
    for (const [path, as] of [[`/api/v1/triggers/${id}/firing`, main.maker], [`/api/v1/triggers/${id}/firing`, undefined], [`/api/v1/triggers/nothing-here/firing`, main.root], [`/api/v1/triggers/${main.triggers}/firing`, main.root], [`/api/v1/triggers/${main.entry}/firing`, main.root]] as const) {
      const answer = await ask(main, "GET", path, { as });
      expect([path, as, answer.status, answer.body]).toEqual([path, as, 404, { error: "atom.not_found" }]);
    }
    expect((await ask(main, "POST", `/api/v1/triggers/${id}/firing`, { as: main.root, body: {} })).status).toBe(405);
    // It fires nothing.
    expect(await record(main, id)).toBeNull();
  });

  test("TR13 Atom fires by itself: the triggers are read and looked at without anyone asking", async () => {
    const one = await served({}, null, { readMs: 50, lookMs: 50 });
    try {
      const to = notes();
      const id = await made(one, "tr13-itself", to);
      const due = nextAfter({ every: 60, at: 0 }, now());
      ahead = due - Date.now() + 250;
      const deadline = Date.now() + 3000;
      while (noted(to).length === 0 && Date.now() < deadline) await Bun.sleep(25);
      expect(noted(to).map(note => note.trigger.due)).toEqual([iso(due)]);
      while ((await firing(one, id)).body.last?.came !== "returned" && Date.now() < deadline) await Bun.sleep(25);
      expect((await firing(one, id)).body.last).toMatchObject({ due: iso(due), came: "returned" });
    } finally {
      await one.atom.stop();
    }
  });

  test("TR13 F14 a failure of Atom's own in firing is logged once for as long as it lasts, and the firing it struck failed; after Atom was told to stop, nothing is claimed", async () => {
    const one = await served();
    const to = notes();
    const id = await made(one, "tr13-fails", to);
    const run = one.atom.flows.run;
    const logged = lines.length;
    // A process that cannot be started at all, at three of its times.
    one.atom.flows.run = () => Promise.reject(new Error("no process can be started"));
    for (let i = 0; i < 3; i++) {
      await passes(one);
      expect((await firing(one, id)).body.last).toMatchObject({ came: "failed" });
    }
    expect(lines.slice(logged).filter(line => line.includes("firing a trigger failed")).length).toBe(1);
    // It clears: the next firing runs, and one that fails after is said again.
    one.atom.flows.run = run;
    await passes(one);
    expect([(await firing(one, id)).body.last.came, noted(to).length]).toEqual(["returned", 1]);
    one.atom.flows.run = () => Promise.reject(new Error("no process can be started"));
    await passes(one);
    expect(lines.slice(logged).filter(line => line.includes("firing a trigger failed")).length).toBe(2);
    one.atom.flows.run = run;
    // Told to stop: a time that comes after it is not claimed.
    const before = (await one.kernel.child(one.firings, id))!;
    one.atom.fires.stop();
    await passes(one);
    expect(await one.kernel.child(one.firings, id)).toEqual(before);
    await one.atom.stop();
  });

  test("CL14 TR13 a run Atom began by itself just before it stops is waited for past the drain, so that its flow is not cut short; what it came to is not written", async () => {
    const store = mkdtempSync(join(tmpdir(), "atom-triggers-waited-"));
    const first = await served({ AVIOOS_FLOW_SECONDS: "5", AVIOOS_SHUTDOWN_SECONDS: "1" }, store, { readMs: 50, lookMs: 50 });
    try {
      const to = notes();
      const id = await made(first, "cl14-waited", to, {}, { flow: "wait", params: { to, ms: 2500 } });
      const due = nextAfter({ every: 60, at: 0 }, now());
      ahead += due - now() + 250;
      const deadline = Date.now() + 3000;
      while ((await firing(first, id)).body.last?.came !== "running" && Date.now() < deadline) await Bun.sleep(25);
      const began = performance.now();
      await first.atom.stop();
      expect(performance.now() - began).toBeGreaterThan(1500);
      expect(noted(to)).toEqual(["waited"]);
      const second = await served({ AVIOOS_FLOW_SECONDS: "5" }, store, undefined, false);
      try {
        expect((await firing(second, id)).body.last).toMatchObject({ due: iso(due), came: "running", took: null });
      } finally {
        await second.atom.stop();
      }
    } finally {
      await first.atom.stop();
      rmSync(store, { recursive: true, force: true });
    }
  }, 20_000);

  test("TR13 TR9 TR10 an Atom that stops while a run is on its way writes no record of its end; asked later, that firing is lost", async () => {
    const store = mkdtempSync(join(tmpdir(), "atom-triggers-stop-"));
    const first = await served({ AVIOOS_FLOW_SECONDS: "2" }, store);
    const second = await served({ AVIOOS_FLOW_SECONDS: "2" }, store, undefined, false);
    try {
      const to = notes();
      const id = await made(first, "tr13-stops", to, {}, { flow: "wait", params: { to, ms: 600 } });
      const due = nextAfter({ every: 60, at: 0 }, now());
      ahead += due - now() + 250;
      await first.atom.fires.read();
      const looking = first.atom.fires.look();
      await Bun.sleep(150);
      const logged = lines.length;
      // The first Atom stops in the middle of that run: its process is ended, and nothing is written of how it ended, or said.
      await first.atom.stop();
      await looking;
      expect(lines.slice(logged).filter(line => line.includes("firing a trigger failed"))).toEqual([]);
      expect(noted(to)).toEqual([]);
      // The record is as the claim left it: asked of another Atom on the store, the run is on its way for as long as one may take, and lost after.
      expect((await firing(second, id)).body.last).toMatchObject({ due: iso(due), came: "running", took: null });
      // For as long as a firing may take on any Atom of the store: the ten seconds a file has to load, the four minutes a run may be let, and fifteen seconds.
      ahead += 264_000;
      expect((await firing(second, id)).body.last).toMatchObject({ due: iso(due), came: "running", took: null });
      ahead += 2000;
      expect((await firing(second, id)).body.last).toMatchObject({ due: iso(due), came: "lost", took: null });
      // Its next time is fired by the Atom that is there.
      const next = await passes(second);
      expect((await firing(second, id)).body.last).toMatchObject({ due: iso(next), came: "returned" });
    } finally {
      await second.atom.stop();
      rmSync(store, { recursive: true, force: true });
    }
  }, 20_000);

  test("TR13 firing ends as Atom does: after it stopped, nothing is read, claimed or said", async () => {
    const one = await served({}, null, { readMs: 20, lookMs: 20 });
    const id = await made(one, "tr13-ends", notes());
    const logged = lines.length;
    await one.atom.stop();
    ahead += 120_000;
    await Bun.sleep(150);
    expect(lines.slice(logged)).toEqual([]);
    expect(typeof id).toBe("string");
  });

  test("TR5 ST11 a claim the store could not take in time is tried at the next look, and nothing is said of it", async () => {
    const store = mkdtempSync(join(tmpdir(), "atom-triggers-busy-"));
    const one = await served({}, store);
    try {
      const to = notes();
      const id = await made(one, "tr5-busy", to);
      const due = nextAfter({ every: 60, at: 0 }, now());
      ahead += due - now() + 250;
      await one.atom.fires.read();
      // Another holds the store to write, for longer than Atom waits for it.
      const other = new Database(join(store, "atom.db"));
      other.run("BEGIN IMMEDIATE");
      const logged = lines.length;
      try {
        await one.atom.fires.look();
      } finally {
        other.run("ROLLBACK");
        other.close();
      }
      expect([noted(to), await record(one, id), lines.slice(logged)]).toEqual([[], null, []]);
      // The next look fires that time, late.
      await one.atom.fires.look();
      expect(noted(to).map(note => note.trigger.due)).toEqual([iso(due)]);
      // A claim that fails as it is written is undone, said, and tried again at the next look too: what was not written was not seen to.
      const next = nextAfter({ every: 60, at: 0 }, now());
      ahead += next - now() + 250;
      const origTx = one.kernel.transaction.bind(one.kernel);
      const wrapFailUpdate = <T extends { update: Kernel["update"]; transaction: Kernel["transaction"] }>(tx: T): T => ({
        ...tx,
        update: async () => {
          throw new AtomError("store.failed", "the store could not be written");
        },
        transaction: (work, by) => tx.transaction(inner => work(wrapFailUpdate(inner)), by),
      });
      one.kernel.transaction = (work, by) => origTx(tx => work(wrapFailUpdate(tx)), by);
      const before = lines.length;
      try {
        await one.atom.fires.look();
      } finally {
        one.kernel.transaction = origTx;
      }
      expect([(await kept(one, id))!.due, lines.slice(before).filter(line => line.includes("firing a trigger failed")).length]).toEqual([iso(due), 1]);
      await one.atom.fires.look();
      expect(noted(to).map(note => note.trigger.due)).toEqual([iso(due), iso(next)]);
    } finally {
      await one.atom.stop();
      rmSync(store, { recursive: true, force: true });
    }
  }, 30_000);

  test("TR13 ST12 a store of a newer Atom ends the firing, said once", async () => {
    const store = mkdtempSync(join(tmpdir(), "atom-triggers-newer-"));
    const one = await served({}, store);
    try {
      const to = notes();
      const id = await made(one, "tr13-newer", to);
      // A newer Atom took the store to its own format since this one started.
      const other = new Database(join(store, "atom.db"));
      const format = (other.query("PRAGMA user_version").get() as { user_version: number }).user_version;
      other.run(`PRAGMA user_version = ${format + 1}`);
      const logged = lines.length;
      try {
        for (let i = 0; i < 3; i++) await passes(one);
      } finally {
        other.run(`PRAGMA user_version = ${format}`);
        other.close();
      }
      // Said once, and nothing was claimed; it has ended: it does not begin again by itself.
      expect(lines.slice(logged).filter(line => line.includes("no trigger is fired")).length).toBe(1);
      expect(lines.slice(logged).length).toBe(1);
      await passes(one);
      expect([noted(to), await record(one, id), lines.slice(logged).length]).toEqual([[], null, 1]);
    } finally {
      await one.atom.stop();
      rmSync(store, { recursive: true, force: true });
    }
  });

  test("TR13 a failure of the store in reading the triggers is said once for as long as it lasts, whatever looks hold meanwhile, and again when it comes back", async () => {
    const one = await served();
    try {
      const to = notes();
      await made(one, "tr13-reads", to);
      const names = one.kernel.namesOfChildren.bind(one.kernel);
      const failingRead = () => {
        one.kernel.namesOfChildren = async (parent, limit, after) => {
          if (parent === one.firings) throw new AtomError("store.failed", "the store could not be read");
          return names(parent, limit, after);
        };
      };
      const said = (from: number) => lines.slice(from).filter(line => line.includes("firing a trigger failed")).length;
      const logged = lines.length;
      failingRead();
      // Six reads fail the same way, with a look that holds between each two.
      for (let i = 0; i < 6; i++) {
        await one.atom.fires.read();
        await passes(one);
      }
      expect([said(logged), noted(to).length]).toEqual([1, 6]);
      // It clears; when it comes back, it is said again.
      one.kernel.namesOfChildren = names;
      await one.atom.fires.read();
      failingRead();
      await one.atom.fires.read();
      await one.atom.fires.read();
      expect(said(logged)).toBe(2);
      one.kernel.namesOfChildren = names;
    } finally {
      await one.atom.stop();
    }
  });

  test("TR9 a record whose trigger is gone is removed by whichever Atom next reads the triggers: once, and nothing is said", async () => {
    const store = mkdtempSync(join(tmpdir(), "atom-triggers-tidy-"));
    const first = await served({}, store);
    const second = await served({}, store, undefined, false);
    try {
      const to = notes();
      const gone = await made(first, "tr9-gone", to);
      const stays = await made(first, "tr9-stays", to);
      await passes(first);
      expect([(await record(first, gone)) !== null, (await record(first, stays)) !== null]).toEqual([true, true]);
      expect((await ask(first, "DELETE", `${A}/${gone}`, { as: first.root })).status).toBe(200);
      const logged = lines.length;
      // Both read: the record of the trigger that is gone goes, the other's stays.
      await second.atom.fires.read();
      await first.atom.fires.read();
      await second.atom.fires.read();
      expect([await record(first, gone), (await record(second, stays)) !== null, lines.slice(logged)]).toEqual([null, true, []]);
    } finally {
      await first.atom.stop();
      await second.atom.stop();
      rmSync(store, { recursive: true, force: true });
    }
  });

  test("TR14 W14 W17 the seed's atoms; firings is Atom's own: no request about atoms reads or changes what is in it, and none gives it a grant list", async () => {
    const { kernel } = main;
    expect(await kernel.byUrn("type/triggers")).not.toBeNull();
    expect((await kernel.byUrn("type/trigger"))!.config).toMatchObject({ validations: [{ type: "type", parents: [{ name: "triggers" }] }, { type: "count", count: 1000, scope: "global" }] });
    // The root's grant list gives the administrators `role/owner` and nobody else anything.
    const list = (await kernel.byUrn("rbac/triggers"))!;
    const grants = (await kernel.children(list.id, { limit: 10 })).atoms;
    expect(await Promise.all(grants.map(async grant => [(await kernel.get(grant.name))!.urn, (await kernel.get(String(grant.doc.role_id)))!.urn]))).toEqual([["group/administrators", "role/owner"]]);
    const firings = (await kernel.get(main.firings))!;
    expect([firings.urn, firings.type]).toEqual(["firings", "atom.folder"]);
    const id = await made(main, "tr14", notes());
    await passes(main);
    const kept = (await record(main, id))!;
    // Not reached by a read, of an administrator either; not changed, removed, or added to.
    for (const path of [`${A}/${kept.id}`, `${A}/${main.firings}/child/${id}`, `${A}/${main.firings}/children`]) expect([path, (await ask(main, "GET", path, { as: main.root })).status]).toEqual([path, 404]);
    expect((await ask(main, "PATCH", `${A}/${kept.id}`, { as: main.root, body: { doc: { ...kept.doc, came: "returned", due: "2999-01-01T00:00:00.000Z" } } })).status).toBe(404);
    expect((await ask(main, "DELETE", `${A}/${kept.id}`, { as: main.root })).status).toBe(404);
    expect((await ask(main, "POST", A, { as: main.root, body: { parent_id: main.firings, doc: { name: "forged", type: "trigger.firing", due: "2999-01-01T00:00:00.000Z" } } })).status).toBe(404);
    // The folder itself is out of reach as what is in it: not removed, renamed or moved.
    for (const [method, path, body] of [["GET", "", undefined], ["DELETE", "", undefined], ["PATCH", "", { doc: { ...firings.doc, name: "renamed" } }], ["POST", "/move", { parent_id: null }]] as const) expect([method, (await ask(main, method, `${A}/${main.firings}${path}`, { as: main.root, body })).status]).toEqual([method, 404]);
    expect(await kernel.get(main.firings)).toEqual(firings);
    const lists = (await kernel.byUrn("rbac"))!.id;
    expect((await ask(main, "POST", A, { as: main.root, body: { parent_id: lists, doc: { name: main.firings, type: "atom.rbac" } } })).status).toBeGreaterThanOrEqual(400);
    expect(await kernel.child(lists, main.firings)).toBeNull();
    expect(await record(main, id)).toEqual(kept);
  });

  test("TR14 A52 a store that a server started before the seed had these has no root: writing a trigger is type.unknown, the request is 404, and nothing fires", async () => {
    const one = await served();
    try {
      const to = notes();
      const id = await made(one, "tr14-before", to);
      const logged = lines.length;
      // As such a store is: without the root, the folder and the types.
      for (const urn of ["triggers", "firings", "type/trigger", "type/triggers", "type/trigger.firing"]) await one.kernel.remove((await one.kernel.byUrn(urn))!.id);
      await passes(one);
      expect(noted(to)).toEqual([]);
      expect((await firing(one, id)).status).toBe(404);
      const refused = await ask(one, "POST", A, { as: one.root, body: { parent_id: (await one.kernel.byUrn("gateway"))!.id, doc: doc("anywhere", to) } });
      expect([refused.status, refused.body.error]).toEqual([400, "type.unknown"]);
      // Nothing is said of it.
      expect(lines.slice(logged)).toEqual([]);
    } finally {
      await one.atom.stop();
    }
  });
});
