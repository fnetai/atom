// F5 to F14 (the-flows-atom-runs.md): the process of a file that may run, and a request as a
// run: how it is started and ended, what a request says to a flow, where it may come from,
// what it is answered, its time, and what bounds it. What may run is `flows.test.ts`.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError, type Atom, type Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import { spawn } from "../process/spawn";
import type { Asker } from "./asker";
import { answerOf, ENDS_MS, IDLE_MS, LEFT_MS, LONGEST, LOOK_MS, RUNS_AT_ONCE } from "./flows/pool";
import { removeFlowDir } from "./flows/process";
import { fromElsewhere } from "./flows/origin";
import { pathOf, queryOf } from "./flows/request";
import { archive } from "./registry/files/testing";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { endToken, makeToken } from "./store/tokens";

const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };
const A = "/api/v1/atoms";
const R = "/api/v1/registry";
const SHOP = "@acme/shop";
const FILE = "package/dist/host/esm/index.js";

/** The time as the flows' processes are held to it: the clock's, and what a test adds. */
let ahead = 0;
const now = () => Date.now() + ahead;

type Answer = { status: number; headers: Headers; text: string; body: any };

const tested = (of: () => Kernel) =>
  (async (req: Request): Promise<Asker> => {
    const as = req.headers.get("x-test-as");
    // AG5: with `x-test-agent`, asked as that agent of the user.
    const agent = req.headers.get("x-test-agent");
    if (as !== null && agent !== null) return { user: as, how: "token", agent: { id: agent, owner: as } };
    // A32: with `x-test-token`, asked with that token of the user.
    const token = req.headers.get("x-test-token");
    if (as !== null && token !== null) return { user: as, how: "token", scope: { token, permissions: ["address.open"], atoms: null } };
    return as === null ? { user: (await of().byUrn("user/guest"))!.id, how: "guest" } : { user: as, how: "token" };
  }) as unknown as (req: Request) => Asker;

/** The file Atom runs: an engine whose flows show what a run is given and what a process does. */
const ENGINE = `
import { spawn } from "node:child_process";
import { readdirSync, statSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
let count = 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export default class Engine {
  constructor(context) {
    this.context = context;
    if (context.request.query.construct === "throws") throw Object.assign(new Error("secret text"), { status: 404, name: "not.made" });
  }
  flow(name) {
    const context = this.context;
    if (name === "missing") throw new Error("No flow named missing");
    if (name === "norun") return { walk: () => 1 };
    if (name === "none") return null;
    const flows = {
      echo: async params => ({ params, request: context.request, keys: Object.keys(context).sort(), signal: context.signal instanceof AbortSignal, secret: typeof context.secret === "function" && (await context.secret("anything")) === undefined }),
      nothing: async () => undefined,
      nil: async () => null,
      count: async () => ({ count: ++count, pid: process.pid }),
      where: async () => ({ pid: process.pid, env: Object.keys(process.env).sort(), home: homedir(), cwd: process.cwd(), files: readdirSync(".").sort(), mode: statSync(".").mode & 0o777, argv: process.argv.length, input: readFileSync(0, "utf8") }),
      refuse: async params => { throw Object.assign(new Error("secret text"), params); },
      fail: async () => { throw new Error("secret text"); },
      text: async () => { throw "secret text"; },
      bigint: async () => 10n,
      cycle: async () => { const a = {}; a.a = a; return a; },
      fn: async () => () => 1,
      long: async params => "x".repeat(params.length),
      wait: async params => { await sleep(params.ms ?? Number(context.request.query.ms)); return "waited"; },
      load: async params => { await import(params.name); return "loaded"; },
      heed: async () => new Promise(resolve => context.signal.addEventListener("abort", () => resolve("stopped"))),
      spin: async () => { for (;;) {} },
      exit: async () => process.exit(3),
      child: async () => { const made = spawn("sleep", ["300"], { stdio: "ignore" }); return { child: made.pid, self: process.pid }; },
      orderly: async params => { process.on("SIGTERM", () => setTimeout(() => { writeFileSync(params.mark, "ended"); process.exit(0); }, 200)); return "ready"; },
      stubborn: async () => { process.on("SIGTERM", () => {}); return { pid: process.pid }; },
      say: async params => { process.send(params.message); await sleep(50); return "said"; },
      print: async () => { console.log("to its output"); console.error("to its errors"); return "printed"; },
      proto: async params => ({ own: Object.hasOwn(params, "__proto__"), polluted: {}.polluted, query: Object.hasOwn(context.request.query, "__proto__") }),
    };
    if (!Object.hasOwn(flows, name)) throw new Error("No flow named " + name);
    return { run: flows[name] };
  }
}
`;
const FLOWS = ["echo", "nothing", "nil", "count", "where", "refuse", "fail", "text", "bigint", "cycle", "fn", "long", "wait", "load", "heed", "spin", "exit", "child", "orderly", "stubborn", "say", "print", "proto", "missing", "norun", "none"];

/** Other files of the same archive: each a process of its own, or none. */
const FILES: Record<string, string> = {
  [FILE]: ENGINE,
  "package/second.js": 'export default class Engine { flow() { return { run: async params => { if (params.ms) await new Promise(resolve => setTimeout(resolve, params.ms)); return { second: process.pid }; } }; } }\n',
  "package/third.js": 'export default class Engine { flow() { return { run: async () => ({ third: process.pid }) }; } }\n',
  "package/broken.js": 'throw new Error("at its loading");\n',
  "package/arrow.js": "export default () => 1;\n",
  "package/none.js": "export const Engine = class {};\n",
  // Keep an active timer so Bun's event loop stays alive and Atom's load timeout (not idle-exit) ends it.
  "package/never.js": "await new Promise(resolve => setTimeout(resolve, 60_000));\nexport default class Engine {}\n",
  // Unsettled top-level await with no active handles: Bun 1.5.0 exits immediately instead of hanging;
  // Atom must still answer 502 flow.unloadable and hold it unloadable for a minute (F6, F9, F11).
  "package/unsettled.js": "await new Promise(() => {});\nexport default class Engine {}\n",
  "package/early.js": 'process.send({ id: 1, kind: "nothing" });\nexport default class Engine { flow() { return { run: async () => 1 }; } }\n',
};

interface Server {
  atom: Started;
  kernel: Kernel;
  root: Id;
  entry: Id;
  host: Id;
}

async function ask(on: Server, method: string, path: string, more: { name?: string; as?: Id; body?: unknown; headers?: Record<string, string> } = {}): Promise<Answer> {
  const headers: Record<string, string> = { host: more.name === undefined ? `localhost:${on.atom.port}` : `${more.name}:${on.atom.port}`, ...more.headers };
  if (more.as !== undefined) headers["x-test-as"] = more.as;
  const raw = more.body instanceof Uint8Array || typeof more.body === "string";
  if (more.body !== undefined && !raw && headers["content-type"] === undefined) headers["content-type"] = "application/json";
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

/** A server of its own, with a version published and let run, and a host. */
async function served(settings: Record<string, string> = {}, files: string | null = null, lookMs?: number, graceMs?: number): Promise<Server> {
  let kernel!: Kernel;
  const atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_FLOW_SECONDS: "1", ...(files === null ? {} : { AVIOOS_FILES: files }), ...settings }), log, { askedBy: tested(() => kernel), askedOnHost: tested(() => kernel), flows: { now, readyMs: 1500, lookMs, graceMs } });
  kernel = atom.kernel;
  const root = (await kernel.byUrn("user/root"))!.id;
  const on: Server = { atom, kernel, root, entry: "", host: "" };
  await publish(on, "1.0.0");
  const scope = (await kernel.child((await kernel.byUrn("registry"))!.id, "@acme"))!;
  on.entry = (await kernel.child(scope.id, "shop"))!.id;
  on.host = (await ask(on, "POST", A, { as: root, body: { parent_id: (await kernel.byUrn("gateway"))!.id, doc: { name: "api.localhost", type: "gateway.host" } } })).body.id;
  return on;
}

