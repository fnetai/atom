// TR15 to TR24 (the-triggers-by-a-change.md): a trigger that says a place in the place of a
// time. What it says and who writes it; what matches; that it begins when it is written;
// that a firing takes the earliest changes, a hundred at most, one firing at a time; that
// each change is taken once, whichever Atom takes it; `missed`; what the run is given; what
// is kept and asked; and what bounds it.

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Atom, Change, Id } from "../../contract/model";
import type { Kernel, ReadTx } from "../kernel/kernel";
import type { Asker, Scope } from "./asker";
import { BY_CHANGE_AT_ONCE } from "./flows/pool";
import { since } from "./record/testing";
import { archive } from "./registry/files/testing";
import type { Log } from "./serve";
import { standingAskers } from "./testing/askers";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { APART_MS, TAKEN_AT_MOST } from "./triggers/follow";
import { KINDS, matches, readSaid, TYPES_AT_MOST, type On } from "./triggers/said";

const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };
const A = "/api/v1/atoms";
const R = "/api/v1/registry";
const SHOP = "@acme/shop";
const FILE = "package/dist/host/esm/index.js";

/** The time as Atom is held to it: the clock's, and what a test adds. */
let ahead = 0;
const now = () => Date.now() + ahead;

type Answer = { status: number; headers: Headers; body: any };

