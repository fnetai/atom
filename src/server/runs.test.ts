// RN1 to RN19 (the-runs-that-wait.md): a run of a flow that waits. What a leg is given and how
// it waits; the run that is kept, and what the request or the firing is answered; a message
// and a time; the next leg, begun once whichever Atom begins it, of the version the run
// began with, begun again where it was lost; what a leg came to; what bounds the runs; what
// is asked of a run; and how an Atom looks after them.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Atom, Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import type { Asker, Scope } from "./asker";
import { answerOf, KEEP_BYTES, RUNS_AT_ONCE, TELL_BYTES, type Call, type Flows, type Outcome } from "./flows/pool";
import { since, newest } from "./record/testing";
import { archive } from "./registry/files/testing";
import { AT_A_LOOK, openRuns } from "./runs/open";
import { digestOf, ID, runOf } from "./runs/places";
import { AGAIN_AT_MOST, docOf, KEPT_AT_LEAST_MS, KEPT_OVER_MS, LEGS_AT_MOST, runIn, VALUE_BYTES, type Run } from "./runs/said";
import type { Log } from "./serve";
import { standingAskers } from "./testing/askers";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { KINDS, matches } from "./triggers/said";

const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };
const A = "/api/v1/atoms";
const R = "/api/v1/registry";
const RUNS = "/api/v1/runs";
const SHOP = "@acme/shop";
const FILE = "package/dist/host/esm/index.js";
const DAY = 24 * 60 * 60_000;
/** RN11: how long a leg may be on its way with these settings: ten seconds to load, four minutes, and fifteen seconds. */
const LONGEST = 10_000 + 240_000 + 15_000;

/** The time as Atom is held to it: the clock's, and what a test adds. */
let ahead = 0;
const now = () => Date.now() + ahead;

type Answer = { status: number; headers: Headers; text: string; body: any };

const tested = (of: () => Id) => (req: Request): Asker => {
  const as = req.headers.get("x-test-as");
  if (as === null) return { user: of(), how: "guest" };
  if (req.headers.get("x-test-how") === "session") return { user: as, how: "session", session: "no-such-session" };
  const token = req.headers.get("x-test-token");
  if (token === null) return { user: as, how: "token" };
  const said = JSON.parse(token) as Partial<Scope>;
  // AG5: with `x-test-agent`, asked as that agent of the user.
  const agent = req.headers.get("x-test-agent");
  return { user: as, how: "token", scope: { token: "a-token", permissions: said.permissions ?? [], atoms: said.atoms ?? null }, ...(agent === null ? {} : { agent: { id: agent, owner: as } }) };
};

/**
 * The file Atom runs. `steps` does at each leg what `params.legs` says for it, and writes
 * down what the leg was given where `params.to` says; the others ask `wait` what it cannot do.
 */
const ENGINE = `
import { appendFileSync } from "node:fs";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let stale;
export default class Engine {
  constructor(context) { this.context = context; }
  flow(name) {
    const context = this.context;
    const { run, wait } = context;
    const flows = {
      steps: async params => {
        if (params.to) appendFileSync(params.to, JSON.stringify({ run, keys: Object.keys(context).sort(), wait: typeof wait, request: context.request, trigger: context.trigger, params }) + "\\n");
        const step = (params.legs ?? [])[run.leg - 1] ?? params.after ?? {};
        if (step.ms) await sleep(step.ms);
        if (step.refuse) throw Object.assign(new Error("secret text"), { status: 409, name: "order.taken" });
        if (step.fail) throw new Error("secret text");
        if (step.long) return "x".repeat(step.long);
        if (step.nest) return Array.from({ length: step.nest }).reduce(inner => ({ in: inner }), 1);
        if (step.wait) {
          const { in: within, key, ...said } = step.wait;
          return wait({ ...said, ...(within === undefined ? {} : { until: new Date(Date.now() + (params.ahead ?? 0) + within).toISOString() }), ...(key ? { tell: { key: run.key } } : {}) });
        }
        return step.returns;
      },
      bad: async params => {
        const said = { ...params.wait };
        if (params.keep) said.keep = "k".repeat(params.keep);
        if (params.tell) said.tell = "t".repeat(params.tell);
        if (params.cycle) { said.keep = {}; said.keep.self = said.keep; }
        if (params.fn) said.keep = () => 1;
        try { wait(params.none ? params.none[0] : said); } catch (error) { return { failed: error.constructor.name, message: error.message }; }
        return "taken";
      },
      twice: async () => { const a = wait({ for: "a", keep: 1 }); wait({ for: "b", keep: 2 }); return a; },
      stale: async () => { if (stale === undefined) { stale = wait({ for: "x" }); return "kept one"; } return stale; },
      fake: async () => ({ kind: "wait", for: ["a"] }),
    };
    if (!Object.hasOwn(flows, name)) throw new Error("No flow named " + name);
    return { run: flows[name] };
  }
}
`;
const FLOWS = ["steps", "bad", "twice", "stale", "fake"];

interface Server {
  atom: Started;
  kernel: Kernel;
  root: Id;
  guest: Id;
  host: Id;
  /** The folder of the runs. */
  runs: Id;
}

async function ask(on: Server, method: string, path: string, more: { name?: string; as?: Id; how?: "session"; token?: Partial<Scope>; agent?: Id; body?: unknown } = {}): Promise<Answer> {
  const headers: Record<string, string> = { host: more.name === undefined ? `localhost:${on.atom.port}` : `${more.name}:${on.atom.port}` };
  if (more.agent !== undefined) headers["x-test-agent"] = more.agent;
  if (more.as !== undefined) headers["x-test-as"] = more.as;
  if (more.how !== undefined) headers["x-test-how"] = more.how;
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
  return { status: answer.status, headers: answer.headers, text, body };
}

const stores: string[] = [];
const servers: Server[] = [];

/** A server whose runs, triggers and changes are looked at by hand, with a version published and let run, and a host. */
async function served(settings: Record<string, string> = {}, files: string | null = null, publishes = true): Promise<Server> {
  let guest!: Id;
  const where = files === null ? {} : { AVIOOS_STORE: join(files, "atom.db"), AVIOOS_KEY_FILE: join(files, "atom.key"), AVIOOS_FILES: join(files, "files") };
  const atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_FLOW_SECONDS: "5", AVIOOS_GATEWAY_HOSTS: "api.localhost", ...where, ...settings }), log, {
    askedBy: standingAskers(() => atom.kernel, tested(() => guest)),
    askedOnHost: tested(() => guest),
    flows: { now, readyMs: 1500 },
    fires: { readMs: 3_600_000, lookMs: 3_600_000 },
  });
  const kernel = atom.kernel;
  guest = (await kernel.byUrn("user/guest"))!.id;
  const root = (await kernel.byUrn("user/root"))!.id;
  const on: Server = { atom, kernel, root, guest, host: "", runs: (await kernel.byUrn("runs"))!.id };
  servers.push(on);
  const gateway = (await kernel.byUrn("gateway"))!.id;
  if (!publishes) {
    on.host = (await kernel.child(gateway, "api.localhost"))!.id;
    return on;
  }
  await publish(on, "1.0.0");
  on.host = (await ask(on, "POST", A, { as: root, body: { parent_id: gateway, doc: { name: "api.localhost", type: "gateway.host" } } })).body.id;
  return on;
}

async function publish(on: Server, version: string): Promise<void> {
  const sent = archive([
    { path: FILE, content: ENGINE },
    { path: "package/VERSION", content: version },
  ]);
  expect((await ask(on, "PUT", `${R}/${SHOP}/files/${sent.digest}`, { as: on.root, body: sent.bytes })).status).toBeLessThan(202);
  expect((await ask(on, "PUT", `${R}/${SHOP}/${version}`, { as: on.root, body: { kind: "fnet.flow", files: { build: sent.digest } } })).status).toBe(201);
  expect((await ask(on, "PUT", `${R}/${SHOP}/${version}/runs`, { as: on.root, body: { runs: true, file: FILE, flows: FLOWS } })).status).toBe(200);
}

/** A store in a folder of its own, for several Atoms. */
function store(): string {
  const folder = mkdtempSync(join(tmpdir(), "atom-runs-store-"));
  stores.push(folder);
  return folder;
}

let names = 0;
/** An address of the host that runs a flow: open to all, as the seed leaves the gateway. */
async function address(on: Server, flow = "steps", more: Record<string, unknown> = {}): Promise<{ id: Id; path: string }> {
  const name = `a${++names}`;
  const made = await ask(on, "POST", A, { as: on.root, body: { parent_id: on.host, doc: { name, type: "gateway.address", serves: { flow: { of: SHOP, version: "1.0.0", flow, methods: ["POST"], ...more } } } } });
  expect([name, made.status, made.body.error]).toEqual([name, 201, undefined]);
  return { id: made.body.id, path: `/${name}` };
}