/** A version published with its archive and let run of the engine's flows; another file when one is said. */
async function publish(on: Server, version: string, file = FILE, flows = FLOWS): Promise<void> {
  const sent = archive(Object.entries({ ...FILES, "package/VERSION": version }).map(([path, content]) => ({ path, content })));
  expect((await ask(on, "PUT", `${R}/${SHOP}/files/${sent.digest}`, { as: on.root, body: sent.bytes })).status).toBeLessThan(202);
  expect((await ask(on, "PUT", `${R}/${SHOP}/${version}`, { as: on.root, body: { kind: "fnet.flow", files: { build: sent.digest } } })).status).toBe(201);
  const said = await ask(on, "PUT", `${R}/${SHOP}/${version}/runs`, { as: on.root, body: { runs: true, file, flows } });
  expect([version, said.status, said.body.error]).toEqual([version, 200, undefined]);
}

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];
/** An address of the host that runs a flow, with every method unless some are said. */
async function address(on: Server, name: string, flow: string, more: Record<string, unknown> = {}, parent: Id = on.host): Promise<Id> {
  const made = await ask(on, "POST", A, { as: on.root, body: { parent_id: parent, doc: { name, type: "gateway.address", serves: { flow: { of: SHOP, version: "1.0.0", flow, methods: METHODS, ...more } } } } });
  expect([name, made.status, made.body.error]).toEqual([name, 201, undefined]);
  return made.body.id;
}

/** A request to an address of the host, as a visitor makes it. */
const run = (on: Server, path: string, more: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Answer> => ask(on, more.method ?? "POST", path, { name: "api.localhost", body: more.body ?? (more.method === undefined || ["POST", "PUT", "PATCH"].includes(more.method) ? {} : undefined), headers: more.headers });
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** Waits until something holds, for at most so long. */
async function until(holds: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (holds()) return true;
    await Bun.sleep(20);
  }
  return holds();
}

let main: Server;

beforeAll(async () => {
  main = await served();
  for (const flow of FLOWS) await address(main, flow, flow);
});

afterAll(async () => {
  await main.atom.stop();
});

beforeEach(() => {
  ahead = 0;
});

describe("flows: a request runs the flow once (F7)", () => {
  test("F7 F9 the body's JSON object is the params, and the answer is what the flow returned, as JSON that nothing keeps", async () => {
    const answer = await run(main, "/echo", { body: { items: ["tea"], n: 1, deep: { a: [null] } } });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ params: { items: ["tea"], n: 1, deep: { a: [null] } }, request: { method: "POST", path: [], query: {} }, keys: ["request", "run", "secret", "signal", "wait"], signal: true, secret: true });
    expect([answer.headers.get("content-type"), answer.headers.get("cache-control"), answer.headers.get("x-content-type-options")]).toEqual(["application/json", "no-store", "nosniff"]);
    // GW3: no answer under a host says what other origins may read.
    expect([...answer.headers.keys()].filter(name => name.startsWith("access-control"))).toEqual([]);
    // Each run is an engine of its own, in one process: what the file keeps for itself between runs is shared.
    const first = (await run(main, "/count")).body;
    const second = (await run(main, "/count")).body;
    expect([second.count, second.pid]).toEqual([first.count + 1, first.pid]);
    expect((await run(main, "/where")).body.pid).toBe(first.pid);
    expect(main.atom.flows.size()).toBe(1);
  });

  test("AG7 AG8 AG9 F13: an agent's run is held by a new agent's { run }: 202 waiting held_call before anything is run", async () => {
    const before = (await run(main, "/count")).body.count;
    // an agent of root that keeps no hold rules Atom can read holds as a new agent does
    const held = await ask(main, "POST", "/count", { name: "api.localhost", as: main.root, body: {}, headers: { "x-test-agent": "no-such-agent" } });
    expect([held.status, held.body]).toMatchObject([202, { status: "waiting", held_call: { id: expect.any(String), until: expect.any(String) } }]);
    // F13: what is refused before it is held still is: a browser's request from elsewhere
    const elsewhere = await ask(main, "POST", "/count", { name: "api.localhost", as: main.root, body: {}, headers: { "x-test-agent": "no-such-agent", origin: "https://elsewhere.example", "sec-fetch-site": "cross-site" } });
    expect(elsewhere.status).toBe(403);
    expect(elsewhere.body.error).not.toBe("permission.denied");
    // nothing ran: the next run counts one more than before
    expect((await run(main, "/count")).body.count).toBe(before + 1);
  });

  test("F13 A28 a token that ended while its request came runs nothing", async () => {
    const before = (await run(main, "/count")).body.count;
    const { atom: token } = await main.kernel.transaction(tx => makeToken(tx, main.root, { label: "runs", permissions: ["address.open"], atoms: null, days: 1 }));
    const asked = () => ask(main, "POST", "/count", { name: "api.localhost", as: main.root, body: {}, headers: { "x-test-token": token.id } });
    expect((await asked()).body.count).toBe(before + 1);
    await main.kernel.transaction(tx => endToken(tx, token, "ended by its user"));
    const ended = await asked();
    expect([ended.status, ended.body]).toEqual([401, { error: "token.ended" }]);
    expect((await run(main, "/count")).body.count).toBe(before + 2);
  });

  test("F7 the methods are those the address says; a GET and a DELETE have no body that is read, and the params are {}", async () => {
    for (const method of METHODS) {
      const answer = await run(main, "/echo", { method, body: ["POST", "PUT", "PATCH"].includes(method) ? { a: method } : undefined });
      expect([method, answer.status, answer.body.params, answer.body.request.method]).toEqual([method, 200, ["POST", "PUT", "PATCH"].includes(method) ? { a: method } : {}, method]);
    }
    // A body sent with a DELETE is not read, whatever it is.
    const sent = await ask(main, "DELETE", "/echo", { name: "api.localhost", body: "not json", headers: { "content-type": "text/plain" } });
    expect([sent.status, sent.body.params]).toEqual([200, {}]);
    // Another method is refused, with those it has: `POST` alone where none are said.
    await address(main, "posted", "echo", { methods: undefined });
    await address(main, "read", "echo", { methods: ["GET", "DELETE"] });
    for (const [path, method, allow] of [["/posted", "GET", "POST"], ["/posted", "PUT", "POST"], ["/read", "POST", "GET, DELETE"], ["/echo", "HEAD", "GET, POST, PUT, PATCH, DELETE"], ["/echo", "OPTIONS", "GET, POST, PUT, PATCH, DELETE"]] as const) {
      const answer = await run(main, path, { method, body: method === "POST" || method === "PUT" ? {} : undefined });
      expect([path, method, answer.status, method === "HEAD" ? null : answer.body, answer.headers.get("allow")]).toEqual([path, method, 405, method === "HEAD" ? null : { error: "method.unknown" }, allow]);
    }
    expect((await run(main, "/posted")).status).toBe(200);
    expect((await run(main, "/read", { method: "GET" })).status).toBe(200);
  });

  test("F7 W9 a body is a JSON object of at most 64 KiB, said as application/json", async () => {
    const invalid = [400, { error: "input.invalid" }];
    for (const [body, type] of [["[1]", "application/json"], ['"text"', "application/json"], ["null", "application/json"], ["{", "application/json"], ['{"a":1}', "text/plain"], ['{"a":1}', "application/x-www-form-urlencoded"], ["a=1", "application/x-www-form-urlencoded"]] as const) {
      const answer = await ask(main, "POST", "/echo", { name: "api.localhost", body, headers: { "content-type": type } });
      expect([body, type, answer.status, answer.body]).toEqual([body, type, ...invalid]);
    }
    // No Content-Type at all.
    const bare = await fetch(`http://127.0.0.1:${main.atom.port}/echo`, { method: "POST", headers: { host: `api.localhost:${main.atom.port}`, "content-type": "" }, body: "{}" });
    expect(bare.status).toBe(400);
    const most = { fill: "x".repeat(64 * 1024 - 11) };
    expect(JSON.stringify(most).length).toBe(64 * 1024);
    expect((await run(main, "/echo", { body: most })).status).toBe(200);
    const more = await run(main, "/echo", { body: { fill: "x".repeat(64 * 1024 - 10) } });
    expect([more.status, more.body]).toEqual([413, { error: "request.too_large" }]);
  });

  test("F7 GW5 what is left of the path is told to the flow as it reads: at most 32 parts, a / at its end adding none", async () => {
    expect((await run(main, "/echo/orders/42")).body.request.path).toEqual(["orders", "42"]);
    expect((await run(main, "/echo/")).body.request.path).toEqual([]);
    expect((await run(main, "/echo/a/")).body.request.path).toEqual(["a"]);
    expect((await run(main, "/echo/a%20b/%C3%BC/x%2Fy")).status).toBe(404);
    expect((await run(main, "/echo/a%20b/%C3%BC")).body.request.path).toEqual(["a b", "ü"]);
    const deep = (n: number) => `/echo/${Array.from({ length: n }, (_, i) => `p${i}`).join("/")}`;
    expect((await run(main, deep(31))).body.request.path.length).toBe(31);
    // A part that is none (GW5), and an empty one in the middle.
    for (const path of ["/echo/a//b", "/echo/%00", "/echo/a%5Cb", `/echo/${"x".repeat(256)}`, "/echo/%E0%A4%A"]) expect([path, (await run(main, path)).status, (await run(main, path)).body]).toEqual([path, 404, { error: "address.unknown" }]);
    expect(pathOf(Array.from({ length: 32 }, () => "a"))?.length).toBe(32);
    expect(pathOf(Array.from({ length: 33 }, () => "a"))).toBeNull();
    expect(pathOf([...Array.from({ length: 32 }, () => "a"), ""])?.length).toBe(32);
    expect(pathOf(["a", "", ""])).toBeNull();
    expect(pathOf([""])).toEqual([]);
    expect(pathOf([])).toEqual([]);
  });

  test("F7 the query is told as an object of texts: at most 64 names, each once, of 1 to 256 bytes, with a value of at most 1,024", async () => {
    expect((await run(main, "/echo?a=1&b=two%20words&c=&d")).body.request.query).toEqual({ a: "1", b: "two words", c: "", d: "" });
    expect((await run(main, "/echo/x?a=1", { method: "GET" })).body.request).toEqual({ method: "GET", path: ["x"], query: { a: "1" } });
    const invalid = [400, { error: "input.invalid" }];
    const names = (n: number) => Array.from({ length: n }, (_, i) => `n${i}=1`).join("&");
    expect(Object.keys((await run(main, `/echo?${names(64)}`)).body.request.query).length).toBe(64);
    for (const query of [names(65), "a=1&a=2", "a=1&b=2&a=1", "=1", `${"n".repeat(257)}=1`, `a=${"v".repeat(1025)}`, `${"ü".repeat(129)}=1`, `a=${"ü".repeat(513)}`]) {
      const answer = await run(main, `/echo?${query}`);
      expect([query.slice(0, 40), answer.status, answer.body]).toEqual([query.slice(0, 40), ...invalid]);
    }
    expect((await run(main, `/echo?${"n".repeat(256)}=${"v".repeat(1024)}`)).status).toBe(200);
    expect((await run(main, `/echo?${"ü".repeat(128)}=${"ü".repeat(512)}`)).status).toBe(200);
    expect(queryOf("")).toEqual({});
    // A name such as __proto__ is a name like any other, in the query and in the params: nothing is written into what every object shares.
    const proto = await ask(main, "POST", "/proto?__proto__=q", { name: "api.localhost", body: '{"__proto__":{"polluted":true}}', headers: { "content-type": "application/json" } });
    expect(proto.body).toEqual({ own: true, query: true });
    expect(Object.hasOwn(queryOf("?__proto__=q"), "__proto__")).toBe(true);
  });
});

