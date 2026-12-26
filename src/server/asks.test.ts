// AS1 to AS10 (the-asks.md): asks — a waiting run that asks a person to choose or fill in a
// form. Proves AS1/AS2 wait validation & IPC ingress, AS3 private run.roles & F2 check order,
// AS4 single-tx storage & decoupled multi-Atom runs.sync(), AS5/AS6 /me/asks list/detail,
// ordering, opaque sealed cursors, 0-second revocation, SC10 about & from redaction,
// AS7/AS8/AS9 /runs/:id/answer, 422 ask.invalid rollback, concurrent group answers, and
// AS10 session-only watch: { asks: true } live updates.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import { answerOf } from "./flows/pool";
import { archive } from "./registry/files/testing";
import { runOf } from "./runs/places";
import { runIn, VALUE_BYTES } from "./runs/said";
import { guardOf } from "./secrets";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { makeSession } from "./store/sessions";
import { makeToken } from "./store/tokens";

const logLines: string[] = [];
const log: Log = { info: line => logLines.push(line), error: line => logLines.push(line) };
const A = "/api/v1/atoms";
const R = "/api/v1/registry";
const SHOP = "@acme/asks";
const FILE = "package/dist/host/esm/index.js";
const PASSWORD = "a long enough password";
const ADMIN_PASSWORD = "the administrator's own password";

let ahead = 0;
const now = () => Date.now() + ahead;

const ENGINE = `
import { appendFileSync } from "node:fs";
export default class Engine {
  constructor(context) { this.context = context; }
  flow(name) {
    const { run, wait } = this.context;
    const flows = {
      steps: async params => {
        if (params.to) {
          appendFileSync(params.to, JSON.stringify({
            leg: run.leg,
            id: run.id,
            kept: run.kept,
            message: run.message,
            messageKeys: run.message ? Object.keys(run.message).sort() : null,
          }) + "\\n");
        }
        const step = (params.legs ?? [])[run.leg - 1] ?? {};
        if (step.wait) {
          const { in: within, key, ...said } = step.wait;
          return wait({
            ...said,
            ...(within === undefined ? {} : { until: new Date(Date.now() + (params.ahead ?? 0) + within).toISOString() }),
            ...(key ? { tell: { key: run.key } } : {}),
          });
        }
        return step.returns ?? { ok: true, leg: run.leg };
      },
      bad: async params => {
        const said = params.raw ? params.raw : { ...params.wait };
        if (params.undefinedUnknownKey) {
          said.ask = {
            say: "Pick",
            of: ["reviewer"],
            answers: [{ name: "ok", label: "OK" }],
            form: { type: "object", properties: { a: { type: "string", writeOnly: undefined } } },
          };
        }
        if (params.bigForm) {
          said.ask = {
            say: "Pick",
            of: ["reviewer"],
            answers: [{ name: "ok", label: "OK" }],
            form: {
              type: "object",
              properties: Object.fromEntries(
                Array.from({ length: 32 }, (_, i) => [
                  "k" + i,
                  {
                    type: "string",
                    title: "T".repeat(60),
                    description: "D".repeat(280),
                    enum: Array.from({ length: 10 }, (_, j) => "v".repeat(25) + j),
                  },
                ]),
              ),
            },
          };
        }
        if (params.protoProp) {
          const props = Object.create(null);
          props["__proto__"] = { type: "string" };
          said.ask = { say: "Pick", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], form: { type: "object", properties: props } };
        }
        if (params.withUndefined) {
          said.for = undefined;
          said.ask = {
            say: "Pick one",
            of: ["reviewer"],
            about: undefined,
            form: undefined,
            answers: [{ name: "approve", label: "Approve", form: undefined }],
          };
        }
        try {
          const w = wait(said);
          return params.returnWait ? w : { accepted: true };
        } catch (error) {
          return { failed: error.constructor.name, message: error.message };
        }
      },
      unmappedRace: async params => {
        if (params.waitMs) await new Promise(r => setTimeout(r, params.waitMs));
        return wait({
          for: ["approve"],
          ask: { say: "Still mapped?", of: ["reviewer"], answers: [{ name: "approve", label: "Approve" }] },
        });
      },
    };
    if (!Object.hasOwn(flows, name)) throw new Error("No flow named " + name);
    return { run: flows[name] };
  }
}
`;
const FLOWS = ["steps", "bad", "unmappedRace"];

interface Answer {
  status: number;
  headers: Headers;
  text: string;
  body: any;
}

interface Session {
  cookie: string;
  guard: string;
  sessionId?: Id;
}

interface Env {
  atom: Started;
  kernel: Kernel;
  root: Id;
  host: Id;
  runs: Id;
}

const dirs: string[] = [];
const envs: Env[] = [];

function tempDir(prefix = "atom-asks-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function makeSessionFor(atom: Started, userId: Id): Promise<Session> {
  const made = await atom.kernel.transaction(tx => makeSession(tx, userId, "password"));
  const digest = made.session.urn!.slice("session/".length);
  return {
    cookie: `${atom.gate.cookie}=${made.token}`,
    guard: guardOf(atom.key, digest),
    sessionId: made.session.id,
  };
}

async function makeTokenFor(atom: Started, userId: Id, permissions: string[], atoms: Id[] | null = null): Promise<string> {
  const made = await atom.kernel.transaction(tx => makeToken(tx, userId, { label: "tok", permissions, atoms, days: 7 }));
  return made.token;
}

async function http(
  atom: Started,
  method: string,
  path: string,
  opts: {
    session?: Session;
    token?: string;
    host?: string;
    origin?: string | null;
    guard?: string | null;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<Answer> {
  const headers: Record<string, string> = {
    host: opts.host === undefined ? `localhost:${atom.port}` : `${opts.host}:${atom.port}`,
    ...opts.headers,
  };
  const raw = opts.body instanceof Uint8Array || typeof opts.body === "string";
  if (opts.body !== undefined && !raw && headers["content-type"] === undefined) headers["content-type"] = "application/json";
  if (opts.session) {
    headers.cookie = opts.session.cookie;
    if (opts.origin !== null && headers.origin === undefined) headers.origin = opts.origin ?? atom.origin;
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS" && opts.guard !== null && headers["x-atom-guard"] === undefined) {
      headers["x-atom-guard"] = opts.guard ?? opts.session.guard;
    }
  } else if (opts.origin !== undefined && opts.origin !== null) {
    headers.origin = opts.origin;
  }
  if (opts.token !== undefined) headers.authorization = `Bearer ${opts.token}`;
  const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : raw ? (opts.body as never) : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, headers: res.headers, text, body };
}

async function signIn(atom: Started, name: string, password = PASSWORD): Promise<Session> {
  const res = await http(atom, "POST", "/api/v1/sign-in/password", {
    body: { name, password },
  });
  expect([name, res.status, res.body]).toEqual([name, 200, expect.any(Object)]);
  const cookies = res.headers.getSetCookie().map(c => c.split(";")[0]!);
  const sessionCookie = cookies.find(c => !/^(__Host-)?avioos-known/.test(c))!;
  return { cookie: sessionCookie, guard: res.body.guard };
}

async function createUser(atom: Started, name: string, admin = false): Promise<{ id: Id; dir: Id }> {
  return atom.kernel.transaction(async k => {
    const users = (await k.byUrn("users"))!;
    const auth = (await k.child((await k.byUrn("group/authenticated"))!.id, "members"))!;
    const userdirs = (await k.byUrn("userdirs"))!;
    const rbac = (await k.byUrn("rbac"))!;
    const ownerRole = (await k.byUrn("role/owner"))!;
    const admins = (await k.byUrn("group/administrators"))!;
    const user = await k.create({ parent_id: users.id, doc: { name, type: "atom.user" } });
    await k.create({ parent_id: auth.id, doc: { name: user.id, type: "atom.group.member" } });
    if (admin) {
      const adminMembers = (await k.child(admins.id, "members"))!;
      await k.create({ parent_id: adminMembers.id, doc: { name: user.id, type: "atom.group.member" } });
    }
    const dir = await k.create({ parent_id: userdirs.id, doc: { name: user.id, type: "atom.user.directory" } });
    const list = await k.create({ parent_id: rbac.id, doc: { name: dir.id, type: "atom.rbac" } });
    await k.create({ parent_id: list.id, doc: { name: user.id, type: "atom.rbac.user", role_id: ownerRole.id } });
    await k.create({ parent_id: list.id, doc: { name: admins.id, type: "atom.rbac.group", role_id: ownerRole.id } });
    return { id: user.id, dir: dir.id };
  });
}

async function createGroup(atom: Started, name: string, memberIds: Id[], urn?: string): Promise<{ id: Id; members: Id; memberAtoms: Record<Id, Id> }> {
  return atom.kernel.transaction(async k => {
    const groups = (await k.byUrn("groups"))!;
    const g = await k.create({ parent_id: groups.id, ...(urn ? { urn } : {}), doc: { name, type: "atom.group" } });
    const members = await k.create({ parent_id: g.id, doc: { name: "members", type: "atom.group.member.folder" } });
    const memberAtoms: Record<Id, Id> = {};
    for (const m of memberIds) {
      const created = await k.create({ parent_id: members.id, doc: { name: m, type: "atom.group.member" } });
      memberAtoms[m] = created.id;
    }
    return { id: g.id, members: members.id, memberAtoms };
  });
}

async function grantRead(atom: Started, targetId: Id, subjectId: Id, isGroup = false): Promise<Id> {
  return atom.kernel.transaction(async k => {
    const rbac = (await k.byUrn("rbac"))!;
    const roles = (await k.byUrn("roles"))!;
    let role = await k.child(roles.id, "asks-reader");
    if (!role) {
      const perms = (await k.byUrn("permissions"))!.id;
      const getPerm = (await k.child(perms, "atom.get"))!;
      const listPerm = (await k.child(perms, "atom.list"))!;
      role = await k.create({ parent_id: roles.id, doc: { name: "asks-reader", type: "atom.role" } });
      await k.create({ parent_id: role.id, doc: { name: getPerm.id, type: "atom.role.permission" } });
      await k.create({ parent_id: role.id, doc: { name: listPerm.id, type: "atom.role.permission" } });
    }
    const admins = (await k.byUrn("group/administrators"))!;
    const ownerRole = (await k.byUrn("role/owner"))!;
    let list = await k.child(rbac.id, targetId);
    if (!list) {
      list = await k.create({ parent_id: rbac.id, doc: { name: targetId, type: "atom.rbac" } });
      await k.create({ parent_id: list.id, doc: { name: admins.id, type: "atom.rbac.group", role_id: ownerRole.id } });
    }
    const g = await k.create({ parent_id: list.id, doc: { name: subjectId, type: isGroup ? "atom.rbac.group" : "atom.rbac.user", role_id: role.id } });
    return g.id;
  });
}