/** A request to an address of the host, as a visitor makes it. */
const run = (on: Server, path: string, body: unknown = {}): Promise<Answer> => ask(on, "POST", path, { name: "api.localhost", body });
/** A message to a run, as the guest sends it unless another is said. */
const tell = (on: Server, id: string, body: unknown, by: { as?: Id; how?: "session"; token?: Partial<Scope>; agent?: Id } = {}): Promise<Answer> => ask(on, "POST", `${RUNS}/${id}/message`, { ...by, body });
const state = (on: Server, id: string, by: { as?: Id; how?: "session"; token?: Partial<Scope>; agent?: Id } = {}): Promise<Answer> => ask(on, "GET", `${RUNS}/${id}`, by);
/** The run as the store has it. */
const kept = async (on: Server, id: string): Promise<{ atom: Atom; run: Run }> => {
  const found = (await runOf(on.kernel, id))!;
  return { atom: found.run, run: runIn(found.run) };
};

/** Where the flows of a test write down what they were run with. */
const folder = mkdtempSync(join(tmpdir(), "atom-runs-test-"));
let files = 0;
const notes = (): string => join(folder, `notes-${++files}.jsonl`);
const noted = (file: string): any[] => {
  try {
    return readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map(line => JSON.parse(line));
  } catch {
    return [];
  }
};

/** A run that waits for `paid`, begun at an address of its own: its id, the key of its wait, and the address. */
async function waiting(on: Server, legs: unknown[] = [{ wait: { for: "paid", key: true } }], more: Record<string, unknown> = {}): Promise<{ id: string; key: string; at: { id: Id; path: string }; answer: Answer }> {
  const at = await address(on);
  const answer = await run(on, at.path, { legs, ahead, ...more });
  expect([answer.status, answer.body.error]).toEqual([202, undefined]);
  return { id: answer.body.run.id, key: answer.body.tell?.key, at, answer };
}

/** Waits until something holds, for at most so long: a test goes on when a leg has begun, not after a time it hopes was enough. */
async function until(holds: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!holds() && Date.now() < end) await Bun.sleep(10);
  expect(holds()).toBe(true);
}

let main: Server;
const mainOf = async (): Promise<Server> => (main ??= await served());

afterAll(async () => {
  for (const on of servers) await on.atom.stop().catch(() => {});
  for (const one of [folder, ...stores]) rmSync(one, { recursive: true, force: true });
  ahead = 0;
});

describe("runs: a leg that waits (RN1, RN2)", () => {
  test("RN1 every leg is given run and wait: the first an id, a key, leg 1, again 0, and nothing kept or sent", async () => {
    const on = await mainOf();
    const at = await address(on);
    const to = notes();
    expect((await run(on, at.path, { to, legs: [{ returns: "done" }] })).body).toBe("done");
    const [leg] = noted(to);
    expect(leg.keys).toEqual(["request", "run", "secret", "signal", "wait"]);
    expect(leg.wait).toBe("function");
    expect(Object.keys(leg.run).sort()).toEqual(["again", "id", "key", "leg"]);
    expect([ID.test(leg.run.id), ID.test(leg.run.key), leg.run.leg, leg.run.again]).toEqual([true, true, 1, 0]);
    expect(leg.run.id).not.toBe(leg.run.key);
    // Made by chance for each run: another request, another id and another key.
    await run(on, at.path, { to, legs: [{ returns: "done" }] });
    expect(noted(to)[1].run.id).not.toBe(leg.run.id);
    expect(noted(to)[1].run.key).not.toBe(leg.run.key);
    // A first leg that did not wait leaves no run (RN3, RN12).
    expect(await runOf(on.kernel, leg.run.id)).toBeNull();
    expect((await state(on, leg.run.id)).status).toBe(404);
  });

  test("RN2 wait fails inside the flow, where it can be caught, where what it is given is none of what a wait says", async () => {
    const on = await mainOf();
    const at = await address(on, "bad");
    const fails = async (body: Record<string, unknown>) => (await run(on, at.path, body)).body;
    for (const wait of [{}, { keep: 1 }, { for: [] }, { for: ["a", "a"] }, { for: "Paid" }, { for: ["a", 1] }, { for: "x".repeat(65) }, { for: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] }, { until: "2026-12-14" }, { until: 5 }, { until: "2026-13-14T12:00:00.000Z" }, { for: "a", more: 1 }]) {
      expect([wait, (await fails({ wait })).failed]).toEqual([wait, "TypeError"]);
    }
    for (const none of [null, "paid", ["paid"], 5]) expect([none, (await fails({ none: [none] })).failed]).toEqual([none, "TypeError"]);
    // What JSON cannot write, and what is too long: the failure says how long it was and how long it may be.
    expect((await fails({ wait: { for: "a" }, cycle: true })).failed).toBe("TypeError");
    expect((await fails({ wait: { for: "a" }, fn: true })).failed).toBe("TypeError");
    expect(await fails({ wait: { for: "a" }, keep: KEEP_BYTES })).toEqual({ failed: "RangeError", message: `wait: keep is ${KEEP_BYTES + 2} bytes as JSON writes it, and may be ${KEEP_BYTES} at most` });
    expect((await fails({ wait: { for: "a" }, tell: TELL_BYTES })).failed).toBe("RangeError");
    // An `until` after the end of the run (RN13: thirty days).
    expect(await fails({ wait: { until: new Date(Date.now() + 31 * DAY).toISOString() } })).toEqual({ failed: "RangeError", message: "wait: until is after the end of the run" });
    // What a wait may say is taken: a list of eight names, a keep and a tell at their lengths, `undefined` as not said.
    expect(await fails({ wait: { for: ["a", "b", "c", "d", "e", "f", "g", "h"], until: new Date(Date.now() + 29 * DAY).toISOString() }, keep: KEEP_BYTES - 2, tell: TELL_BYTES - 2 })).toBe("taken");
    expect(await fails({ wait: { for: "a.b_c-1" } })).toBe("taken");
  });

  test("RN2 a leg waits as the call said whose value it returns; what another run's call gave is a failure; and no value made of data is a wait", async () => {
    const on = await mainOf();
    const twice = await run(on, (await address(on, "twice")).path);
    expect([twice.status, twice.body.waits]).toEqual([202, { for: ["a"] }]);
    expect((await kept(on, twice.body.run.id)).run.kept).toBe(1);
    const stale = await address(on, "stale");
    expect((await run(on, stale.path)).body).toBe("kept one");
    expect([(await run(on, stale.path)).status, (await run(on, stale.path)).body]).toEqual([502, { error: "flow.failed" }]);
    const fake = await run(on, (await address(on, "fake")).path);
    expect([fake.status, fake.body]).toEqual([200, { kind: "wait", for: ["a"] }]);
  });

  test("F12 a wait is a message of the caller's only as RN2 says one: anything else is none", () => {
    const wait = (more: Record<string, unknown>) => answerOf({ id: 1, kind: "wait", ...more });
    expect(wait({ for: ["a"], until: "2026-12-14T12:00:00.000Z", keep: '{"a":1}', tell: "null" })).toEqual({ id: 1, outcome: { kind: "wait", for: ["a"], until: "2026-12-14T12:00:00.000Z", keep: '{"a":1}', tell: "null" } });
    for (const none of [{}, { for: [] }, { for: "a" }, { for: ["a", "a"] }, { for: ["A"] }, { for: Array.from({ length: 9 }, (_, i) => `n${i}`) }, { until: "tomorrow" }, { until: "2026-12-14T12:00:00Z" }, { for: ["a"], keep: "{" }, { for: ["a"], keep: 1 }, { for: ["a"], tell: `"${"t".repeat(TELL_BYTES)}"` }, { for: ["a"], keep: `"${"k".repeat(KEEP_BYTES)}"` }, { for: ["a"], other: 1 }]) {
      expect([none, wait(none)]).toEqual([none, null]);
    }
  });
});