describe("flows: where a request may come from (F8)", () => {
  test("F8 a browser's request from elsewhere is refused before anything is run, with any method", async () => {
    const port = main.atom.port;
    const own = `http://api.localhost:${port}`;
    const forged = [403, { error: "request.forged" }];
    const from = (headers: Record<string, string>, method = "POST") => run(main, "/count", { method, headers }).then(answer => [answer.status, answer.status === 200 ? "ran" : answer.body]);
    const before = (await run(main, "/count")).body.count;
    // `Origin` first: another site, a host beside this one, another port, one that names no origin, one that is none.
    for (const origin of ["https://elsewhere.example", `http://other.localhost:${port}`, `http://api.localhost:${port + 1}`, "http://api.localhost", "null", "not an origin", `${own}/path`, `ftp://api.localhost:${port}`]) {
      for (const method of ["POST", "GET", "DELETE"]) expect([origin, method, ...(await from({ origin }, method))]).toEqual([origin, method, ...forged]);
    }
    // It is `Origin` that is read where there is one, whatever `Sec-Fetch-Site` says.
    expect(await from({ origin: "https://elsewhere.example", "sec-fetch-site": "same-origin" })).toEqual(forged);
    expect(await from({ origin: own, "sec-fetch-site": "cross-site" })).toEqual([200, "ran"]);
    // Without one, `Sec-Fetch-Site`: this origin, or what the user did themselves.
    for (const site of ["cross-site", "same-site", "anything"]) expect([site, ...(await from({ "sec-fetch-site": site }, "GET"))]).toEqual([site, ...forged]);
    for (const site of ["same-origin", "none"]) expect([site, ...(await from({ "sec-fetch-site": site }, "GET"))]).toEqual([site, 200, "ran"]);
    // The host's own origin, and a request that says neither: a program's.
    expect(await from({ origin: own })).toEqual([200, "ran"]);
    expect(await from({})).toEqual([200, "ran"]);
    // Nothing was run by what was refused: five ran.
    expect((await run(main, "/count")).body.count).toBe(before + 6);
    // Refused before the method is asked, and before the path: an address that takes no GET says 403 to another site, not 405.
    expect((await run(main, "/posted", { method: "GET", headers: { origin: "https://elsewhere.example" } })).status).toBe(403);
    expect((await run(main, "/echo/a//b", { headers: { origin: "https://elsewhere.example" } })).status).toBe(403);
    // No answer says what another origin may read.
    const refused = await run(main, "/count", { headers: { origin: "https://elsewhere.example" } });
    expect([...refused.headers.keys()].filter(name => name.startsWith("access-control") || name === "vary")).toEqual([]);
  });

  test("F8 the name and the port are those of Host, a port left off being its scheme's own; the scheme is https where Atom holds a certificate", () => {
    const asked = (host: string, headers: Record<string, string>, tls = false) => fromElsewhere(new Request("http://x/", { headers: { host, ...headers } }), tls);
    // A port left off is the scheme's own, in `Origin` and in `Host`.
    expect(asked("api.example.com", { origin: "https://api.example.com" })).toBe(false);
    expect(asked("api.example.com", { origin: "http://api.example.com" })).toBe(false);
    expect(asked("api.example.com:443", { origin: "https://api.example.com" })).toBe(false);
    expect(asked("api.example.com:80", { origin: "http://api.example.com" })).toBe(false);
    // An origin is read as a browser writes one: it writes no port that is its scheme's own.
    expect(asked("api.example.com", { origin: "https://api.example.com:443" })).toBe(true);
    expect(asked("api.example.com", { origin: "HTTPS://API.EXAMPLE.COM" })).toBe(true);
    expect(asked("api.example.com:8443", { origin: "https://api.example.com:8443" })).toBe(false);
    expect(asked("API.Example.com", { origin: "https://api.example.com" })).toBe(false);
    expect(asked("api.example.com:443", { origin: "http://api.example.com" })).toBe(true);
    expect(asked("api.example.com", { origin: "https://api.example.com:8443" })).toBe(true);
    expect(asked("api.example.com:8443", { origin: "https://api.example.com" })).toBe(true);
    expect(asked("api.example.com", { origin: "https://api.example.com.evil.test" })).toBe(true);
    expect(asked("api.example.com", { origin: "https://evil.test/api.example.com" })).toBe(true);
    // Where Atom holds a certificate itself, a page of plain http under the same name is elsewhere.
    expect(asked("api.example.com", { origin: "http://api.example.com" }, true)).toBe(true);
    expect(asked("api.example.com", { origin: "https://api.example.com" }, true)).toBe(false);
    expect(asked("api.example.com", {}, true)).toBe(false);
    expect(asked("api.example.com", { "sec-fetch-site": "none" }, true)).toBe(false);
  });
});