async function openEnv(settings: Record<string, string> = {}, dir: string | null = null, withHost = true): Promise<Env> {
  const where = dir === null ? {} : { AVIOOS_STORE: join(dir, "atom.db"), AVIOOS_KEY_FILE: join(dir, "atom.key"), AVIOOS_FILES: join(dir, "files") };
  const atom = await start(
    testSettings({
      AVIOOS_STORE: ":memory:",
      AVIOOS_PORT: "0",
      AVIOOS_FLOW_SECONDS: "5",
      AVIOOS_GATEWAY_HOSTS: "api.localhost",
      AVIOOS_ORIGINS: "https://other.example",
      ...where,
      ...settings,
    }),
    log,
    {
      flows: { now, readyMs: 1500 },
      fires: { readMs: 3_600_000, lookMs: 40 },
      watch: { batchMs: 25, lookMs: 100, guardMs: 200 },
    },
  );
  const root = (await atom.kernel.byUrn("user/root"))!.id;
  const gatewayId = (await atom.kernel.byUrn("gateway"))!.id;
  let host = (await atom.kernel.child(gatewayId, "api.localhost"))?.id ?? "";
  if (withHost && !host) {
    const tok = await makeTokenFor(atom, root, ["atom.create", "atom.get", "atom.update", "atom.delete", "atom.list", "flow.run"]);
    const created = await http(atom, "POST", A, {
      token: tok,
      body: { parent_id: gatewayId, doc: { name: "api.localhost", type: "gateway.host" } },
    });
    expect(created.status).toBe(201);
    host = created.body.id;
  }
  const env: Env = { atom, kernel: atom.kernel, root, host, runs: (await atom.kernel.byUrn("runs"))!.id };
  envs.push(env);
  return env;
}

async function publishFlow(
  env: Env,
  version: string,
  opts: { roles?: Record<string, string[]>; direct?: boolean; flowToken?: string } = {},
): Promise<string> {
  const tok = opts.flowToken ?? (await makeTokenFor(env.atom, env.root, ["atom.create", "atom.get", "atom.edit", "atom.delete", "atom.list", "address.open", "system.get", "flow.run"]));
  const sent = archive([
    { path: FILE, content: ENGINE },
    { path: "package/VERSION", content: version },
  ]);
  expect((await http(env.atom, "PUT", `${R}/${SHOP}/files/${sent.digest}`, { token: tok, body: sent.bytes })).status).toBeLessThan(202);
  expect((await http(env.atom, "PUT", `${R}/${SHOP}/${version}`, { token: tok, body: { kind: "fnet.flow", files: { build: sent.digest } } })).status).toBe(201);
  const putRuns = await http(env.atom, "PUT", `${R}/${SHOP}/${version}/runs`, {
    token: tok,
    body: {
      runs: true,
      file: FILE,
      flows: FLOWS,
      ...(opts.roles !== undefined ? { roles: opts.roles } : {}),
      ...(opts.direct !== undefined ? { direct: opts.direct } : {}),
    },
  });
  expect([putRuns.status, putRuns.body]).toEqual([200, expect.any(Object)]);
  return tok;
}

let addrCount = 0;
async function addAddress(env: Env, tok: string, flow = "steps", version = "1.0.0"): Promise<{ id: Id; path: string }> {
  const name = `ask${++addrCount}`;
  const made = await http(env.atom, "POST", A, {
    token: tok,
    body: {
      parent_id: env.host,
      doc: { name, type: "gateway.address", serves: { flow: { of: SHOP, version, flow, methods: ["POST"] } } },
    },
  });
  expect(made.status).toBe(201);
  return { id: made.body.id, path: `/${name}` };
}

async function invokeFlow(env: Env, path: string, body: unknown): Promise<Answer> {
  return http(env.atom, "POST", path, { host: "api.localhost", body });
}

async function waitFor<T>(fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, timeoutMs = 4000, stepMs = 20): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() >= deadline) throw new Error("waitFor timed out");
    await Bun.sleep(stepMs);
  }
}

interface WatchMessage {
  kind: "ready" | "changed" | "reset";
  atoms?: string[];
  subtrees?: string[];
  roots?: boolean;
  apps?: boolean;
  asks?: boolean;
  cursor: string;
}

class WatchClient {
  readonly ws: WebSocket;
  readonly queue: WatchMessage[] = [];
  readonly waiters: Array<(msg: WatchMessage) => void> = [];
  closed: { code: number; reason: string } | null = null;
  private closeWaiters: Array<(c: { code: number; reason: string }) => void> = [];
  readonly opened: Promise<void>;

  constructor(url: string, headers: Record<string, string>) {
    this.ws = new WebSocket(url, { headers } as unknown as string[]);
    this.opened = new Promise((resolve, reject) => {
      this.ws.onopen = () => resolve();
      this.ws.onerror = () => reject(new Error("ws error before open"));
    });
    this.ws.onmessage = event => {
      const msg = JSON.parse(String(event.data)) as WatchMessage;
      const waiter = this.waiters.shift();
      if (waiter) waiter(msg);
      else this.queue.push(msg);
    };
    this.ws.onclose = event => {
      this.closed = { code: event.code, reason: event.reason };
      for (const w of this.closeWaiters.splice(0)) w(this.closed);
    };
  }

  send(data: unknown): void {
    this.ws.send(typeof data === "string" ? data : JSON.stringify(data));
  }