describe("runs: the run that is kept, and what is answered (RN3, RN4, RN5)", () => {
  test("RN3 RN4 a request whose leg waits is answered 202 with the run's id, what it waits for and what the flow told; the run is an atom in the folder of its address, written in the name of who asked", async () => {
    const on = await mainOf();
    const at = await address(on);
    const before = await newest(on.kernel);
    const until = new Date(now() + 60_000).toISOString();
    const answer = await run(on, `${at.path}/a/b?x=1`, { legs: [{ wait: { for: ["paid", "gone"], until, keep: { cart: [1] }, tell: { pay: "https://pay.example/1" } } }], n: 1 });
    expect(answer.status).toBe(202);
    const id = answer.body.run.id;
    expect(answer.body).toEqual({ run: { id }, waits: { for: ["paid", "gone"], until }, tell: { pay: "https://pay.example/1" } });
    expect(ID.test(id)).toBe(true);
    expect([answer.headers.get("location"), answer.headers.get("cache-control"), answer.headers.get("x-content-type-options"), answer.headers.get("content-type")]).toEqual([`${RUNS}/${id}`, "no-store", "nosniff", "application/json"]);
    // The key is not answered: nothing of it is in the answer, and the run keeps its digest alone.
    const { atom, run: made } = await kept(on, id);
    expect(answer.text).not.toContain("key");
    expect(JSON.stringify(atom.doc)).not.toMatch(/"key":"[A-Za-z0-9_-]{22}"/);
    expect([made.key, made.waited].every(digest => /^[0-9a-f]{64}$/.test(digest!))).toBe(true);
    // An atom of the type `run`, found by its urn, in the folder of what began it, under `runs`.
    const source = (await on.kernel.get(atom.parent_id!))!;
    expect([atom.type, atom.urn, atom.name, source.type, source.name, source.parent_id]).toEqual(["run", `run/${id}`, id, "run.source", at.id, on.runs]);
    expect(made).toMatchObject({ id, source: at.id, how: "address", by: on.root, version: "1.0.0", file: FILE, flow: "steps", scope: "@acme", leg: 1, state: "waiting", for: ["paid", "gone"], until: Date.parse(until), kept: { cart: [1] }, again: 0 });
    expect(made.request).toEqual({ method: "POST", path: ["a", "b"], query: { x: "1" } });
    expect(made.params).toMatchObject({ n: 1 });
    expect(made.ends - made.began).toBe(30 * DAY);
    // C3: written in the name of the one who asked: the guest.
    const changes = (await since(on.kernel, before)).filter(change => change.path.includes(on.runs));
    expect(changes.map(change => [change.kind, change.type, change.by])).toEqual([
      ["created", "run.source", on.guest],
      ["created", "run", on.guest],
    ]);
  });

  test("RN4 tell is said where the leg said one, null too, and not where it said none or undefined", async () => {
    const on = await mainOf();
    const at = await address(on);
    expect((await run(on, at.path, { legs: [{ wait: { for: "a", tell: null } }] })).text).toEndWith(',"tell":null}');
    const none = await run(on, at.path, { legs: [{ wait: { for: "a" } }] });
    expect(none.body).toEqual({ run: { id: none.body.run.id }, waits: { for: ["a"] } });
    const time = await run(on, at.path, { legs: [{ wait: { in: 60_000 } }] });
    expect(Object.keys(time.body.waits)).toEqual(["until"]);
  });

  test("RN3 C8 TR17 W14 W18 runs is a secret folder: no request about atoms reaches a run, the record of changes is not answered of it, and run/ is a urn of Atom's", async () => {
    const on = await mainOf();
    const before = await newest(on.kernel);
    const made = await waiting(on);
    const { atom } = await kept(on, made.id);
    for (const id of [atom.id, atom.parent_id!, on.runs]) expect((await ask(on, "GET", `${A}/${id}`, { as: on.root })).status).toBe(404);
    expect((await ask(on, "DELETE", `${A}/${atom.id}`, { as: on.root })).status).toBe(404);
    const read = await ask(on, "GET", `/api/v1/changes?after=${before}`, { as: on.root });
    expect(read.status).toBe(200);
    expect(JSON.stringify(read.body)).not.toContain(made.id);
    expect(read.body.changes.some((change: { path: Id[] }) => change.path.includes(on.runs))).toBe(false);
    // W18: a request cannot give an atom a urn that begins as a run's does; W17: the folder is kept.
    const directory = (await on.kernel.child((await on.kernel.byUrn("userdirs"))!.id, on.root))!.id;
    expect((await ask(on, "POST", A, { as: on.root, body: { parent_id: directory, urn: "run/AAAAAAAAAAAAAAAAAAAAAA", doc: { name: "mine", type: "atom.folder" } } })).status).toBe(400);
    // T6: and an atom of the type `run` lies nowhere but in a folder of what began it.
    expect((await ask(on, "POST", A, { as: on.root, body: { parent_id: directory, doc: { name: "mine", type: "run" } } })).body.error).toBe("type.refused");
  });

  test("RN5 RN14 where there are so many runs the first leg has failed, though it ran: 507 run.too_many without Retry-After and in no log; a tenth for one address, and a run that is over makes room after a minute", async () => {
    const on = await served({ AVIOOS_RUNS: "20" });
    const at = await address(on);
    const to = notes();
    const begin = () => run(on, at.path, { to, legs: [{ wait: { for: "paid", key: true } }, { returns: "paid for" }] });
    const [first, second] = [await begin(), await begin()];
    expect([first.status, second.status]).toEqual([202, 202]);
    // A tenth of twenty is two: a third at this address cannot be kept.
    lines.length = 0;
    const third = await begin();
    expect([third.status, third.body, third.headers.get("retry-after")]).toEqual([507, { error: "run.too_many" }, null]);
    expect(lines).toEqual([]);
    // Its leg ran all the same.
    expect(noted(to)).toHaveLength(3);
    // Another address has a share of its own.
    expect((await waiting(on)).answer.status).toBe(202);
    // A run that is over makes room, once it was over for a minute.
    expect((await tell(on, first.body.run.id, { name: "paid", key: first.body.tell.key })).status).toBe(202);
    await on.atom.runs.look();
    expect((await state(on, first.body.run.id)).body).toMatchObject({ state: "returned", value: "paid for" });
    expect((await begin()).status).toBe(507);
    ahead += KEPT_AT_LEAST_MS + 1000;
    expect((await begin()).status).toBe(202);
    expect((await state(on, first.body.run.id)).status).toBe(404);
    expect((await state(on, second.body.run.id)).body.state).toBe("waiting");
  });

  test("RN14 so many in all: where no run is over, one more cannot be kept, at any address", async () => {
    const on = await served({ AVIOOS_RUNS: "3" });
    // A tenth of three, rounded down, is none: one at the least.
    const first = await waiting(on);
    expect((await run(on, first.at.path, { legs: [{ wait: { for: "a" } }] })).status).toBe(507);
    await waiting(on);
    await waiting(on);
    const fourth = await address(on);
    expect((await run(on, fourth.path, { legs: [{ wait: { for: "a" } }] })).body).toEqual({ error: "run.too_many" });
  });

  test("RN14 of the runs that are over, the one over longest makes room; of two over at one time, the one whose id is first by its bytes; and where that one is gone already, the next that this Atom knows", async () => {
    const on = await served({ AVIOOS_RUNS: "20" });
    const at = await address(on);
    const over = async (at_: number): Promise<string> => {
      const made = await run(on, at.path, { ahead, legs: [{ wait: { in: 0 } }, { returns: 1 }] });
      await on.atom.runs.look();
      const found = await kept(on, made.body.run.id);
      expect(found.run.state).toBe("returned");
      await on.kernel.update(found.atom.id, { doc: docOf({ ...found.run, over: at_ }) });
      return made.body.run.id;
    };
    const begin = () => run(on, at.path, { legs: [{ wait: { for: "a" } }] });
    // Two that were over in one moment, two minutes ago: the share of two is full.
    const when = now() - 120_000;
    const two = [await over(when), await over(when)];
    await on.atom.runs.look();
    const [first, second] = [...two].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))) as [string, string];
    const third = await begin();
    expect([third.status, (await state(on, first)).status, (await state(on, second)).body.state]).toEqual([202, 404, "returned"]);
    // Full again, with one over; and one that this Atom knows as over longest is gone from the store already.
    await on.kernel.remove((await kept(on, second)).atom.id);
    const late = await over(now() - 90_000);
    await on.atom.runs.look();
    const stale = await kept(on, late);
    // Removed behind this Atom's back, as another Atom would: put back as over longer ago, and known so, then gone.
    const older = await on.kernel.update(stale.atom.id, { doc: docOf({ ...stale.run, over: now() - 100_000 }) });
    await on.atom.runs.look();
    expect(on.atom.runs.known()).toBe(2);
    expect(older.revision).toBeGreaterThan(stale.atom.revision);
    const fourth = await begin();
    expect([fourth.status, (await state(on, late)).status, (await state(on, third.body.run.id)).body.state]).toEqual([202, 404, "waiting"]);
    // None is over now: one more cannot be kept.
    expect((await begin()).status).toBe(507);
  });

  test("RN5 TR9 a firing whose run cannot be kept has failed, and says so in the trigger's record", async () => {
    const on = await served({ AVIOOS_RUNS: "1" });
    const to = notes();
    const made = await ask(on, "POST", A, { as: on.root, body: { parent_id: (await on.kernel.byUrn("triggers"))!.id, doc: { name: "each", type: "trigger", every: 60, runs: { of: SHOP, flow: "steps", params: { to, legs: [{ wait: { for: "never" } }] } } } } });
    await on.atom.fires.read();
    const firingsId = (await on.kernel.byUrn("firings"))!.id;
    const record = async () => (await on.kernel.child(firingsId, made.body.id))!.doc;
    ahead += 61_000;
    await on.atom.fires.look();
    expect(await record()).toMatchObject({ came: "waiting", run: noted(to)[0].run.id });
    // The next time that is due fires again, a run of its own: there are so many, and it cannot be kept.
    ahead += 60_000;
    await on.atom.fires.look();
    expect(noted(to)).toHaveLength(2);
    const rec = await record();
    expect([rec.came, rec.run]).toEqual(["failed", undefined]);
    expect(await runOf(on.kernel, noted(to)[1].run.id)).toBeNull();
  });

  test("RN5 a run that is too long, a store without runs, and an address that went while the leg ran: 502 flow.failed", async () => {
    const on = await served();
    const at = await address(on);
    // What began it, as it would be written, is longer than a run keeps.
    const first = on.atom.runs.first();
    const found = (await on.kernel.get(at.id))!;
    const keeping = { first, source: at.id, how: "address" as const, ran: { digest: "d", version: "1.0.0", file: FILE, flow: "steps", entry: found.id }, scope: "@acme", params: {}, by: on.guest, still: () => true };
    expect(await on.atom.runs.keep({ ...keeping, request: { method: "POST", path: [], query: { q: "x".repeat(256 * 1024) } } }, { for: ["a"] })).toBe("long");
    expect(await on.atom.runs.keep({ ...keeping, request: { method: "POST", path: [], query: {} }, still: () => false }, { for: ["a"] })).toBe("gone");
    // R13: params nested as deep as a body may be: with what a run holds around them, deeper than an atom holds.
    const deep = (levels: number): unknown => Array.from({ length: levels }).reduce<unknown>(inner => ({ in: inner }), 1);
    const nested = await run(on, at.path, { legs: [{ wait: { for: "a" } }], deep: deep(70) });
    expect([nested.status, nested.body]).toEqual([502, { error: "flow.failed" }]);
    // RN6: and data of a message nested so deep is no data; RN12: a value nested so deep is a failure of the leg.
    const sent = await waiting(on, [{ wait: { for: "paid", key: true } }, { nest: 70 }]);
    expect((await tell(on, sent.id, { name: "paid", key: sent.key, data: deep(70) })).body.error).toBe("input.invalid");
    expect((await tell(on, sent.id, { name: "paid", key: sent.key, data: deep(5) })).status).toBe(202);
    lines.length = 0;
    await on.atom.runs.look();
    expect([(await state(on, sent.id)).body.state, lines]).toEqual(["failed", []]);
    // The address is removed while its leg is on its way.
    const begun = notes();
    const going = run(on, at.path, { to: begun, legs: [{ ms: 800, wait: { for: "a" } }] });
    await until(() => noted(begun).length === 1);
    expect((await ask(on, "DELETE", `${A}/${at.id}`, { as: on.root })).status).toBe(200);
    expect([(await going).status, (await going).body]).toEqual([502, { error: "flow.failed" }]);
    // RN19: a store that has no `runs` keeps none: a leg that waits has failed, and a request about a run is 404.
    const other = await address(on);
    await on.kernel.remove(on.runs);
    expect((await run(on, other.path, { legs: [{ wait: { for: "a" } }] })).body).toEqual({ error: "flow.failed" });
    expect((await state(on, first.run.id)).status).toBe(404);
    await on.atom.runs.look();
    expect(on.atom.runs.known()).toBe(0);
  });
});