describe("flows: what a run is answered (F9)", () => {
  test("F9 nothing is 204; a value is what JSON writes of it; what JSON cannot write, or more than 1 MiB of it, is 502 flow.failed", async () => {
    const nothing = await run(main, "/nothing");
    expect([nothing.status, nothing.text, nothing.headers.get("cache-control"), nothing.headers.get("content-type")]).toEqual([204, "", "no-store", null]);
    const nil = await run(main, "/nil");
    expect([nil.status, nil.text]).toEqual([200, "null"]);
    const failed = [502, { error: "flow.failed" }];
    for (const flow of ["bigint", "cycle", "fn"]) expect([flow, ...(await run(main, `/${flow}`).then(a => [a.status, a.body]))]).toEqual([flow, ...failed]);
    // As JSON writes it: a text of n characters is n + 2 bytes.
    const most = await run(main, "/long", { body: { length: LONGEST - 2 } });
    expect([most.status, most.text.length]).toEqual([200, LONGEST]);
    const pid = (await run(main, "/count")).body.pid;
    expect(await run(main, "/long", { body: { length: LONGEST - 1 } }).then(a => [a.status, a.body])).toEqual(failed);
    // F12: its length is kept by Atom's caller, inside the process: the value never came to Atom, and the process goes on.
    expect((await run(main, "/count")).body.pid).toBe(pid);
  });

  test("F9 a failure that says one of six statuses is answered with it and its name; any other is 502 flow.failed, with nothing of what it said", async () => {
    for (const status of [400, 403, 404, 409, 410, 422]) {
      const answer = await run(main, "/refuse", { body: { status, name: "item.unknown", code: "NOT_ON_MENU" } });
      expect([status, answer.status, answer.body, answer.headers.get("content-type"), answer.headers.get("cache-control")]).toEqual([status, status, { error: "flow.refused", name: "item.unknown" }, "application/json", "no-store"]);
    }
    // A name that is not 1 to 64 of a to z, digits, `.`, `_` and `-` is left out: so no name of Atom's own is said in another shape.
    for (const name of ["Error", "", "has space", "x".repeat(65), "ünï", 7, null, undefined, "a/b"]) {
      const answer = await run(main, "/refuse", { body: { status: 404, ...(name === undefined ? {} : { name }) } });
      expect([name, answer.status, answer.body]).toEqual([name, 404, { error: "flow.refused" }]);
    }
    expect((await run(main, "/refuse", { body: { status: 422, name: "a-b_c.9" } })).body).toEqual({ error: "flow.refused", name: "a-b_c.9" });
    expect((await run(main, "/refuse", { body: { status: 409, name: "x".repeat(64) } })).body).toEqual({ error: "flow.refused", name: "x".repeat(64) });
    // Any other status, or none, and what is no failure at all.
    const failed = [502, { error: "flow.failed" }];
    for (const status of [401, 500, 502, 200, 418, "404", 404.5, null]) expect([status, ...(await run(main, "/refuse", { body: { status, name: "address.unknown" } }).then(a => [a.status, a.body]))]).toEqual([status, ...failed]);
    for (const flow of ["fail", "text"]) expect([flow, ...(await run(main, `/${flow}`).then(a => [a.status, a.body]))]).toEqual([flow, ...failed]);
    // An engine that cannot be made for a run is that run's failure, with the status it says.
    expect(await run(main, "/echo?construct=throws").then(a => [a.status, a.body])).toEqual([404, { error: "flow.refused", name: "not.made" }]);
    // Nothing a failure said reaches the answer or the log.
    const all = await Promise.all([run(main, "/fail"), run(main, "/refuse", { body: { status: 404 } }), run(main, "/refuse", { body: { status: 500 } })]);
    expect(all.some(answer => answer.text.includes("secret"))).toBe(false);
  });

  test("F9 a file that has no flow of the name asked is 502 flow.unloadable, and its process goes on", async () => {
    const pid = (await run(main, "/count")).body.pid;
    for (const flow of ["missing", "norun", "none"]) expect([flow, ...(await run(main, `/${flow}`).then(a => [a.status, a.body]))]).toEqual([flow, 502, { error: "flow.unloadable" }]);
    expect((await run(main, "/count")).body.pid).toBe(pid);
  });

  test("F14 what is an answer is not logged", () => {
    expect(lines.filter(line => line.includes("failed") || line.includes("secret"))).toEqual([]);
  });
});