const tested = (of: () => Id) => (req: Request): Asker => {
  const as = req.headers.get("x-test-as");
  if (as === null) return { user: of(), how: "guest" };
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
    const note = params => appendFileSync(params.to, JSON.stringify({ params, keys: Object.keys(context).sort(), trigger: context.trigger, signal: context.signal instanceof AbortSignal }) + "\\n");
    const flows = {
      note: async params => { note(params); return { thrown: "away" }; },
      fail: async params => { note(params); throw new Error("secret text"); },
      refuse: async params => { note(params); throw Object.assign(new Error("secret text"), { status: 409, name: "order.taken" }); },
      wait: async params => { note(params); await sleep(params.ms); return "waited"; },
    };
    if (!Object.hasOwn(flows, name)) throw new Error("No flow named " + name);
    return { run: flows[name] };
  }
}
`;
const FLOWS = ["note", "fail", "refuse", "wait"];

interface Server {
  atom: Started;
  kernel: Kernel;
  root: Id;
  triggers: Id;
  firings: Id;
  /** A folder that triggers watch, and one beside it that none does. */
  orders: Id;
  elsewhere: Id;
}

async function ask(on: Server, method: string, path: string, more: { as?: Id; body?: unknown; token?: Partial<Scope> } = {}): Promise<Answer> {
  const headers: Record<string, string> = { host: `localhost:${on.atom.port}` };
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

/** A server whose record of changes is followed by hand, with a version published and let run, and two folders. */
async function served(files: string | null = null, publishes = true, more: { changesKept?: number; settings?: Record<string, string> } = {}): Promise<Server> {
  let guest!: Id;
  const where = files === null ? {} : { AVIOOS_STORE: join(files, "atom.db"), AVIOOS_KEY_FILE: join(files, "atom.key"), AVIOOS_FILES: join(files, "files") };
  const atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_FLOW_SECONDS: "5", ...where, ...more.settings }), log, {
    askedBy: standingAskers(() => atom.kernel, tested(() => guest)),
    askedOnHost: tested(() => guest),
    flows: { now, readyMs: 1500 },
    fires: { readMs: 3_600_000, lookMs: 3_600_000 },
    changesKept: more.changesKept,
  });
  const kernel = atom.kernel;
  guest = (await kernel.byUrn("user/guest"))!.id;
  const root = (await kernel.byUrn("user/root"))!.id;
  const on: Server = { atom, kernel, root, triggers: (await kernel.byUrn("triggers"))!.id, firings: (await kernel.byUrn("firings"))!.id, orders: "", elsewhere: "" };
  // In the directory of the user who writes the triggers: a place that user may get, by the grant list of its directory (A48).
  const directory = (await kernel.child((await kernel.byUrn("userdirs"))!.id, root))!.id;
  const folder = async (name: string): Promise<Id> => {
    const there = await kernel.child(directory, name);
    if (there !== null) return there.id;
    const made = await ask(on, "POST", A, { as: root, body: { parent_id: directory, doc: { name, type: "atom.folder" } } });
    expect([name, made.status, made.body.error]).toEqual([name, 201, undefined]);
    return made.body.id;
  };
  on.orders = await folder("orders");
  on.elsewhere = await folder("elsewhere");
  if (publishes) {
    const sent = archive([{ path: FILE, content: ENGINE }]);
    expect((await ask(on, "PUT", `${R}/${SHOP}/files/${sent.digest}`, { as: root, body: sent.bytes })).status).toBeLessThan(202);
    expect((await ask(on, "PUT", `${R}/${SHOP}/1.0.0`, { as: root, body: { kind: "fnet.flow", files: { build: sent.digest } } })).status).toBe(201);
    expect((await ask(on, "PUT", `${R}/${SHOP}/1.0.0/runs`, { as: root, body: { runs: true, file: FILE, flows: FLOWS } })).status).toBe(200);
  }
  return on;
}

/** Where the flows of a test write down what they were run with. */
const folder = mkdtempSync(join(tmpdir(), "atom-by-change-test-"));
let files = 0;
const notes = (): string => join(folder, `notes-${++files}.jsonl`);
const noted = (file: string): any[] => {
  try {
    return readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  } catch {
    return [];
  }
};

/** What a trigger by a change says: the flow `note` of the shop, on what changes under `orders`, unless a test says more. */
const doc = (on: Server, name: string, to: string, place: Record<string, unknown> = {}, more: Record<string, unknown> = {}, runs: Record<string, unknown> = {}) => ({
  name,
  type: "trigger",
  runs: { of: SHOP, flow: "note", params: { to }, ...runs },
  on: { under: on.orders, ...place },
  ...more,
});
const written = (on: Server, body: Record<string, unknown>, by: { as?: Id; token?: Partial<Scope> } = { as: on.root }) => ask(on, "POST", A, { ...by, body: { parent_id: on.triggers, doc: body } });
async function made(on: Server, name: string, to: string, place: Record<string, unknown> = {}, more: Record<string, unknown> = {}, runs: Record<string, unknown> = {}): Promise<Id> {
  const answer = await written(on, doc(on, name, to, place, more, runs));
  expect([name, answer.status, answer.body.error, answer.body.field]).toEqual([name, 201, undefined, undefined]);
  return answer.body.id;
}
const firing = (on: Server, id: Id, by: { as?: Id; token?: Partial<Scope> } = { as: on.root }) => ask(on, "GET", `/api/v1/triggers/${id}/firing`, by);
const record = (on: Server, id: Id): Promise<Atom | null> => on.kernel.child(on.firings, id);
/** An order made under a parent: a change that a trigger on `orders` matches. */
let orders = 0;
const order = (on: Server, parent: Id = on.orders, type = "order"): Promise<Atom> => on.kernel.create({ parent_id: parent, doc: { name: `order-${++orders}`, type } }, on.root);
/** A look, after as long as a firing has to lie apart from the one before it (TR19). */
async function looks(on: Server, after = APART_MS): Promise<void> {
  ahead += after;
  await on.atom.follows.look();
}
/** The changes a run was given, by their numbers. */
const numbers = (run: { trigger: { changes: Change[] } }): number[] => run.trigger.changes.map(change => change.number);
const newest = async (on: Server): Promise<number> => (await on.kernel.changes(Number.MAX_SAFE_INTEGER)).last;

let main: Server;

beforeAll(async () => {
  main = await served();
});

afterAll(async () => {
  await main.atom.stop();
  rmSync(folder, { recursive: true, force: true });
});

beforeEach(async () => {
  // Each test begins with no trigger on the server they share, and with what was written before followed.
  for (const atom of (await main.kernel.children(main.triggers, { limit: 1000 })).atoms) await main.kernel.remove(atom.id);
  await main.atom.follows.look();
});

describe("triggers by a change: what one says, and who writes it (TR15, TR16)", () => {
  test("TR15 a trigger says a time or a place: `on` is { under, kinds?, types? }, asked in its order", async () => {
    const to = notes();
    const good = doc(main, "x", to);
    expect(readSaid(good)).toMatchObject({ scope: "@acme", name: "shop", flow: "note", off: false, on: { under: main.orders, kinds: KINDS, types: null } });
    expect(readSaid(good)).not.toHaveProperty("every");
    expect(readSaid(doc(main, "x", to, { kinds: ["removed", "created"], types: ["order", "order.line"] }))).toMatchObject({ on: { kinds: ["removed", "created"], types: ["order", "order.line"] } });
    const long = "t".repeat(256);
    const wrong: [Record<string, unknown>, string][] = [
      // a time and a place both; neither; `at` beside a place
      [{ ...good, every: 60 }, "on"],
      [{ ...good, every: "soon" }, "on"],
      [{ name: "x", type: "trigger", runs: good.runs }, "every"],
      [{ name: "x", type: "trigger", runs: good.runs, at: 5 }, "every"],
      [{ ...good, at: 0 }, "at"],
      [{ ...good, at: 0, on: 5 }, "at"],
      // what runs is asked first, as of any trigger
      [{ ...good, runs: "main" }, "runs"],
      // `on` and nothing else in it
      [{ ...good, on: 5 }, "on"],
      [{ ...good, on: null }, "on"],
      [{ ...good, on: [main.orders] }, "on"],
      [doc(main, "x", to, { more: 1 }), "on"],
      [{ ...good, on: {} }, "on.under"],
      [doc(main, "x", to, { under: 5 }), "on.under"],
      [doc(main, "x", to, { under: "" }), "on.under"],
      [doc(main, "x", to, { under: long }), "on.under"],
      [doc(main, "x", to, { under: "\ud800" }), "on.under"],
      [doc(main, "x", to, { kinds: [] }), "on.kinds"],
      [doc(main, "x", to, { kinds: "created" }), "on.kinds"],
      [doc(main, "x", to, { kinds: ["created", "created"] }), "on.kinds"],
      [doc(main, "x", to, { kinds: ["created", "changed"] }), "on.kinds"],
      [doc(main, "x", to, { kinds: [...KINDS, "created"] }), "on.kinds"],
      [doc(main, "x", to, { types: [] }), "on.types"],
      [doc(main, "x", to, { types: "order" }), "on.types"],
      [doc(main, "x", to, { types: ["order", "order"] }), "on.types"],
      [doc(main, "x", to, { types: ["order", 5] }), "on.types"],
      [doc(main, "x", to, { types: [""] }), "on.types"],
      [doc(main, "x", to, { types: [long] }), "on.types"],
      [doc(main, "x", to, { types: Array.from({ length: TYPES_AT_MOST + 1 }, (_, n) => `t-${n}`) }), "on.types"],
      // the kinds before the types, the place before both
      [doc(main, "x", to, { under: 5, kinds: [], types: [] }), "on.under"],
      [doc(main, "x", to, { kinds: [], types: [] }), "on.kinds"],
      [doc(main, "x", to, {}, { off: "yes" }), "off"],
    ];
    for (const [body, field] of wrong) {
      expect([JSON.stringify(body).slice(0, 120), readSaid(body as never)]).toEqual([JSON.stringify(body).slice(0, 120), { wrong: field }]);
      expect([field, await written(main, body).then(a => [a.status, a.body])]).toEqual([field, [400, { error: "trigger.refused", field }]]);
    }
    // as many types as sixteen, each of 255 bytes at most
    expect(readSaid(doc(main, "x", to, { types: Array.from({ length: TYPES_AT_MOST }, (_, n) => `t-${n}`) }))).toHaveProperty("on");
    expect(readSaid(doc(main, "x", to, { types: ["t".repeat(255)] }))).toHaveProperty("on");
    // TR1: it lies under `triggers` as any trigger, and a trigger by a time is as it was
    const id = await made(main, "tr15", to);
    expect((await main.kernel.get(id))!.parent_id).toBe(main.triggers);
    expect((await written(main, { name: "tr15-by-time", type: "trigger", every: 60, runs: good.runs })).status).toBe(201);
  });

  test("TR16 TR4 an administrator writes it, and its place is an atom the writer may get: asked after the entry, a token's atoms counting", async () => {
    const to = notes();
    const sessions = (await main.kernel.byUrn("sessions"))!.id;
    const refused = { status: 400, body: { error: "trigger.refused", field: "on.under" } };
    // not there, and out of reach of the requests about atoms (W14): alike
    expect(await written(main, doc(main, "tr16", to, { under: "no-such-atom" }))).toMatchObject(refused);
    expect(await written(main, doc(main, "tr16", to, { under: sessions }))).toMatchObject(refused);
    expect(await written(main, doc(main, "tr16", to, { under: main.firings }))).toMatchObject(refused);
    // the entry is asked before the place
    expect(await written(main, doc(main, "tr16", to, { under: "no-such-atom" }, {}, { of: "@acme/nothing" }))).toMatchObject({ status: 400, body: { field: "runs.of" } });
    // an administrator and nobody else, asked before the place: one who is none learns nothing of it
    const someone = (await main.kernel.create({ parent_id: (await main.kernel.byUrn("users"))!.id, doc: { name: "someone@atom.test", type: "atom.user" } })).id;
    const list = (await main.kernel.child((await main.kernel.byUrn("rbac"))!.id, main.triggers))!;
    await main.kernel.create({ parent_id: list.id, doc: { name: someone, type: "atom.rbac.user", role_id: (await main.kernel.byUrn("role/owner"))!.id } });
    for (const under of [main.orders, "no-such-atom"]) {
      expect(await written(main, doc(main, "tr16", to, { under }), { as: someone })).toMatchObject({ status: 403, body: { error: "permission.denied", permission: "flow.run" } });
    }
    // a token is its user with less (A33): it has to reach the place
    const all = ["flow.run", "atom.get", "atom.create", "system.get", "system.create"];
    const registry = (await main.kernel.byUrn("registry"))!.id;
    expect(await written(main, doc(main, "tr16", to), { as: main.root, token: { permissions: all, atoms: [main.triggers, registry] } })).toMatchObject(refused);
    const byToken = await written(main, doc(main, "tr16-token", to), { as: main.root, token: { permissions: all, atoms: [main.triggers, registry, main.orders] } });
    expect([byToken.status, byToken.body.error]).toEqual([201, undefined]);
    // a place that is another trigger, or the root of the triggers, is a place as any
    expect((await written(main, doc(main, "tr16-triggers", to, { under: main.triggers }))).status).toBe(201);
    // changing it is asked the same
    const id = await made(main, "tr16-changed", to);
    expect(await ask(main, "PATCH", `${A}/${id}`, { as: main.root, body: { doc: doc(main, "tr16-changed", to, { under: sessions }) } })).toMatchObject(refused);
    await main.kernel.remove(someone);
  });
});

describe("triggers by a change: what matches, and when one begins (TR17, TR18)", () => {
  const change = (more: Partial<Change>): Change => ({ number: 1, kind: "created", id: "a", parent_id: "place", path: ["root", "place", "a"], name: "a", type: "order", revision: 1, at: "2026-12-13T00:00:00.000Z", by: null, ...more });
  const on = (more: Partial<On> = {}): On => ({ under: "place", kinds: KINDS, types: null, ...more });

  test("TR17 a change matches by where its atom lies or lay, what happened to it, and its type", () => {
    // at or below the place, the place itself among them
    expect(matches(on(), change({}), [])).toBe(true);
    expect(matches(on(), change({ id: "place", path: ["root", "place"], parent_id: "root" }), [])).toBe(true);
    expect(matches(on(), change({ path: ["root", "place", "deep", "deeper", "a"] }), [])).toBe(true);
    expect(matches(on(), change({ path: ["root", "beside", "a"] }), [])).toBe(false);
    // an atom the place lies in is not at or below it
    expect(matches(on(), change({ id: "root", path: ["root"], parent_id: null, kind: "removed", atoms: 9 }), [])).toBe(false);
    // moved out of the place, into it, and within it: by the path, or by where it lay
    expect(matches(on(), change({ kind: "moved", path: ["root", "beside", "a"], from: { parent_id: "place", path: ["root", "place", "a"] } }), [])).toBe(true);
    expect(matches(on(), change({ kind: "moved", from: { parent_id: "beside", path: ["root", "beside", "a"] } }), [])).toBe(true);
    expect(matches(on(), change({ kind: "moved", path: ["root", "beside", "a"], from: { parent_id: "other", path: ["root", "other", "a"] } }), [])).toBe(false);
    // what happened
    expect(matches(on({ kinds: ["removed", "moved"] }), change({}), [])).toBe(false);
    expect(matches(on({ kinds: ["removed", "moved"] }), change({ kind: "removed", atoms: 1 }), [])).toBe(true);
    // its type, or the type it was
    expect(matches(on({ types: ["invoice"] }), change({}), [])).toBe(false);
    expect(matches(on({ types: ["invoice", "order"] }), change({}), [])).toBe(true);
    expect(matches(on({ types: ["order"] }), change({ kind: "updated", type: "invoice", was: { name: "a", type: "order" } }), [])).toBe(true);
    expect(matches(on({ types: ["order"] }), change({ kind: "updated", type: "invoice", was: { name: "a", type: "draft" } }), [])).toBe(false);
    // one operation is one change, of the atom it was asked of: a folder that held orders is a folder
    expect(matches(on({ types: ["order"] }), change({ kind: "removed", type: "atom.folder", atoms: 318 }), [])).toBe(false);
    expect(matches(on({ types: ["order", "atom.folder"] }), change({ kind: "removed", type: "atom.folder", atoms: 318 }), [])).toBe(true);
    // what lies, or lay, in a secret folder matches nothing, whatever the place
    expect(matches(on({ under: "root" }), change({ path: ["root", "sessions", "a"] }), ["sessions"])).toBe(false);
    expect(matches(on({ under: "root" }), change({ kind: "moved", from: { parent_id: "sessions", path: ["root", "sessions", "a"] } }), ["sessions"])).toBe(false);
    expect(matches(on({ under: "root" }), change({}), ["sessions"])).toBe(true);
  });

  test("TR17 TR22 a trigger is fired by what is made, changed, moved and removed at or below its place, and by nothing else", async () => {
    const to = notes();
    const id = await made(main, "tr17", to);
    await looks(main);
    expect(noted(to)).toEqual([]);

    const from = await newest(main);
    const one = await order(main);
    const inner = await main.kernel.create({ parent_id: main.orders, doc: { name: "2026", type: "atom.folder" } }, main.root);
    await main.kernel.update(one.id, { doc: { name: "the first order", type: "order" } }, main.root);
    await main.kernel.move(one.id, inner.id, main.root);
    await main.kernel.move(one.id, main.elsewhere, main.root);
    // elsewhere it is no more the trigger's; nor is what was never there
    await main.kernel.update(one.id, { doc: { name: "elsewhere now", type: "order" } }, main.root);
    await order(main, main.elsewhere);
    await main.kernel.remove(inner.id, main.root);
    await looks(main);

    const [run, ...more] = noted(to);
    expect(more).toEqual([]);
    expect(run.trigger.changes.map((change: Change) => [change.kind, change.name])).toEqual([
      ["created", one.name],
      ["created", "2026"],
      ["updated", "the first order"],
      ["moved", "the first order"],
      ["moved", "the first order"],
      ["removed", "2026"],
    ]);
    // TR22: each as the record of changes says it, and nothing beside them
    const said = (await since(main.kernel, from)).filter(change => numbers(run).includes(change.number));
    expect(run.trigger.changes).toEqual(JSON.parse(JSON.stringify(said)));
    expect(run).toMatchObject({ keys: ["run", "secret", "signal", "trigger", "wait"], signal: true, params: { to }, trigger: { id, name: "tr17", missed: false } });
    expect(Object.keys(run.trigger).sort()).toEqual(["changes", "id", "missed", "name"]);
    // what Atom keeps of the firing lies in `firings`, and fires nothing: another look runs nothing
    await looks(main);
    await looks(main);
    expect(noted(to)).toHaveLength(1);
  });

  test("TR17 kinds and types narrow it; a change of a secret folder matches nothing, whatever the place", async () => {
    const [created, invoices, system] = [notes(), notes(), notes()];
    await made(main, "tr17-created", created, { kinds: ["created"] });
    await made(main, "tr17-invoices", invoices, { types: ["invoice"] });
    // a place that holds the secret folders
    await made(main, "tr17-system", system, { under: (await main.kernel.byUrn("system"))!.id });
    await looks(main);

    const one = await order(main);
    await main.kernel.update(one.id, { doc: { name: one.name, type: "invoice" } }, main.root);
    await main.kernel.update(one.id, { doc: { name: one.name, type: "order" } }, main.root);
    await main.kernel.remove(one.id, main.root);
    // a write in a secret folder, as signing in makes one
    const sessions = (await main.kernel.byUrn("sessions"))!.id;
    const hidden = await main.kernel.create({ parent_id: sessions, doc: { name: "a-session", type: "atom" } });
    await main.kernel.remove(hidden.id);
    // and one beside it under `system`, which is told
    const shown = await main.kernel.create({ parent_id: (await main.kernel.byUrn("settings"))!.id, doc: { name: "a-setting", type: "atom" } }, main.root);
    await looks(main);

    expect(noted(created).map(run => run.trigger.changes.map((change: Change) => change.kind))).toEqual([["created"]]);
    // the type it has, or the type it was: it became one, and stopped being one
    expect(noted(invoices).map(run => run.trigger.changes.map((change: Change) => [change.kind, change.type, change.was?.type]))).toEqual([[["updated", "invoice", "order"], ["updated", "order", "invoice"]]]);
    expect(noted(system).flatMap(run => run.trigger.changes.map((change: Change) => change.id))).toEqual([shown.id]);
    await main.kernel.remove(shown.id);
  });

  test("TR18 a trigger by a change begins when it is written: what changed before, and while it was off, is not taken later", async () => {
    const to = notes();
    const before = await order(main);
    const id = await made(main, "tr18", to);
    const first = await order(main);
    await looks(main);
    // made after it, and not what was made before
    expect(noted(to).map(run => run.trigger.changes.map((change: Change) => change.id))).toEqual([[first.id]]);
    expect(noted(to)[0].trigger.missed).toBe(false);

    // changed in any part, it begins anew: what changed before the change is not taken, though no look saw it
    const unseen = await order(main);
    expect((await ask(main, "PATCH", `${A}/${id}`, { as: main.root, body: { doc: doc(main, "tr18", to, { kinds: ["created", "removed"] }) } })).status).toBe(200);
    const second = await order(main);
    await looks(main);
    expect(noted(to).slice(1).map(run => run.trigger.changes.map((change: Change) => change.id))).toEqual([[second.id]]);

    // off, it fires nothing; on again, it begins there
    expect((await ask(main, "PATCH", `${A}/${id}`, { as: main.root, body: { doc: doc(main, "tr18", to, {}, { off: true }) } })).status).toBe(200);
    const whileOff = await order(main);
    await looks(main);
    expect(noted(to)).toHaveLength(2);
    expect((await ask(main, "PATCH", `${A}/${id}`, { as: main.root, body: { doc: doc(main, "tr18", to) } })).status).toBe(200);
    const third = await order(main);
    await looks(main);
    expect(noted(to).slice(2).map(run => run.trigger.changes.map((change: Change) => change.id))).toEqual([[third.id]]);
    // written twice before a look saw it: it begins at the last of them
    expect((await ask(main, "PATCH", `${A}/${id}`, { as: main.root, body: { doc: doc(main, "tr18", to, { kinds: ["created"] }) } })).status).toBe(200);
    const between = await order(main);
    expect((await ask(main, "PATCH", `${A}/${id}`, { as: main.root, body: { doc: doc(main, "tr18", to) } })).status).toBe(200);
    const fourth = await order(main);
    await looks(main);
    expect(noted(to).slice(3).map(run => run.trigger.changes.map((change: Change) => change.id))).toEqual([[fourth.id]]);
    expect(noted(to).every(run => run.trigger.missed === false)).toBe(true);
    for (const atom of [before, unseen, whileOff, between]) expect(JSON.stringify(noted(to))).not.toContain(atom.id);
  });
});

describe("triggers by a change: a firing (TR19 to TR22)", () => {
  test("TR19 a firing takes the earliest changes that match and were not taken, a hundred at most, in their order", async () => {
    const to = notes();
    await made(main, "tr19", to);
    await looks(main);
    const from = await newest(main);
    for (let n = 0; n < 2 * TAKEN_AT_MOST + 30; n++) await order(main);
    // what does not match lies between them, and is passed over
    await order(main, main.elsewhere);
    const all = (await since(main.kernel, from)).filter(change => change.parent_id === main.orders).map(change => change.number);
    expect(all).toHaveLength(230);

    await looks(main);
    expect(noted(to).map(numbers)).toEqual([all.slice(0, 100)]);
    await looks(main);
    await looks(main);
    // the last firing took what was left, and a look after it takes nothing
    await looks(main);
    expect(noted(to).map(numbers)).toEqual([all.slice(0, 100), all.slice(100, 200), all.slice(200)]);
  });

  test("TR19 a trigger by a change has one firing on its way, and the next no sooner than a second after that one began", async () => {
    const to = notes();
    const id = await made(main, "tr19-apart", to, {}, {}, { flow: "wait", params: { to, ms: 500 } });
    await looks(main);
    await order(main);
    // a firing on its way: what matches meanwhile waits for it, at a look a second later too
    const first = main.atom.follows.look();
    await Bun.sleep(150);
    expect((await record(main, id))!.doc.came).toBe("running");
    await order(main);
    await looks(main, 2 * APART_MS);
    expect(noted(to)).toHaveLength(1);
    await first;
    expect((await record(main, id))!.doc.came).toBe("returned");
    // it ended, and it began longer than a second ago by the clock Atom is held to: the next takes what waited
    await looks(main, 0);
    expect(noted(to).map(run => run.trigger.changes.length)).toEqual([1, 1]);

    // a firing that returned at once: what matches within the second after it began waits for that second to pass
    await main.kernel.remove(id);
    const quick = notes();
    await made(main, "tr19-quick", quick);
    await looks(main);
    await order(main);
    await looks(main);
    await order(main);
    await looks(main, APART_MS - 400);
    expect(noted(quick)).toHaveLength(1);
    await looks(main, 400);
    expect(noted(quick).map(run => run.trigger.changes.length)).toEqual([1, 1]);
  });

  test("TR19 a trigger that is written again while its firing is on its way has still one firing on its way, and a second between two", async () => {
    const to = notes();
    const waits = { flow: "wait", params: { to, ms: 600 } };
    const id = await made(main, "tr19-rewritten", to, {}, {}, waits);
    await looks(main);
    await order(main);
    const first = main.atom.follows.look();
    await Bun.sleep(150);
    expect((await record(main, id))!.doc.came).toBe("running");
    // written again: it begins anew, and the firing of the writing before is on its way still
    expect((await ask(main, "PATCH", `${A}/${id}`, { as: main.root, body: { doc: doc(main, "tr19-rewritten", to, { kinds: ["created"] }, {}, waits) } })).status).toBe(200);
    await order(main);
    await looks(main, 0);
    await looks(main, 2 * APART_MS);
    expect(noted(to)).toHaveLength(1);
    await first;
    // that run ended, and wrote what it came to: its record was still as its claim left it
    expect((await record(main, id))!.doc.came).toBe("returned");
    // and the writing after it takes what matched since it was written, a second or more after the firing before began
    await looks(main, 0);
    expect(noted(to).map(run => run.trigger.changes.length)).toEqual([1, 1]);
    expect(noted(to)[1].trigger.missed).toBe(false);
  });

  test("TR20 each change is taken once, whichever Atom takes it, and a trigger's changes come to its flow in their order", async () => {
    const store = mkdtempSync(join(tmpdir(), "atom-by-change-store-"));
    const first = await served(store);
    const second = await served(store, false);
    try {
      const to = notes();
      const id = await made(first, "tr20", to);
      await Promise.all([first.atom.follows.look(), second.atom.follows.look()]);
      const from = await newest(first);
      const given: number[] = [];
      for (let round = 0; round < 4; round++) {
        // written by either, more than a firing takes
        for (let n = 0; n < 105; n++) await order(round % 2 === 0 ? first : second);
        ahead += APART_MS;
        // both look in the same moment
        await Promise.all([first.atom.follows.look(), second.atom.follows.look()]);
        given.splice(0, given.length, ...noted(to).flatMap(numbers));
      }
      for (let round = 0; round < 6; round++) {
        ahead += APART_MS;
        await Promise.all([second.atom.follows.look(), first.atom.follows.look()]);
      }
      const runs = noted(to);
      const all = (await since(first.kernel, from)).filter(change => change.parent_id === first.orders).map(change => change.number);
      expect(all).toHaveLength(420);
      // every change once, in the order of the numbers, a hundred at most at a time; none was missed
      expect(runs.flatMap(numbers)).toEqual(all);
      expect(Math.max(...runs.map(run => run.trigger.changes.length))).toBe(TAKEN_AT_MOST);
      expect(runs.every(run => run.trigger.missed === false)).toBe(true);
      // what the one that lost a claim found is no failure: nothing was logged
      expect(lines.filter(line => line.includes("following the record of changes failed"))).toEqual([]);
      expect((await firing(second, id)).body.last).toMatchObject({ came: "returned", missed: false });
    } finally {
      await first.atom.stop();
      await second.atom.stop();
      rmSync(store, { recursive: true, force: true });
    }
  }, 30_000);

  test("TR20 a look whose claims are undone took nothing: what it had claimed is claimed again, and nothing was missed", async () => {
    const tos = [notes(), notes(), notes()];
    const ids: Id[] = [];
    for (const [n, to] of tos.entries()) ids.push(await made(main, `tr20-undone-${n}`, to));
    await looks(main);
    const one = await order(main);
    // The store fails as the third claim of the look asks its place: the two before it had held, and all three are undone.
    const origTx = main.kernel.transaction.bind(main.kernel);
    let asked = 0;
    const failing = spyOn(main.kernel, "transaction").mockImplementation(((work: (tx: any) => any, by?: Id) =>
      origTx(tx => {
        const can = tx.can.bind(tx);
        return work({
          ...tx,
          can: (user: Id, permission: string, atom: Id) => {
            if (atom === main.orders && ++asked === 3) throw new Error("the store failed");
            return can(user, permission, atom);
          },
        });
      }, by)) as never);
    const said = lines.length;
    await looks(main);
    failing.mockRestore();
    expect(asked).toBe(3);
    expect(tos.map(to => noted(to).length)).toEqual([0, 0, 0]);
    expect(await Promise.all(ids.map(id => record(main, id)))).toEqual([null, null, null]);
    expect(lines.slice(said).filter(line => line.includes("following the record of changes failed"))).toHaveLength(1);
    // the next look claims it for each of them: what a look that was undone had claimed was not taken
    await looks(main);
    expect(tos.map(to => noted(to).map(run => [run.trigger.missed, run.trigger.changes.map((change: Change) => change.id)]))).toEqual([[[false, [one.id]]], [[false, [one.id]]], [[false, [one.id]]]]);
  });

  test("TR20 TR18 a trigger that is written between the reading of the changes and the claim: nothing is taken at that look, and it begins anew", async () => {
    const to = notes();
    const id = await made(main, "tr20-between", to);
    await looks(main);
    const before = await order(main);
    // The trigger is written by another just after this Atom read the changes and the triggers, and before it claims.
    const reading = main.kernel.reading.bind(main.kernel);
    const between = spyOn(main.kernel, "reading").mockImplementationOnce((async (work: (tx: ReadTx) => unknown) => {
      const read = await reading(work);
      await main.kernel.update(id, { doc: { ...doc(main, "tr20-between", to), note: "written meanwhile" } }, main.root);
      return read;
    }) as never);
    await looks(main);
    between.mockRestore();
    // the claim found another writing of the trigger than the changes were matched with: nothing taken, nothing run
    expect(noted(to)).toEqual([]);
    expect(await record(main, id)).toBeNull();
    const after = await order(main);
    await looks(main);
    expect(noted(to).map(run => [run.trigger.missed, run.trigger.changes.map((change: Change) => change.id)])).toEqual([[false, [after.id]]]);
    expect(JSON.stringify(noted(to))).not.toContain(before.id);
  });

  test("TR18 an Atom claims nothing for a trigger before it knows the trigger's own last change: not having read to it is not its being forgotten", async () => {
    // An Atom that has not followed yet, and more to follow than one look reads: the trigger's own last change lies past the first look.
    const one = await served();
    try {
      const early = await order(one);
      await one.kernel.transaction(async tx => {
        for (let n = 0; n < 10_050; n++) await tx.create({ parent_id: one.elsewhere, doc: { name: `filler-${n}`, type: "atom" } });
      });
      const to = notes();
      const id = await made(one, "tr18-far", to);
      const after = await order(one);
      await looks(one);
      // read as far as a look reads, and not to the newest: nothing is known of where the trigger begins, and nothing claimed
      expect(noted(to)).toEqual([]);
      expect(await record(one, id)).toBeNull();
      await looks(one);
      await looks(one);
      expect(noted(to).map(run => [run.trigger.missed, run.trigger.changes.map((change: Change) => change.id)])).toEqual([[false, [after.id]]]);
      expect(JSON.stringify(noted(to))).not.toContain(early.id);
    } finally {
      await one.atom.stop();
    }
  }, 20_000);

  test("TR9 TR20 a run that outlived another Atom's claim writes nothing: the trigger's record is that claim's", async () => {
    const to = notes();
    const id = await made(main, "tr9-outlived", to, {}, {}, { flow: "wait", params: { to, ms: 500 } });
    await looks(main);
    await order(main);
    ahead += APART_MS;
    const running = main.atom.follows.look();
    await Bun.sleep(150);
    const mine = (await record(main, id))!;
    expect(mine.doc.came).toBe("running");
    // Another Atom took the firing for lost and claimed after it: the record says what that claim took.
    await main.kernel.update(mine.id, { doc: { ...mine.doc, after: (mine.doc.after as number) + 5, came: "returned", took: 1 } });
    const theirs = (await record(main, id))!;
    await running;
    expect(await record(main, id)).toEqual(theirs);
  });

  test("TR20 where nothing matched, nothing is claimed or written; where nothing may run, the changes are taken all the same", async () => {
    const to = notes();
    const id = await made(main, "tr20-nothing", to, { types: ["invoice"] });
    await looks(main);
    await order(main);
    await order(main, main.elsewhere);
    const before = await newest(main);
    await looks(main);
    // read, and none matched: no record, and nothing written into the store at all
    expect(await record(main, id)).toBeNull();
    expect(await newest(main)).toBe(before);

    // the place is gone: a firing that runs nothing, with why; its changes are taken, and not given again
    const place = await main.kernel.create({ parent_id: main.orders, doc: { name: "a-place", type: "atom.folder" } }, main.root);
    const gone = notes();
    const watching = await made(main, "tr20-place", gone, { under: place.id });
    await looks(main);
    await order(main, place.id);
    await main.kernel.remove(place.id, main.root);
    await looks(main);
    expect(noted(gone)).toEqual([]);
    expect((await record(main, watching))!.doc).toMatchObject({ came: "nothing", why: "place", took: 0, taken: { count: 2 } });
    await looks(main);
    await looks(main);
    expect(noted(gone)).toEqual([]);
    // TR23: how many it was given is said to who may get the place, and here there is none to get
    const asked = (await firing(main, watching)).body.last;
    expect([asked.came, asked.why, asked.missed, "count" in asked]).toEqual(["nothing", "place", false, false]);
  });

  test("TR21 either a run returned for a change, or a later run is told missed: until one returned", async () => {
    const to = notes();
    const id = await made(main, "tr21", to, {}, {}, { flow: "fail" });
    await looks(main);
    await order(main);
    await looks(main);
    // the first run is told nothing was missed; it fails
    expect(noted(to).map(run => run.trigger.missed)).toEqual([false]);
    expect((await record(main, id))!.doc).toMatchObject({ came: "failed", missed: false });
    // its changes are not given again; the next run is told, and fails too; and the one after
    const second = await order(main);
    await looks(main);
    await order(main);
    await looks(main);
    expect(noted(to).map(run => [run.trigger.missed, run.trigger.changes.length])).toEqual([[false, 1], [true, 1], [true, 1]]);
    expect(noted(to)[1].trigger.changes[0].id).toBe(second.id);

    // refused, and nothing may run: owed alike
    for (const [name, runs, came] of [["refused", { flow: "refuse" }, "refused"], ["nothing", { flow: "missing" }, "nothing"]] as const) {
      const notesOf = notes();
      const other = await made(main, `tr21-${name}`, notesOf, {}, {}, runs);
      await looks(main);
      await order(main);
      await looks(main);
      expect((await record(main, other))!.doc).toMatchObject({ came, missed: false });
      // the run after it is told
      await order(main);
      await looks(main);
      expect((await record(main, other))!.doc).toMatchObject({ came, missed: true });
    }

    // a run that returns is told once more, and the one after it no more
    const healed = notes();
    const heals = await made(main, "tr21-heals", healed, {}, {}, { flow: "refuse" });
    await looks(main);
    await order(main);
    await looks(main);
    // the same writing of the trigger, with a flow that returns: its record is changed in the store as a firing would have left it
    const record_ = (await record(main, heals))!;
    await main.kernel.update(record_.id, { doc: { ...record_.doc, came: "failed" } });
    expect((await ask(main, "PATCH", `${A}/${heals}`, { as: main.root, body: { doc: doc(main, "tr21-heals", healed) } })).status).toBe(200);
    await order(main);
    await looks(main);
    // TR18: written anew, it is owed nothing
    expect(noted(healed).at(-1).trigger.missed).toBe(false);
  });

  test("TR21 a trigger that returned is told missed no more: told once after a failure, then not", async () => {
    const to = notes();
    // One file whose flow fails for the first order it is given and returns for the others: by what the trigger hands it.
    const id = await made(main, "tr21-once", to, {}, {}, { flow: "note" });
    await looks(main);
    await order(main);
    await looks(main);
    // its record is changed in the store as a firing that failed would have left it
    const record_ = (await record(main, id))!;
    await main.kernel.update(record_.id, { doc: { ...record_.doc, came: "failed" } });
    // another Atom wrote the record, for all this one knows: its next claim finds that, and goes on from what it says
    await order(main);
    await looks(main);
    await order(main);
    await looks(main);
    await looks(main);
    await order(main);
    await looks(main);
    const told = noted(to).map(run => run.trigger.missed);
    // nothing missed at first; then told, as the firing before it had failed; and after that run returned, no more
    expect(told[0]).toBe(false);
    expect(told.slice(1)).toContain(true);
    expect(told.at(-1)).toBe(false);
    expect(noted(to).flatMap(numbers)).toEqual([...new Set(noted(to).flatMap(numbers))]);
  });

  test("TR21 TR18 what the record of changes forgot before it was read for a trigger is told as missed, and the Atom goes on with what is kept", async () => {
    const one = await served(null, true, { changesKept: 60 });
    try {
      const to = notes();
      const id = await made(one, "tr21-forgot", to);
      await looks(one);
      await order(one);
      await looks(one);
      expect(noted(to).map(run => run.trigger.missed)).toEqual([false]);
      // No look for a while: more is written than the record keeps, an order early in it and one late.
      const early = await order(one);
      for (let n = 0; n < 100; n++) await order(one, one.elsewhere);
      const late = await order(one);
      await looks(one);
      const run = noted(to).at(-1);
      expect(run.trigger.missed).toBe(true);
      expect(run.trigger.changes.map((change: Change) => change.id)).toEqual([late.id]);
      expect(JSON.stringify(noted(to))).not.toContain(early.id);
      // that run returned: the next is told nothing was missed
      await order(one);
      await looks(one);
      expect(noted(to).at(-1).trigger.missed).toBe(false);

      // TR18: a trigger whose own last change the record forgot, and for which nothing was taken as it is written: it begins with the oldest kept, told missed
      const quiet = notes();
      const other = await made(one, "tr21-own-forgotten", quiet, { types: ["invoice"] });
      for (let n = 0; n < 100; n++) await order(one, one.elsewhere);
      const invoice = await order(one, one.orders, "invoice");
      await looks(one);
      expect(noted(quiet).map(run_ => [run_.trigger.missed, run_.trigger.changes.map((change: Change) => change.id)])).toEqual([[true, [invoice.id]]]);
      expect((await record(one, other))!.doc).toMatchObject({ came: "returned", missed: true });
      expect(await record(one, id)).not.toBeNull();
    } finally {
      await one.atom.stop();
    }
  });

  test("TR21 what was forgotten is told though another Atom wrote the trigger's record in between: by what the record says was read", async () => {
    const one = await served(null, true, { changesKept: 60 });
    try {
      const to = notes();
      const id = await made(one, "tr21-forgot-still", to);
      await looks(one);
      await order(one);
      await looks(one);
      // No look for a while: more than the record keeps, an order early in it that is forgotten and one late that is kept.
      const early = await order(one);
      for (let n = 0; n < 100; n++) await order(one, one.elsewhere);
      const late = await order(one);
      // Another Atom writes the trigger's record just after this one read the changes, as the end of a run of its own would: the same `after`.
      const reading = one.kernel.reading.bind(one.kernel);
      const between = spyOn(one.kernel, "reading").mockImplementationOnce((async (work: (tx: ReadTx) => unknown) => {
        const read = await reading(work);
        const kept = (await record(one, id))!;
        await one.kernel.update(kept.id, { doc: { ...kept.doc, took: 7 } });
        return read;
      }) as never);
      const runs = noted(to).length;
      await looks(one);
      between.mockRestore();
      // its claim found the record another than it had read: nothing taken at that look
      expect(noted(to)).toHaveLength(runs);
      await looks(one);
      // and at the next it is still told: what the record says was read lies before what the record of changes keeps
      const run = noted(to).at(-1);
      expect([run.trigger.missed, run.trigger.changes.map((change: Change) => change.id)]).toEqual([true, [late.id]]);
      expect(JSON.stringify(noted(to))).not.toContain(early.id);
    } finally {
      await one.atom.stop();
    }
  });

  test("TR21 TR20 a trigger that is owed missed for what was forgotten keeps the record it has: what is read for it without a match is not written", async () => {
    // An Atom that has not followed yet: more is written than the record keeps before its first look, so the trigger's own last change is forgotten.
    const one = await served(null, true, { changesKept: 60 });
    try {
      const to = notes();
      const id = await made(one, "tr21-owed", to, { types: ["invoice"] });
      for (let n = 0; n < 100; n++) await order(one, one.elsewhere);
      await looks(one);
      // more than half of what the record keeps is read for it, and none matches: nothing is written, as its record is what says what was read
      for (let round = 0; round < 3; round++) {
        for (let n = 0; n < 20; n++) await order(one, one.elsewhere);
        await looks(one);
      }
      expect(await record(one, id)).toBeNull();
      const invoice = await order(one, one.orders, "invoice");
      await looks(one);
      expect(noted(to).map(run => [run.trigger.missed, run.trigger.changes.map((change: Change) => change.id)])).toEqual([[true, [invoice.id]]]);
      // told, and that run returned: now what is read without a match is written on as for any
      for (let round = 0; round < 4; round++) {
        for (let n = 0; n < 20; n++) await order(one, one.elsewhere);
        await looks(one);
      }
      expect((await record(one, id))!.doc.after as number).toBeGreaterThan((await newest(one)) - 60);
    } finally {
      await one.atom.stop();
    }
  });

  test("TR19 TR20 the record of a trigger whose firing is on its way is not written on for what was read without a match, of whichever writing the firing is", async () => {
    const one = await served(null, true, { changesKept: 60, settings: { AVIOOS_FLOW_SECONDS: "10" } });
    try {
      const to = notes();
      const waits = { flow: "wait", params: { to, ms: 900 } };
      const id = await made(one, "tr19-quiet", to, {}, {}, waits);
      await looks(one);
      await order(one);
      ahead += APART_MS;
      const first = one.atom.follows.look();
      await Bun.sleep(150);
      expect((await record(one, id))!.doc.came).toBe("running");
      // written again while it runs; then more than half of what the record keeps is read for the new writing, and none matches
      expect((await ask(one, "PATCH", `${A}/${id}`, { as: one.root, body: { doc: doc(one, "tr19-quiet", to, { kinds: ["created"] }, {}, waits) } })).status).toBe(200);
      for (let n = 0; n < 40; n++) await order(one, one.elsewhere);
      await looks(one, 2 * APART_MS);
      // the firing is the record's to say still
      expect((await record(one, id))!.doc).toMatchObject({ came: "running", of: 1 });
      await order(one);
      await looks(one, 2 * APART_MS);
      // one firing on its way: the new writing's waits for it
      expect(noted(to)).toHaveLength(1);
      await first;
      expect((await record(one, id))!.doc.came).toBe("returned");
      await looks(one, 0);
      expect(noted(to).map(run => run.trigger.changes.length)).toEqual([1, 1]);
    } finally {
      await one.atom.stop();
    }
  }, 20_000);

  test("TR20 TR23 what was read for a quiet trigger without a match is written to its record before it is forgotten: it is not told missed for it", async () => {
    const one = await served(null, true, { changesKept: 60 });
    try {
      const to = notes();
      const id = await made(one, "tr20-quiet", to, { types: ["invoice"] });
      await looks(one);
      // More than half of what the record keeps is read for it, look by look, and none matches.
      for (let round = 0; round < 8; round++) {
        for (let n = 0; n < 20; n++) await order(one, one.elsewhere);
        await looks(one);
      }
      // its record says how far was read, and no firing: what is asked of it answers no last
      const kept = (await record(one, id))!;
      expect(Object.keys(kept.doc).sort()).toEqual(["after", "name", "of", "type"]);
      expect(kept.doc.of).toBe((await one.kernel.get(id))!.revision);
      expect(kept.doc.after as number).toBeGreaterThan((await newest(one)) - 60);
      expect((await firing(one, id)).body).toMatchObject({ next: null, last: null });
      // its own last change is long forgotten; a change that matches now is given, and nothing was missed
      const invoice = await order(one, one.orders, "invoice");
      await looks(one);
      expect(noted(to).map(run => [run.trigger.missed, run.trigger.changes.map((change: Change) => change.id)])).toEqual([[false, [invoice.id]]]);
      // and of a record that says a firing, the firing stays as it was where the `after` is written on
      const after = (await record(one, id))!.doc;
      for (let round = 0; round < 4; round++) {
        for (let n = 0; n < 20; n++) await order(one, one.elsewhere);
        await looks(one);
      }
      const later = (await record(one, id))!.doc;
      expect(later.after as number).toBeGreaterThan(after.after as number);
      expect({ ...later, after: 0 }).toEqual({ ...after, after: 0 });
      // written again, it is another writing: where its record is written on then, it takes the trigger's revision and says no firing (TR18: a new writing is owed nothing)
      expect((await ask(one, "PATCH", `${A}/${id}`, { as: one.root, body: { doc: doc(one, "tr20-quiet", to, { types: ["invoice", "receipt"] }) } })).status).toBe(200);
      for (let round = 0; round < 4; round++) {
        for (let n = 0; n < 20; n++) await order(one, one.elsewhere);
        await looks(one);
      }
      const anew = (await record(one, id))!.doc;
      expect(Object.keys(anew).sort()).toEqual(["after", "name", "of", "type"]);
      expect(anew.of).toBe((await one.kernel.get(id))!.revision);
      expect((await firing(one, id)).body.last).toBeNull();
    } finally {
      await one.atom.stop();
    }
  });
});

describe("triggers by a change: what is kept, asked, and what bounds it (TR23, TR24, TR11, TR13)", () => {
  test("TR23 the trigger's record says what was taken; the request says how many, and no number of the record of changes", async () => {
    const to = notes();
    const id = await made(main, "tr23", to);
    await looks(main);
    // before it ever fired
    expect((await firing(main, id)).body).toEqual({ trigger: { id }, off: false, next: null, last: null });
    const from = await newest(main);
    await order(main);
    await order(main);
    const began = now() + APART_MS;
    await looks(main);
    const kept = (await record(main, id))!;
    expect([kept.type, kept.parent_id, kept.name]).toEqual(["trigger.firing", main.firings, id]);
    // TR24: written twice for a firing: when the changes were claimed, and when the run ended
    expect(kept.revision).toBe(2);
    expect(Object.keys(kept.doc).sort()).toEqual(["after", "began", "came", "missed", "name", "of", "taken", "took", "type"]);
    expect(kept.doc).toMatchObject({ of: (await main.kernel.get(id))!.revision, after: from + 2, taken: { from: from + 1, to: from + 2, count: 2 }, missed: false, came: "returned" });
    expect(Date.parse(kept.doc.began as string)).toBeGreaterThanOrEqual(began);

    const asked = (await firing(main, id)).body;
    expect(Object.keys(asked.last).sort()).toEqual(["began", "came", "count", "missed", "took"]);
    expect(asked).toMatchObject({ trigger: { id }, off: false, next: null, last: { count: 2, missed: false, came: "returned", began: kept.doc.began } });
    expect(typeof asked.last.took).toBe("number");
    // to who may get the trigger and not the place: how many is not said
    const narrow = (await firing(main, id, { as: main.root, token: { permissions: ["atom.get", "system.get"], atoms: [main.triggers] } })).body;
    expect(Object.keys(narrow.last).sort()).toEqual(["began", "came", "missed", "took"]);
    // W14: the record itself is out of reach of the requests about atoms
    expect((await ask(main, "GET", `${A}/${kept.id}`, { as: main.root })).status).toBe(404);
    // off, it says so, and still what its last firing came to
    expect((await ask(main, "PATCH", `${A}/${id}`, { as: main.root, body: { doc: doc(main, "tr23", to, {}, { off: true }) } })).status).toBe(200);
    // written anew, it has fired nothing as it is written now
    expect((await firing(main, id)).body).toEqual({ trigger: { id }, off: true, next: null, last: null });
  });

  test("TR23 TR10 TR19 a firing that began longer ago than one may take is lost: answered so, and the next begins, told missed", async () => {
    const to = notes();
    const id = await made(main, "tr23-lost", to);
    await looks(main);
    await order(main);
    await looks(main);
    // as the Atom that began a firing left it, when it stopped before the run ended
    const kept = (await record(main, id))!;
    await main.kernel.update(kept.id, { doc: { ...kept.doc, came: "running", took: null } });
    await order(main);
    await looks(main);
    // on its way, for all another Atom knows: nothing is claimed
    expect(noted(to)).toHaveLength(1);
    expect((await firing(main, id)).body.last.came).toBe("running");
    // four minutes, ten seconds and fifteen later it can be on its way no more
    ahead += 266_000;
    expect((await firing(main, id)).body.last.came).toBe("lost");
    await looks(main);
    expect(noted(to).map(run => run.trigger.missed)).toEqual([false, true]);
  });

  test("TR24 F11 firings by a change take eight of the sixteen places of a process at most: at a look the ninth trigger of a file waits, and a ninth firing is busy", async () => {
    const one = await served(null, true, { settings: { AVIOOS_FLOW_SECONDS: "10" } });
    try {
      // eight, by its number: half of the sixteen places a process has (F11)
      expect(BY_CHANGE_AT_ONCE).toBe(8);
      const quick = notes();
      const ids: Id[] = [];
      for (let n = 0; n < 9; n++) ids.push(await made(one, `tr24-${n}`, quick));
      await looks(one);
      const first = await order(one);
      // nine triggers match one change: eight are claimed at this look, and the ninth waits for the next, losing nothing
      await looks(one);
      expect((await Promise.all(ids.map(async id => (await record(one, id))?.doc.came ?? "waits"))).sort()).toEqual([...Array(8).fill("returned"), "waits"]);
      let waited!: Id;
      for (const id of ids) if ((await record(one, id)) === null) { waited = id; break; }
      const second = await order(one);
      await looks(one);
      // the one that waited is first at the next look, and is given both; the others the second
      const given = noted(quick).map(run => [run.trigger.name, run.trigger.missed, run.trigger.changes.map((change: Change) => change.id)]);
      const waitedName = (await one.kernel.get(waited))!.name;
      expect(given.filter(([name]) => name === waitedName)).toEqual([[waitedName, false, [first.id, second.id]]]);
      await looks(one);
      // every trigger was given both changes, each once, and none was told it missed
      for (const id of ids) {
        const name = (await one.kernel.get(id))!.name;
        expect([name, given.length > 0, noted(quick).filter(run => run.trigger.name === name).flatMap(run => run.trigger.changes.map((change: Change) => change.id))]).toEqual([name, true, [first.id, second.id]]);
      }
      expect(noted(quick).every(run => run.trigger.missed === false)).toBe(true);

      // Eight firings by a change on their way in the process, from a look that has not ended: a ninth, of another look, finds no place.
      for (const id of ids) await one.kernel.remove(id);
      const slow = notes();
      const waits = { flow: "wait", params: { to: slow, ms: 800 } };
      const eight: Id[] = [];
      for (let n = 0; n < 8; n++) eight.push(await made(one, `tr24-slow-${n}`, slow, {}, {}, waits));
      await looks(one);
      await order(one);
      ahead += APART_MS;
      const running = one.atom.follows.look();
      await Bun.sleep(200);
      expect(await Promise.all(eight.map(async id => (await record(one, id))!.doc.came))).toEqual(Array(8).fill("running"));
      const ninth = await made(one, "tr24-ninth", slow, {}, {}, waits);
      await one.atom.follows.look();
      await order(one);
      await looks(one, 0);
      expect((await record(one, ninth))!.doc).toMatchObject({ came: "busy", taken: { count: 1 } });
      await running;
      expect(await Promise.all(eight.map(async id => (await record(one, id))!.doc.came))).toEqual(Array(8).fill("returned"));
      expect(noted(slow)).toHaveLength(8);
    } finally {
      await one.atom.stop();
    }
  }, 20_000);

  test("TR11 a trigger Atom cannot read fires nothing, by a time or by a change, and Atom says so once", async () => {
    const to = notes();
    // Past the requests about atoms: a time and a place both, as one written before triggers by a change were built may say.
    const both = await main.kernel.create({ parent_id: main.triggers, doc: { name: "tr11-both", type: "trigger", every: 60, runs: { of: SHOP, flow: "note", params: { to } }, on: { under: main.orders } } }, main.root);
    const bad = await main.kernel.create({ parent_id: main.triggers, doc: { name: "tr11-bad", type: "trigger", runs: { of: SHOP, flow: "note", params: { to } }, on: { under: main.orders, kinds: ["changed"] } } }, main.root);
    const said = () => lines.filter(line => line.includes("says on, and what it says cannot be read"));
    const before = said().length;
    await order(main);
    await looks(main);
    // by a time neither: its next time comes and goes
    ahead += 120_000;
    await main.atom.fires.read();
    await main.atom.fires.look();
    await order(main);
    await looks(main);
    expect(noted(to)).toEqual([]);
    expect(await record(main, both.id)).toBeNull();
    expect((await firing(main, both.id)).body).toMatchObject({ next: null, last: null });
    // said once for each, however many looks
    await main.kernel.update(bad.id, { doc: { ...bad.doc, note: "written again, and still not read" } }, main.root);
    await looks(main);
    expect(said().slice(before).sort()).toEqual([both.id, bad.id].map(id => `the trigger ${id} says on, and what it says cannot be read (a time and a place both, or a place that is none): it fires nothing until it is written again`).sort());
  });

  test("TR11 TR18 a trigger that comes to be among the first 1,000 takes what the record of changes keeps since its own last change, and nothing from before it", async () => {
    const one = await served();
    try {
      const to = notes();
      // A thousand triggers before it by the bytes of their names, each off: written past the requests, which let no more than a thousand be.
      for (let n = 0; n < 1000; n++) await one.kernel.create({ parent_id: one.triggers, doc: { ...doc(one, `a-${String(n).padStart(4, "0")}`, to), off: true } }, one.root);
      const before = await order(one);
      const late = await one.kernel.create({ parent_id: one.triggers, doc: doc(one, "zzz-the-last", to) }, one.root);
      const since = await order(one);
      await looks(one);
      // past the first 1,000 it fires nothing
      expect(noted(to)).toEqual([]);
      expect((await firing(one, late.id)).body).toMatchObject({ next: null, last: null });
      // one of those before it goes: it is among them now, with no change of its own
      await one.kernel.remove((await one.kernel.child(one.triggers, "a-0000"))!.id, one.root);
      const after = await order(one);
      await looks(one);
      await looks(one);
      // what changed since it was written, and not what changed before; nothing was missed
      expect(noted(to).map(run => [run.trigger.missed, run.trigger.changes.map((change: Change) => change.id)])).toEqual([[false, [since.id, after.id]]]);
      expect(JSON.stringify(noted(to))).not.toContain(before.id);
    } finally {
      await one.atom.stop();
    }
  }, 30_000);

  test("TR16 TR7 at each firing the place is asked again of the user who wrote the trigger: one it may not get runs nothing; moved, it is the place still", async () => {
    const to = notes();
    const place = await main.kernel.create({ parent_id: main.orders, doc: { name: "a-place-of-its-own", type: "atom.folder" } }, main.root);
    const id = await made(main, "tr16-firing", to, { under: place.id });
    await looks(main);
    // moved, it is the place still: what is made in it where it lies now matches
    await main.kernel.move(place.id, main.elsewhere, main.root);
    await looks(main);
    const moved = await order(main, place.id);
    await looks(main);
    expect(noted(to).at(-1).trigger.changes.map((change: Change) => change.id)).toEqual([moved.id]);
    // A grant list of its own that grants the writer nothing, made past the requests (they keep the administrators in every list): the nearest list decides (P4).
    const someone = await main.kernel.create({ parent_id: (await main.kernel.byUrn("users"))!.id, doc: { name: "another@atom.test", type: "atom.user" } });
    const list = await main.kernel.create({ parent_id: (await main.kernel.byUrn("rbac"))!.id, doc: { name: place.id, type: "atom.rbac" } });
    await main.kernel.create({ parent_id: list.id, doc: { name: someone.id, type: "atom.rbac.user", role_id: (await main.kernel.byUrn("role/owner"))!.id } });
    await looks(main);
    const runs = noted(to).length;
    await order(main, place.id);
    await looks(main);
    expect(noted(to)).toHaveLength(runs);
    expect((await record(main, id))!.doc).toMatchObject({ came: "nothing", why: "place", taken: { count: 1 } });
    // TR23: why nothing ran for want of the place is said to whoever may get the trigger, who may get the entry or not
    const narrow = (await firing(main, id, { as: main.root, token: { permissions: ["atom.get", "system.get"], atoms: [main.triggers] } })).body.last;
    expect([narrow.came, narrow.why, "count" in narrow]).toEqual(["nothing", "place", false]);
    await main.kernel.remove(list.id);
    await main.kernel.remove(someone.id);
  });

  test("TR16 TR7 the place is asked again before the run is started and once the file loaded: lost in between, nothing is run", async () => {
    // A server of its own: the process of the file is not started yet, so that its loading takes a moment.
    const one = await served();
    try {
      const to = notes();
      const place = await one.kernel.create({ parent_id: one.orders, doc: { name: "a-place-to-lose", type: "atom.folder" } }, one.root);
      const id = await made(one, "tr16-still", to, { under: place.id });
      await looks(one);
      await order(one, place.id);
      // The look claims the change and asks for the run; while the file loads, the place gets a grant list that grants the writer nothing.
      const of = one.atom.unpacked.of;
      one.atom.unpacked.of = async (digest, owner) => {
        expect((await record(one, id))!.doc.came).toBe("running");
        const someone = await one.kernel.create({ parent_id: (await one.kernel.byUrn("users"))!.id, doc: { name: "another@atom.test", type: "atom.user" } });
        const list = await one.kernel.create({ parent_id: (await one.kernel.byUrn("rbac"))!.id, doc: { name: place.id, type: "atom.rbac" } });
        await one.kernel.create({ parent_id: list.id, doc: { name: someone.id, type: "atom.rbac.user", role_id: (await one.kernel.byUrn("role/owner"))!.id } });
        return of(digest, owner);
      };
      ahead += APART_MS;
      try {
        await one.atom.follows.look();
      } finally {
        one.atom.unpacked.of = of;
      }
      expect(noted(to)).toEqual([]);
      expect((await record(one, id))!.doc).toMatchObject({ came: "nothing", why: "place" });
    } finally {
      await one.atom.stop();
    }
  });

  test("TR23 TR10 what a flow's failure said is told to who may get the entry, of a firing by a change as of one by a time", async () => {
    const to = notes();
    const id = await made(main, "tr23-refused", to, {}, {}, { flow: "refuse" });
    await looks(main);
    await order(main);
    await looks(main);
    expect((await firing(main, id)).body.last).toMatchObject({ came: "refused", status: 409, name: "order.taken", count: 1 });
    // who may get the trigger and the place, and not the entry
    const narrow = (await firing(main, id, { as: main.root, token: { permissions: ["atom.get", "system.get"], atoms: [main.triggers, main.orders] } })).body.last;
    expect(Object.keys(narrow).sort()).toEqual(["began", "came", "count", "missed", "took"]);
    expect(narrow).toMatchObject({ came: "refused", count: 1 });
  });

  test("TR13 following stops as Atom does: no claim is begun after it was told to stop", async () => {
    const one = await served();
    const to = notes();
    const id = await made(one, "tr13", to);
    await looks(one);
    await order(one);
    one.atom.follows.stop();
    await looks(one);
    expect(noted(to)).toEqual([]);
    expect(await record(one, id)).toBeNull();
    await one.atom.stop();
  });
});