describe("runs: what ends a wait (RN6, RN7, RN8)", () => {
  test("AG7 AG8 AG9 RN6: an agent's message to a run is held by a new agent's { run }: 202 waiting held_call, and the run still waits", async () => {
    const on = await mainOf();
    const made = await waiting(on);
    // an agent of root that keeps no hold rules Atom can read holds as a new agent does
    const held = await ask(on, "POST", `${RUNS}/${made.id}/message`, { as: on.root, token: { permissions: ["address.open"] }, agent: "no-such-agent", body: { name: "paid", key: made.key } });
    expect([held.status, held.body]).toMatchObject([202, { status: "waiting", held_call: { id: expect.any(String), until: expect.any(String) } }]);
    expect((await state(on, made.id)).body).toMatchObject({ state: "waiting" });
    // the same message by root's own key is taken
    expect((await ask(on, "POST", `${RUNS}/${made.id}/message`, { as: on.root, token: { permissions: ["address.open"] }, body: { name: "paid", key: made.key } })).status).toBe(202);
  });

  test("RN6 RN7 a message that the run waits for is taken once, with the key of the wait: the next leg is given it and what was kept, and what it returns is kept to be asked", async () => {
    const on = await mainOf();
    const to = notes();
    const made = await waiting(on, [{ wait: { for: ["paid", "gone"], key: true, keep: { cart: [1, 2] } } }, { returns: { order: 7 } }], { to });
    const before = await newest(on.kernel);
    // A name it does not wait for: 409, and nothing is kept for later.
    expect((await tell(on, made.id, { name: "other", key: made.key })).body).toEqual({ error: "run.not_waiting" });
    const taken = await tell(on, made.id, { name: "paid", key: made.key, data: { amount: 5 } });
    expect([taken.status, taken.body]).toEqual([202, { run: { id: made.id }, leg: 2 }]);
    // One message for one wait: a leg is owed, and another message is 409.
    expect((await state(on, made.id)).body).toMatchObject({ state: "owed", leg: 2 });
    expect((await tell(on, made.id, { name: "gone", key: made.key })).status).toBe(409);
    // C3: the message is written in the sender's name, with who sent it and when.
    expect((await since(on.kernel, before)).map(change => change.by)).toEqual([on.guest]);
    expect((await kept(on, made.id)).run.message).toMatchObject({ name: "paid", data: { amount: 5 }, by: on.guest });
    const sent = await newest(on.kernel);
    await on.atom.runs.look();
    // C3: the claim of the leg and what it came to are written by nobody.
    const its = (await kept(on, made.id)).atom.id;
    expect((await since(on.kernel, sent)).filter(change => change.id === its).map(change => [change.kind, change.type, change.by])).toEqual([
      ["updated", "run", null],
      ["updated", "run", null],
    ]);
    const [one, two] = noted(to);
    expect(two.run).toEqual({ id: made.id, key: two.run.key, leg: 2, again: 0, kept: { cart: [1, 2] }, message: { name: "paid", data: { amount: 5 } } });
    // Each leg has a key of its own, and every leg the params and the request of the first.
    expect(two.run.key).not.toBe(one.run.key);
    expect([two.params, two.request, two.keys]).toEqual([one.params, one.request, one.keys]);
    const over = await state(on, made.id);
    expect(over.body).toEqual({ run: { id: made.id }, state: "returned", leg: 2, began: expect.any(String), ends: expect.any(String), value: { order: 7 } });
    expect(over.headers.get("cache-control")).toBe("no-store");
    // What it waited for, kept and was sent is the flow's, and gone when the run is over; a message with the last wait's key is 409 still.
    const { run: after } = await kept(on, made.id);
    expect([after.kept, after.message, after.for]).toEqual([undefined, undefined, undefined]);
    expect((await tell(on, made.id, { name: "paid", key: made.key })).status).toBe(409);
    // And so is one with the key of the last leg, which never waited.
    expect((await tell(on, made.id, { name: "paid", key: two.run.key })).status).toBe(409);
  });

  test("RN6 a message without data gives the leg a message without data; of two that come at once, one is taken", async () => {
    const on = await mainOf();
    const to = notes();
    const made = await waiting(on, [{ wait: { for: "paid", key: true } }, {}], { to });
    const both = await Promise.all([tell(on, made.id, { name: "paid", key: made.key }), tell(on, made.id, { name: "paid", key: made.key })]);
    expect(both.map(answer => answer.status).sort()).toEqual([202, 409]);
    await on.atom.runs.look();
    expect(noted(to)[1].run.message).toEqual({ name: "paid" });
    expect("kept" in noted(to)[1].run).toBe(false);
    // A leg that returned nothing: the run is over, `returned`, with no value.
    expect((await state(on, made.id)).body).toEqual({ run: { id: made.id }, state: "returned", leg: 2, began: expect.any(String), ends: expect.any(String) });
  });

  test("RN6 RN7 the order of the answers: who asks, the body, the run and the key (404 alike), and only then 409", async () => {
    const on = await mainOf();
    const made = await waiting(on);
    const good = { name: "paid", key: made.key };
    // The body, before the run is looked at: for a run that is not there too.
    for (const body of [{}, { name: "paid" }, { key: made.key }, { ...good, more: 1 }, { ...good, name: "Paid" }, { ...good, key: made.key.slice(1) }, { ...good, key: `${made.key}x` }, { ...good, key: 5 }, { ...good, data: "x".repeat(64 * 1024) }]) {
      expect([body, (await tell(on, made.id, body)).body.error]).toEqual([body, "input.invalid"]);
      expect((await tell(on, "AAAAAAAAAAAAAAAAAAAAAA", body)).status).toBe(400);
    }
    // A run that is not there, a key that is none of the run's, and one who may not open what began it: 404 alike.
    const none = { error: "atom.not_found" };
    expect((await tell(on, "AAAAAAAAAAAAAAAAAAAAAA", good)).body).toEqual(none);
    expect((await tell(on, "not-an-id", good)).body).toEqual(none);
    expect((await tell(on, made.id, { name: "paid", key: "AAAAAAAAAAAAAAAAAAAAAA" })).body).toEqual(none);
    // A33: a token lacking `address.open` (and active-administrator `flow.run`) does not open an address run.
    expect((await tell(on, made.id, good, { as: on.root, token: { permissions: ["atom.get"] } })).body).toEqual(none);
    expect((await tell(on, made.id, good, { as: on.root, token: { permissions: ["address.open"], atoms: [on.runs] } })).body).toEqual(none);
    expect((await state(on, made.id, { as: on.root, token: { permissions: ["atom.get"] } })).status).toBe(404);
    // W11: a change asked with a session carries the guard.
    expect((await tell(on, made.id, good, { as: on.root, how: "session" })).body).toEqual({ error: "request.forged" });
    // A wrong name with a right key is 409; with a wrong key it is 404: only who may send learns that it does not wait.
    expect((await tell(on, made.id, { name: "other", key: made.key })).status).toBe(409);
    expect((await tell(on, made.id, { name: "other", key: "AAAAAAAAAAAAAAAAAAAAAA" })).status).toBe(404);
    expect((await state(on, made.id)).body.state).toBe("waiting");
    expect((await tell(on, made.id, good, { as: on.root, token: { permissions: ["address.open"], atoms: [made.at.id] } })).status).toBe(202);
  });

  test("RN7 RN15 A33 W3 AG3 (#204): open vs private address runs, active admin flow.run parity, no guest fallback for tokens/agents, and why redaction", async () => {
    const on = await served();
    const usersId = (await on.kernel.byUrn("users"))!.id;
    const adminsMembersId = (await on.kernel.byUrn("group/administrators/members"))!.id;
    const rbacId = (await on.kernel.byUrn("rbac"))!.id;

    // Create a second active admin, a switched-off admin, and an ordinary non-admin user.
    const admin2Id: Id = (await ask(on, "POST", A, { as: on.root, body: { parent_id: usersId, doc: { name: "admin2", type: "atom.user" } } })).body.id;
    const offAdminId: Id = (await ask(on, "POST", A, { as: on.root, body: { parent_id: usersId, doc: { name: "offadmin", type: "atom.user", off: true } } })).body.id;
    const bobId: Id = (await ask(on, "POST", A, { as: on.root, body: { parent_id: usersId, doc: { name: "bob", type: "atom.user" } } })).body.id;
    for (const uid of [admin2Id, offAdminId]) {
      expect((await ask(on, "POST", A, { as: on.root, body: { parent_id: adminsMembersId, doc: { name: uid, type: "atom.group.member" } } })).status).toBe(201);
    }

    // 1. Open gateway address run:
    const openRun = await waiting(on);
    const openMsg = { name: "paid", key: openRun.key };
    const notFound = { error: "atom.not_found" };

    // Unauthenticated guest -> 200 on GET (RN15/GW7), 404 on wrong key.
    expect((await state(on, openRun.id)).status).toBe(200);
    expect((await tell(on, openRun.id, { name: "paid", key: "AAAAAAAAAAAAAAAAAAAAAA" })).body).toEqual(notFound);

    // Active admin token with `flow.run` (NO `address.open`) -> 200 on GET, 404 on wrong key, 200 when scoped to address, 404 when scoped elsewhere!
    expect((await state(on, openRun.id, { as: admin2Id, token: { permissions: ["flow.run"] } })).status).toBe(200);
    expect((await state(on, openRun.id, { as: admin2Id, token: { permissions: ["flow.run"], atoms: [openRun.at.id] } })).status).toBe(200);
    expect((await state(on, openRun.id, { as: admin2Id, token: { permissions: ["flow.run"], atoms: [on.runs] } })).status).toBe(404);
    expect((await tell(on, openRun.id, { name: "paid", key: "AAAAAAAAAAAAAAAAAAAAAA" }, { as: admin2Id, token: { permissions: ["flow.run"] } })).body).toEqual(notFound);

    // Active admin token lacking BOTH `address.open` and `flow.run` -> 404 alike (A33/W3, no silent fallback to guest!).
    const missingGet = await state(on, "AAAAAAAAAAAAAAAAAAAAAA", { as: admin2Id, token: { permissions: ["atom.get", "atom.list", "system.get"] } });
    const unauthAdminGet = await state(on, openRun.id, { as: admin2Id, token: { permissions: ["atom.get", "atom.list", "system.get"] } });
    expect(unauthAdminGet.status).toBe(404);
    expect(unauthAdminGet.body).toEqual(missingGet.body);
    expect((await tell(on, openRun.id, openMsg, { as: admin2Id, token: { permissions: ["atom.get", "atom.list", "system.get"] } })).body).toEqual(notFound);

    // Non-admin user token with `flow.run` or `atom.get` -> 404; with `address.open` reaching address -> 200.
    expect((await state(on, openRun.id, { as: bobId, token: { permissions: ["flow.run"] } })).status).toBe(404);
    expect((await state(on, openRun.id, { as: bobId, token: { permissions: ["atom.get"] } })).status).toBe(404);
    expect((await tell(on, openRun.id, openMsg, { as: bobId, token: { permissions: ["flow.run"] } })).body).toEqual(notFound);
    expect((await state(on, openRun.id, { as: bobId, token: { permissions: ["address.open"], atoms: [openRun.at.id] } })).status).toBe(200);

    // Admin-owned agent key lacking `address.open` -> 404 (AG3: never admin, no guest fallback), even if token mentions `flow.run`.
    expect((await state(on, openRun.id, { as: admin2Id, agent: "ag1", token: { permissions: ["atom.get"] } })).status).toBe(404);
    expect((await state(on, openRun.id, { as: admin2Id, agent: "ag1", token: { permissions: ["flow.run"] } })).status).toBe(404);
    expect((await tell(on, openRun.id, openMsg, { as: admin2Id, agent: "ag1", token: { permissions: ["flow.run"] } })).body).toEqual(notFound);

    // Switched-off admin (`off: true`, A4) with `flow.run` -> 404 (`isActiveAdministrator`); what it would write is refused with its token (A28, A32).
    expect((await state(on, openRun.id, { as: offAdminId, token: { permissions: ["flow.run"] } })).status).toBe(404);
    expect((await tell(on, openRun.id, openMsg, { as: offAdminId, token: { permissions: ["flow.run"] } })).body).toEqual({ error: "token.ended" });

    // Active admin `flow.run` token CAN deliver keyed message to open address run -> 202!
    expect((await tell(on, openRun.id, openMsg, { as: admin2Id, token: { permissions: ["flow.run"] } })).status).toBe(202);

    // 2. Private gateway address run (new grant list auto-grants administrators alone, removing guest/authenticated):
    const privAddr = await address(on);
    const privAddrId: Id = privAddr.id;
    const privRbacRes = await ask(on, "POST", A, { as: on.root, body: { parent_id: rbacId, doc: { name: privAddrId, type: "atom.rbac" } } });
    expect(privRbacRes.status).toBe(201);

    const privStart = await ask(on, "POST", privAddr.path, { name: "api.localhost", as: on.root, body: { legs: [{ wait: { for: "paid", key: true } }, { returns: "secret-ok" }] } });
    expect(privStart.status).toBe(202);
    const privRunId: string = privStart.body.run.id;
    const privKey: string = privStart.body.tell.key;

    // Unauthenticated guest & non-admin session -> 404 on BOTH GET and POST /message (even with valid key)!
    expect((await state(on, privRunId)).status).toBe(404);
    expect((await tell(on, privRunId, { name: "paid", key: privKey })).status).toBe(404);
    expect((await state(on, privRunId, { as: bobId, how: "session" })).status).toBe(404);
    // Active admin token with `atom.get`+`system.get` (no `address.open` or `flow.run`) -> 404.
    expect((await state(on, privRunId, { as: admin2Id, token: { permissions: ["atom.get", "system.get"] } })).status).toBe(404);
    // Active admin token with `flow.run` reaching private address -> 200 on GET, 404 when scoped elsewhere, 202 on POST /message!
    expect((await state(on, privRunId, { as: admin2Id, token: { permissions: ["flow.run"] } })).status).toBe(200);
    expect((await state(on, privRunId, { as: admin2Id, token: { permissions: ["flow.run"], atoms: [on.runs] } })).status).toBe(404);
    expect((await tell(on, privRunId, { name: "paid", key: privKey }, { as: admin2Id, token: { permissions: ["flow.run"] } })).status).toBe(202);

    // 3. Trigger-begun run: switched-off admin with `flow.run` -> 404 (`isActiveAdministrator`).
    const triggersId = (await on.kernel.byUrn("triggers"))!.id;
    const trigTo = notes();
    const trigMade = await ask(on, "POST", A, {
      as: on.root,
      body: { parent_id: triggersId, doc: { name: "off-admin-check", type: "trigger", every: 60, runs: { of: SHOP, flow: "steps", params: { to: trigTo, legs: [{ wait: { for: "go" } }] } } } },
    });
    expect(trigMade.status).toBe(201);
    await on.atom.fires.read();
    ahead += 61_000;
    await on.atom.fires.look();
    const trigRunId: string = noted(trigTo)[0].run.id;
    expect((await state(on, trigRunId, { as: admin2Id, token: { permissions: ["flow.run"] } })).status).toBe(200);
    expect((await state(on, trigRunId, { as: offAdminId, token: { permissions: ["flow.run"] } })).status).toBe(404);
    expect((await state(on, trigRunId, { as: admin2Id, agent: "ag1", token: { permissions: ["flow.run"] } })).status).toBe(404);

    // 4. `why` redaction preserved for `flow.run`-only admin token lacking `atom.get` (or scoped away from the entry):
    const stoppedRun = await waiting(on);
    const yanking = await ask(on, "PUT", `${R}/${SHOP}/1.0.0/yanked`, { as: on.root, body: { yanked: true } });
    expect(yanking.status).toBeLessThan(300);
    await on.atom.runs.look();
    expect((await state(on, stoppedRun.id, { as: admin2Id, token: { permissions: ["flow.run"] } })).body).toMatchObject({ state: "nothing", why: "entry" });
    expect((await state(on, stoppedRun.id, { as: admin2Id, token: { permissions: ["flow.run", "atom.get"], atoms: [stoppedRun.at.id] } })).body).toMatchObject({ state: "nothing", why: "entry" });
    expect((await state(on, stoppedRun.id, { as: admin2Id, token: { permissions: ["flow.run", "atom.get"] } })).body).toMatchObject({ state: "nothing", why: "version" });
  });

  test("RN8 RN6 a time ends a wait by itself: a message after it is 409 though no look saw it yet, and the leg is given no message", async () => {
    const on = await mainOf();
    const to = notes();
    const made = await waiting(on, [{ wait: { for: "paid", in: 60_000, key: true, keep: "k" } }, { wait: { in: 0 } }, { returns: 3 }], { to });
    expect((await state(on, made.id)).body).toMatchObject({ state: "waiting", leg: 1, waits: { for: ["paid"], until: expect.any(String) } });
    // A run that waits for a time alone takes no message.
    const alone = await waiting(on, [{ wait: { in: 60_000, key: true } }]);
    expect((await tell(on, alone.id, { name: "paid", key: alone.key })).body).toEqual({ error: "run.not_waiting" });
    await on.atom.runs.look();
    expect(noted(to)).toHaveLength(1);
    ahead += 61_000;
    expect((await state(on, made.id)).body).toEqual({ run: { id: made.id }, state: "owed", leg: 2, began: expect.any(String), ends: expect.any(String) });
    expect((await tell(on, made.id, { name: "paid", key: made.key })).status).toBe(409);
    await on.atom.runs.look();
    expect(noted(to)[1].run).toEqual({ id: made.id, key: expect.any(String), leg: 2, again: 0, kept: "k" });
    // It waited again, for a time that has come already, and kept nothing: a leg is owed at the next look, and what was kept before is gone.
    expect((await kept(on, made.id)).run.kept).toBeUndefined();
    expect((await state(on, made.id)).body).toMatchObject({ state: "owed", leg: 3 });
    await on.atom.runs.look();
    expect(noted(to)[2].run).toEqual({ id: made.id, key: expect.any(String), leg: 3, again: 0 });
    expect((await state(on, made.id)).body).toMatchObject({ state: "returned", leg: 3, value: 3 });
  });

  test("RN7 a key is the run's from its leg's claim: a message that comes before the leg has waited is 409, and the key sends once the leg waits", async () => {
    const on = await mainOf();
    const to = notes();
    const made = await waiting(on, [{ wait: { for: "go", key: true } }, { ms: 1000, wait: { for: "paid" } }, {}], { to });
    await tell(on, made.id, { name: "go", key: made.key });
    const looked = on.atom.runs.look();
    await until(() => noted(to).length === 2);
    // Leg 2 is on its way, and has handed out its key.
    const key = noted(to)[1].run.key;
    expect((await state(on, made.id)).body).toMatchObject({ state: "running", leg: 2 });
    expect((await tell(on, made.id, { name: "paid", key })).body).toEqual({ error: "run.not_waiting" });
    await looked;
    expect((await tell(on, made.id, { name: "paid", key })).status).toBe(202);
    // The key of the wait before it is none of the run's any more.
    expect((await tell(on, made.id, { name: "paid", key: made.key })).status).toBe(404);
  });
});