describe("flows: the process (F5, F6)", () => {
  test("F5 it is started in a folder of its own, with none of Atom's environment, nothing to read, and its output thrown away", async () => {
    const where = (await run(main, "/where")).body;
    // That folder is its home and where it starts; only the account can open it.
    expect(where.env).toEqual(["BUN_BE_BUN", "BUN_RUNTIME_TRANSPILER_CACHE_PATH", "HOME"]);
    expect([where.home, where.mode]).toEqual([where.cwd, 0o700]);
    expect(where.files).toEqual(["bunfig.toml", "caller.mjs", "flow.js", "package.json", "tsconfig.json"]);
    for (const name of where.files) expect([name, statSync(join(where.cwd, name)).mode & 0o777]).toEqual([name, 0o600]);
    for (const [name, content] of [["bunfig.toml", ""], ["package.json", "{}"], ["tsconfig.json", "{}"]]) expect(await Bun.file(join(where.cwd, name!)).text()).toBe(content!);
    // For a store in memory it lies in the system's folder for such things.
    expect(where.cwd.startsWith(join(tmpdir(), "atom-running-")) || where.cwd.includes("/atom-running-")).toBe(true);
    // It is started with Atom's caller and the file, and nothing else is said to it; nothing is there to read.
    expect([where.argv, where.input]).toEqual([3, ""]);
    expect((await run(main, "/print")).body).toBe("printed");
    expect(alive(where.pid)).toBe(true);
    // Nothing is fetched or installed: a package the file names only as it runs, and that is not there, is not found, though it is one a registry has.
    const began = Date.now();
    expect(await run(main, "/load", { body: { name: "left-pad" } }).then(a => [a.status, a.body])).toEqual([502, { error: "flow.failed" }]);
    expect(Date.now() - began).toBeLessThan(900);
    expect((await run(main, "/load", { body: { name: "node:fs" } })).body).toBe("loaded");
  });

  test("F6 a process whose Atom is gone ends itself when it next has nothing on its way; one in the middle of a run goes on to its end", async () => {
    // Atom's caller, started as Atom starts it, by a parent that lets go of it as an Atom that is gone does.
    const folder = mkdtempSync(join(tmpdir(), "atom-caller-test-"));
    const all: { kill(signal: "SIGKILL"): void }[] = [];
    try {
      writeFileSync(join(folder, "caller.mjs"), await Bun.file(join(import.meta.dir, "flows", "caller.mjs")).text());
      // A file that keeps something going by itself, as one that listens or counts time does: it would not end for having nothing left to do.
      writeFileSync(join(folder, "flow.js"), "setInterval(() => {}, 1000);\nexport default class Engine { flow() { return { run: async params => { await new Promise(resolve => setTimeout(resolve, params.ms)); return params.ms; } }; } }\n");
      const started = () => {
        const heard: unknown[] = [];
        const child = spawn([process.execPath, "--no-install", "--no-env-file", join(folder, "caller.mjs"), join(folder, "flow.js")], { cwd: folder, env: {}, stdin: "ignore", stdout: "ignore", stderr: "ignore", serialization: "json", ipc: message => void heard.push(message) });
        all.push(child);
        return { child, heard };
      };
      // With nothing on its way, it ends at once.
      const idle = started();
      expect(await until(() => idle.heard.length === 1)).toBe(true);
      expect(idle.heard).toEqual([{ ready: true }]);
      idle.child.disconnect();
      expect(await Promise.race([idle.child.exited, Bun.sleep(2000).then(() => "still there")])).toBe(0);
      // In the middle of a run, it goes on to that run's end, and ends then.
      const busy = started();
      expect(await until(() => busy.heard.length === 1)).toBe(true);
      busy.child.send({ id: 1, flow: "any", params: { ms: 600 }, request: { method: "POST", path: [], query: {} } });
      await Bun.sleep(100);
      const let_go = Date.now();
      busy.child.disconnect();
      expect(await Promise.race([busy.child.exited, Bun.sleep(3000).then(() => "still there")])).toBe(0);
      expect(Date.now() - let_go).toBeGreaterThanOrEqual(400);
      // While its Atom is there, it stays: it does not end for having nothing to do.
      const kept = started();
      expect(await until(() => kept.heard.length === 1)).toBe(true);
      expect(await Promise.race([kept.child.exited, Bun.sleep(400).then(() => "still there")])).toBe("still there");
    } finally {
      // Whatever this test started is ended with it, where it failed too.
      for (const child of all) child.kill("SIGKILL");
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("F6 no run asked of it for five minutes ends it, with its folder; a run asked in time keeps it", async () => {
    const where = (await run(main, "/where")).body;
    ahead = IDLE_MS - 1000;
    await main.atom.flows.look();
    expect((await run(main, "/count")).body.pid).toBe(where.pid);
    // Counted from the run asked last.
    ahead += IDLE_MS - 1000;
    await main.atom.flows.look();
    expect(alive(where.pid)).toBe(true);
    ahead += 1000;
    await main.atom.flows.look();
    expect(main.atom.flows.size()).toBe(0);
    expect(await until(() => !alive(where.pid) && !existsSync(where.cwd))).toBe(true);
    // The next request starts one anew, and what the file kept went with the one before.
    const again = (await run(main, "/count")).body;
    expect([again.count, again.pid !== where.pid]).toEqual([1, true]);
  });

  test("F6 ending a process ends its group: what it started itself goes with it, when it ended by itself too", async () => {
    const made = (await run(main, "/child")).body;
    expect([alive(made.self), alive(made.child)]).toEqual([true, true]);
    ahead = IDLE_MS;
    await main.atom.flows.look();
    expect(await until(() => !alive(made.self) && !alive(made.child))).toBe(true);
    ahead = 0;
    // A process that ends by itself leaves nothing running either.
    const again = (await run(main, "/child")).body;
    expect([alive(again.self), alive(again.child)]).toEqual([true, true]);
    expect((await run(main, "/exit")).status).toBe(502);
    expect(await until(() => !alive(again.self) && !alive(again.child))).toBe(true);
  });

  test("F6 F4 it is ended when no version that may run says its archive and its file any more", async () => {
    const one = await served();
    try {
      await address(one, "count", "count");
      const said = (version: string, body: Record<string, unknown>, what = "runs") => ask(one, "PUT", `${R}/${SHOP}/${version}/${what}`, { as: one.root, body });
      const started = async () => (await run(one, "/count")).body.pid as number;
      const ended = async (pid: number) => {
        await one.atom.flows.look();
        return (await until(() => !alive(pid))) && one.atom.flows.size() === 0;
      };
      // While its version may run, a look leaves it.
      let pid = await started();
      await one.atom.flows.look();
      expect([alive(pid), one.atom.flows.size()]).toEqual([true, 1]);
      // Its `runs` is taken back.
      await said("1.0.0", { runs: false });
      expect(await ended(pid)).toBe(true);
      expect((await run(one, "/count")).status).toBe(404);
      // Said of another file: the process of the first is ended, and the address runs the other.
      await said("1.0.0", { runs: true, file: FILE, flows: FLOWS });
      pid = await started();
      await said("1.0.0", { runs: true, file: "package/second.js", flows: FLOWS });
      expect(await ended(pid)).toBe(true);
      expect(typeof (await run(one, "/count")).body.second).toBe("number");
      await said("1.0.0", { runs: true, file: FILE, flows: FLOWS });
      await one.atom.flows.look();
      // Its version is taken back, and put back.
      pid = await started();
      await said("1.0.0", { yanked: true }, "yanked");
      expect(await ended(pid)).toBe(true);
      await said("1.0.0", { yanked: false }, "yanked");
      // The one who said it is no administrator any more.
      pid = await started();
      const member = (await one.kernel.child((await one.kernel.byUrn("group/administrators/members"))!.id, one.root))!;
      await one.kernel.remove(member.id);
      expect(await ended(pid)).toBe(true);
      await one.kernel.create({ parent_id: member.parent_id!, doc: member.doc });
      // Its version is withdrawn.
      pid = await started();
      await said("1.0.0", { withdrawn: true }, "withdrawn");
      expect(await ended(pid)).toBe(true);
      expect((await run(one, "/count")).status).toBe(404);
    } finally {
      await one.atom.stop();
    }
  });

  test("F6 Atom looks at its processes by itself, every ten seconds: nobody has to ask", async () => {
    expect(LOOK_MS).toBe(10_000);
    // The same look, taken ten times a second for this test.
    const one = await served({}, null, 100);
    try {
      await address(one, "count", "count");
      const pid = (await run(one, "/count")).body.pid;
      await Bun.sleep(400);
      expect(alive(pid)).toBe(true);
      expect((await ask(one, "PUT", `${R}/${SHOP}/1.0.0/runs`, { as: one.root, body: { runs: false } })).status).toBe(200);
      expect(await until(() => !alive(pid) && one.atom.flows.size() === 0, 2000)).toBe(true);
    } finally {
      await one.atom.stop();
    }
  });

  test("F4 F6 what may run no more starts nothing: it is asked again after the request's body was read, and once the file loaded", async () => {
    const one = await served({ AVIOOS_FLOW_SECONDS: "5" });
    try {
      await address(one, "count", "count");
      const taken = (runs: boolean) => ask(one, "PUT", `${R}/${SHOP}/1.0.0/runs`, { as: one.root, body: runs ? { runs: true, file: FILE, flows: FLOWS } : { runs: false } });
      // A request whose body comes slowly: what it asks may run when it is asked, and no more when its body is whole.
      const slowly = (meanwhile: () => Promise<unknown>) =>
        new Promise<string>((resolve, reject) => {
          const socket = connect(one.atom.port, "127.0.0.1");
          let got = "";
          socket.on("connect", async () => {
            socket.write(`POST /count HTTP/1.1\r\nHost: api.localhost:${one.atom.port}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{`);
            await Bun.sleep(300);
            await meanwhile();
            socket.write("}");
          });
          socket.on("data", piece => (got += piece.toString("latin1")));
          socket.on("error", reject);
          socket.on("close", () => resolve(`${got.split(" ")[1]} ${got.slice(got.indexOf("\r\n\r\n") + 4)}`));
        });
      const gone = '404 {"error":"address.unknown"}';
      // Nothing changed meanwhile: it runs.
      expect(await slowly(async () => {})).toBe(`200 {"count":1,"pid":${(await run(one, "/count")).body.pid}}`);
      await one.atom.flows.look();
      ahead = IDLE_MS;
      await one.atom.flows.look();
      ahead = 0;
      expect(await until(() => one.atom.flows.size() === 0)).toBe(true);
      // The version's `runs` is taken back.
      expect(await slowly(async () => expect((await taken(false)).status).toBe(200))).toBe(gone);
      expect(one.atom.flows.size()).toBe(0);
      expect((await taken(true)).status).toBe(200);
      // `runs` is said again without that flow: it is asked as it was asked at first, of everything that made it run.
      const without = () => ask(one, "PUT", `${R}/${SHOP}/1.0.0/runs`, { as: one.root, body: { runs: true, file: FILE, flows: FLOWS.filter(flow => flow !== "count") } });
      expect(await slowly(async () => expect((await without()).status).toBe(200))).toBe(gone);
      expect((await taken(true)).status).toBe(200);
      // The address is made to run another flow, and then removed.
      const id = (await one.kernel.child(one.host, "count"))!.id;
      const doc = (await one.kernel.get(id))!.doc;
      const other = { ...doc, serves: { flow: { of: SHOP, version: "1.0.0", flow: "echo", methods: METHODS } } };
      expect(await slowly(async () => expect((await ask(one, "PATCH", `${A}/${id}`, { as: one.root, body: { doc: other } })).status).toBe(200))).toBe(gone);
      expect((await ask(one, "PATCH", `${A}/${id}`, { as: one.root, body: { doc } })).status).toBe(200);
      expect(await slowly(async () => expect((await ask(one, "DELETE", `${A}/${id}`, { as: one.root })).status).toBe(200))).toBe(gone);
      await address(one, "count", "count");
      // The one who wrote the address is no administrator any more.
      const member = (await one.kernel.child((await one.kernel.byUrn("group/administrators/members"))!.id, one.root))!;
      expect(await slowly(async () => void (await one.kernel.remove(member.id)))).toBe(gone);
      await one.kernel.create({ parent_id: member.parent_id!, doc: member.doc });
      // Nothing was started for any of them.
      expect(one.atom.flows.size()).toBe(0);
      // Taken back while its file is unpacked and loaded: the process that was started is sent no run, and the next look ends it.
      expect((await taken(true)).status).toBe(200);
      const of = one.atom.unpacked.of;
      one.atom.unpacked.of = async (digest, owner) => {
        expect((await taken(false)).status).toBe(200);
        return of(digest, owner);
      };
      try {
        expect(await run(one, "/count").then(a => [a.status, a.body])).toEqual([404, { error: "address.unknown" }]);
      } finally {
        one.atom.unpacked.of = of;
      }
      await one.atom.flows.look();
      expect(await until(() => one.atom.flows.size() === 0)).toBe(true);
      // Let run again, it runs.
      expect((await taken(true)).status).toBe(200);
      expect((await run(one, "/count")).body.count).toBe(1);
    } finally {
      await one.atom.stop();
    }
  });

  test("F6 there are at most as many processes as the settings say: one more takes the place of the one asked longest ago that has no run on its way", async () => {
    const two = await served({ AVIOOS_FLOWS: "2", AVIOOS_FLOW_SECONDS: "5" });
    try {
      await publish(two, "2.0.0", "package/second.js");
      await publish(two, "3.0.0", "package/third.js");
      await address(two, "first", "count");
      await address(two, "wait", "wait");
      await address(two, "second", "count", { version: "2.0.0" });
      await address(two, "third", "count", { version: "3.0.0" });
      const first = (await run(two, "/first")).body.pid;
      const second = (await run(two, "/second")).body.second;
      expect(two.atom.flows.size()).toBe(2);
      // The first was asked longest ago: the third takes its place.
      const third = (await run(two, "/third")).body.third;
      expect(two.atom.flows.size()).toBe(2);
      expect(await until(() => !alive(first))).toBe(true);
      expect([alive(second), alive(third)]).toEqual([true, true]);
      // Asked again, the first is started anew, in the place of the second, which was asked longest ago then.
      const again = (await run(two, "/first")).body;
      expect([again.count, again.pid !== first]).toEqual([1, true]);
      expect(await until(() => !alive(second))).toBe(true);
      // One that has a run on its way keeps its place: the other gives its own.
      const waiting = run(two, "/wait", { body: { ms: 600 } });
      await Bun.sleep(100);
      expect(typeof (await run(two, "/second")).body.second).toBe("number");
      expect(await until(() => !alive(third))).toBe(true);
      expect(alive(again.pid)).toBe(true);
      // Where each has a run on its way, one more is 429 flow.busy.
      await address(two, "second-wait", "wait", { version: "2.0.0" });
      const other = run(two, "/second-wait", { body: { ms: 600 } });
      await Bun.sleep(100);
      const busy = await run(two, "/third");
      expect([busy.status, busy.body, busy.headers.get("retry-after")]).toEqual([429, { error: "flow.busy", wait: 1 }, "1"]);
      expect([(await waiting).status, (await other).status]).toEqual([200, 200]);
      expect((await run(two, "/third")).status).toBe(200);
    } finally {
      await two.atom.stop();
    }
  });

  test("F6 when Atom stops, every process is ended, and the folder of a store in memory goes", async () => {
    const one = await served();
    await address(one, "where", "where");
    await address(one, "child", "child");
    const where = (await run(one, "/where")).body;
    const made = (await run(one, "/child")).body;
    const root = join(where.cwd, "..");
    expect([alive(where.pid), alive(made.child), existsSync(root)]).toEqual([true, true, true]);
    await one.atom.stop();
    // What a process started itself is ended with it; the system takes a moment to take it away.
    expect(await until(() => !alive(where.pid) && !alive(made.child))).toBe(true);
    expect(existsSync(root)).toBe(false);
  });

  test("F6 F10 a process that takes its time to end holds nobody up: the runs on their way in it fail at once, its place is given up, and Atom waits for it as it stops", async () => {
    const one = await served({ AVIOOS_FLOWS: "1" }, null, undefined, 2500);
    for (const flow of ["stubborn", "wait", "count"]) await address(one, flow, flow);
    const pid = (await run(one, "/stubborn")).body.pid as number;
    // The first is over its second, is told to stop, does not, and ends the process a second later: with it the one that came after.
    const began = performance.now();
    const over = run(one, "/wait", { body: { ms: 60_000 } });
    await Bun.sleep(1500);
    const beside = run(one, "/wait", { body: { ms: 900 } });
    expect((await over).status).toBe(504);
    expect([(await beside).status, (await beside).body]).toEqual([502, { error: "flow.failed" }]);
    expect(performance.now() - began).toBeLessThan(3500);
    expect(alive(pid)).toBe(true);
    // The one place there is (AVIOOS_FLOWS) is another process's already.
    const next = (await run(one, "/count")).body;
    expect([next.count, next.pid === pid, alive(pid)]).toEqual([1, false, true]);
    await one.atom.stop();
    expect([alive(pid), alive(next.pid)]).toEqual([false, false]);
  });

  test("F6 so many are on their way out as there may be processes, and one Atom ends as it stops has its time too", async () => {
    const folder = mkdtempSync(join(tmpdir(), "atom-flows-end-"));
    const one = await served({ AVIOOS_FLOWS: "1" }, null, undefined, 4000);
    try {
      for (const flow of ["stubborn", "orderly"]) await address(one, flow, flow);
      const idle = async () => {
        ahead += IDLE_MS;
        await one.atom.flows.look();
      };
      const first = (await run(one, "/stubborn")).body.pid as number;
      await idle();
      expect(alive(first)).toBe(true);
      const second = (await run(one, "/stubborn")).body.pid as number;
      await idle();
      expect(await until(() => !alive(first), 2000)).toBe(true);
      expect(alive(second)).toBe(true);
      const mark = join(folder, "ended");
      expect((await run(one, "/orderly", { body: { mark } })).status).toBe(200);
      expect(existsSync(mark)).toBe(false);
      await one.atom.stop();
      expect([existsSync(mark), alive(second)]).toEqual([true, false]);
    } finally {
      await one.atom.stop();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("F5 G21 with a folder of archives, the processes' folders lie in its running; what a crash left there for more than an hour goes at a start", async () => {
    const files = mkdtempSync(join(tmpdir(), "atom-flows-test-"));
    try {
      // What two crashes left: one long ago, one just now, which may be another Atom's on the same store.
      const running = join(files, "running");
      mkdirSync(join(running, "left-long-ago"), { recursive: true });
      mkdirSync(join(running, "left-just-now"));
      const long = new Date(Date.now() - LEFT_MS - 60_000);
      utimesSync(join(running, "left-long-ago"), long, long);
      const one = await served({}, files);
      try {
        expect(readdirSync(running)).toEqual(["left-just-now"]);
        await address(one, "where", "where");
        const where = (await run(one, "/where")).body;
        expect(join(where.cwd, "..")).toBe(realpathSync(running));
        expect(readdirSync(running).sort()).toEqual([where.cwd.slice(where.cwd.lastIndexOf("/") + 1), "left-just-now"].sort());
        expect(statSync(running).mode & 0o777).toBe(0o700);
        // A folder a process lives in is touched at every look: it is no leftover, however long the process lives.
        const old = new Date(Date.now() - LEFT_MS - 60_000);
        utimesSync(where.cwd, old, old);
        await one.atom.flows.look();
        expect(Date.now() - statSync(where.cwd).mtimeMs).toBeLessThan(60_000);
        // F14: a process that cannot be started at all is a failure of Atom's own: 500, and logged. (The system's first user writes where nobody may: not asked of it.)
        if (process.getuid?.() !== 0) {
          ahead = IDLE_MS;
          await one.atom.flows.look();
          expect(await until(() => !alive(where.pid))).toBe(true);
          chmodSync(running, 0o500);
          const logged = lines.length;
          try {
            const failed = await run(one, "/where");
            expect([failed.status, failed.body]).toEqual([500, { error: "server.failed" }]);
            expect(lines.slice(logged).filter(line => line.includes("a request failed")).length).toBe(1);
            expect(one.atom.flows.size()).toBe(0);
          } finally {
            chmodSync(running, 0o700);
          }
          // It holds nothing back: the next request starts one.
          expect((await run(one, "/where")).status).toBe(200);
        }
      } finally {
        await one.atom.stop();
      }
      expect(readdirSync(running)).toEqual(["left-just-now"]);
      // A link left there long ago goes itself: what it names is not looked at, and stays.
      const elsewhere = mkdtempSync(join(tmpdir(), "atom-flows-elsewhere-"));
      try {
        writeFileSync(join(elsewhere, "kept"), "not Atom's");
        utimesSync(elsewhere, long, long);
        symlinkSync(elsewhere, join(running, "a-link"));
        lutimesSync(join(running, "a-link"), long, long);
        const again = await served({}, files);
        await again.atom.stop();
        expect([readdirSync(running), readdirSync(elsewhere)]).toEqual([["left-just-now"], ["kept"]]);
        // And where `running` itself is a link, or anything but a folder, Atom does not start: it is not followed.
        rmSync(running, { recursive: true, force: true });
        for (const stands of ["a link", "a file"]) {
          if (stands === "a link") symlinkSync(elsewhere, running);
          else writeFileSync(running, "");
          const started = await served({}, files).then(
            async on => (await on.atom.stop(), "started"),
            error => (error as AtomError).code,
          );
          expect([stands, started, readdirSync(elsewhere)]).toEqual([stands, "settings.invalid", ["kept"]]);
          rmSync(running, { force: true });
        }
      } finally {
        rmSync(elsewhere, { recursive: true, force: true });
      }
    } finally {
      rmSync(files, { recursive: true, force: true });
    }
  });

  test("F5 F6 (#262) read-only folders left in running are made writable inside themselves and removed without following any symlink", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "atom-flows-ro-"));
    const files = join(sandbox, "files");
    const running = join(files, "running");
    const elsewhere = join(sandbox, "elsewhere");
    const elsewhereFile = join(elsewhere, "kept");
    try {
      // Outside directory kept read-only (0o500) with a read-only file (0o400): symlinks to it must NEVER be followed or chmodded.
      mkdirSync(elsewhere, { recursive: true, mode: 0o700 });
      writeFileSync(elsewhereFile, "do not touch", { mode: 0o400 });
      chmodSync(elsewhere, 0o500);

      // 1. Stale read-only folder in `running` (nested 0o500/0o000 dirs, 0o400 file, and symlinks pointing to `elsewhere` and `elsewhereFile`).
      const stale = join(running, "left-readonly");
      const nested = join(stale, "locked", "deep");
      mkdirSync(nested, { recursive: true, mode: 0o700 });
      writeFileSync(join(nested, "ro.txt"), "readonly", { mode: 0o400 });
      symlinkSync(elsewhere, join(stale, "escape-dir"));
      symlinkSync(elsewhereFile, join(nested, "escape-file"));
      const long = new Date(Date.now() - LEFT_MS - 60_000);
      chmodSync(nested, 0o500);
      chmodSync(join(stale, "locked"), 0o000);
      chmodSync(stale, 0o500);
      utimesSync(stale, long, long);

      const one = await served({}, files);
      try {
        expect(readdirSync(running)).toEqual([]);
        // `elsewhere` and its file remain completely untouched with original permissions!
        expect(statSync(elsewhere).mode & 0o777).toBe(0o500);
        expect(statSync(elsewhereFile).mode & 0o777).toBe(0o400);
        expect(await Bun.file(elsewhereFile).text()).toBe("do not touch");
      } finally {
        await one.atom.stop();
      }

      // 2. Direct unit check on `removeFlowDir`: top-level symlink to read-only outside dir removes ONLY the symlink.
      const topLink = join(sandbox, "top-link");
      symlinkSync(elsewhere, topLink);
      removeFlowDir(topLink);
      expect(existsSync(topLink)).toBe(false);
      expect(statSync(elsewhere).mode & 0o777).toBe(0o500);
      expect(await Bun.file(elsewhereFile).text()).toBe("do not touch");

      // 3. Direct unit check on `removeFlowDir`: 0o000 root directory with nested 0o000 subdir + 0o400 file + symlink is cleaned completely.
      const lockedRoot = join(sandbox, "locked-root");
      const lockedSub = join(lockedRoot, "sub");
      mkdirSync(lockedSub, { recursive: true, mode: 0o700 });
      writeFileSync(join(lockedSub, "secret.txt"), "x", { mode: 0o400 });
      symlinkSync(elsewhere, join(lockedSub, "sym"));
      chmodSync(lockedSub, 0o000);
      chmodSync(lockedRoot, 0o000);
      removeFlowDir(lockedRoot);
      expect(existsSync(lockedRoot)).toBe(false);
      expect(statSync(elsewhere).mode & 0o777).toBe(0o500);
      expect(statSync(elsewhereFile).mode & 0o777).toBe(0o400);
    } finally {
      try {
        chmodSync(elsewhere, 0o700);
      } catch {}
      removeFlowDir(sandbox);
    }
  });
});

describe("flows: a run has a time (F10)", () => {
  test("F10 at its end the request is 504 flow.timeout, and the run is told to stop: one that heeds it leaves the process as it is", async () => {
    const pid = (await run(main, "/count")).body.pid;
    const began = Date.now();
    const late = await run(main, "/heed");
    expect([late.status, late.body]).toEqual([504, { error: "flow.timeout" }]);
    expect(Date.now() - began).toBeGreaterThanOrEqual(1000);
    expect(Date.now() - began).toBeLessThan(1900);
    // It ended when it was told to: a second later the process is still there.
    await Bun.sleep(1200);
    expect([(await run(main, "/count")).body.pid, alive(pid)]).toEqual([pid, true]);
    // A run that returns within its time is answered, however near its end.
    expect((await run(main, "/wait", { body: { ms: 700 } })).body).toBe("waited");
  }, 20_000);

  test("F10 F11 a process whose run has not ended a second after it was told to is ended, with every run on its way in it; that is not counted", async () => {
    for (let i = 0; i < 4; i++) {
      const pid = (await run(main, "/count")).body.pid;
      // A run that never returns: at the end of its time it is answered, and told to stop, which it does not heed.
      const spun = await run(main, "/spin");
      expect([spun.status, spun.body]).toEqual([504, { error: "flow.timeout" }]);
      expect(alive(pid)).toBe(true);
      // A run asked of the process meanwhile is on its way in it. A second after the first was told to stop, the process is ended, and that run with it, before its own time is over.
      await Bun.sleep(300);
      const failed = await run(main, "/heed");
      expect([failed.status, failed.body]).toEqual([502, { error: "flow.failed" }]);
      expect(await until(() => !alive(pid))).toBe(true);
    }
    // Four times within a minute: Atom ended them itself, so the next request starts a process anew.
    expect((await run(main, "/count")).body.count).toBe(1);
  }, 30_000);

  test("F10 Atom keeps the connection for the time of a run, past the ten seconds the server gives a request without a body", async () => {
    const long = await served({ AVIOOS_FLOW_SECONDS: "20" });
    try {
      await address(long, "wait", "wait");
      // The server ends a request that has no body, and that it was told nothing of, between ten and twelve seconds after it came.
      const answer = await run(long, "/wait?ms=13000", { method: "GET" });
      expect([answer.status, answer.body]).toEqual([200, "waited"]);
    } finally {
      await long.atom.stop();
    }
  }, 30_000);
});

describe("flows: what bounds a process (F11, F12)", () => {
  test("F11 sixteen runs at once; one more is 429 flow.busy", async () => {
    expect(RUNS_AT_ONCE).toBe(16);
    await run(main, "/count");
    const waiting = Array.from({ length: 16 }, () => run(main, "/wait", { body: { ms: 600 } }));
    await Bun.sleep(200);
    const more = await run(main, "/count");
    expect([more.status, more.body, more.headers.get("retry-after")]).toEqual([429, { error: "flow.busy", wait: 1 }, "1"]);
    expect((await Promise.all(waiting)).map(answer => answer.status)).toEqual(Array.from({ length: 16 }, () => 200));
    expect((await run(main, "/count")).status).toBe(200);
  });

  test("F11 a process that ends by itself fails the runs on their way; three such ends within a minute, and it is not started again for a minute", async () => {
    const one = await served();
    try {
      for (const flow of ["count", "exit", "wait"]) await address(one, flow, flow);
      const held = async () => (await ask(one, "GET", `/api/v1/gateway/served?at=api.localhost/count`, { as: one.root })).body.nothing;
      for (let i = 0; i < 3; i++) {
        expect(await held()).toBeUndefined();
        const pid = (await run(one, "/count")).body.pid;
        const beside = run(one, "/wait", { body: { ms: 800 } });
        await Bun.sleep(100);
        expect(await run(one, "/exit").then(a => [a.status, a.body])).toEqual([502, { error: "flow.failed" }]);
        expect(await beside.then(a => [a.status, a.body])).toEqual([502, { error: "flow.failed" }]);
        expect(await until(() => !alive(pid))).toBe(true);
        ahead += 10_000;
      }
      // The third within a minute: its addresses are 502 flow.unloadable, and nothing is started.
      expect(await run(one, "/count").then(a => [a.status, a.body])).toEqual([502, { error: "flow.unloadable" }]);
      expect([one.atom.flows.size(), await held()]).toEqual([0, "unloadable"]);
      // Until a minute after the last of them.
      ahead += ENDS_MS - 10_000 - 1000;
      expect((await run(one, "/count")).status).toBe(502);
      ahead += 1000;
      expect([await held(), (await run(one, "/count")).body.count]).toEqual([undefined, 1]);
      // Two within a minute and a third after it are no three within one.
      for (const wait of [0, 20_000, 45_000]) {
        ahead += wait;
        expect((await run(one, "/exit")).status).toBe(502);
      }
      expect((await run(one, "/count")).status).toBe(200);
    } finally {
      await one.atom.stop();
    }
  });

  test("F6 F9 F11 a file that does not load is 502 flow.unloadable, and is not started again for a minute", async () => {
    const one = await served();
    try {
      const files = ["broken", "arrow", "none", "never", "unsettled", "early"];
      for (const [i, file] of files.entries()) {
        await publish(one, `2.0.${i}`, `package/${file}.js`);
        await address(one, file, "count", { version: `2.0.${i}` });
      }
      for (const file of files) {
        const began = Date.now();
        expect([file, ...(await run(one, `/${file}`).then(a => [a.status, a.body]))]).toEqual([file, 502, { error: "flow.unloadable" }]);
        // One that keeps the event loop alive without loading is ended by Atom's load timeout;
        // an unsettled handle-less top-level await exits immediately in Bun 1.5.0 with the same 502 flow.unloadable.
        if (file === "never") expect(Date.now() - began).toBeGreaterThanOrEqual(1400);
        if (file === "unsettled") expect(Date.now() - began).toBeLessThan(1000);
        expect(await until(() => one.atom.flows.size() === 0)).toBe(true);
        expect((await ask(one, "GET", `/api/v1/gateway/served?at=api.localhost/${file}`, { as: one.root })).body.nothing).toBe("unloadable");
        // Asked again within the minute, nothing is started for it.
        const again = Date.now();
        expect((await run(one, `/${file}`)).status).toBe(502);
        expect(Date.now() - again).toBeLessThan(1000);
      }
      // The file that loads has its process, beside them.
      await address(one, "count", "count");
      expect((await run(one, "/count")).status).toBe(200);
      // A minute later it is tried again.
      ahead = ENDS_MS;
      expect((await ask(one, "GET", "/api/v1/gateway/served?at=api.localhost/broken", { as: one.root })).body).toMatchObject({ version: "2.0.0", flow: "count" });
      expect((await run(one, "/broken")).status).toBe(502);
    } finally {
      await one.atom.stop();
    }
  }, 30_000);

  test("F12 of a process Atom takes only what its caller writes: an answer to no run is thrown away, and what is no message of the caller's ends the process", async () => {
    // Answers to runs that are not on their way.
    for (const message of [{ id: 999_999, kind: "nothing" }, { id: -1, kind: "value", text: "1" }, { id: 0, kind: "failed" }]) {
      const pid = (await run(main, "/count")).body.pid;
      expect([JSON.stringify(message), (await run(main, "/say", { body: { message } })).body]).toEqual([JSON.stringify(message), "said"]);
      expect((await run(main, "/count")).body.pid).toBe(pid);
    }
    // What the caller does not write.
    const one = await served();
    try {
      for (const flow of ["count", "say"]) await address(one, flow, flow);
      const wrong = [{ ready: true }, "text", 7, null, [1], {}, { id: "1", kind: "nothing" }, { id: 1.5, kind: "nothing" }, { id: 1, kind: "other" }, { id: 1, kind: "nothing", more: 1 }, { id: 1, kind: "value" }, { id: 1, kind: "value", text: 1 }, { id: 1, kind: "refused", status: 500 }, { id: 1, kind: "refused", status: 404, name: "Not A Name" }];
      for (const message of wrong) expect([JSON.stringify(message), answerOf(message)]).toEqual([JSON.stringify(message), null]);
      expect(answerOf({ id: 1, kind: "value", text: "x".repeat(LONGEST + 1) })).toBeNull();
      expect(answerOf({ id: 1, kind: "value", text: "x".repeat(LONGEST) })).not.toBeNull();
      expect(answerOf({ id: 3, kind: "refused", status: 404, name: "a.b" })).toEqual({ id: 3, outcome: { kind: "refused", status: 404, name: "a.b" } });
      // Sent by the code that was let run, around the caller: the process is ended, its run failed, and it is counted as one that ended by itself.
      for (let i = 0; i < 3; i++) {
        const pid = (await run(one, "/count")).body.pid;
        expect([i, ...(await run(one, "/say", { body: { message: wrong[i + 1] } }).then(a => [a.status, a.body]))]).toEqual([i, 502, { error: "flow.failed" }]);
        expect(await until(() => !alive(pid))).toBe(true);
      }
      expect(await run(one, "/count").then(a => [a.status, a.body])).toEqual([502, { error: "flow.unloadable" }]);
    } finally {
      await one.atom.stop();
    }
  });
});

describe("flows: the order, and what unpacking answers (F13)", () => {
  test("F13 where the request comes from, the method, the path, the version that may run, then the query and the body", async () => {
    const one = await served();
    try {
      await address(one, "posted", "echo", { methods: ["POST"] });
      const elsewhere = { origin: "https://elsewhere.example" };
      // 403 before 405 before 404 (the path) before 404 (no version) before 400.
      expect((await run(one, "/posted/a//b?=1", { method: "GET", headers: elsewhere })).status).toBe(403);
      expect((await run(one, "/posted/a//b?=1", { method: "GET" })).status).toBe(405);
      expect((await run(one, "/posted/a//b?=1")).status).toBe(404);
      expect((await run(one, "/posted?=1")).status).toBe(400);
      expect((await ask(one, "POST", "/posted?=1", { name: "api.localhost", body: "[", headers: { "content-type": "application/json" } })).status).toBe(400);
      // Nothing was started for any of them.
      expect(one.atom.flows.size()).toBe(0);
      // No version that may run: 404, asked before the query and the body, and after the method.
      await ask(one, "PUT", `${R}/${SHOP}/1.0.0/runs`, { as: one.root, body: { runs: false } });
      expect((await run(one, "/posted?=1")).body).toEqual({ error: "address.unknown" });
      expect((await run(one, "/posted", { method: "GET" })).status).toBe(405);
      expect(one.atom.flows.size()).toBe(0);
    } finally {
      await one.atom.stop();
    }
  });

  test("F13 GW4 GW12 an address below that may not be opened covers its path; what unpacking answers is the answer", async () => {
    const one = await served();
    try {
      const top = await address(one, "top", "echo");
      // A private address below it: the guest may not open it, and the flow above is not run for its path.
      const below = (await ask(one, "POST", A, { as: one.root, body: { parent_id: top, doc: { name: "private", type: "gateway.address", serves: { redirect: { to: "/" } } } } })).body.id as Id;
      const lists = (await one.kernel.byUrn("rbac"))!;
      const list = await one.kernel.create({ parent_id: lists.id, doc: { name: below, type: "atom.rbac" } });
      await one.kernel.create({ parent_id: list.id, doc: { name: (await one.kernel.byUrn("group/administrators"))!.id, type: "atom.rbac.group", role_id: (await one.kernel.byUrn("role/owner"))!.id } });
      expect((await run(one, "/top/open")).body.request.path).toEqual(["open"]);
      expect(await run(one, "/top/private").then(a => [a.status, a.body])).toEqual([404, { error: "address.unknown" }]);
      expect(await run(one, "/top/private/more").then(a => [a.status, a.body])).toEqual([404, { error: "address.unknown" }]);
      // The process is not there yet for another file: what unpacking answers is the answer, and nothing is counted or logged.
      await publish(one, "2.0.0", "package/second.js");
      await address(one, "second", "count", { version: "2.0.0" });
      const of = one.atom.unpacked.of;
      const logged = lines.length;
      const there = one.atom.flows.size();
      try {
        for (const [thrown, status, body, retry] of [
          [new AtomError("files.busy", "7"), 429, { error: "files.busy", wait: 7 }, "7"],
          [new AtomError("files.no_space"), 507, { error: "files.no_space" }, null],
          [new AtomError("address.unknown"), 404, { error: "address.unknown" }, null],
        ] as const) {
          one.atom.unpacked.of = () => Promise.reject(thrown);
          const answer = await run(one, "/second");
          expect([answer.status, answer.body, answer.headers.get("retry-after")]).toEqual([status, body, retry]);
          // Nothing was started, and no place is held for it.
          expect(one.atom.flows.size()).toBe(there);
        }
      } finally {
        one.atom.unpacked.of = of;
      }
      expect(lines.slice(logged)).toEqual([]);
      expect((await run(one, "/second")).status).toBe(200);
    } finally {
      await one.atom.stop();
    }
  });
});

describe("flows: the settings (F14)", () => {
  test("F14 A47 AVIOOS_FLOWS and AVIOOS_FLOW_SECONDS are whole numbers within their ranges; out of them, Atom does not start", () => {
    const read = (more: Record<string, string>) => testSettings({ AVIOOS_STORE: ":memory:", ...more });
    expect([read({}).flows, read({}).flowSeconds]).toEqual([8, 30]);
    expect([read({ AVIOOS_FLOWS: "1" }).flows, read({ AVIOOS_FLOWS: "256" }).flows]).toEqual([1, 256]);
    expect([read({ AVIOOS_FLOW_SECONDS: "1" }).flowSeconds, read({ AVIOOS_FLOW_SECONDS: "240" }).flowSeconds]).toEqual([1, 240]);
    for (const [name, value] of [["AVIOOS_FLOWS", "0"], ["AVIOOS_FLOWS", "257"], ["AVIOOS_FLOWS", "1.5"], ["AVIOOS_FLOWS", "eight"], ["AVIOOS_FLOWS", "-1"], ["AVIOOS_FLOW_SECONDS", "0"], ["AVIOOS_FLOW_SECONDS", "241"], ["AVIOOS_FLOW_SECONDS", "3600"], ["AVIOOS_FLOW_SECONDS", "30s"], ["AVIOOS_FLOW_SECONDS", " 30"]] as const) {
      let thrown: unknown;
      try {
        read({ [name]: value });
      } catch (error) {
        thrown = error;
      }
      expect([name, value, (thrown as AtomError | undefined)?.code]).toEqual([name, value, "settings.invalid"]);
    }
  });
});

// The atoms are named so that the type is used where a test reads one.
export type { Atom };