  next(timeoutMs = 3000): Promise<WatchMessage> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onMsg);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`timed out waiting for watch message after ${timeoutMs}ms`));
      }, timeoutMs);
      const onMsg = (msg: WatchMessage) => {
        clearTimeout(timer);
        resolve(msg);
      };
      this.waiters.push(onMsg);
    });
  }

  async expectNone(waitMs = 250): Promise<void> {
    if (this.queue.length > 0) throw new Error(`unexpected watch message: ${JSON.stringify(this.queue[0])}`);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onMsg);
        if (idx >= 0) this.waiters.splice(idx, 1);
        resolve();
      }, waitMs);
      const onMsg = (msg: WatchMessage) => {
        clearTimeout(timer);
        reject(new Error(`unexpected watch message: ${JSON.stringify(msg)}`));
      };
      this.waiters.push(onMsg);
    });
  }

  waitClose(timeoutMs = 2000): Promise<{ code: number; reason: string }> {
    if (this.closed) return Promise.resolve(this.closed);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ws close after ${timeoutMs}ms`)), timeoutMs);
      this.closeWaiters.push(c => {
        clearTimeout(timer);
        resolve(c);
      });
    });
  }

  close(): void {
    try {
      this.ws.close(1000);
    } catch {}
  }
}

afterAll(async () => {
  ahead = 0;
  for (const env of envs.splice(0)) await env.atom.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Asks Part 1 (AS1 to AS10)", () => {
  test("AS1 AS2: wait({ ask }) validation, form schema constraints, undefined omission, and F12 IPC ingress", async () => {
    const env = await openEnv();
    const alice = await createUser(env.atom, "alice@asks.test");
    const tok = await publishFlow(env, "1.0.0", { roles: { reviewer: [`user:${alice.id}`] } });
    const badAddr = await addAddress(env, tok, "bad");

    const check = async (body: Record<string, unknown>) => {
      const res = await invokeFlow(env, badAddr.path, body);
      expect(res.status).toBe(200);
      return res.body;
    };

    // Valid ask with explicit undefined optional fields treated as omitted.
    expect(await check({ withUndefined: true })).toEqual({ accepted: true });

    // Valid ask deriving `for` from `answers` and valid form.
    expect(
      await check({
        wait: {
          ask: {
            say: "Approve purchase #42?",
            of: ["reviewer"],
            answers: [
              { name: "approve", label: "Approve" },
              { name: "reject", label: "Reject", form: false },
            ],
            form: {
              type: "object",
              properties: {
                note: { type: "string", title: "Note", maxLength: 200 },
                amount: { type: "number", minimum: 0, maximum: 1000, default: 10 },
                tier: { type: "string", enum: ["a", "b"], enumNames: ["Alpha", "Beta"], default: "a" },
                kind: { type: "string", oneOf: [{ const: "x", title: "X" }, { const: "y", title: "Y" }] },
                urgent: { type: "boolean", default: false },
              },
              required: ["note"],
            },
          },
        },
      }),
    ).toEqual({ accepted: true });

    // Extra `for` names not in `answers` are allowed (reachable only via keyed POST /message).
    expect(
      await check({
        wait: {
          for: ["approve", "cancel"],
          ask: { say: "Approve?", of: ["reviewer"], answers: [{ name: "approve", label: "Approve" }] },
        },
      }),
    ).toEqual({ accepted: true });

    // AS1 rejections.
    const invalidCases: Array<[string, Record<string, unknown>, string]> = [
      ["non-object ask", { wait: { for: ["ok"], ask: "nope" } }, "TypeError"],
      ["unknown key on ask", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], extra: 1 } } }, "TypeError"],
      ["empty say", { wait: { ask: { say: "   ", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }] } } }, "TypeError"],
      ["say > 200 code points", { wait: { ask: { say: "a".repeat(201), of: ["reviewer"], answers: [{ name: "ok", label: "OK" }] } } }, "TypeError"],
      ["say with newline", { wait: { ask: { say: "line1\nline2", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }] } } }, "TypeError"],
      ["say with BiDi override", { wait: { ask: { say: "ok\u202ebad", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }] } } }, "TypeError"],
      ["until-only with ask", { wait: { until: new Date(Date.now() + 60_000).toISOString(), ask: { say: "Hi", of: ["reviewer"] } } }, "TypeError"],
      ["empty answers", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [] } } }, "TypeError"],
      ["answers > 8", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: Array.from({ length: 9 }, (_, i) => ({ name: `a${i}`, label: `A${i}` })) } } }, "TypeError"],
      ["duplicate answer name", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "a", label: "A" }, { name: "a", label: "B" }] } } }, "TypeError"],
      ["unknown key on answer", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "a", label: "A", tone: "danger" }] } } }, "TypeError"],
      ["answer name not in for", { wait: { for: ["approve"], ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "reject", label: "Reject" }] } } }, "TypeError"],
      ["form: false without ask.form", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK", form: false }] } } }, "TypeError"],
      ["invalid about id", { wait: { ask: { say: "Hi", of: ["reviewer"], about: "bad/id", answers: [{ name: "ok", label: "OK" }] } } }, "TypeError"],
      ["unmapped role", { wait: { ask: { say: "Hi", of: ["nobody"], answers: [{ name: "ok", label: "OK" }] } } }, "TypeError"],
      ["literal user when direct=false", { wait: { ask: { say: "Hi", of: [`user:${alice.id}`], answers: [{ name: "ok", label: "OK" }] } } }, "TypeError"],
      ["literal guest forbidden", { wait: { ask: { say: "Hi", of: ["user:user/guest"], answers: [{ name: "ok", label: "OK" }] } } }, "TypeError"],
      ["of > 16", { wait: { ask: { say: "Hi", of: Array.from({ length: 17 }, () => "reviewer"), answers: [{ name: "ok", label: "OK" }] } } }, "TypeError"],
      // AS2 form rejections.
      ["form type != object", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], form: { type: "string" } } } }, "TypeError"],
      ["additionalProperties true", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], form: { type: "object", properties: { a: { type: "string" } }, additionalProperties: true } } } }, "TypeError"],
      ["empty properties", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], form: { type: "object", properties: {} } } } }, "TypeError"],
      ["properties > 32", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], form: { type: "object", properties: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`p${i}`, { type: "string" }])) } } } }, "TypeError"],
      ["constructor prop key", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], form: { type: "object", properties: { constructor: { type: "string" } } } } } }, "TypeError"],
      ["__proto__ prop key", { protoProp: true }, "TypeError"],
      ["required missing prop", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], form: { type: "object", properties: { a: { type: "string" } }, required: ["b"] } } } }, "TypeError"],
      ["writeOnly true forbidden", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], form: { type: "object", properties: { a: { type: "string", writeOnly: true } } } } } }, "TypeError"],
      ["writeOnly false forbidden", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], form: { type: "object", properties: { a: { type: "string", writeOnly: false } } } } } }, "TypeError"],
      ["writeOnly undefined forbidden", { undefinedUnknownKey: true }, "TypeError"],
      ["format password forbidden", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], form: { type: "object", properties: { a: { type: "string", format: "password" } } } } } }, "TypeError"],
      ["pattern forbidden", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], form: { type: "object", properties: { a: { type: "string", pattern: "^a+$" } } } } } }, "TypeError"],
      ["$ref forbidden", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], form: { type: "object", properties: { a: { $ref: "#/x" } } } } } }, "TypeError"],
      ["nested object forbidden", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], form: { type: "object", properties: { a: { type: "object" } } } } } }, "TypeError"],
      ["nested array forbidden", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], form: { type: "object", properties: { a: { type: "array" } } } } } }, "TypeError"],
      ["oneOf unknown key", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], form: { type: "object", properties: { a: { type: "string", oneOf: [{ const: "x", title: "X", extra: 1 }] } } } } } }, "TypeError"],
      ["oneOf title BiDi", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], form: { type: "object", properties: { a: { type: "string", oneOf: [{ const: "x", title: "X\u202e" }] } } } } } }, "TypeError"],
      ["non-integer minLength", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], form: { type: "object", properties: { a: { type: "string", minLength: 1.5 } } } } } }, "TypeError"],
      ["minLength > maxLength", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], form: { type: "object", properties: { a: { type: "string", minLength: 5, maxLength: 2 } } } } } }, "TypeError"],
      ["minimum > maximum", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], form: { type: "object", properties: { a: { type: "number", minimum: 10, maximum: 5 } } } } } }, "TypeError"],
      ["default fails schema", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], form: { type: "object", properties: { a: { type: "integer", minimum: 10, default: 3 } } } } } }, "TypeError"],
      ["enum + oneOf mixed", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], form: { type: "object", properties: { a: { type: "string", enum: ["x"], oneOf: [{ const: "x", title: "X" }] } } } } } }, "TypeError"],
      ["enum + format mixed", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], form: { type: "object", properties: { a: { type: "string", enum: ["a@b.c"], format: "email" } } } } } }, "TypeError"],
      ["enumNames BiDi", { wait: { ask: { say: "Hi", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }], form: { type: "object", properties: { a: { type: "string", enum: ["x"], enumNames: ["bad\u202e"] } } } } } }, "TypeError"],
      ["form > 16 KiB", { bigForm: true }, "RangeError"],
    ];

    for (const [label, body, expected] of invalidCases) {
      const got = await check(body);
      expect([label, got.failed]).toEqual([label, expected]);
    }

    // F12 IPC ingress re-validation catches forged ask messages, > 32 KiB ask, ask without `for`, and normalizes `minLength: -0`.
    expect(
      answerOf({
        id: 1,
        kind: "wait",
        until: new Date(Date.now() + 60_000).toISOString(),
        ask: JSON.stringify({ say: "Good", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }] }),
      }),
    ).toBeNull();
    expect(
      answerOf({
        id: 1,
        kind: "wait",
        for: ["ok"],
        ask: " ".repeat(33 * 1024) + JSON.stringify({ say: "Good", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }] }),
      }),
    ).toBeNull();
    const negZeroMinLen = answerOf({
      id: 1,
      kind: "wait",
      for: ["ok"],
      ask: '{"say":"Good","of":["reviewer"],"answers":[{"name":"ok","label":"OK"}],"form":{"type":"object","properties":{"a":{"type":"string","minLength":-0}}}}',
    });
    expect(negZeroMinLen).not.toBeNull();
    expect(
      answerOf({
        id: 1,
        kind: "wait",
        for: ["ok"],
        ask: JSON.stringify({ say: "bad\nline", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }] }),
      }),
    ).toBeNull();
    expect(
      answerOf({
        id: 1,
        kind: "wait",
        for: ["ok"],
        ask: JSON.stringify({
          say: "Good",
          of: ["reviewer"],
          answers: [{ name: "ok", label: "OK" }],
          form: { type: "object", properties: { p: { type: "string", format: "password" } } },
        }),
      }),
    ).toBeNull();
    expect(
      answerOf({
        id: 1,
        kind: "wait",
        for: ["ok"],
        ask: JSON.stringify({ say: "Good", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }] }),
      }),
    ).not.toBeNull();
  });

  test("AS3: private run.roles via F2, proof check order, canonicalization, full replacement, and visibility", async () => {
    const env = await openEnv();
    const code = logLines.findLast(l => l.startsWith("the setup code: "))!.slice("the setup code: ".length);
    const setupRes = await http(env.atom, "POST", "/api/v1/setup", { body: { code, name: "admin@as3.test", password: ADMIN_PASSWORD } });
    expect(setupRes.status).toBe(201);
    const adminSess = await signIn(env.atom, "admin@as3.test", ADMIN_PASSWORD);
    const alice = await createUser(env.atom, "alice@as3.test");
    const bob = await createUser(env.atom, "bob@as3.test");
    const team = await createGroup(env.atom, "reviewers", [alice.id], "group/reviewers");
    const guestId = (await env.kernel.byUrn("user/guest"))!.id;
    const unauthId = (await env.kernel.byUrn("group/unauthenticated"))!.id;

    // Publish version 1.0.0 via root token.
    const adminTok = await publishFlow(env, "1.0.0");
    const aliceSess = await makeSessionFor(env.atom, alice.id);
    const readTok = await makeTokenFor(env.atom, env.root, ["atom.get", "atom.list"]);
    const boundFlowTok = await makeTokenFor(env.atom, env.root, ["atom.get", "atom.list", "flow.run"], [alice.dir]);

    // Pre-proof syntax checks fail 400 even WITHOUT `current` password proof, and even BEFORE 404/403 (non-admin on nonexistent version).
    const protoRaw = JSON.stringify({ runs: true, file: FILE, flows: FLOWS, roles: { placeholder: [`user:${alice.id}`] } }).replace(
      '"placeholder"',
      '"__proto__"',
    );
    const protoRes = await http(env.atom, "PUT", `${R}/${SHOP}/1.0.0/runs`, {
      session: adminSess,
      headers: { "content-type": "application/json" },
      body: protoRaw,
    });
    expect([protoRes.status, protoRes.body.error]).toEqual([400, "input.invalid"]);

    // Syntax check runs before 404/403: non-admin targeting nonexistent version with invalid roles gets 400.
    const pre404 = await http(env.atom, "PUT", `${R}/${SHOP}/9.9.9/runs`, {
      session: aliceSess,
      body: { runs: true, file: FILE, flows: FLOWS, roles: { "bad space": [`user:${alice.id}`] } },
    });
    expect([pre404.status, pre404.body.error]).toEqual([400, "input.invalid"]);

    const badSyntax = [
      { runs: true, file: FILE, flows: FLOWS, roles: { "bad space": [`user:${alice.id}`] } },
      { runs: true, file: FILE, flows: FLOWS, roles: { r: ["user:user/guest"] } },
      { runs: true, file: FILE, flows: FLOWS, roles: { r: ["group:group/unauthenticated"] } },
      { runs: true, file: FILE, flows: FLOWS, roles: { r: ["badtarget"] } },
      { runs: true, file: FILE, flows: FLOWS, roles: { r: [] } },
      { runs: true, file: FILE, flows: FLOWS, roles: { r: [`user:${alice.id}`, `user:${alice.id}`] } },
      { runs: true, file: FILE, flows: FLOWS, direct: "yes" },
    ];
    for (const body of badSyntax) {
      const res = await http(env.atom, "PUT", `${R}/${SHOP}/1.0.0/runs`, { session: adminSess, body });
      expect([body, res.status, res.body.error]).toEqual([body, 400, "input.invalid"]);
    }

    // Stolen admin session without `current` proof gets 401 sign_in.again BEFORE target existence lookup (zero oracle).
    const noProofMissing = await http(env.atom, "PUT", `${R}/${SHOP}/1.0.0/runs`, {
      session: adminSess,
      body: { runs: true, file: FILE, flows: FLOWS, roles: { reviewer: ["user:00000000-0000-0000-0000-000000000099"] } },
    });
    expect([noProofMissing.status, noProofMissing.body.error]).toEqual([401, "sign_in.again"]);

    // With proof: missing user/group, guest ID, unauthenticated group ID, and post-canonicalization duplicate fail 400.
    for (const targets of [
      ["user:00000000-0000-0000-0000-000000000099"],
      ["group:00000000-0000-0000-0000-000000000099"],
      ["group:group/no-such-group"],
      [`user:${guestId}`],
      [`group:${unauthId}`],
      [`group:${team.id}`, "group:group/reviewers"],
    ]) {
      const res = await http(env.atom, "PUT", `${R}/${SHOP}/1.0.0/runs`, {
        session: adminSess,
        body: { runs: true, file: FILE, flows: FLOWS, current: ADMIN_PASSWORD, roles: { reviewer: targets } },
      });
      expect([targets, res.status, res.body.error]).toEqual([targets, 400, "input.invalid"]);
    }

    // Canonicalize group:<urn> -> group:<id> and verify update when file/flows unchanged.
    const setRoles = await http(env.atom, "PUT", `${R}/${SHOP}/1.0.0/runs`, {
      session: adminSess,
      body: { runs: true, file: FILE, flows: FLOWS, current: ADMIN_PASSWORD, roles: { reviewer: ["group:group/reviewers", `user:${bob.id}`] }, direct: true },
    });
    expect(setRoles.status).toBe(200);
    expect(setRoles.body.version.runs.roles).toEqual({ reviewer: [`group:${team.id}`, `user:${bob.id}`] });
    expect(setRoles.body.version.runs.direct).toBe(true);

    // Visibility across G12, G13, G14, F2, G15:
    // Admin session & flow.run token see roles/direct.
    const g12Admin = await http(env.atom, "GET", `${R}/${SHOP}/1.0.0`, { session: adminSess });
    expect(g12Admin.body.version.runs.roles).toEqual({ reviewer: [`group:${team.id}`, `user:${bob.id}`] });
    expect(g12Admin.body.version.runs.direct).toBe(true);

    const g12Tok = await http(env.atom, "GET", `${R}/${SHOP}/1.0.0`, { token: adminTok });
    expect(g12Tok.body.version.runs.roles).toEqual({ reviewer: [`group:${team.id}`, `user:${bob.id}`] });

    const g13Admin = await http(env.atom, "GET", `${R}/${SHOP}`, { session: adminSess });
    expect(g13Admin.body.versions.find((v: any) => v.version === "1.0.0").runs.roles).toEqual({ reviewer: [`group:${team.id}`, `user:${bob.id}`] });

    const g14Admin = await http(env.atom, "GET", `${R}/${SHOP}/${encodeURIComponent("^1.0.0")}`, { session: adminSess });
    expect(g14Admin.body.version.runs.roles).toEqual({ reviewer: [`group:${team.id}`, `user:${bob.id}`] });

    const g15Admin = await http(env.atom, "PUT", `${R}/${SHOP}/1.0.0/yanked`, { session: adminSess, body: { yanked: false } });
    expect(g15Admin.body.version.runs.roles).toEqual({ reviewer: [`group:${team.id}`, `user:${bob.id}`] });

    // Grant read on the `@acme/asks` registry scope so non-admins, guests, read-only tokens, and app tokens can read it (`200`),
    // proving they NEVER see `runs.roles` or `runs.direct`!
    const scopeAtom = (await env.kernel.child((await env.kernel.byUrn("registry"))!.id, "@acme"))!;
    await grantRead(env.atom, scopeAtom.id, (await env.kernel.byUrn("group/authenticated"))!.id, true);
    await grantRead(env.atom, scopeAtom.id, guestId, false);

    // Non-admin session, guest, read-only token, and flow.run token bound elsewhere NEVER see roles or direct.
    for (const [label, opts] of [
      ["non-admin session", { session: aliceSess }],
      ["guest", {}],
      ["read-only token", { token: readTok }],
    ] as const) {
      const v = await http(env.atom, "GET", `${R}/${SHOP}/1.0.0`, opts);
      expect([label, v.status, v.body.version?.runs?.roles, v.body.version?.runs?.direct]).toEqual([label, 200, undefined, undefined]);
      const p = await http(env.atom, "GET", `${R}/${SHOP}`, opts);
      expect([label, p.status, p.body.versions.find((x: any) => x.version === "1.0.0").runs?.roles]).toEqual([label, 200, undefined]);
      const r = await http(env.atom, "GET", `${R}/${SHOP}/${encodeURIComponent("^1.0.0")}`, opts);
      expect([label, r.status, r.body.version?.runs?.roles]).toEqual([label, 200, undefined]);
    }
    // flow.run token bound outside registry cannot reach the entry at all (404).
    expect((await http(env.atom, "GET", `${R}/${SHOP}/1.0.0`, { token: boundFlowTok })).status).toBe(404);

    // Omitting roles/direct preserves existing run.roles (matching VT5 secrets).
    const preserved = await http(env.atom, "PUT", `${R}/${SHOP}/1.0.0/runs`, {
      session: adminSess,
      body: { runs: true, file: FILE, flows: FLOWS, current: ADMIN_PASSWORD },
    });
    expect(preserved.status).toBe(200);
    expect(preserved.body.version.runs.roles).toEqual({ reviewer: [`group:${team.id}`, `user:${bob.id}`] });
    expect(preserved.body.version.runs.direct).toBe(true);

    // Explicit `roles: {}` clears roles while preserving `direct: true`.
    const clearedRolesOnly = await http(env.atom, "PUT", `${R}/${SHOP}/1.0.0/runs`, {
      session: adminSess,
      body: { runs: true, file: FILE, flows: FLOWS, roles: {}, current: ADMIN_PASSWORD },
    });
    expect(clearedRolesOnly.status).toBe(200);
    expect(clearedRolesOnly.body.version.runs.roles).toBeUndefined();
    expect(clearedRolesOnly.body.version.runs.direct).toBe(true);

    // Explicit `direct: false` clears direct too and prunes empty run.entry.
    const clearedAll = await http(env.atom, "PUT", `${R}/${SHOP}/1.0.0/runs`, {
      session: adminSess,
      body: { runs: true, file: FILE, flows: FLOWS, direct: false, current: ADMIN_PASSWORD },
    });
    expect(clearedAll.status).toBe(200);
    expect(clearedAll.body.version.runs.roles).toBeUndefined();
    expect(clearedAll.body.version.runs.direct).toBeUndefined();
    const runChildren = (await env.kernel.children(env.runs)).atoms.filter(c => c.doc.type === "run.entry");
    expect(runChildren.length).toBe(0);

    // Re-set roles, then runs: false removes run.roles atomically.
    expect(
      (
        await http(env.atom, "PUT", `${R}/${SHOP}/1.0.0/runs`, {
          session: adminSess,
          body: { runs: true, file: FILE, flows: FLOWS, current: ADMIN_PASSWORD, roles: { reviewer: [`user:${alice.id}`] } },
        })
      ).status,
    ).toBe(200);
    expect((await env.kernel.children(env.runs)).atoms.filter(c => c.doc.type === "run.entry").length).toBe(1);
    const off = await http(env.atom, "PUT", `${R}/${SHOP}/1.0.0/runs`, {
      session: adminSess,
      body: { runs: false },
    });
    expect(off.status).toBe(200);
    expect((await env.kernel.children(env.runs)).atoms.filter(c => c.doc.type === "run.entry").length).toBe(0);

    // Store without `runs` folder refuses roles/direct with 500 store.failed.
    const noRunsDir = tempDir("atom-asks-noruns-");
    const envNoRuns = await openEnv({}, noRunsDir);
    const tokNR = await publishFlow(envNoRuns, "1.0.0");
    await envNoRuns.kernel.transaction(tx => tx.remove(envNoRuns.runs));
    const failNR = await http(envNoRuns.atom, "PUT", `${R}/${SHOP}/1.0.0/runs`, {
      token: tokNR,
      body: { runs: true, file: FILE, flows: FLOWS, direct: true },
    });
    expect([failNR.status, failNR.body.error]).toEqual([500, "store.failed"]);
  });

  test("AS4 AS5 AS6: list/detail, auth order, Origin: null, passive used, sorting, cursors, ?about=, redaction, and 0s revocation", async () => {
    const env = await openEnv();
    const alice = await createUser(env.atom, "alice@as5.test");
    const bob = await createUser(env.atom, "bob@as5.test");
    const carol = await createUser(env.atom, "carol@as5.test");
    const approvers = await createGroup(env.atom, "approvers", [alice.id, bob.id], "group/approvers");

    const tok = await publishFlow(env, "1.0.0", {
      roles: { reviewer: [`group:${approvers.id}`], solo: [`user:${alice.id}`] },
      direct: true,
    });
    const addr = await addAddress(env, tok, "steps");

    // Create atoms for `about`:
    // 1. Alice's own folder -> navigable by Alice, NOT by Bob.
    // 2. A shared folder under Alice's dir where Alice is owner and Bob only has read on child (NOT parent) -> non-SC10-navigable for Bob!
    // 3. A secret folder (under `secrets`) -> out(kernel).ofReach, silently omitted on commit!
    const aliceNote = await env.kernel.transaction(tx =>
      tx.create({ parent_id: alice.dir, doc: { name: "Invoice 42", type: "note" } }),
    );
    const sharedChild = await env.kernel.transaction(async tx => {
      const hiddenParent = await tx.create({ parent_id: alice.dir, doc: { name: "Hidden", type: "folder" } });
      return tx.create({ parent_id: hiddenParent.id, doc: { name: "Deep Doc", type: "note" } });
    });
    await grantRead(env.atom, sharedChild.id, alice.id);
    await grantRead(env.atom, sharedChild.id, bob.id);
    const aliceSess = await makeSessionFor(env.atom, alice.id);
    const bobSess = await makeSessionFor(env.atom, bob.id);
    const carolSess = await makeSessionFor(env.atom, carol.id);
    const aliceTok = await makeTokenFor(env.atom, alice.id, ["atom.get", "atom.list"]);
    const aliceBoundTok = await makeTokenFor(env.atom, alice.id, ["atom.get", "atom.list"], [alice.dir]);
    const rootSess = await makeSessionFor(env.atom, env.root);
    const secretChildId = aliceSess.sessionId!;

    // Create 3 asks with distinct `until` ordering:
    // Ask A: no until (should sort LAST)
    // Ask B: until +120s (middle)
    // Ask C: until +60s (FIRST), about secretChild (session atom under `sessions` — out(kernel).ofReach, silently omitted on commit!)
    const resA = await invokeFlow(env, addr.path, {
      legs: [{ wait: { key: true, ask: { say: "Ask A (no deadline)", of: ["reviewer"], about: aliceNote.id, answers: [{ name: "yes", label: "Yes" }] } } }],
    });
    expect(resA.status).toBe(202);
    const runA = resA.body.run.id as Id;
    expect(resA.body.ask).toBeUndefined();
    expect(resA.body.asked).toBeUndefined();

    const resB = await invokeFlow(env, addr.path, {
      legs: [{ wait: { in: 120_000, ask: { say: "Ask B (later)", of: ["reviewer"], about: sharedChild.id, answers: [{ name: "ok", label: "OK" }] } } }],
    });
    expect(resB.status).toBe(202);
    const runB = resB.body.run.id as Id;

    const resC = await invokeFlow(env, addr.path, {
      legs: [{ wait: { in: 60_000, ask: { say: "Ask C (soonest)", of: [`user:${alice.id}`], about: secretChildId, answers: [{ name: "go", label: "Go" }] } } }],
    });
    expect(resC.status).toBe(202);
    const runC = resC.body.run.id as Id;

    // Secret `about` was silently omitted on commit.
    const atomC = (await runOf(env.kernel, runC))!.run;
    const storedC = runIn(atomC);
    expect(storedC.ask?.about).toBeUndefined();
    expect(typeof atomC.doc.asked_at).toBe("string");
    expect(typeof storedC.asked_at).toBe("number");
    expect(storedC.asked).toEqual([`user:${alice.id}`]);

    // GET /api/v1/runs/<id> omits all private ask fields.
    const runView = await http(env.atom, "GET", `/api/v1/runs/${runA}`, { session: rootSess });
    expect(runView.status).toBe(200);
    expect(runView.body.ask).toBeUndefined();
    expect(runView.body.asked_at).toBeUndefined();
    expect(runView.body.asked).toBeUndefined();

    // Auth & Origin checks on /me/asks and /me/asks/:id.
    const guestAsks = await http(env.atom, "GET", "/api/v1/me/asks");
    expect([guestAsks.status, guestAsks.body.error]).toEqual([401, "session.unknown"]);
    const tokAsks = await http(env.atom, "GET", "/api/v1/me/asks", { token: aliceTok });
    expect([tokAsks.status, tokAsks.body.error]).toEqual([401, "session.unknown"]);
    const boundAsks = await http(env.atom, "GET", "/api/v1/me/asks", { token: aliceBoundTok });
    expect([boundAsks.status, boundAsks.body.error]).toEqual([401, "session.unknown"]);
    const tokOne = await http(env.atom, "GET", `/api/v1/me/asks/${runA}`, { token: aliceTok });
    expect([tokOne.status, tokOne.body.error]).toEqual([401, "session.unknown"]);

    // Origin: null refused 403 request.forged with NO ACAO: null on BOTH GET and OPTIONS.
    for (const path of ["/api/v1/me/asks", `/api/v1/me/asks/${runA}`, `/api/v1/runs/${runA}/answer`]) {
      for (const method of ["OPTIONS", path.endsWith("/answer") ? "POST" : "GET"]) {
        const res = await http(env.atom, method, path, { session: aliceSess, origin: "null" });
        expect([method, path, res.status, res.body?.error, res.headers.get("access-control-allow-origin")]).toEqual([
          method,
          path,
          403,
          "request.forged",
          null,
        ]);
      }
    }

    // X-Atom-Passive: 1 does not touch session.doc.used.
    const usedBefore = (await env.kernel.get(aliceSess.sessionId!))!.doc.used;
    await Bun.sleep(20);
    const passive = await http(env.atom, "GET", "/api/v1/me/asks", { session: aliceSess, headers: { "x-atom-passive": "1" } });
    expect(passive.status).toBe(200);
    expect((await env.kernel.get(aliceSess.sessionId!))!.doc.used).toBe(usedBefore);

    // Sorting: C (soonest until), B (later until), A (no until).
    expect(passive.body.asks.map((x: any) => x.run.id)).toEqual([runC, runB, runA]);

    // Alice sees `about` on A and B (both under Alice's dir), omitted on C (secret).
    const itemAForAlice = passive.body.asks.find((x: any) => x.run.id === runA);
    expect(itemAForAlice.about).toEqual({ id: aliceNote.id, name: "Invoice 42", type: "note" });
    expect(itemAForAlice.from).toEqual({ flow: "steps" }); // Alice has no atom.get on entry or source -> redacted!
    const itemBForAlice = passive.body.asks.find((x: any) => x.run.id === runB);
    expect(itemBForAlice.about).toEqual({ id: sharedChild.id, name: "Deep Doc", type: "note" });
    const itemCForAlice = passive.body.asks.find((x: any) => x.run.id === runC);
    expect(itemCForAlice.about).toBeUndefined();

    // Grant Alice read on `@acme` registry scope -> `from.entry` & `from.version` appear (still no `from.source`!).
    await grantRead(env.atom, (await env.kernel.child((await env.kernel.byUrn("registry"))!.id, "@acme"))!.id, alice.id);
    const detailA = await http(env.atom, "GET", `/api/v1/me/asks/${runA}`, { session: aliceSess });
    expect(detailA.status).toBe(200);
    expect(detailA.body.ask.from).toEqual({ flow: "steps", entry: SHOP, version: "1.0.0" });

    // Bob sees B and A (via group), NOT C (direct to Alice).
    // Bob cannot see `about` on A (unreadable) OR on B (under Alice's unreadable parent -> fails SC10!).
    const bobList = await http(env.atom, "GET", "/api/v1/me/asks", { session: bobSess });
    expect(bobList.status).toBe(200);
    expect(bobList.body.asks.map((x: any) => x.run.id)).toEqual([runB, runA]);
    expect(bobList.body.asks[0].about).toBeUndefined();
    expect(bobList.body.asks[1].about).toBeUndefined();

    // Carol sees nothing; detail for A returns 404.
    expect((await http(env.atom, "GET", "/api/v1/me/asks", { session: carolSess })).body.asks).toEqual([]);
    expect((await http(env.atom, "GET", `/api/v1/me/asks/${runA}`, { session: carolSess })).status).toBe(404);

    // ?about= filter: Alice gets [A] for aliceNote, Bob gets [] (zero oracle & zero AS6 bypass for sharedChild too!).
    expect((await http(env.atom, "GET", `/api/v1/me/asks?about=${aliceNote.id}`, { session: aliceSess })).body.asks.map((x: any) => x.run.id)).toEqual([runA]);
    expect((await http(env.atom, "GET", `/api/v1/me/asks?about=${aliceNote.id}`, { session: bobSess })).body.asks).toEqual([]);
    expect((await http(env.atom, "GET", `/api/v1/me/asks?about=${sharedChild.id}`, { session: bobSess })).body.asks).toEqual([]);
    expect((await http(env.atom, "GET", `/api/v1/me/asks?about=${secretChildId}`, { session: aliceSess })).body.asks).toEqual([]);

    // Pagination with ?limit=1 and domain-separated ?after= cursor.
    const p1 = await http(env.atom, "GET", "/api/v1/me/asks?limit=1", { session: aliceSess });
    expect([p1.status, p1.body.asks.map((x: any) => x.run.id), typeof p1.body.next]).toEqual([200, [runC], "string"]);
    const p2 = await http(env.atom, "GET", `/api/v1/me/asks?limit=1&after=${encodeURIComponent(p1.body.next)}`, { session: aliceSess });
    expect([p2.status, p2.body.asks.map((x: any) => x.run.id), typeof p2.body.next]).toEqual([200, [runB], "string"]);
    const p3 = await http(env.atom, "GET", `/api/v1/me/asks?limit=1&after=${encodeURIComponent(p2.body.next)}`, { session: aliceSess });
    expect([p3.status, p3.body.asks.map((x: any) => x.run.id), p3.body.next]).toEqual([200, [runA], null]);

    // Cross-user cursor, wrong-about cursor, garbage cursor, bad limit -> 400.
    expect((await http(env.atom, "GET", `/api/v1/me/asks?after=${encodeURIComponent(p1.body.next)}`, { session: bobSess })).body.error).toBe("page.invalid");
    expect((await http(env.atom, "GET", `/api/v1/me/asks?about=${aliceNote.id}&after=${encodeURIComponent(p1.body.next)}`, { session: aliceSess })).body.error).toBe("page.invalid");
    expect((await http(env.atom, "GET", "/api/v1/me/asks?after=not-a-cursor", { session: aliceSess })).body.error).toBe("page.invalid");
    expect((await http(env.atom, "GET", "/api/v1/me/asks?limit=0", { session: aliceSess })).status).toBe(400);
    expect((await http(env.atom, "GET", "/api/v1/me/asks?limit=51", { session: aliceSess })).status).toBe(400);

    // 0-second revocation: remove Bob from approvers group -> Bob loses A and B immediately!
    await env.kernel.transaction(tx => tx.remove(approvers.memberAtoms[bob.id]!));
    expect((await http(env.atom, "GET", "/api/v1/me/asks", { session: bobSess })).body.asks).toEqual([]);
    expect((await http(env.atom, "GET", `/api/v1/me/asks/${runA}`, { session: bobSess })).status).toBe(404);

    // Keyed POST /message clears ask & asked_at atomically (retaining asked: ["reviewer"] for AS7).
    const keyA = resA.body.tell.key as string;
    const keyed = await http(env.atom, "POST", `/api/v1/runs/${runA}/message`, {
      token: tok,
      body: { key: keyA, name: "yes", data: { via: "key" } },
    });
    expect(keyed.status).toBe(202);
    expect((await http(env.atom, "GET", `/api/v1/me/asks/${runA}`, { session: aliceSess })).status).toBe(404);
    const afterKey = runIn((await runOf(env.kernel, runA))!.run);
    expect(afterKey.ask).toBeUndefined();
    expect(afterKey.asked_at).toBeUndefined();
    expect(afterKey.asked).toEqual(["reviewer"]);

    // 0-second revocation: yank version -> Alice loses remaining asks (B, C) from that version immediately!
    expect((await http(env.atom, "PUT", `${R}/${SHOP}/1.0.0/yanked`, { token: tok, body: { yanked: true } })).status).toBe(200);
    expect((await http(env.atom, "GET", "/api/v1/me/asks", { session: aliceSess })).body.asks).toEqual([]);
    expect((await http(env.atom, "GET", `/api/v1/me/asks/${runB}`, { session: aliceSess })).status).toBe(404);
  });

  test("AS7 AS8 AS9: POST /runs/:id/answer validation (422 ask.invalid), check order, concurrency, and run.message", async () => {
    const env = await openEnv();
    const alice = await createUser(env.atom, "alice@as7.test");
    const bob = await createUser(env.atom, "bob@as7.test");
    const carol = await createUser(env.atom, "carol@as7.test");
    const team = await createGroup(env.atom, "team", [alice.id, bob.id]);

    const tok = await publishFlow(env, "1.0.0", { roles: { reviewer: [`group:${team.id}`] } });
    const addr = await addAddress(env, tok, "steps");
    const aliceSess = await makeSessionFor(env.atom, alice.id);
    const bobSess = await makeSessionFor(env.atom, bob.id);
    const carolSess = await makeSessionFor(env.atom, carol.id);
    const aliceTok = await makeTokenFor(env.atom, alice.id, ["atom.get", "atom.update"]);

    const logFile = join(tempDir("atom-asks-log-"), "legs.jsonl");
    const form = {
      type: "object",
      properties: {
        email: { type: "string", format: "email" },
        day: { type: "string", format: "date" },
        at: { type: "string", format: "date-time" },
        link: { type: "string", format: "uri" },
        note: { type: "string", minLength: 2, maxLength: 10 },
        count: { type: "integer", minimum: 1, maximum: 5 },
        score: { type: "number", minimum: -5, maximum: 5 },
        kind: { type: "string", enum: ["a", "b"] },
        choice: { type: "string", oneOf: [{ const: "x", title: "X" }, { const: "y", title: "Y" }] },
        flag: { type: "boolean", default: true },
      },
      required: ["note"],
    };

    const started = await invokeFlow(env, addr.path, {
      to: logFile,
      legs: [
        {
          wait: {
            for: ["approve", "reject", "internal"],
            key: true,
            ask: {
              say: "Review order",
              of: ["reviewer"],
              answers: [
                { name: "approve", label: "Approve" },
                { name: "reject", label: "Reject", form: false },
              ],
              form,
            },
          },
        },
        {
          // Leg 2 waits WITHOUT ask -> must clear `asked` too!
          wait: { for: ["done"], key: true },
        },
        { returns: { finished: true } },
      ],
    });
    expect(started.status).toBe(202);
    const runId = started.body.run.id as Id;

    // Check order: guest/token -> 401; missing guard -> 403; oversize -> 413; extra keys (by/asked/key) -> 400.
    expect((await http(env.atom, "POST", `/api/v1/runs/${runId}/answer`, { body: { name: "approve" } })).status).toBe(401);
    expect((await http(env.atom, "POST", `/api/v1/runs/${runId}/answer`, { token: aliceTok, body: { name: "approve" } })).status).toBe(401);
    expect((await http(env.atom, "POST", `/api/v1/runs/${runId}/answer`, { session: aliceSess, guard: null, body: { name: "approve" } })).body.error).toBe("request.forged");
    expect((await http(env.atom, "POST", `/api/v1/runs/${runId}/answer`, { session: aliceSess, body: "x".repeat(VALUE_BYTES + 100), headers: { "content-type": "application/json" } })).status).toBe(413);
    for (const badBody of [
      { name: "approve", by: alice.id },
      { name: "approve", asked: true },
      { name: "approve", key: "k" },
      { name: "" },
    ]) {
      const r = await http(env.atom, "POST", `/api/v1/runs/${runId}/answer`, { session: aliceSess, body: badBody });
      expect([badBody, r.status, r.body.error]).toEqual([badBody, 400, "input.invalid"]);
    }

    // Untargeted Carol -> 404 (zero oracle).
    expect((await http(env.atom, "POST", `/api/v1/runs/${runId}/answer`, { session: carolSess, body: { name: "approve" } })).status).toBe(404);

    // Authorized Alice picking "internal" (in `for`, NOT in `ask.answers`) -> 409 run.not_waiting.
    const hiddenName = await http(env.atom, "POST", `/api/v1/runs/${runId}/answer`, { session: aliceSess, body: { name: "internal" } });
    expect([hiddenName.status, hiddenName.body.error]).toEqual([409, "run.not_waiting"]);

    // AS8: `form: false` answer rejects `data` with 422 `unexpected`.
    const unexp = await http(env.atom, "POST", `/api/v1/runs/${runId}/answer`, {
      session: aliceSess,
      body: { name: "reject", data: { note: "hi" } },
    });
    expect([unexp.status, unexp.body]).toEqual([422, { error: "ask.invalid", issues: [{ path: "", code: "unexpected" }] }]);

    // AS8: test every validation issue code + bare property names + zero value echo + zero writes on 422.
    const badForm = await http(env.atom, "POST", `/api/v1/runs/${runId}/answer`, {
      session: aliceSess,
      body: {
        name: "approve",
        data: {
          email: "not-an-email",
          day: "2026-02-30",
          at: "2026-01-01T12:00:00", // missing timezone
          link: "javascript:alert(1)",
          count: 1.5,
          score: 99,
          kind: "secret-val-should-not-echo",
          choice: "z",
          flag: "true",
          extraKey: 1,
        },
      },
    });
    expect(badForm.status).toBe(422);
    expect(badForm.body.error).toBe("ask.invalid");
    expect(badForm.text).not.toContain("secret-val-should-not-echo");
    const byPath = Object.fromEntries(badForm.body.issues.map((i: any) => [i.path, i.code]));
    expect(byPath).toEqual({
      note: "required",
      email: "format",
      day: "format",
      at: "format",
      link: "format",
      count: "type",
      score: "maximum",
      kind: "enum",
      choice: "enum",
      flag: "type",
      "": "unknown",
    });

    // minLength, maxLength, minimum, raw newline / non-ASCII whitespace in uri.
    const moreBad = await http(env.atom, "POST", `/api/v1/runs/${runId}/answer`, {
      session: aliceSess,
      body: {
        name: "approve",
        data: {
          note: "a",
          count: 0,
          link: "https://example.com/\nfoo",
          day: "2024-02-29", // valid leap year
          at: "2026-01-01T12:00:00Z", // valid
        },
      },
    });
    expect(moreBad.status).toBe(422);
    expect(Object.fromEntries(moreBad.body.issues.map((i: any) => [i.path, i.code]))).toEqual({
      note: "minLength",
      count: "minimum",
      link: "format",
    });

    const tooLong = await http(env.atom, "POST", `/api/v1/runs/${runId}/answer`, {
      session: aliceSess,
      body: { name: "approve", data: { note: "12345678901", link: "https://example.com/\u00a0foo" } },
    });
    expect(tooLong.status).toBe(422);
    expect(Object.fromEntries(tooLong.body.issues.map((i: any) => [i.path, i.code]))).toEqual({
      note: "maxLength",
      link: "format",
    });

    // Ask is STILL waiting after 422s (zero writes on rollback).
    expect((await http(env.atom, "GET", `/api/v1/me/asks/${runId}`, { session: aliceSess })).status).toBe(200);

    // Concurrent answers from Alice and Bob in the same group (sending raw JSON `"score":-0` to prove server-side -0 -> 0 normalization) -> strictly one 202 and one 409!
    const validRaw =
      '{"name":"approve","data":{"note":"looks good","email":"ok@example.com","day":"2024-02-29","at":"2026-01-01T12:00:00+02:00","link":"https://example.com/ok","count":3,"score":-0,"kind":"a","choice":"x"}}';
    const [rAlice, rBob] = await Promise.all([
      http(env.atom, "POST", `/api/v1/runs/${runId}/answer`, { session: aliceSess, headers: { "content-type": "application/json" }, body: validRaw }),
      http(env.atom, "POST", `/api/v1/runs/${runId}/answer`, { session: bobSess, headers: { "content-type": "application/json" }, body: validRaw }),
    ]);
    const statuses = [rAlice.status, rBob.status].sort((a, b) => a - b);
    expect(statuses).toEqual([202, 409]);
    const winner = rAlice.status === 202 ? alice.id : bob.id;
    const loser = rAlice.status === 409 ? rAlice : rBob;
    expect(loser.body.error).toBe("run.not_waiting");

    // Wait for leg 2 to run and verify AS9 `run.message`: `{ name, data, by, asked: true }`, no default injection for `flag`, `-0` -> `0`.
    const leg2 = await waitFor(() => {
      try {
        const rows = readFileSync(logFile, "utf8").trim().split("\n").map(l => JSON.parse(l));
        return rows.find((r: any) => r.leg === 2);
      } catch {
        return null;
      }
    });
    expect(leg2.message).toEqual({
      name: "approve",
      data: {
        note: "looks good",
        email: "ok@example.com",
        day: "2024-02-29",
        at: "2026-01-01T12:00:00+02:00",
        link: "https://example.com/ok",
        count: 3,
        score: 0,
        kind: "a",
        choice: "x",
      },
      by: winner,
      asked: true,
    });
    expect(Object.is(leg2.message.data.score, 0)).toBe(true);
    expect("flag" in leg2.message.data).toBe(false);

    // Leg 2 waited WITHOUT ask -> `asked` is cleared from the run atom!
    await waitFor(async () => runIn((await runOf(env.kernel, runId))!.run).state === "waiting");
    const afterLeg2 = runIn((await runOf(env.kernel, runId))!.run);
    expect(afterLeg2.ask).toBeUndefined();
    expect(afterLeg2.asked_at).toBeUndefined();
    expect(afterLeg2.asked).toBeUndefined();

    // Send keyed POST /message for leg 2 -> leg 3 receives strictly `{ name, data }` (no `asked`, no `by`).
    // Find leg 2's key by using a new run or reading `tell`? Better: run a second flow to check keyed `POST /message` delivery cleanly.
    const logFile2 = join(tempDir("atom-asks-log2-"), "legs2.jsonl");
    const keyedStart = await invokeFlow(env, addr.path, {
      to: logFile2,
      legs: [
        { wait: { for: ["approve"], key: true, ask: { say: "Via key", of: ["reviewer"], answers: [{ name: "approve", label: "Approve" }] } } },
        { returns: { done: true } },
      ],
    });
    expect(keyedStart.status).toBe(202);
    const keyedRun = keyedStart.body.run.id as Id;
    const keyedRes = await http(env.atom, "POST", `/api/v1/runs/${keyedRun}/message`, {
      token: tok,
      body: { key: keyedStart.body.tell.key, name: "approve", data: { k: 1 } },
    });
    expect(keyedRes.status).toBe(202);
    const keyedLeg2 = await waitFor(() => {
      try {
        const rows = readFileSync(logFile2, "utf8").trim().split("\n").map(l => JSON.parse(l));
        return rows.find((r: any) => r.leg === 2);
      } catch {
        return null;
      }
    });
    expect(keyedLeg2.message).toEqual({ name: "approve", data: { k: 1 } });
    expect(keyedLeg2.messageKeys).toEqual(["data", "name"]);

    // Mid-leg unmapped role race on leg 1 -> 502 flow.failed and zero run kept!
    const raceAddr = await addAddress(env, tok, "unmappedRace");
    const racePromise = invokeFlow(env, raceAddr.path, { waitMs: 250 });
    await Bun.sleep(60);
    // Explicitly clear roles while leg 1 is in-flight!
    expect((await http(env.atom, "PUT", `${R}/${SHOP}/1.0.0/runs`, { token: tok, body: { runs: true, file: FILE, flows: FLOWS, roles: {} } })).status).toBe(200);
    const raceRes = await racePromise;
    expect([raceRes.status, raceRes.body.error]).toEqual([502, "flow.failed"]);
  });

  test("AS4 multi-Atom: decoupled runs.sync() across two Atoms sharing one SQLite store & concurrent cross-Atom answers", async () => {
    const dir = tempDir("atom-asks-shared-");
    const atomA = await openEnv({}, dir, true);
    const alice = await createUser(atomA.atom, "alice@multi.test");
    const bob = await createUser(atomA.atom, "bob@multi.test");
    const team = await createGroup(atomA.atom, "multi-team", [alice.id, bob.id]);

    const tok = await publishFlow(atomA, "1.0.0", { roles: { reviewer: [`group:${team.id}`] } });
    const addr = await addAddress(atomA, tok, "steps");

    // Start second Atom B on the exact same SQLite file & files dir.
    const atomB = await openEnv({}, dir, false);

    const aliceOnA = await makeSessionFor(atomA.atom, alice.id);
    const aliceOnB = await makeSessionFor(atomB.atom, alice.id);
    const bobOnB = await makeSessionFor(atomB.atom, bob.id);

    // Create ask on Atom A.
    const logFile = join(tempDir("atom-asks-multi-log-"), "legs.jsonl");
    const res1 = await invokeFlow(atomA, addr.path, {
      to: logFile,
      legs: [
        { wait: { ask: { say: "Cross-Atom ask 1", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }] } } },
        { returns: { done: true } },
      ],
    });
    expect(res1.status).toBe(202);
    const run1 = res1.body.run.id as Id;

    // Atom B immediately sees the ask created on Atom A via runs.sync() (no triggers/firings needed!).
    const listOnB = await http(atomB.atom, "GET", "/api/v1/me/asks", { session: aliceOnB });
    expect(listOnB.status).toBe(200);
    expect(listOnB.body.asks.map((x: any) => x.run.id)).toEqual([run1]);

    // Concurrent answer across Atom A (Alice) and Atom B (Bob) -> strictly one 202 and one 409!
    const [rA, rB] = await Promise.all([
      http(atomA.atom, "POST", `/api/v1/runs/${run1}/answer`, { session: aliceOnA, body: { name: "ok" } }),
      http(atomB.atom, "POST", `/api/v1/runs/${run1}/answer`, { session: bobOnB, body: { name: "ok" } }),
    ]);
    expect([rA.status, rB.status].sort((a, b) => a - b)).toEqual([202, 409]);

    // Both Atom A and Atom B immediately see the ask gone!
    expect((await http(atomA.atom, "GET", "/api/v1/me/asks", { session: aliceOnA })).body.asks).toEqual([]);
    expect((await http(atomB.atom, "GET", "/api/v1/me/asks", { session: aliceOnB })).body.asks).toEqual([]);

    // Leg 2 runs strictly once.
    const leg2 = await waitFor(() => {
      try {
        const rows = readFileSync(logFile, "utf8").trim().split("\n").map(l => JSON.parse(l));
        return rows.filter((r: any) => r.leg === 2).length === 1 ? rows.find((r: any) => r.leg === 2) : null;
      } catch {
        return null;
      }
    });
    expect(leg2.message.asked).toBe(true);
  });

  test("AS10: live updates watch: { asks: true } — targeted notices, non-ask silence, revocations, bearer 4400", async () => {
    const env = await openEnv();
    const alice = await createUser(env.atom, "alice@watch.test");
    const bob = await createUser(env.atom, "bob@watch.test");
    const carol = await createUser(env.atom, "carol@watch.test");
    const team = await createGroup(env.atom, "watch-team", [alice.id, bob.id]);

    const tok = await publishFlow(env, "1.0.0", { roles: { reviewer: [`group:${team.id}`] } });
    const addr = await addAddress(env, tok, "steps");

    const aliceSess = await makeSessionFor(env.atom, alice.id);
    const bobSess = await makeSessionFor(env.atom, bob.id);
    const carolSess = await makeSessionFor(env.atom, carol.id);
    const aliceTok = await makeTokenFor(env.atom, alice.id, ["atom.get", "atom.list"]);

    const wsUrl = `ws://127.0.0.1:${env.atom.port}/api/v1/watch`;
    const host = `localhost:${env.atom.port}`;

    // Bearer token requesting `asks: true` closes 4400.
    const tokWs = new WatchClient(wsUrl, { host, authorization: `Bearer ${aliceTok}` });
    await tokWs.opened;
    tokWs.send({ watch: { asks: true } });
    expect((await tokWs.waitClose()).code).toBe(4400);

    // Open session watch clients for Alice, Bob, and Carol.
    const openWatcher = async (sess: Session) => {
      const c = new WatchClient(wsUrl, { host, origin: env.atom.origin, cookie: sess.cookie });
      await c.opened;
      c.send({ guard: sess.guard, watch: { asks: true } });
      const ready = await c.next();
      expect(ready.kind).toBe("ready");
      return c;
    };

    const wAlice = await openWatcher(aliceSess);
    const wBob = await openWatcher(bobSess);
    const wCarol = await openWatcher(carolSess);

    try {
      // Non-ask waiting run emits ZERO notices to asks watchers.
      const plain = await invokeFlow(env, addr.path, { legs: [{ wait: { for: ["ping"] } }] });
      expect(plain.status).toBe(202);
      await Promise.all([wAlice.expectNone(200), wBob.expectNone(200), wCarol.expectNone(200)]);

      // Ask created -> Alice & Bob get bare `{ kind: "changed", asks: true, cursor }`; Carol gets nothing!
      const ask1 = await invokeFlow(env, addr.path, {
        legs: [{ wait: { ask: { say: "Watch me", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }] } } }],
      });
      expect(ask1.status).toBe(202);
      const run1 = ask1.body.run.id as Id;

      const [mA1, mB1] = await Promise.all([wAlice.next(), wBob.next()]);
      expect(mA1.kind).toBe("changed");
      expect(mA1.asks).toBe(true);
      expect(Object.keys(mA1).sort()).toEqual(["asks", "cursor", "kind"]);
      expect(mB1.kind).toBe("changed");
      expect(mB1.asks).toBe(true);
      await wCarol.expectNone(200);

      // Role remap (moving reviewer from team -> carol) notifies BOTH oldTargets (Alice, Bob) AND newTargets (Carol)!
      expect(
        (
          await http(env.atom, "PUT", `${R}/${SHOP}/1.0.0/runs`, {
            token: tok,
            body: { runs: true, file: FILE, flows: FLOWS, roles: { reviewer: [`user:${carol.id}`] } },
          })
        ).status,
      ).toBe(200);
      const [mA2, mB2, mC2] = await Promise.all([wAlice.next(), wBob.next(), wCarol.next()]);
      expect([mA2.asks, mB2.asks, mC2.asks]).toEqual([true, true, true]);

      // Carol answers run1 -> Carol notified, Alice & Bob silent!
      expect((await http(env.atom, "POST", `/api/v1/runs/${run1}/answer`, { session: carolSess, body: { name: "ok" } })).status).toBe(202);
      const mC3 = await wCarol.next();
      expect([mC3.kind, mC3.asks]).toEqual(["changed", true]);
      await Promise.all([wAlice.expectNone(200), wBob.expectNone(200)]);

      // Yank revocation emits notice to active ask target (Carol).
      const ask2 = await invokeFlow(env, addr.path, {
        legs: [{ wait: { ask: { say: "Before yank", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }] } } }],
      });
      expect(ask2.status).toBe(202);
      expect((await wCarol.next()).asks).toBe(true);

      expect((await http(env.atom, "PUT", `${R}/${SHOP}/1.0.0/yanked`, { token: tok, body: { yanked: true } })).status).toBe(200);
      expect((await wCarol.next()).asks).toBe(true);

      // Catch-up via `after` does NOT replay ask changes from `runs`.
      const resume = new WatchClient(wsUrl, { host, origin: env.atom.origin, cookie: carolSess.cookie });
      await resume.opened;
      resume.send({ guard: carolSess.guard, watch: { asks: true }, after: mC2.cursor });
      const rReady = await resume.next();
      expect(rReady.kind).toBe("ready");
      await resume.expectNone(200);
      resume.close();

      // Unyank and create ask3, then verify `runs: false` and source removal both notify Carol.
      expect((await http(env.atom, "PUT", `${R}/${SHOP}/1.0.0/yanked`, { token: tok, body: { yanked: false } })).status).toBe(200);
      const ask3 = await invokeFlow(env, addr.path, {
        legs: [{ wait: { ask: { say: "Before runs off", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }] } } }],
      });
      expect(ask3.status).toBe(202);
      expect((await wCarol.next()).asks).toBe(true);

      expect((await http(env.atom, "PUT", `${R}/${SHOP}/1.0.0/runs`, { token: tok, body: { runs: false } })).status).toBe(200);
      expect((await wCarol.next()).asks).toBe(true);

      // Re-enable, create ask4, then remove the gateway address (source) -> notifies Carol.
      expect(
        (
          await http(env.atom, "PUT", `${R}/${SHOP}/1.0.0/runs`, {
            token: tok,
            body: { runs: true, file: FILE, flows: FLOWS, roles: { reviewer: [`user:${carol.id}`] } },
          })
        ).status,
      ).toBe(200);
      const ask4 = await invokeFlow(env, addr.path, {
        legs: [{ wait: { ask: { say: "Before source delete", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }] } } }],
      });
      expect(ask4.status).toBe(202);
      expect((await wCarol.next()).asks).toBe(true);

      await env.kernel.transaction(tx => tx.remove(addr.id));
      expect((await wCarol.next()).asks).toBe(true);
    } finally {
      wAlice.close();
      wBob.close();
      wCarol.close();
    }
  });

  test("AS3 AS4 AS7 AS8 AS9 edge cases: until expiry, URN reassignment, no-form unexpected data, lone surrogate", async () => {
    const env = await openEnv();
    const alice = await createUser(env.atom, "alice@edge.test");
    const carol = await createUser(env.atom, "carol@edge.test");
    const origGroup = await createGroup(env.atom, "orig", [alice.id], "group/orig-team");
    const impostorGroup = await createGroup(env.atom, "impostor", [carol.id]);

    const tok = await publishFlow(env, "1.0.0", { roles: { reviewer: ["group:group/orig-team"] } });
    const addr = await addAddress(env, tok, "steps");
    const aliceSess = await makeSessionFor(env.atom, alice.id);
    const carolSess = await makeSessionFor(env.atom, carol.id);

    // Reassign URN `group/orig-team` to `impostorGroup` -> canonicalized `group:<id>` MUST NOT redirect asks to Carol!
    await env.kernel.transaction(async tx => {
      await tx.update(origGroup.id, { urn: null });
      await tx.update(impostorGroup.id, { urn: "group/orig-team" });
    });

    const logFile = join(tempDir("atom-asks-edge-"), "legs.jsonl");
    const res1 = await invokeFlow(env, addr.path, {
      to: logFile,
      legs: [
        { wait: { in: 15_000, ask: { say: "No form ask", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }] } } },
        { returns: { expired: true } },
      ],
    });
    expect(res1.status).toBe(202);
    const run1 = res1.body.run.id as Id;

    // Alice still sees it; Carol does NOT.
    expect((await http(env.atom, "GET", `/api/v1/me/asks/${run1}`, { session: aliceSess })).status).toBe(200);
    expect((await http(env.atom, "GET", `/api/v1/me/asks/${run1}`, { session: carolSess })).status).toBe(404);

    // AS8: ask without `form` refuses ANY `data` (even `{}` or `null`) with 422 `unexpected`.
    for (const badData of [{}, null, "hi"]) {
      const r = await http(env.atom, "POST", `/api/v1/runs/${run1}/answer`, {
        session: aliceSess,
        body: { name: "ok", data: badData },
      });
      expect([badData, r.status, r.body]).toEqual([badData, 422, { error: "ask.invalid", issues: [{ path: "", code: "unexpected" }] }]);
    }

    // Advance clock past `until`: authorized Alice gets 409 run.not_waiting (not 404!), and `runs.look()` claims it and runs leg 2 with `message === undefined`.
    try {
      ahead = 20_000;
      const late = await http(env.atom, "POST", `/api/v1/runs/${run1}/answer`, { session: aliceSess, body: { name: "ok" } });
      expect([late.status, late.body.error]).toEqual([409, "run.not_waiting"]);

      const leg2 = await waitFor(() => {
        try {
          const rows = readFileSync(logFile, "utf8").trim().split("\n").map(l => JSON.parse(l));
          return rows.find((r: any) => r.leg === 2);
        } catch {
          return null;
        }
      });
      expect(leg2.message).toBeUndefined();
      await waitFor(async () => runIn((await runOf(env.kernel, run1))!.run).state === "returned");
      const finalRun = runIn((await runOf(env.kernel, run1))!.run);
      expect(finalRun.ask).toBeUndefined();
      expect(finalRun.asked_at).toBeUndefined();
      expect(finalRun.asked).toEqual(["reviewer"]);
    } finally {
      ahead = 0;
    }

    // AS8: lone surrogate string sent via raw JSON `"\\uD800"` rejected with 422 `type`.
    const res2 = await invokeFlow(env, addr.path, {
      legs: [
        {
          wait: {
            ask: {
              say: "Need text",
              of: ["reviewer"],
              answers: [{ name: "ok", label: "OK" }],
              form: { type: "object", properties: { note: { type: "string" } }, required: ["note"] },
            },
          },
        },
      ],
    });
    expect(res2.status).toBe(202);
    const run2 = res2.body.run.id as Id;
    const surr = await http(env.atom, "POST", `/api/v1/runs/${run2}/answer`, {
      session: aliceSess,
      headers: { "content-type": "application/json" },
      body: '{"name":"ok","data":{"note":"\\uD800"}}',
    });
    expect([surr.status, surr.body]).toEqual([422, { error: "ask.invalid", issues: [{ path: "note", code: "type" }] }]);

    // AS7: answering after yank revocation returns 404 (zero oracle), not 409.
    expect((await http(env.atom, "PUT", `${R}/${SHOP}/1.0.0/yanked`, { token: tok, body: { yanked: true } })).status).toBe(200);
    expect((await http(env.atom, "POST", `/api/v1/runs/${run2}/answer`, { session: aliceSess, body: { name: "ok", data: { note: "hi" } } })).status).toBe(404);
    expect((await http(env.atom, "PUT", `${R}/${SHOP}/1.0.0/yanked`, { token: tok, body: { yanked: false } })).status).toBe(200);

    // AS10 Kernel+Security regression: seeding `asks: true` (0 -> 1) while a non-asks watcher holds an older `position`
    // MUST NOT drop the subsequent ask-end notification when `tick()` processes both historical and new changes in one batch!
    const wsUrl = `ws://127.0.0.1:${env.atom.port}/api/v1/watch`;
    const host = `localhost:${env.atom.port}`;
    const wOther = new WatchClient(wsUrl, { host, origin: env.atom.origin, cookie: carolSess.cookie });
    await wOther.opened;
    wOther.send({ guard: carolSess.guard, watch: { atoms: [carol.dir] } });
    const otherReady = await wOther.next();
    expect(otherReady.kind).toBe("ready");

    // Cross-endpoint cursor (real watch cursor) rejected on `/me/asks` with 400 `page.invalid`.
    const wAsksReadyCheck = await http(env.atom, "GET", `/api/v1/me/asks?after=${encodeURIComponent(otherReady.cursor)}`, { session: aliceSess });
    expect([wAsksReadyCheck.status, wAsksReadyCheck.body.error]).toEqual([400, "page.invalid"]);

    // Create ask run3, immediately subscribe Alice `{ asks: true }` BEFORE next watch tick, then immediately answer run3.
    const res3 = await invokeFlow(env, addr.path, {
      legs: [{ wait: { ask: { say: "Seed race", of: ["reviewer"], answers: [{ name: "ok", label: "OK" }] } } }],
    });
    expect(res3.status).toBe(202);
    const run3 = res3.body.run.id as Id;
    const wAlice = new WatchClient(wsUrl, { host, origin: env.atom.origin, cookie: aliceSess.cookie });
    await wAlice.opened;
    wAlice.send({ guard: aliceSess.guard, watch: { asks: true } });
    expect((await wAlice.next()).kind).toBe("ready");
    expect((await http(env.atom, "POST", `/api/v1/runs/${run3}/answer`, { session: aliceSess, body: { name: "ok" } })).status).toBe(202);
    const endNotice = await wAlice.next();
    expect([endNotice.kind, endNotice.asks]).toEqual(["changed", true]);

    // AS10 `hasTargets` routes group-member reset to asks-only watcher (Alice removed from `origGroup`).
    await env.kernel.transaction(tx => tx.remove(origGroup.memberAtoms[alice.id]!));
    const resetNotice = await wAlice.next();
    expect(resetNotice.kind).toBe("reset");

    wAlice.close();
    wOther.close();

    // AS3: `folders(runs)` sweeps orphaned `run.entry` when its registry entry is removed.
    const entryAtom = (await env.kernel.child((await env.kernel.child((await env.kernel.byUrn("registry"))!.id, "@acme"))!.id, "asks"))!;
    expect((await env.kernel.child(env.runs, entryAtom.id))?.type).toBe("run.entry");
    await env.kernel.transaction(tx => tx.remove(entryAtom.id));
    await waitFor(async () => (await env.kernel.child(env.runs, entryAtom.id)) === null);
  });
});