describe("runs: begun by a trigger (RN4, RN7)", () => {
  test("RN4 TR9 TR10 a firing whose leg waits says so in the trigger's record, written with the run by nobody; its messages are the administrators'", async () => {
    const on = await served();
    const to = notes();
    const triggers = (await on.kernel.byUrn("triggers"))!.id;
    const firingsId = (await on.kernel.byUrn("firings"))!.id;
    const made = await ask(on, "POST", A, { as: on.root, body: { parent_id: triggers, doc: { name: "nightly", type: "trigger", every: 60, runs: { of: SHOP, flow: "steps", params: { to, legs: [{ wait: { for: "approved" } }, { returns: "ran" }] } } } } });
    expect(made.status).toBe(201);
    const id: Id = made.body.id;
    await on.atom.fires.read();
    ahead += 61_000;
    const before = await newest(on.kernel);
    await on.atom.fires.look();
    const record = (await on.kernel.child(firingsId, id))!;
    expect(record.doc).toMatchObject({ came: "waiting", run: noted(to)[0].run.id });
    const run = record.doc.run as string;
    // The record and the run are written together, by nobody: the claim, and then the two.
    expect((await since(on.kernel, before)).map(change => [change.type, change.by])).toEqual([
      ["trigger.firing", null],
      ["run.source", null],
      ["run", null],
      ["trigger.firing", null],
    ]);
    expect((await kept(on, run)).run).toMatchObject({ how: "trigger", source: id, by: on.root, trigger: { id, name: "nightly" } });
    const firing = await ask(on, "GET", `/api/v1/triggers/${id}/firing`, { as: on.root });
    expect(firing.body.last).toMatchObject({ came: "waiting", run });
    // RN7: a member of the administrators; with a token, one that names `flow.run`. The guest: 404.
    const key = noted(to)[0].run.key;
    expect((await state(on, run)).status).toBe(404);
    expect((await tell(on, run, { name: "approved", key })).status).toBe(404);
    expect((await tell(on, run, { name: "approved", key }, { as: on.root, token: { permissions: ["address.open"] } })).status).toBe(404);
    expect((await state(on, run, { as: on.root, token: { permissions: ["flow.run"] } })).body.state).toBe("waiting");
    // A33: a token that names atoms has to reach the trigger.
    expect((await state(on, run, { as: on.root, token: { permissions: ["flow.run"], atoms: [on.runs] } })).status).toBe(404);
    expect((await tell(on, run, { name: "approved", key }, { as: on.root, token: { permissions: ["flow.run"], atoms: [on.host] } })).status).toBe(404);
    expect((await state(on, run, { as: on.root, token: { permissions: ["flow.run"], atoms: [id] } })).body.state).toBe("waiting");
    expect((await tell(on, run, { name: "approved", key }, { as: on.root })).status).toBe(202);
    await on.atom.runs.look();
    // Every leg is given the trigger of the first, and nothing more is written to the trigger's record.
    expect(noted(to)[1].trigger).toEqual(noted(to)[0].trigger);
    expect((await state(on, run, { as: on.root })).body).toMatchObject({ state: "returned", value: "ran" });
    expect((await on.kernel.child(firingsId, id))!.revision).toBe(record.revision);
  });
});

describe("runs: begun by a change (RN4, TR17, TR21)", () => {
  test("RN4 TR21 TR17 a firing by a change whose leg waits returned, for what is owed; every leg is given its changes; and no change of a run is a trigger's", async () => {
    const on = await served();
    const to = notes();
    const directory = (await on.kernel.child((await on.kernel.byUrn("userdirs"))!.id, on.root))!.id;
    const orders: Id = (await ask(on, "POST", A, { as: on.root, body: { parent_id: directory, doc: { name: "orders", type: "atom.folder" } } })).body.id;
    const made = await ask(on, "POST", A, { as: on.root, body: { parent_id: (await on.kernel.byUrn("triggers"))!.id, doc: { name: "ordered", type: "trigger", on: { under: orders }, runs: { of: SHOP, flow: "steps", params: { to, legs: [{ wait: { in: 0 } }, { returns: "seen" }] } } } } });
    expect(made.status).toBe(201);
    await on.atom.follows.look();
    const order = async (name: string) => expect((await ask(on, "POST", A, { as: on.root, body: { parent_id: orders, doc: { name, type: "atom.folder" } } })).status).toBe(201);
    await order("one");
    await on.atom.follows.look();
    const record = (await on.kernel.child((await on.kernel.byUrn("firings"))!.id, made.body.id))!;
    expect(record.doc).toMatchObject({ came: "waiting", run: noted(to)[0].run.id, taken: { count: 1 }, missed: false });
    await on.atom.runs.look();
    // The second leg is given the trigger of the first, with its changes.
    expect(noted(to)[1].trigger).toEqual(noted(to)[0].trigger);
    expect(noted(to)[1].trigger.changes.map((change: { name: string }) => change.name)).toEqual(["one"]);
    // The firing returned: the next is not told that it may have missed some.
    await Bun.sleep(1100);
    await order("two");
    await on.atom.follows.look();
    expect(noted(to).at(-1).trigger).toMatchObject({ missed: false, changes: [{ name: "two" }] });
    // TR17: a change under `runs` matches no trigger, wherever the trigger's place is.
    const { atom } = await kept(on, noted(to)[0].run.id);
    const change = (await since(on.kernel, 0)).find(change => change.id === atom.id)!;
    const systemId = (await on.kernel.byUrn("system"))!.id;
    expect(matches({ under: systemId, kinds: KINDS, types: null }, change, [on.runs])).toBe(false);
    expect(matches({ under: systemId, kinds: KINDS, types: null }, change, [])).toBe(true);
  });
});

describe("runs: the next leg (RN9 to RN12)", () => {
  test("RN9 RN16 a leg is begun once, whichever Atom begins it; an Atom hears of the runs of another by the record of changes, and reads them when it starts", async () => {
    const files = store();
    const first = await served({}, files);
    const second = await served({}, files, false);
    const to = notes();
    const made = await waiting(first, [{ wait: { for: "paid", key: true } }, { wait: { for: "more" } }], { to });
    await second.atom.runs.look();
    expect([first.atom.runs.known(), second.atom.runs.known()]).toEqual([1, 1]);
    // The message is taken by one Atom, and both look at once.
    expect((await tell(second, made.id, { name: "paid", key: made.key })).status).toBe(202);
    await Promise.all([first.atom.runs.look(), second.atom.runs.look(), first.atom.runs.look(), second.atom.runs.look()]);
    expect(noted(to).map(leg => leg.run.leg)).toEqual([1, 2]);
    expect((await kept(first, made.id)).run).toMatchObject({ state: "waiting", leg: 2, for: ["more"] });
    // An Atom that starts on the store reads the runs that are there.
    const third = await served({}, files, false);
    await third.atom.runs.look();
    expect(third.atom.runs.known()).toBe(1);
  });

  test("RN11 RN18 a leg that was lost with its Atom is begun again by another, told so and with a key of its own; an Atom does not take its own leg for lost; lost a fourth time, the run is over", async () => {
    const files = store();
    const first = await served({ AVIOOS_FLOW_SECONDS: "240" }, files);
    const second = await served({ AVIOOS_FLOW_SECONDS: "240" }, files, false);
    const to = notes();
    const made = await waiting(first, [{ wait: { for: "go", key: true } }, { ms: 1500, returns: "late" }], { to });
    await tell(first, made.id, { name: "go", key: made.key });
    const going = first.atom.runs.look();
    await until(() => noted(to).length === 2);
    // Longer than a leg may be on its way: its own Atom does not take it for lost.
    ahead += LONGEST + 1000;
    await Promise.race([first.atom.runs.look(), Bun.sleep(200)]);
    expect(noted(to)).toHaveLength(2);
    // RN18: its Atom is told to stop: the leg that ends after writes nothing.
    await first.atom.stop();
    await going;
    expect((await kept(second, made.id)).run).toMatchObject({ state: "running", leg: 2, again: 0 });
    // Another Atom sees that it was lost, and begins it again.
    await second.atom.runs.look();
    const legs = noted(to);
    expect(legs[2].run).toMatchObject({ id: made.id, leg: 2, again: 1, message: { name: "go" } });
    expect(legs[2].run.key).not.toBe(legs[1].run.key);
    expect((await state(second, made.id)).body).toMatchObject({ state: "returned", leg: 2, value: "late" });
    // The key the lost leg was given is no key of the run any more.
    expect((await tell(second, made.id, { name: "go", key: legs[1].run.key })).status).toBe(404);
    // Three times at most: a leg that was lost three times and is lost once more ends its run.
    const other = await waiting(second, [{ wait: { for: "go" } }]);
    const { atom, run } = await kept(second, other.id);
    await second.kernel.update(atom.id, { doc: docOf({ ...run, state: "running", leg: 2, on: now() - LONGEST - 1000, again: AGAIN_AT_MOST, for: undefined }) });
    await second.atom.follows.look();
    await second.atom.runs.look();
    expect((await state(second, other.id)).body).toMatchObject({ state: "lost", leg: 2 });
  });

  test("RN10 a version that may run no more ends its runs at a look, and so does one taken back; who may not get the entry is told entry in the place of why", async () => {
    const on = await served();
    const to = notes();
    const one = await waiting(on, [{ wait: { for: "paid", key: true } }, {}], { to });
    const two = await waiting(on, [{ wait: { in: 60_000 } }, {}], { to });
    await on.atom.runs.look();
    expect((await state(on, one.id)).body.state).toBe("waiting");
    // Taken back (yanked) by who may edit it: its runs end at the next look, though none of their legs was owed.
    expect((await ask(on, "PUT", `${R}/${SHOP}/1.0.0/yanked`, { as: on.root, body: { yanked: true } })).status).toBeLessThan(300);
    await on.atom.runs.look();
    expect((await state(on, one.id, { as: on.root })).body).toMatchObject({ state: "nothing", leg: 1, why: "version" });
    expect((await state(on, two.id)).body).toMatchObject({ state: "nothing", why: "entry" });
    expect(noted(to)).toHaveLength(2);
    // A message to it finds nobody waiting.
    expect((await tell(on, one.id, { name: "paid", key: one.key })).status).toBe(409);
  });

  test("RN10 RN14 the runs of an address that is removed go with their folder, at a look; until then no request about one finds it", async () => {
    const on = await served();
    const here = await waiting(on);
    const also = await run(on, here.at.path, { legs: [{ wait: { in: 0 } }, { returns: 1 }], to: notes() });
    const there = await waiting(on);
    const folder = (await kept(on, here.id)).atom.parent_id!;
    const before = await newest(on.kernel);
    expect((await ask(on, "DELETE", `${A}/${here.at.id}`, { as: on.root })).status).toBe(200);
    expect((await state(on, here.id)).status).toBe(404);
    expect((await tell(on, here.id, { name: "paid", key: here.key })).status).toBe(404);
    await on.atom.runs.look();
    expect([await runOf(on.kernel, here.id), await runOf(on.kernel, also.body.run.id), await on.kernel.get(folder)]).toEqual([null, null, null]);
    // In one operation, by nobody; and the runs of the other address stay.
    const removed = (await since(on.kernel, before)).filter(change => change.path.includes(on.runs));
    expect(removed.map(change => [change.kind, change.type, change.atoms, change.by])).toEqual([["removed", "run.source", 3, null]]);
    expect((await state(on, there.id)).body.state).toBe("waiting");
    expect(on.atom.runs.known()).toBe(1);
  });

  test("RN12 what a leg came to is written to the run: a refusal with its status and name, a failure, a time that passed, and a value that is too long", async () => {
    const on = await served({ AVIOOS_FLOW_SECONDS: "1" });
    const next = async (leg: unknown) => {
      const made = await waiting(on, [{ wait: { in: 0 } }, leg]);
      await on.atom.runs.look();
      return (await state(on, made.id)).body;
    };
    expect(await next({ refuse: true })).toMatchObject({ state: "refused", leg: 2, status: 409, name: "order.taken" });
    expect(await next({ fail: true })).toEqual({ run: expect.anything(), state: "failed", leg: 2, began: expect.any(String), ends: expect.any(String) });
    expect(await next({ ms: 1500 })).toMatchObject({ state: "timeout" });
    expect(await next({ long: VALUE_BYTES + 1 })).toMatchObject({ state: "failed" });
    expect((await next({ long: VALUE_BYTES - 2 })).state).toBe("returned");
  });

  test("RN9 a leg whose file has no place is not claimed, and nothing is written of it; it is begun when there is one", async () => {
    const on = await served();
    const to = notes();
    const made = await waiting(on, [{ wait: { for: "go", key: true } }, { returns: "ran" }], { to });
    await tell(on, made.id, { name: "go", key: made.key });
    const slow = await address(on);
    const busy = notes();
    const held = Array.from({ length: RUNS_AT_ONCE }, () => run(on, slow.path, { to: busy, legs: [{ ms: 1200 }] }));
    await until(() => noted(busy).length === RUNS_AT_ONCE);
    const before = (await kept(on, made.id)).atom.revision;
    const changes = await newest(on.kernel);
    await on.atom.runs.look();
    expect([(await kept(on, made.id)).atom.revision, await newest(on.kernel), noted(to).length]).toEqual([before, changes, 1]);
    await Promise.all(held);
    await on.atom.runs.look();
    expect((await state(on, made.id)).body).toMatchObject({ state: "returned", value: "ran" });
  });
});

describe("runs: a leg that could not be run after its claim (RN12)", () => {
  test("RN12 RN1 a leg that was claimed and could not be run is owed again, tried no sooner than a second later, and that is no leg lost: again is as it was", async () => {
    const on = await served();
    const made = await waiting(on, [{ wait: { in: 0 } }, {}]);
    // An Atom of its own on that store, whose processes have a place at the claim and then cannot run the leg.
    const asked: unknown[] = [];
    let outcome: Outcome = { kind: "files.busy", retry: "1" };
    const flows = { take: () => ({ back() {}, run: async (call: Call) => (asked.push(call.run), outcome) }) } as unknown as Flows;
    const other = openRuns({ kernel: on.kernel, flows, log, now, most: 10_000, days: 30, longest: LONGEST, lookMs: 3_600_000 });
    try {
      await on.kernel.reading(tx => other.sync(tx));
      const before = (await kept(on, made.id)).atom.revision;
      await other.look();
      const { atom, run } = await kept(on, made.id);
      expect(asked).toEqual([{ id: made.id, key: expect.any(String), leg: 2, again: 0 }]);
      expect([run.state, run.leg, run.again, run.on, run.tried !== undefined, atom.revision]).toEqual(["owed", 2, 0, undefined, true, before + 2]);
      expect((await state(on, made.id)).body).toMatchObject({ state: "owed", leg: 2 });
      // Not within the second.
      await other.look();
      expect(asked).toHaveLength(1);
      ahead += 1000;
      outcome = { kind: "value", text: '"ran"' };
      await other.look();
      expect(asked[1]).toEqual({ id: made.id, key: expect.any(String), leg: 2, again: 0 });
      expect((await state(on, made.id)).body).toMatchObject({ state: "returned", leg: 2, value: "ran" });
    } finally {
      other.stop();
    }
  });
});

describe("runs: several Atoms and one run (RN9, RN11, RN12)", () => {
  /** An Atom of its own on a server's store, whose processes are stood in for: each leg is ended by the test. */
  async function standIn(on: Server, takes: "place" | "gone" = "place") {
    const legs: { call: Call; end(outcome: Outcome): void }[] = [];
    const count = { taken: 0, back: 0 };
    const flows = {
      take: () => {
        if (takes === "gone") return { kind: "gone" };
        count.taken++;
        return { back: () => void count.back++, run: (call: Call) => new Promise<Outcome>(end => legs.push({ call, end })) };
      },
    } as unknown as Flows;
    const runs = openRuns({ kernel: on.kernel, flows, log, now, most: 10_000, days: 30, longest: LONGEST, follow: () => {}, lookMs: 3_600_000 });
    await on.kernel.reading(tx => runs.sync(tx));
    return { runs, legs, count };
  }

  test("RN11 RN12 a leg that ends after it was taken for lost writes nothing: what the leg begun again came to stays", async () => {
    const on = await served();
    const made = await waiting(on, [{ wait: { in: 0 } }, {}]);
    const first = await standIn(on);
    const second = await standIn(on);
    try {
      const going = first.runs.look();
      await until(() => first.legs.length === 1);
      expect(first.legs).toHaveLength(1);
      // Longer than a leg may be on its way: another Atom takes it for lost, begins it again, and its leg returns.
      ahead += LONGEST + 1000;
      await on.kernel.reading(tx => second.runs.sync(tx));
      const again = second.runs.look();
      await until(() => second.legs.length === 1);
      expect(second.legs.map(leg => leg.call.run.again)).toEqual([1]);
      second.legs[0]!.end({ kind: "value", text: '"second"' });
      await again;
      expect((await state(on, made.id)).body).toMatchObject({ state: "returned", value: "second" });
      // The first leg ends at last: its write expects the run as its own claim left it, and is refused.
      const before = (await kept(on, made.id)).atom.revision;
      first.legs[0]!.end({ kind: "value", text: '"first"' });
      await going;
      expect([(await kept(on, made.id)).atom.revision, (await state(on, made.id)).body.value]).toEqual([before, "second"]);
    } finally {
      first.runs.stop();
      second.runs.stop();
    }
  });

  test("RN9 a place that was taken is given back where the claim did not hold", async () => {
    const on = await served();
    const made = await waiting(on, [{ wait: { in: 0 } }, {}]);
    const first = await standIn(on);
    const second = await standIn(on);
    try {
      const going = first.runs.look();
      await until(() => first.legs.length === 1);
      // The second Atom has not heard that the leg was claimed: it takes a place, asks the store, and gives the place back.
      await second.runs.look();
      expect([first.count, second.count, second.legs.length]).toEqual([{ taken: 1, back: 0 }, { taken: 1, back: 1 }, 0]);
      expect((await kept(on, made.id)).run).toMatchObject({ state: "running", leg: 2, again: 0 });
      first.legs[0]!.end({ kind: "nothing" });
      await going;
    } finally {
      first.runs.stop();
      second.runs.stop();
    }
  });

  test("RN9 RN10 where the processes say that a run may not go on and the store says that it may, the leg is owed again and nothing is left on its way", async () => {
    const on = await served();
    const made = await waiting(on, [{ wait: { in: 0 } }, {}]);
    const other = await standIn(on, "gone");
    try {
      await other.runs.look();
      const { run } = await kept(on, made.id);
      expect([run.state, run.leg, run.again, run.on, run.tried !== undefined]).toEqual(["owed", 2, 0, undefined, true]);
    } finally {
      other.runs.stop();
    }
  });
});

describe("runs: what bounds them (RN13, RN14, RN16, RN19)", () => {
  test("RN13 a run ends: expired at its end, by a look; AVIOOS_RUN_DAYS says how long it lives; and where the 10,000th leg waits, the run is over", async () => {
    const on = await served({ AVIOOS_RUN_DAYS: "2" });
    const made = await waiting(on);
    const { run } = await kept(on, made.id);
    expect(run.ends - run.began).toBe(2 * DAY);
    ahead += 2 * DAY + 1000;
    await on.atom.runs.look();
    expect((await state(on, made.id)).body).toEqual({ run: { id: made.id }, state: "expired", leg: 1, began: expect.any(String), ends: expect.any(String) });
    expect((await tell(on, made.id, { name: "paid", key: made.key })).status).toBe(409);
    // The last leg a run has: one that waits ends the run.
    const last = await waiting(on, [{ wait: { in: 0 } }], { after: { wait: { in: 0 } } });
    const found = await kept(on, last.id);
    await on.kernel.update(found.atom.id, { doc: docOf({ ...found.run, leg: LEGS_AT_MOST - 1 }) });
    await on.atom.follows.look();
    await on.atom.runs.look();
    expect((await state(on, last.id)).body).toMatchObject({ state: "failed", leg: LEGS_AT_MOST, why: "legs" });
  });

  test("RN14 a run that is over is kept for seven days, and then removed at a look", async () => {
    const on = await served();
    const made = await waiting(on, [{ wait: { in: 0 } }, { returns: 1 }]);
    await on.atom.runs.look();
    expect((await state(on, made.id)).body.state).toBe("returned");
    ahead += KEPT_OVER_MS - 60_000;
    await on.atom.runs.look();
    expect((await state(on, made.id)).body.state).toBe("returned");
    ahead += 61_000;
    await on.atom.runs.look();
    expect((await state(on, made.id)).status).toBe(404);
    expect(on.atom.runs.known()).toBe(0);
  });

  test("RN16 RN9 the legs that are owed are begun at a look, those owed longest first, as many as their file has places for; the others at the looks after", async () => {
    const on = await served();
    const at = await address(on);
    const to = notes();
    // Each waits until a time that has come already: owed since that time.
    const count = RUNS_AT_ONCE + 4;
    for (let n = 0; n < count; n++) expect((await run(on, at.path, { to, n, ahead, legs: [{ wait: { in: -1000 * (((n * 7) % count) + 1) } }, { ms: 50 }] })).status).toBe(202);
    const second = () => noted(to).filter(leg => leg.run.leg === 2).map(leg => leg.params.n);
    const longest = (n: number) => -(((n * 7) % count) + 1);
    await on.atom.runs.look();
    // Sixteen places: the sixteen owed longest, in that order.
    const expected = Array.from({ length: count }, (_, n) => n).sort((a, b) => longest(a) - longest(b));
    expect(second()).toEqual(expected.slice(0, RUNS_AT_ONCE));
    await on.atom.runs.look();
    expect(second()).toEqual(expected);
    expect(AT_A_LOOK).toBe(100);
  });

  test("RN19 A47 the two settings are whole numbers in their range, or Atom does not start", () => {
    const read = (settings: Record<string, string>) => testSettings({ AVIOOS_STORE: ":memory:", ...settings });
    expect([read({}).runs, read({}).runDays]).toEqual([10_000, 30]);
    expect([read({ AVIOOS_RUNS: "1" }).runs, read({ AVIOOS_RUNS: "100000" }).runs, read({ AVIOOS_RUN_DAYS: "1" }).runDays, read({ AVIOOS_RUN_DAYS: "365" }).runDays]).toEqual([1, 100_000, 1, 365]);
    const wrongs: Record<string, string>[] = [{ AVIOOS_RUNS: "0" }, { AVIOOS_RUNS: "100001" }, { AVIOOS_RUNS: "1.5" }, { AVIOOS_RUNS: "many" }, { AVIOOS_RUN_DAYS: "0" }, { AVIOOS_RUN_DAYS: "366" }];
    for (const wrong of wrongs) {
      expect(() => read(wrong)).toThrow("settings.invalid");
    }
  });

  test("RN19 the seed has the folder runs and the types run and run.source, and the digest of a key is its SHA-256", async () => {
    const on = await mainOf();
    expect([(await on.kernel.byUrn("runs"))?.type, (await on.kernel.byUrn("type/run"))?.name, (await on.kernel.byUrn("type/run.source"))?.name, (await on.kernel.byUrn("type/runs"))?.name]).toEqual(["runs", "run", "run.source", "runs"]);
    const made = await waiting(on);
    const { run } = await kept(on, made.id);
    expect(run.waited).toBe(new Bun.CryptoHasher("sha256").update(made.key).digest("hex"));
    expect(digestOf(made.key)).toBe(run.key!);
  });
});
