// AG1 to AG5, AG11, AG12, AG17 (the-agents.md, Part 1a): an agent is someone of its own under one
// person, asked at every call as its key, itself and its owner allow together; never an
// administrator; stopped at once; and the record keeps it apart from the person it acted for.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { Atom, Change, Id, Json } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import { authorOf } from "./agents/seen";
import { AGENTS_AT_MOST } from "./agents/kept";
import { told } from "./triggers/follow";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { AGENT_KEYS_AT_MOST, tokenStandsById } from "./store/tokens";

const PASSWORD = "a long enough password";
const ADMIN_PASSWORD = "the administrator's own password";
const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };

let atom: Started;
let kernel: Kernel;
let from = "127.0.40.1";
let tests = 0;
const ids: Record<string, Id> = {};

interface Answer {
  status: number;
  body: any;
  cookie: string | null;
}

interface Session {
  cookie: string;
  guard: string;
}

async function ask(method: string, path: string, options: { body?: unknown; session?: Session; token?: string } = {}): Promise<Answer> {
  const headers: Record<string, string> = { host: `localhost:${atom.port}`, "x-forwarded-for": from };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.session) {
    headers.origin = atom.origin;
    headers.cookie = options.session.cookie;
    if (method !== "GET") headers["x-atom-guard"] = options.session.guard;
  }
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
  const answer = await fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  const text = await answer.text();
  return { status: answer.status, body: text === "" ? null : JSON.parse(text), cookie: answer.headers.getSetCookie().filter(set => !/^(__Host-)?avioos-known/.test(set)).join(", ") || null };
}

async function signIn(name: string, password = PASSWORD): Promise<Session> {
  const answer = await ask("POST", "/api/v1/sign-in/password", { body: { name, password } });
  expect([name, answer.status]).toEqual([name, 200]);
  return { cookie: answer.cookie!.split(";")[0]!, guard: answer.body.guard };
}

let made = 0;
/** An agent of the one signed in, made with fresh proof. */
async function agentOf(session: Session, spec: Record<string, unknown> = {}, current = PASSWORD): Promise<any> {
  const answer = await ask("POST", "/api/v1/me/agents", { session, body: { name: `agent ${++made}`, permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"], current, ...spec } });
  expect([answer.status, answer.body?.error]).toEqual([201, undefined]);
  return answer.body;
}

/** A key of an agent, made with fresh proof. */
async function keyOf(session: Session, agent: Id, spec: Record<string, unknown> = {}, current = PASSWORD): Promise<{ token: string; id: Id; body: any }> {
  const answer = await ask("POST", `/api/v1/me/agents/${agent}/keys`, { session, body: { name: "the key", current, ...spec } });
  expect([answer.status, answer.body?.error]).toEqual([201, undefined]);
  return { token: answer.body.token, id: answer.body.id, body: answer.body };
}

async function folderIn(session: Session, parent: Id, name: string): Promise<Id> {
  const answer = await ask("POST", "/api/v1/atoms", { session, body: { parent_id: parent, doc: { name, type: "atom.folder" } } });
  expect([name, answer.status]).toEqual([name, 201]);
  return answer.body.id;
}

async function grant(atom_id: Id, user: Id, role: string): Promise<void> {
  const lists = (await kernel.byUrn("rbac"))!;
  let list = await kernel.child(lists.id, atom_id);
  if (list === null) {
    // W21: a list holds the administrators, as owners, from the start.
    list = await kernel.create({ parent_id: lists.id, doc: { name: atom_id, type: "atom.rbac" } });
    await kernel.create({ parent_id: list.id, doc: { name: (await kernel.byUrn("group/administrators"))!.id, type: "atom.rbac.group", role_id: (await kernel.byUrn("role/owner"))!.id } });
  }
  await kernel.create({ parent_id: list.id, doc: { name: user, type: "atom.rbac.user", role_id: (await kernel.byUrn(`role/${role}`))!.id } });
}

beforeAll(async () => {
  // MC10's rate is AG17's to count per agent (Part 1b): here it is out of the way of the counts of sessions.
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_FRONT: "127.0.0.1" }), log, { mcp: { rateLimit: 100_000 } });
  kernel = atom.kernel;
  const code = lines.findLast(line => line.startsWith("the setup code: "))!.slice("the setup code: ".length);
  const setup = await ask("POST", "/api/v1/setup", { body: { code, name: "admin@atom.test", password: ADMIN_PASSWORD } });
  ids.admin = setup.body.user.id;
  const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
  const people = (await kernel.byUrn("users"))!.id;
  for (const name of ["owner@atom.test", "other@atom.test", "many@atom.test", "off@atom.test", "gone@atom.test", "order-agents@atom.test"]) {
    const user = await ask("POST", "/api/v1/atoms", { session: admin, body: { parent_id: people, doc: { name, type: "atom.user" } } });
    ids[name] = user.body.id;
    expect((await ask("PUT", `/api/v1/users/${user.body.id}/password`, { session: admin, body: { password: PASSWORD, current: ADMIN_PASSWORD } })).status).toBe(200);
  }
  const owner = await signIn("owner@atom.test");
  ids.directory = (await kernel.child((await kernel.byUrn("userdirs"))!.id, ids["owner@atom.test"]!))!.id;
  ids.project = await folderIn(owner, ids.directory!, "project");
  ids.page = await folderIn(owner, ids.project!, "page");
  ids.elsewhere = await folderIn(owner, ids.directory!, "elsewhere");
  ids.adminDirectory = (await kernel.child((await kernel.byUrn("userdirs"))!.id, ids.admin!))!.id;
});

afterAll(async () => {
  await atom.stop();
});

beforeEach(() => {
  from = `127.0.40.${++tests}`;
});

/** An Atom of its own for counting MCP sessions and streams, with one owner, its agents' keys, the owner's own key and another person's. */
async function mcpWorld(mcp: Record<string, number> = {}) {
  const own = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_FRONT: "127.0.0.1" }), { info: () => {}, error: () => {} }, { mcp: { rateLimit: 100_000, ...mcp } });
  const k = own.kernel;
  const { ownerFolderOf, NEW_HOLDS } = await import("./agents/kept");
  const { makeAgentKey, makeToken } = await import("./store/tokens");
  const users = (await k.byUrn("users"))!.id;
  const owner = await k.create({ parent_id: users, doc: { name: "owner@mcp.test", type: "atom.user" } });
  const other = await k.create({ parent_id: users, doc: { name: "other@mcp.test", type: "atom.user" } });
  const spec = { label: "k", permissions: ["atom.get"], atoms: null, days: 1 };
  const ownToken = (await k.transaction(tx => makeToken(tx, owner.id, spec))).token;
  const othersToken = (await k.transaction(tx => makeToken(tx, other.id, spec))).token;
  const streams: { cancel(): Promise<void> }[] = [];
  const headers = (bearer: string, sid?: string) => ({ host: `localhost:${own.port}`, authorization: `Bearer ${bearer}`, "mcp-protocol-version": "2025-11-25", ...(sid ? { "mcp-session-id": sid } : {}) });
  const initialize = async (bearer: string): Promise<number> => (await opened(bearer)).status;
  const opened = (bearer: string) =>
    fetch(`http://127.0.0.1:${own.port}/mcp`, {
      method: "POST",
      headers: { ...headers(bearer), "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "c", version: "1" } } }),
    });
  const session = async (bearer: string): Promise<string> => {
    const answer = await opened(bearer);
    expect(answer.status).toBe(200);
    return answer.headers.get("mcp-session-id")!;
  };
  const stream = async (bearer: string, sid: string): Promise<number> => {
    const answer = await fetch(`http://127.0.0.1:${own.port}/mcp`, { headers: { ...headers(bearer, sid), accept: "text/event-stream" } });
    if (answer.status === 200) streams.push(answer.body!.getReader());
    else await answer.text();
    return answer.status;
  };
  return {
    ownToken,
    othersToken,
    initialize,
    session,
    stream,
    /** A session with its stream open: one that is never evicted to make room. */
    busy: async (bearer: string): Promise<number> => {
      const answer = await opened(bearer);
      if (answer.status !== 200) return answer.status;
      return stream(bearer, answer.headers.get("mcp-session-id")!);
    },
    ping: async (bearer: string, sid: string): Promise<number> =>
      (await fetch(`http://127.0.0.1:${own.port}/mcp`, { method: "POST", headers: { ...headers(bearer, sid), "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) })).status,
    /** A new agent of the owner, and its key. */
    agent: async (): Promise<string> =>
      k.transaction(async tx => {
        const folder = await ownerFolderOf(tx, owner.id, true);
        const now = new Date().toISOString();
        const doc = { type: "atom.agent", label: `agent ${Math.random()}`, permissions: ["atom.get"], atoms: null, holds: NEW_HOLDS, until: new Date(Date.now() + 86_400_000).toISOString(), made: now, widened: now };
        const made = await tx.create({ parent_id: folder.id, doc: { name: `new ${Math.random()}`, ...doc } });
        const agent = await tx.update(made.id, { doc: { name: made.id, ...doc } });
        return (await makeAgentKey(tx, owner.id, agent, spec)).token;
      }),
    stop: async () => {
      for (const reader of streams) await reader.cancel().catch(() => {});
      await own.stop();
    },
  };
}

describe("server: agents (AG1 to AG5, AG11, AG12, Part 1a)", () => {
  test("AG1 an agent is an atom of atom.agent at agents/<owner>/<its id>, a secret folder: named once among its owner's, at most 32", async () => {
    const owner = await signIn("owner@atom.test");
    const made = await agentOf(owner, { name: "Code Agent", description: "Writes the docs", atoms: [ids.project] });
    expect(Object.keys(made).sort()).toEqual(["atoms", "description", "holds", "id", "keys", "made", "name", "permissions", "stopped", "until", "used"]);
    expect([made.name, made.description, made.atoms, made.stopped, made.keys, made.used]).toEqual(["Code Agent", "Writes the docs", [ids.project], null, [], null]);
    // 90 days unless said
    expect(Math.round((Date.parse(made.until) - Date.parse(made.made)) / 86_400_000)).toBe(90);
    const kept = (await kernel.get(made.id))!;
    const folder = (await kernel.get(kept.parent_id!))!;
    expect([kept.type, kept.name, folder.type, folder.name, folder.parent_id]).toEqual(["atom.agent", made.id, "agent.owner", ids["owner@atom.test"], (await kernel.byUrn("agents"))!.id]);
    expect(kept.doc.holds).toEqual([{ action: "delete" }, { action: "move" }, { action: "run" }, { action: "create", outside: true }, { action: "update", outside: true }]);
    // W14: no request about atoms reaches it, not even its owner's or an administrator's
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    for (const session of [owner, admin]) {
      expect((await ask("GET", `/api/v1/atoms/${made.id}`, { session })).status).toBe(404);
      expect((await ask("GET", `/api/v1/urn/agents`, { session })).status).toBe(404);
      expect((await ask("PATCH", `/api/v1/atoms/${made.id}`, { session, body: { doc: { ...kept.doc, label: "renamed" } } })).status).toBe(404);
    }
    // C8: and the record of changes says nothing of it
    const record = await ask("GET", "/api/v1/changes?after=0&limit=1000", { session: admin });
    expect(JSON.stringify(record.body.changes)).not.toContain(made.id);
    // unique among its owner's agents; another's may have the name
    expect(await ask("POST", "/api/v1/me/agents", { session: owner, body: { name: "Code Agent", permissions: ["atom.get"], current: PASSWORD } })).toMatchObject({ status: 409, body: { error: "agent.exists" } });
    const other = await signIn("other@atom.test");
    await agentOf(other, { name: "Code Agent" });
    // a name and a description are plain text of a bounded length
    for (const body of [{ name: "" }, { name: "x".repeat(65) }, { name: "a\nb" }, { name: "ok", description: "\u202Eevil" }, { name: "ok", description: "d".repeat(301) }]) {
      expect(await ask("POST", "/api/v1/me/agents", { session: owner, body: { permissions: ["atom.get"], current: PASSWORD, ...body } })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    }
    // at most 32 of one person's
    const many = await signIn("many@atom.test");
    for (let i = 0; i < AGENTS_AT_MOST; i++) await agentOf(many, { permissions: ["atom.get"] });
    expect(await ask("POST", "/api/v1/me/agents", { session: many, body: { name: "one more", permissions: ["atom.get"], current: PASSWORD } })).toMatchObject({ status: 409, body: { error: "agent.too_many" } });
  }, 30_000);

  test("AG4 A27 A34 an agent is made in a session with fresh proof; a token makes none", async () => {
    const owner = await signIn("owner@atom.test");
    const body = { name: "without proof", permissions: ["atom.get"] };
    expect(await ask("POST", "/api/v1/me/agents", { session: owner, body })).toMatchObject({ status: 401, body: { error: "sign_in.again" } });
    expect(await ask("POST", "/api/v1/me/agents", { session: owner, body: { ...body, current: "wrong" } })).toMatchObject({ status: 401, body: { error: "sign_in.again" } });
    const token = await ask("POST", "/api/v1/me/tokens", { session: owner, body: { name: "a program", permissions: ["atom.get"], current: PASSWORD } });
    for (const [method, path] of [["GET", "/api/v1/me/agents"], ["POST", "/api/v1/me/agents"], ["POST", "/api/v1/me/agents/stop"], ["GET", "/api/v1/agents"]] as const) {
      expect([path, await ask(method, path, { token: token.body.token, body: method === "POST" ? { ...body, current: PASSWORD } : undefined })]).toMatchObject([path, { status: 401, body: { error: "session.unknown" } }]);
    }
    expect(JSON.stringify((await ask("GET", "/api/v1/me/agents", { session: owner })).body)).not.toContain("without proof");
  });

  test("H14: GET /api/v1/me/agents orders agents by label naturally", async () => {
    const owner = await signIn("order-agents@atom.test");
    for (const name of ["Work", "drafts", "file 10", "file 2", "élan", "alpha"]) {
      await agentOf(owner, { name, permissions: ["atom.get"] });
    }
    const list = await ask("GET", "/api/v1/me/agents", { session: owner });
    expect(list.status).toBe(200);
    expect((list.body.agents as Array<{ name: string }>).map(a => a.name)).toEqual(["alpha", "drafts", "élan", "file 2", "file 10", "Work"]);
  });

  test("AG2 an agent names only permissions about atoms and opening addresses, and atoms its owner may read and holds them on", async () => {
    const owner = await signIn("owner@atom.test");
    const asked = (body: Record<string, unknown>) => ask("POST", "/api/v1/me/agents", { session: owner, body: { name: "named", current: PASSWORD, ...body } });
    // another permission that exists is refused by name; one that does not, as unknown
    for (const permission of ["flow.run", "changes.read", "vault.read", "system.edit", "atom.share", "app.grant"]) {
      expect([permission, await asked({ permissions: ["atom.get", permission] })]).toMatchObject([permission, { status: 403, body: { error: "permission.denied", permission } }]);
    }
    expect(await asked({ permissions: ["no.such"] })).toMatchObject({ status: 400, body: { error: "permission.unknown" } });
    // W3: an atom the owner may not read is not there
    expect(await asked({ permissions: ["atom.get"], atoms: [ids.adminDirectory] })).toMatchObject({ status: 404, body: { error: "atom.not_found" } });
    // the owner holds each permission it names on each atom it names
    const other = await signIn("other@atom.test");
    const otherDirectory = (await kernel.child((await kernel.byUrn("userdirs"))!.id, ids["other@atom.test"]!))!.id;
    const shown = await folderIn(other, otherDirectory, "shown to the owner");
    // publisher: atom.create and atom.get, and nothing else
    await grant(shown, ids["owner@atom.test"]!, "publisher");
    expect((await asked({ name: "reads it", permissions: ["atom.get"], atoms: [shown] })).status).toBe(201);
    expect(await asked({ name: "writes it", permissions: ["atom.get", "atom.edit"], atoms: [shown] })).toMatchObject({ status: 403, body: { error: "permission.denied", permission: "atom.edit" } });
    // until: after now, at most 365 days on
    for (const until of ["yesterday", new Date(Date.now() - 1000).toISOString(), new Date(Date.now() + 366 * 86_400_000).toISOString()]) {
      expect(await asked({ name: "until", permissions: ["atom.get"], until })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    }
  });

  test("AG2 AG5 a call with an agent's key is asked of the key, the agent and its owner together, as they are now", async () => {
    const owner = await signIn("owner@atom.test");
    const agent = await agentOf(owner, { atoms: [ids.project] });
    const { token } = await keyOf(owner, agent.id, { permissions: ["atom.get", "atom.list", "atom.create"] });
    // within the agent's atoms, what the key names
    expect((await ask("GET", `/api/v1/atoms/${ids.page}`, { token })).status).toBe(200);
    expect((await ask("GET", `/api/v1/atoms/${ids.elsewhere}`, { token })).status).toBe(404);
    expect(await ask("PATCH", `/api/v1/atoms/${ids.page}`, { token, body: { doc: { name: "page", type: "atom.folder", n: 1 } } })).toMatchObject({ status: 403, body: { permission: "atom.edit" } });
    // W15: the key says what it may do, as the agent asks it
    expect((await ask("GET", "/api/v1/me", { token })).body).toMatchObject({ user: { id: ids["owner@atom.test"] }, token: { permissions: ["atom.get", "atom.list", "atom.create"], atoms: [{ id: ids.project, name: "project" }] } });
    // the agent narrowed: the key with it, at once, with a session and no proof
    const narrowed = await ask("PATCH", `/api/v1/me/agents/${agent.id}`, { session: owner, body: { permissions: ["atom.list", "atom.create"], atoms: [ids.page] } });
    expect([narrowed.status, narrowed.body.permissions, narrowed.body.atoms]).toEqual([200, ["atom.list", "atom.create"], [ids.page]]);
    expect((await ask("GET", `/api/v1/atoms/${ids.page}`, { token })).status).toBe(404);
    expect((await ask("GET", "/api/v1/me", { token })).body.token).toMatchObject({ permissions: ["atom.list", "atom.create"], atoms: [{ id: ids.page }] });
    // widened back: fresh proof
    const wider = { permissions: ["atom.get", "atom.list", "atom.create"], atoms: [ids.project] };
    expect(await ask("PATCH", `/api/v1/me/agents/${agent.id}`, { session: owner, body: wider })).toMatchObject({ status: 401, body: { error: "sign_in.again" } });
    expect((await ask("PATCH", `/api/v1/me/agents/${agent.id}`, { session: owner, body: { ...wider, current: PASSWORD } })).status).toBe(200);
    expect((await ask("GET", `/api/v1/atoms/${ids.page}`, { token })).status).toBe(200);
    // a later until widens it too; an earlier one narrows
    const later = new Date(Date.now() + 200 * 86_400_000).toISOString();
    expect(await ask("PATCH", `/api/v1/me/agents/${agent.id}`, { session: owner, body: { until: later } })).toMatchObject({ status: 401, body: { error: "sign_in.again" } });
    const sooner = new Date(Date.now() + 10 * 86_400_000).toISOString();
    expect((await ask("PATCH", `/api/v1/me/agents/${agent.id}`, { session: owner, body: { until: sooner } })).body.until).toBe(sooner);
    // the owner may no longer read it: neither may the agent
    const lists = (await kernel.byUrn("rbac"))!;
    const closed = await folderIn(owner, ids.project!, "closed");
    const list = await kernel.create({ parent_id: lists.id, doc: { name: closed, type: "atom.rbac" } });
    expect((await ask("GET", `/api/v1/atoms/${closed}`, { token })).status).toBe(404);
    await kernel.remove(list.id);
    expect((await ask("GET", `/api/v1/atoms/${closed}`, { token })).status).toBe(200);
    // another's agent, or one that is not there, is not there to its owner's requests
    const other = await signIn("other@atom.test");
    expect((await ask("GET", `/api/v1/me/agents/${agent.id}`, { session: other })).status).toBe(404);
    expect((await ask("POST", `/api/v1/me/agents/${agent.id}/stop`, { session: other })).status).toBe(404);
  });

  test("AG5 A31 A54 an agent's key is made with proof, shown once, kept as its digest, at most what the agent names, at most 8, apart from its owner's", async () => {
    const owner = await signIn("owner@atom.test");
    const agent = await agentOf(owner, { permissions: ["atom.get", "atom.list"], atoms: [ids.project], until: new Date(Date.now() + 30 * 86_400_000).toISOString() });
    expect(await ask("POST", `/api/v1/me/agents/${agent.id}/keys`, { session: owner, body: { name: "no proof" } })).toMatchObject({ status: 401, body: { error: "sign_in.again" } });
    const { token, id, body } = await keyOf(owner, agent.id, { days: 365 });
    expect(token).toMatch(/^atom_[A-Za-z0-9_-]{48}$/);
    expect(Object.keys(body).sort()).toEqual(["atoms", "ends", "id", "made", "name", "permissions", "token", "used"]);
    // with no permissions said, the agent's; and it ends no later than the agent
    expect([body.permissions, body.ends]).toEqual([["atom.get", "atom.list"], agent.until]);
    const kept = (await kernel.get(id))!;
    expect([kept.urn, kept.doc.agent]).toEqual([`token/${new Bun.CryptoHasher("sha256").update(token).digest("hex")}`, agent.id]);
    expect(JSON.stringify(kept)).not.toContain(token.slice(5));
    const seen = await ask("GET", `/api/v1/me/agents/${agent.id}`, { session: owner });
    expect(seen.body.keys.map((key: any) => key.id)).toEqual([id]);
    expect(JSON.stringify(seen.body)).not.toContain(token.slice(5));
    // not among its owner's own keys for programs
    expect((await ask("GET", "/api/v1/me/tokens", { session: owner })).body.tokens.map((one: any) => one.id)).not.toContain(id);
    // at most what the agent names
    expect(await ask("POST", `/api/v1/me/agents/${agent.id}/keys`, { session: owner, body: { name: "more", permissions: ["atom.edit"], current: PASSWORD } })).toMatchObject({ status: 403, body: { error: "permission.denied", permission: "atom.edit" } });
    expect(await ask("POST", `/api/v1/me/agents/${agent.id}/keys`, { session: owner, body: { name: "elsewhere", atoms: [ids.elsewhere], current: PASSWORD } })).toMatchObject({ status: 403, body: { error: "permission.denied" } });
    expect((await ask("POST", `/api/v1/me/agents/${agent.id}/keys`, { session: owner, body: { name: "below", atoms: [ids.page], current: PASSWORD } })).status).toBe(201);
    // at most 8 that have not ended
    for (let i = 2; i < AGENT_KEYS_AT_MOST; i++) await keyOf(owner, agent.id);
    expect(await ask("POST", `/api/v1/me/agents/${agent.id}/keys`, { session: owner, body: { name: "a ninth", current: PASSWORD } })).toMatchObject({ status: 409, body: { error: "token.too_many" } });
    expect((await ask("GET", `/api/v1/me/agents/${agent.id}/keys`, { session: owner })).body.keys).toHaveLength(AGENT_KEYS_AT_MOST);
    // and the owner's own still made
    expect((await ask("POST", "/api/v1/me/tokens", { session: owner, body: { name: "mine", permissions: ["atom.get"], current: PASSWORD } })).status).toBe(201);
    // a key ended is ended for good, with a session and no proof
    expect((await ask("DELETE", `/api/v1/me/agents/${agent.id}/keys/${id}`, { session: owner })).body).toEqual({ ended: 1 });
    expect(await ask("GET", "/api/v1/me", { token })).toMatchObject({ status: 401, body: { error: "token.ended" } });
    expect((await ask("POST", `/api/v1/me/agents/${agent.id}/keys`, { session: owner, body: { name: "room again", current: PASSWORD } })).status).toBe(201);
  }, 30_000);

  test("AG3 an agent is never an administrator, whoever owns it", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const agent = await agentOf(admin, { permissions: ["atom.get", "atom.list", "atom.create", "atom.delete", "system.get", "system.list"] }, ADMIN_PASSWORD);
    const { token } = await keyOf(admin, agent.id, {}, ADMIN_PASSWORD);
    // the administrator's own token that names the same is let; the agent's is not
    const own = await ask("POST", "/api/v1/me/tokens", { session: admin, body: { name: "own", permissions: ["system.get"], current: ADMIN_PASSWORD } });
    expect((await ask("GET", "/api/v1/activity/processes", { token: own.body.token })).status).toBe(200);
    expect(await ask("GET", "/api/v1/activity/processes", { token })).toMatchObject({ status: 403, body: { error: "permission.denied", permission: "system.get" } });
    // nor does it see every agent, or stop one, or read the record
    expect((await ask("GET", "/api/v1/agents", { token })).status).toBe(401);
    expect((await ask("GET", "/api/v1/changes", { token })).status).toBe(403);
    // what is at or below system it reads, as its owner may, and never writes
    const system = (await kernel.byUrn("system"))!.id;
    expect((await ask("GET", `/api/v1/atoms/${system}`, { token })).status).toBe(200);
    expect(await ask("POST", "/api/v1/atoms", { token, body: { parent_id: system, doc: { name: "by an agent", type: "atom.folder" } } })).toMatchObject({ status: 403, body: { error: "permission.denied", permission: "atom.create" } });
    expect(await ask("POST", "/api/v1/atoms", { token, body: { parent_id: (await kernel.byUrn("users"))!.id, doc: { name: "made@atom.test", type: "atom.user" } } })).toMatchObject({ status: 403, body: { error: "permission.denied" } });
  });

  test("AG3 the asker carries the agent: who is an administrator is known only to the files that may know it, and only of the asker Atom recorded", async () => {
    // Structural: only these files may import what tells who the administrators are, or name their
    // group or its members in a literal. Every other file asks `isAdministrator(kernel, asker)`,
    // which answers of what Atom recorded when it found who asks (`recordAsker`), never of a user's
    // id, a copy, or an asker with its agent taken off.
    const root = join(import.meta.dir);
    const KNOWERS = ["store/users.ts", "signin/setup.ts", "signin/welcome.ts", "apps/marks.ts", "gateway/flow.ts", "runs/asks.ts", "vault/bindings.ts"];
    const RECORDERS = ["asker.ts", "signin/who.ts", "mcp/auth.ts", "start.ts", "watch/hub.ts"];
    const ALLOWED_RECORDERS = ["asker.ts", "agents/held-answer.ts"];
    // What may be imported anywhere: it says nothing of who is an administrator.
    const HARMLESS = new Set(["isAdministrator", "isActiveAdministrator", "administratorsIn", "anAdministratorBesides"]);
    // What names the group or its members, for the files that need it alone.
    const NARROW: Record<string, string[]> = {
      KEPT_OF_ADMINISTRATORS: ["changes.ts", "seed/check.ts", "signin/setup.ts"],
      administratorsGroup: ["changes.ts", "agents/holds.ts", "watch/match.ts", "yours/shares.ts"],
    };
    const GUARDED = /administrators/i;
    const leaks = (file: string, source: string): string[] => {
      const found: string[] = [];
      // comments say what they like
      const text = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
      const knows = KNOWERS.includes(file);
      for (const match of text.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["'`][^"'`]*["'`]/g)) {
        for (const named of match[1]!.split(",").map(part => part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!).filter(Boolean)) {
          if (!GUARDED.test(named) || HARMLESS.has(named) || knows) continue;
          if (NARROW[named]?.includes(file)) continue;
          found.push(`${file}: imports ${named}`);
        }
      }
      for (const match of text.matchAll(/import\s+\*\s+as\s+\w+\s+from\s*["'`][^"'`]*store\/users["'`]/g)) if (!knows) found.push(`${file}: ${match[0]}`);
      // a dynamic import of the users store, and a re-export of what it guards, anywhere but in it
      for (const match of text.matchAll(/\bimport\(\s*["'`][^"'`]*store\/users[^"'`]*["'`]\s*\)/g)) if (!knows) found.push(`${file}: ${match[0]}`);
      if (file !== "store/users.ts") {
        for (const match of text.matchAll(/export\s*(?:type\s*)?\{([^}]*)\}\s*from/g)) if (GUARDED.test(match[1]!)) found.push(`${file}: re-exports ${match[1]!.trim()}`);
        for (const match of text.matchAll(/export\s*\*\s*(?:as\s+\w+\s*)?from\s*["'`][^"'`]*store\/users["'`]/g)) found.push(`${file}: ${match[0]}`);
      }
      // the members of a group looked up by name: what only the knowers may do
      for (const match of text.matchAll(/\bchild\([^)]*["'`]members["'`]/g)) if (!knows) found.push(`${file}: ${match[0]}`);
      // a literal that names the administrators, however it is written; not a module's path
      const literals = text.replace(/(import|export)[^;]*?from\s*["'`][^"'`]*["'`]/g, "");
      for (const match of literals.matchAll(/["'`][^"'`\n]*(\/administrators|administrators\/)[^"'`\n]*["'`]|["'`]administrators["'`]/gi)) if (!knows) found.push(`${file}: ${match[0]}`);
      for (const match of text.matchAll(/\b(recordAsker|keptAs)\(/g)) if (!RECORDERS.includes(file)) found.push(`${file}: ${match[0]}`);
      for (const match of text.matchAll(/\basAllowedAgent\(/g)) if (!ALLOWED_RECORDERS.includes(file)) found.push(`${file}: ${match[0]}`);
      // an asker by a token recorded without its token, which says whether an agent asks
      for (const match of text.matchAll(/\brecordAsker\(/g)) {
        let depth = 1;
        let commas = 0;
        let at = match.index! + match[0].length;
        const from = at;
        for (; at < text.length && depth > 0; at++) {
          const ch = text[at]!;
          if ("({[".includes(ch)) depth++;
          else if (")}]".includes(ch)) depth--;
          else if (ch === "," && depth === 1) commas++;
        }
        const args = text.slice(from, at - 1);
        if (/how:\s*["'`]token["'`]/.test(args) && commas === 0) found.push(`${file}: recordAsker of a token without it`);
      }
      return found;
    };
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (path.endsWith(".ts") && !path.endsWith(".test.ts") && !path.includes("/testing/")) files.push(path);
      }
    };
    walk(root);
    expect(files.flatMap(file => leaks(relative(root, file), readFileSync(file, "utf8")))).toEqual([]);
    // what reviewers wrote to get past it is caught
    const samples = [
      'import { administrators } from "../store/users";\nif ((await administrators(tx)).includes(asker.user)) return;',
      'import { memberOfAdministrators as m } from "../store/users";\nif (await m(tx, asker.user)) return;',
      'import { memberOfAdministrators } from "../store/users";\nconst check = memberOfAdministrators;\nconst me = asker.user;\nif (await check(tx, me)) return;',
      'const group = await tx.byUrn("group/administrators");\nif ((await tx.child(group.id, "members")) !== null) return;',
      'const members = await tx.byUrn(`group/${"administrators"}/members`);',
      'const members = await tx.byUrn(["group", "administrators", "members"].join("/"));',
      'import * as users from "../store/users";\nif (await users.memberOfAdministrators(tx, asker.user)) return;',
      'const asker = recordAsker({ user, how: "token", scope });',
      'import { KEPT_OF_ADMINISTRATORS } from "../store/users";\nconst members = await tx.byUrn(KEPT_OF_ADMINISTRATORS[1]);',
      'import { administratorsGroup } from "../store/users";\nconst group = await administratorsGroup(tx);\nif ((await tx.child((await tx.child(group!, "members"))!.id, asker.user)) !== null) return;',
      'const group = await tx.get(groupId);\nconst members = await tx.child(group.id, "members");',
      'const { memberOfAdministrators } = await import("../store/users");',
      'export { memberOfAdministrators as check } from "../store/users";',
      'export * from "../store/users";',
      'const allowed = asAllowedAgent(asker, ownerId);',
    ];
    // in a file that may record askers, a token's asker recorded without its token is caught too
    const recorderSample = 'return recordAsker({ user: found.user.id, how: "token", scope: { token: found.token.id, permissions, atoms } });';
    expect(leaks("signin/who.ts", recorderSample).length > 0).toBe(true);
    expect(leaks("signin/who.ts", 'return recordAsker({ user: found.user.id, how: "token", scope: { token: found.token.id, permissions, atoms } }, found.token);')).toEqual([]);
    for (const sample of samples) expect([sample, leaks("routes.ts", sample).length > 0]).toEqual([sample, true]);
    // and the record alone answers
    const { asAllowedAgent, recordAsker } = await import("./asker");
    const { isAdministrator } = await import("./store/users");
    const admin = recordAsker({ user: ids.admin!, how: "session" as const });
    expect(await kernel.reading(tx => isAdministrator(tx, admin))).toBe(true);
    expect(await kernel.reading(tx => isAdministrator(tx, { ...admin }))).toBe(false);
    expect(await kernel.reading(tx => isAdministrator(tx, { user: ids.admin! }))).toBe(false);
    // an agent's key is recorded as its agent's, whatever the caller says: as a plain user it is refused
    const adminSession = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const agent = await agentOf(adminSession, {}, ADMIN_PASSWORD);
    const key = await keyOf(adminSession, agent.id, {}, ADMIN_PASSWORD);
    const keyAtom = (await kernel.get(key.id))!;
    const scope = { token: key.id, permissions: ["atom.get"], atoms: null };
    expect(() => recordAsker({ user: ids.admin!, how: "token" as const, scope }, keyAtom)).toThrow("store.failed");
    const asAgent = recordAsker({ user: ids.admin!, how: "token" as const, scope, agent: { id: agent.id, owner: ids.admin! } }, keyAtom);
    expect(await kernel.reading(tx => isAdministrator(tx, asAgent))).toBe(false);
    expect(await kernel.reading(tx => isAdministrator(tx, { ...asAgent, agent: undefined }))).toBe(false);
    // an owner-allowed held-call asker is still recorded as an agent and is never an administrator
    const asAllowed = asAllowedAgent(ids.admin!, agent.id, scope, ids.admin!);
    expect(await kernel.reading(tx => isAdministrator(tx, asAllowed))).toBe(false);
    expect(await kernel.reading(tx => isAdministrator(tx, { ...asAllowed, agent: undefined }))).toBe(false);
  });

  test("AG3 MC8 on the API an agent writes nothing MCP may not: roots, system atoms, secret and system places, Atom's types, across grant lists", async () => {
    const owner = await signIn("owner@atom.test");
    const agent = await agentOf(owner, { permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete", "system.get", "system.list"] });
    const { token } = await keyOf(owner, agent.id);
    const system = (await kernel.byUrn("system"))!.id;
    const directory = ids.directory!;
    const refused = async (method: string, path: string, body: unknown, permission: string) => {
      expect([method, path, await ask(method, path, { token, body })]).toMatchObject([method, path, { status: 403, body: { error: "permission.denied", permission } }]);
    };
    // the owner may make a root, and its agent may not
    expect((await ask("POST", "/api/v1/atoms", { session: (await signIn("admin@atom.test", ADMIN_PASSWORD)), body: { parent_id: null, doc: { name: "a root", type: "atom.folder" } } })).status).toBe(201);
    await refused("POST", "/api/v1/atoms", { parent_id: null, doc: { name: "agent root", type: "atom.folder" } }, "system.create");
    // a system atom, and Atom's own types
    await refused("POST", "/api/v1/atoms", { parent_id: directory, doc: { name: "sys", type: "atom.folder", system: true } }, "system.create");
    for (const type of ["atom.agent", "atom.held_call", "trigger", "gateway.address", "atom.user"]) {
      await refused("POST", "/api/v1/atoms", { parent_id: directory, doc: { name: `a ${type}`, type } }, "atom.create");
    }
    // its owner's directory as the target
    await refused("PATCH", `/api/v1/atoms/${directory}`, { doc: { name: ids["owner@atom.test"], type: "atom.user.directory", n: 1 } }, "atom.edit");
    await refused("DELETE", `/api/v1/atoms/${directory}`, undefined, "atom.delete");
    // writing doc.system
    await refused("PATCH", `/api/v1/atoms/${ids.elsewhere}`, { doc: { name: "elsewhere", type: "atom.folder", system: true } }, "system.create");
    // a move to the roots, and across grant lists
    await refused("POST", `/api/v1/atoms/${ids.elsewhere}/move`, { parent_id: null }, "system.create");
    const listed = await folderIn(owner, directory, "listed");
    await grant(listed, ids["owner@atom.test"]!, "owner");
    const mine = await folderIn(owner, directory, "mine");
    await refused("POST", `/api/v1/atoms/${mine}/move`, { parent_id: listed }, "atom.share");
    // a subtree that holds a system atom is not removed with it
    const holding = await folderIn(owner, directory, "holding");
    await kernel.create({ parent_id: holding, doc: { name: "kept", type: "atom.folder", system: true } });
    await refused("DELETE", `/api/v1/atoms/${holding}`, undefined, "atom.delete");
    // the registry: nothing written, nothing taken back
    expect(await ask("PUT", "/api/v1/registry/@scope/name/1.0.0/yanked", { token, body: { yanked: true } })).toMatchObject({ status: 403, body: { error: "permission.denied" } });
    // what its owner may not see, it may not see either (W3)
    expect(await ask("POST", "/api/v1/atoms", { token, body: { parent_id: system, doc: { name: "in system", type: "atom.folder" } } })).toMatchObject({ status: 404 });
    // and within its owner's own atoms it writes
    const page = await ask("POST", "/api/v1/atoms", { token, body: { parent_id: ids.elsewhere, doc: { name: "by the agent", type: "atom" } } });
    expect(page.status).toBe(201);
    expect((await ask("PATCH", `/api/v1/atoms/${page.body.id}`, { token, body: { doc: { name: "by the agent", type: "atom", n: 2 } } })).status).toBe(200);
    // a move and a delete it may do are held by a new agent's hold rules (AG7, AG9): 202 waiting, nothing done
    expect(await ask("POST", `/api/v1/atoms/${page.body.id}/move`, { token, body: { parent_id: mine } })).toMatchObject({ status: 202, body: { status: "waiting", held_call: { id: expect.any(String), until: expect.any(String) } } });
    expect(await ask("DELETE", `/api/v1/atoms/${page.body.id}`, { token })).toMatchObject({ status: 202, body: { status: "waiting", held_call: { id: expect.any(String), until: expect.any(String) } } });
  });

  test("AG3 MC4 MC8 /mcp takes an agent's key, asked as the agent, with MCP's bans and AG3's", async () => {
    const owner = await signIn("owner@atom.test");
    const agent = await agentOf(owner, { atoms: [ids.directory] });
    const { token } = await keyOf(owner, agent.id);
    const post = (payload: unknown, sid?: string) =>
      fetch(`http://127.0.0.1:${atom.port}/mcp`, {
        method: "POST",
        headers: { host: `localhost:${atom.port}`, authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25", ...(sid ? { "mcp-session-id": sid } : {}) },
        body: JSON.stringify(payload),
      });
    const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "agent", version: "1" } } });
    expect(init.status).toBe(200);
    const sid = init.headers.get("mcp-session-id")!;
    const call = async (name: string, args: unknown) => ((await (await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }, sid)).json()) as any).result;
    expect((await call("atom_get", { id: ids.project })).isError).toBeFalsy();
    expect((await call("atom_create", { parent_id: ids.project, doc: { name: "an agent", type: "atom.agent" } })).structuredContent).toEqual({ error: "permission.denied", permission: "atom.create" });
    const madeByMcp = await call("atom_create", { parent_id: ids.project, doc: { name: "by mcp", type: "atom" } });
    expect(madeByMcp.isError).toBeFalsy();
    const written = (await kernel.child(ids.project!, "by mcp"))!;
    expect([written.created_by, written.created_via]).toEqual([ids["owner@atom.test"], agent.id]);
    // narrowed: the session of the agent as it was ends, as a stop ends it; a new one is asked as it is now
    await ask("PATCH", `/api/v1/me/agents/${agent.id}`, { session: owner, body: { atoms: [ids.elsewhere] } });
    const ended = await post({ jsonrpc: "2.0", id: 3, method: "ping" }, sid);
    expect([ended.status, ((await ended.json()) as any).error]).toEqual([404, "mcp.session_unknown"]);
    const again = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "agent", version: "1" } } });
    const sid2 = again.headers.get("mcp-session-id")!;
    const call2 = async (name: string, args: unknown) => ((await (await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }, sid2)).json()) as any).result;
    expect((await call2("atom_get", { id: ids.project })).structuredContent).toMatchObject({ error: "atom.not_found" });
    // stopped: the key is ended on /mcp too
    await ask("POST", `/api/v1/me/agents/${agent.id}/stop`, { session: owner });
    const after = await post({ jsonrpc: "2.0", id: 3, method: "ping" }, sid2);
    expect([after.status, ((await after.json()) as any).error]).toEqual([401, "token.ended"]);
  });

  test("AG11 stopping an agent ends its keys for good; starting it again needs proof and gives it no key", async () => {
    const owner = await signIn("owner@atom.test");
    const agent = await agentOf(owner);
    const { token, id } = await keyOf(owner, agent.id);
    expect((await ask("GET", "/api/v1/me", { token })).status).toBe(200);
    expect(await kernel.reading(tx => tokenStandsById(tx, id))).toBe(true);
    // a session and no proof
    const stopped = await ask("POST", `/api/v1/me/agents/${agent.id}/stop`, { session: owner });
    expect([stopped.status, typeof stopped.body.stopped]).toEqual([200, "string"]);
    expect(await ask("GET", "/api/v1/me", { token })).toMatchObject({ status: 401, body: { error: "token.ended" } });
    // an open stream of it closes by the same check
    expect(await kernel.reading(tx => tokenStandsById(tx, id))).toBe(false);
    expect((await kernel.get(agent.id))!.doc.stopped).toMatchObject({ by: ids["owner@atom.test"] });
    // no key is made for it while it is stopped
    expect(await ask("POST", `/api/v1/me/agents/${agent.id}/keys`, { session: owner, body: { name: "k", current: PASSWORD } })).toMatchObject({ status: 409, body: { error: "agent.stopped" } });
    // started again: fresh proof, and its old keys stay ended
    expect(await ask("POST", `/api/v1/me/agents/${agent.id}/start`, { session: owner, body: {} })).toMatchObject({ status: 401, body: { error: "sign_in.again" } });
    const started = await ask("POST", `/api/v1/me/agents/${agent.id}/start`, { session: owner, body: { current: PASSWORD } });
    expect([started.status, started.body.stopped]).toEqual([200, null]);
    expect(await ask("GET", "/api/v1/me", { token })).toMatchObject({ status: 401, body: { error: "token.ended" } });
    const again = await keyOf(owner, agent.id);
    expect((await ask("GET", "/api/v1/me", { token: again.token })).status).toBe(200);
  });

  test("AG11 one request stops all of one's agents; an administrator stops anyone's, and sees every agent", async () => {
    const other = await signIn("other@atom.test");
    const one = await agentOf(other);
    const two = await agentOf(other);
    const k1 = await keyOf(other, one.id);
    const k2 = await keyOf(other, two.id);
    const all = await ask("POST", "/api/v1/me/agents/stop", { session: other });
    expect(all.status).toBe(200);
    expect(all.body.stopped).toBeGreaterThanOrEqual(2);
    for (const { token } of [k1, k2]) expect((await ask("GET", "/api/v1/me", { token })).status).toBe(401);
    expect((await ask("GET", "/api/v1/me/agents", { session: other })).body.agents.every((agent: any) => typeof agent.stopped === "string")).toBe(true);

    const owner = await signIn("owner@atom.test");
    const theirs = await agentOf(owner, { name: "seen by the administrator" });
    const k3 = await keyOf(owner, theirs.id);
    await ask("GET", "/api/v1/me", { token: k3.token });
    // not an administrator: neither
    expect(await ask("GET", "/api/v1/agents", { session: other })).toMatchObject({ status: 403, body: { error: "permission.denied" } });
    expect(await ask("POST", `/api/v1/agents/${theirs.id}/stop`, { session: other })).toMatchObject({ status: 403, body: { error: "permission.denied" } });
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const every = await ask("GET", "/api/v1/agents", { session: admin });
    const listed = every.body.agents.find((agent: any) => agent.id === theirs.id);
    expect(listed).toMatchObject({ name: "seen by the administrator", owner: { id: ids["owner@atom.test"], name: "owner@atom.test" }, stopped: null });
    expect(typeof listed.used).toBe("string");
    expect(Object.keys(listed).sort()).toEqual(["id", "name", "owner", "stopped", "used"]);
    // stopped by an administrator, in a session and with no proof
    expect((await ask("POST", `/api/v1/agents/${theirs.id}/stop`, { session: admin })).status).toBe(200);
    expect((await ask("GET", "/api/v1/me", { token: k3.token })).status).toBe(401);
    expect((await kernel.get(theirs.id))!.doc.stopped).toMatchObject({ by: ids.admin, why: "stopped by an administrator" });
    // an administrator makes, widens and narrows only their own
    expect((await ask("PATCH", `/api/v1/me/agents/${theirs.id}`, { session: admin, body: { permissions: ["atom.get"] } })).status).toBe(404);
  });

  test("AG11 A4 the owner switched off stops their agents; removed, removes them; until passing stops one by nobody", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const offUser = await signIn("off@atom.test");
    const offAgent = await agentOf(offUser);
    const offKey = await keyOf(offUser, offAgent.id);
    const user = (await kernel.get(ids["off@atom.test"]!))!;
    expect((await ask("PATCH", `/api/v1/atoms/${user.id}`, { session: admin, body: { doc: { ...user.doc, off: true } } })).status).toBe(200);
    expect((await ask("GET", "/api/v1/me", { token: offKey.token })).status).toBe(401);
    expect((await kernel.get(offAgent.id))!.doc.stopped).toMatchObject({ by: ids.admin, why: "its owner was switched off" });
    // switched back on: its agents stay stopped, their keys ended
    expect((await ask("PATCH", `/api/v1/atoms/${user.id}`, { session: admin, body: { doc: { ...user.doc, off: false } } })).status).toBe(200);
    expect(await ask("GET", "/api/v1/me", { token: offKey.token })).toMatchObject({ status: 401, body: { error: "token.ended" } });

    const goneUser = await signIn("gone@atom.test");
    const goneAgent = await agentOf(goneUser);
    const goneKey = await keyOf(goneUser, goneAgent.id);
    expect((await ask("DELETE", `/api/v1/atoms/${ids["gone@atom.test"]}`, { session: admin })).status).toBe(200);
    expect(await kernel.get(goneAgent.id)).toBeNull();
    expect(await ask("GET", "/api/v1/me", { token: goneKey.token })).toMatchObject({ status: 401, body: { error: "token.unknown" } });

    const owner = await signIn("owner@atom.test");
    const lapsing = await agentOf(owner);
    const lapsingKey = await keyOf(owner, lapsing.id);
    const kept = (await kernel.get(lapsing.id))!;
    const past = new Date(Date.now() - 1000).toISOString();
    await kernel.update(kept.id, { doc: { ...kept.doc, until: past } });
    const lastBefore = (await kernel.changes(Number.MAX_SAFE_INTEGER)).last;
    expect(await ask("GET", "/api/v1/me", { token: lapsingKey.token })).toMatchObject({ status: 401, body: { error: "token.ended" } });
    const lapsed = (await kernel.get(lapsing.id))!;
    expect(lapsed.doc.stopped).toEqual({ at: past, by: null, why: "its time ended" });
    // by nobody (C3)
    const written = (await kernel.changes(lastBefore)).changes.find(change => change.id === lapsing.id)!;
    expect(written.by).toBeNull();
    expect((await ask("GET", `/api/v1/me/agents/${lapsing.id}`, { session: owner })).body.stopped).toBe(past);
    // starting again asks for a new until
    expect(await ask("POST", `/api/v1/me/agents/${lapsing.id}/start`, { session: owner, body: { current: PASSWORD } })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    const until = new Date(Date.now() + 5 * 86_400_000).toISOString();
    expect((await ask("POST", `/api/v1/me/agents/${lapsing.id}/start`, { session: owner, body: { current: PASSWORD, until } })).body).toMatchObject({ stopped: null, until });
  });

  test("AG12 a change by an agent says the agent and the person it acted for; who it was is told its owner and the administrators", async () => {
    const owner = await signIn("owner@atom.test");
    const agent = await agentOf(owner);
    const { token } = await keyOf(owner, agent.id);
    // a place its owner shares with another
    const shared = await folderIn(owner, ids.directory!, "shared");
    await grant(shared, ids["owner@atom.test"]!, "owner");
    await grant(shared, ids["other@atom.test"]!, "owner");
    // the agent writes in its owner's own place (a write outside it is held, AG7); its owner moves it into the shared one
    const made = await ask("POST", "/api/v1/atoms", { token, body: { parent_id: ids.elsewhere, doc: { name: "written by the agent", type: "atom" } } });
    expect(made.body).toMatchObject({ created_by: ids["owner@atom.test"], updated_by: ids["owner@atom.test"], created_via: true, updated_via: true });
    const id = made.body.id as Id;
    await kernel.move(id, shared);
    // the owner and the administrators are told which agent; anyone else that an agent wrote it
    expect((await ask("GET", `/api/v1/atoms/${id}`, { session: owner })).body).toMatchObject({ created_via: agent.id, updated_via: agent.id });
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    expect((await ask("GET", `/api/v1/atoms/${id}`, { session: admin })).body).toMatchObject({ created_via: agent.id, updated_via: agent.id });
    const other = await signIn("other@atom.test");
    const seen = await ask("GET", `/api/v1/atoms/${id}`, { session: other });
    expect([seen.status, seen.body.created_by, seen.body.created_via, seen.body.updated_via]).toEqual([200, ids["owner@atom.test"], true, true]);
    expect(JSON.stringify(seen.body)).not.toContain(agent.id);
    // and so in a list
    const listedToOwner = await ask("GET", `/api/v1/atoms/${shared}/children`, { session: owner });
    expect(listedToOwner.body.atoms.find((one: Atom) => one.id === id)).toMatchObject({ created_via: agent.id });
    const listedToOther = await ask("GET", `/api/v1/atoms/${shared}/children`, { session: other });
    expect(listedToOther.body.atoms.find((one: Atom) => one.id === id)).toMatchObject({ created_via: true });
    // the owner's own write leaves no agent as who changed it last; who made it stays
    const atomNow = (await kernel.get(id))!;
    const changed = await ask("PATCH", `/api/v1/atoms/${id}`, { session: owner, body: { doc: { ...atomNow.doc, n: 1 } } });
    expect([changed.body.created_via, "updated_via" in changed.body]).toEqual([agent.id, false]);
    // the record: by the agent, for its owner
    const record = await ask("GET", "/api/v1/changes?after=0&limit=1000", { session: admin });
    const ofIt = (record.body.changes as Change[]).filter(change => change.id === id);
    expect(ofIt.map(change => [change.kind, change.by, change.for])).toEqual([
      ["created", agent.id, ids["owner@atom.test"]],
      ["moved", null, undefined],
      ["updated", ids["owner@atom.test"], undefined],
    ]);
    // TR22: a flow is told of it with `agent: true`, and `by` is no user
    const [first] = ofIt;
    expect(told(first!)).toEqual({ ...first!, agent: true });
    expect(told(ofIt[1]!)).toEqual(ofIt[1]!);
    expect((await kernel.get(agent.id))!.type).not.toBe("atom.user");
  });

  test("AG12 an atom whose last writer was an agent gives no authority (F1, F4, SH6, GW9, TR16, RN10)", async () => {
    const owner = await signIn("owner@atom.test");
    const agent = await agentOf(owner);
    const { token } = await keyOf(owner, agent.id);
    const made = await ask("POST", "/api/v1/atoms", { token, body: { parent_id: ids.elsewhere, doc: { name: "an agent's", type: "atom" } } });
    const byAgent = (await kernel.get(made.body.id))!;
    expect([byAgent.updated_by, authorOf(byAgent)]).toEqual([ids["owner@atom.test"]!, null]);
    const atomNow = (await kernel.get(made.body.id))!;
    await ask("PATCH", `/api/v1/atoms/${made.body.id}`, { session: owner, body: { doc: { ...atomNow.doc, n: 1 } } });
    expect(authorOf((await kernel.get(made.body.id))!)).toBe(ids["owner@atom.test"]!);
  });

  test("AG7 AG8 AG9: what a new agent's hold rules hold is kept as a held call (202 waiting) on every door, leaving nothing mutated", async () => {
    const owner = await signIn("owner@atom.test");
    const agent = await agentOf(owner);
    const { token } = await keyOf(owner, agent.id);
    const heldWait = async (method: string, path: string, body?: unknown) => {
      const res = await ask(method, path, { token, body });
      expect([method, path, res]).toMatchObject([method, path, { status: 202, body: { status: "waiting", held_call: { id: expect.any(String), until: expect.any(String) } } }]);
    };
    const home = await folderIn(owner, ids.directory!, `held ${agent.id}`);
    const leaf = await folderIn(owner, home, "leaf");
    const away = await folderIn(owner, ids.directory!, `away ${agent.id}`);
    // a place that is not its owner's own: its list grants another user
    const shared = await folderIn(owner, ids.directory!, `shared ${agent.id}`);
    await grant(shared, ids["owner@atom.test"]!, "owner");
    await grant(shared, ids["other@atom.test"]!, "publisher");
    const inShared = await folderIn(owner, shared, "in shared");
    // { delete }: every delete
    await heldWait("DELETE", `/api/v1/atoms/${leaf}`);
    await heldWait("DELETE", `/api/v1/atoms/${home}`);
    // { move }: every move, within its owner's own place too
    await heldWait("POST", `/api/v1/atoms/${leaf}/move`, { parent_id: away });
    // { create, outside: true }: a create outside its owner's own place, and not inside it
    await heldWait("POST", "/api/v1/atoms", { parent_id: shared, doc: { name: "out", type: "atom" } });
    expect((await ask("POST", "/api/v1/atoms", { token, body: { parent_id: home, doc: { name: "in", type: "atom" } } })).status).toBe(201);
    // { update, outside: true }: an update outside, and not inside
    const sharedNow = (await kernel.get(inShared))!;
    await heldWait("PATCH", `/api/v1/atoms/${inShared}`, { doc: { ...sharedNow.doc, n: 1 } });
    const leafNow = (await kernel.get(leaf))!;
    expect((await ask("PATCH", `/api/v1/atoms/${leaf}`, { token, body: { doc: { ...leafNow.doc, n: 1 } } })).status).toBe(200);
    // { run }: on the gateway (flows-run.test.ts), messages to runs (runs.test.ts) and flow_run (mcp.test.ts)
    // nothing was done
    expect([await kernel.get(leaf), await kernel.get(home)].every(atom => atom !== null)).toBe(true);
    expect((await kernel.get(leaf))!.parent_id).toBe(home);
    // the same on /mcp
    const post = (payload: unknown, sid?: string) =>
      fetch(`http://127.0.0.1:${atom.port}/mcp`, {
        method: "POST",
        headers: { host: `localhost:${atom.port}`, authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25", ...(sid ? { "mcp-session-id": sid } : {}) },
        body: JSON.stringify(payload),
      });
    const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "agent", version: "1" } } });
    const sid = init.headers.get("mcp-session-id")!;
    const call = async (name: string, args: unknown) => ((await (await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }, sid)).json()) as any).result;
    expect((await call("atom_delete", { id: leaf })).structuredContent.trusted).toMatchObject({ tool: "atom_delete", status: "waiting", held_call: { id: expect.any(String), until: expect.any(String) } });
    expect((await call("atom_move", { id: leaf, parent_id: away })).structuredContent.trusted).toMatchObject({ tool: "atom_move", status: "waiting", held_call: { id: expect.any(String), until: expect.any(String) } });
    expect((await call("atom_create", { parent_id: shared, doc: { name: "out", type: "atom" } })).structuredContent.trusted).toMatchObject({ tool: "atom_create", status: "waiting", held_call: { id: expect.any(String), until: expect.any(String) } });
    // { update, outside: true } on /mcp
    expect((await call("atom_update", { id: inShared, doc: { ...sharedNow.doc, n: 2 } })).structuredContent.trusted).toMatchObject({ tool: "atom_update", status: "waiting", held_call: { id: expect.any(String), until: expect.any(String) } });
    expect((await kernel.get(inShared))!.doc.n).toBeUndefined();
    // a user's own calls are held by nothing
    expect((await ask("DELETE", `/api/v1/atoms/${leaf}`, { session: owner })).status).toBe(200);
  });

  test("AG8 AG9: a hold rule with `under` holds the whole subtree a call touches: a delete of a folder's parent, a move out of or into a held place", async () => {
    const owner = await signIn("owner@atom.test");
    const agent = await agentOf(owner);
    const { token } = await keyOf(owner, agent.id);
    const top = await folderIn(owner, ids.directory!, `top ${agent.id}`);
    const held = await folderIn(owner, top, "held");
    const inside = await folderIn(owner, held, "inside");
    const beside = await folderIn(owner, top, "beside");
    const away = await folderIn(owner, ids.directory!, `away ${agent.id}`);
    const holding = async (holds: Json) => {
      const now = (await kernel.get(agent.id))!;
      await kernel.update(agent.id, { doc: { ...now.doc, holds } });
    };
    const status = async (method: string, path: string, body?: unknown) => {
      const answer = await ask(method, path, { token, body });
      return [answer.status, answer.body?.status];
    };
    // { delete, under: held }: a delete of what lies below it, and of the folder it lies in
    await holding([{ action: "delete", under: held }]);
    expect(await status("DELETE", `/api/v1/atoms/${top}`)).toEqual([202, "waiting"]);
    expect(await status("DELETE", `/api/v1/atoms/${inside}`)).toEqual([202, "waiting"]);
    expect(await status("DELETE", `/api/v1/atoms/${beside}`)).toEqual([200, undefined]);
    // { create, under: held }: a create whose new parent is at or below it, and none beside it
    await holding([{ action: "create", under: held }]);
    expect(await status("POST", "/api/v1/atoms", { parent_id: inside, doc: { name: "made inside", type: "atom" } })).toEqual([202, "waiting"]);
    expect(await status("POST", "/api/v1/atoms", { parent_id: held, doc: { name: "made in it", type: "atom" } })).toEqual([202, "waiting"]);
    expect(await status("POST", "/api/v1/atoms", { parent_id: top, doc: { name: "made above", type: "atom" } })).toEqual([201, undefined]);
    // { update, under: held }: whatever its action, every move that touches it
    await holding([{ action: "update", under: held }]);
    expect(await status("POST", `/api/v1/atoms/${inside}/move`, { parent_id: away })).toEqual([202, "waiting"]);
    expect(await status("POST", `/api/v1/atoms/${away}/move`, { parent_id: held })).toEqual([202, "waiting"]);
    expect(await status("POST", `/api/v1/atoms/${top}/move`, { parent_id: away })).toEqual([202, "waiting"]);
    const insideNow = (await kernel.get(inside))!;
    expect(await status("PATCH", `/api/v1/atoms/${inside}`, { doc: { ...insideNow.doc, n: 1 } })).toEqual([202, "waiting"]);
    // and nothing else
    const spare = await folderIn(owner, ids.directory!, `spare ${agent.id}`);
    expect(await status("POST", `/api/v1/atoms/${spare}/move`, { parent_id: away })).toEqual([200, undefined]);
    // an agent whose hold rules cannot be read holds as a new one does
    await holding("none");
    expect(await status("DELETE", `/api/v1/atoms/${spare}`)).toEqual([202, "waiting"]);
  });

  test("AG7 AG9: `outside` holds a place whose list grants a group other than the administrators", async () => {
    const owner = await signIn("owner@atom.test");
    const agent = await agentOf(owner);
    const { token } = await keyOf(owner, agent.id);
    const grouped = await folderIn(owner, ids.directory!, `grouped ${agent.id}`);
    await grant(grouped, ids["owner@atom.test"]!, "owner");
    const lists = (await kernel.byUrn("rbac"))!;
    const list = (await kernel.child(lists.id, grouped))!;
    await kernel.create({ parent_id: list.id, doc: { name: (await kernel.byUrn("group/authenticated"))!.id, type: "atom.rbac.group", role_id: (await kernel.byUrn("role/publisher"))!.id } });
    expect(await ask("POST", "/api/v1/atoms", { token, body: { parent_id: grouped, doc: { name: "out", type: "atom" } } })).toMatchObject({ status: 202, body: { status: "waiting", held_call: { id: expect.any(String), until: expect.any(String) } } });
    // the administrators' group alone leaves it the owner's own
    const theirs = await folderIn(owner, ids.directory!, `administered ${agent.id}`);
    await grant(theirs, ids["owner@atom.test"]!, "owner");
    expect((await ask("POST", "/api/v1/atoms", { token, body: { parent_id: theirs, doc: { name: "in", type: "atom" } } })).status).toBe(201);
  });

  test("AG11 a stopped agent's keys end for good: by its time ending, then changed or started again, the old key stays ended", async () => {
    const owner = await signIn("owner@atom.test");
    const lapse = async (id: Id) => {
      const now = (await kernel.get(id))!;
      await kernel.update(id, { doc: { ...now.doc, until: new Date(Date.now() - 1000).toISOString() } });
    };
    // its time ended, then renamed (no proof) and started again
    const one = await agentOf(owner);
    const k1 = await keyOf(owner, one.id, { days: 365 });
    await ask("PATCH", `/api/v1/me/agents/${one.id}`, { session: owner, body: { until: new Date(Date.now() + 86_400_000).toISOString() } });
    await lapse(one.id);
    const renamed = await ask("PATCH", `/api/v1/me/agents/${one.id}`, { session: owner, body: { name: `renamed ${one.id}` } });
    expect([renamed.status, typeof renamed.body.stopped, renamed.body.keys]).toEqual([200, "string", []]);
    const until = new Date(Date.now() + 5 * 86_400_000).toISOString();
    expect((await ask("POST", `/api/v1/me/agents/${one.id}/start`, { session: owner, body: { current: PASSWORD, until } })).body.stopped).toBeNull();
    expect(await ask("GET", "/api/v1/me", { token: k1.token })).toMatchObject({ status: 401, body: { error: "token.ended" } });
    // its time ended and started again at once
    const two = await agentOf(owner);
    const k2 = await keyOf(owner, two.id, { days: 365 });
    await ask("PATCH", `/api/v1/me/agents/${two.id}`, { session: owner, body: { until: new Date(Date.now() + 86_400_000).toISOString() } });
    await lapse(two.id);
    expect((await ask("POST", `/api/v1/me/agents/${two.id}/start`, { session: owner, body: { current: PASSWORD, until } })).status).toBe(200);
    expect(await ask("GET", "/api/v1/me", { token: k2.token })).toMatchObject({ status: 401, body: { error: "token.ended" } });
    // a key asked for a stopped agent: 409 agent.stopped
    await ask("POST", `/api/v1/me/agents/${two.id}/stop`, { session: owner });
    expect(await ask("POST", `/api/v1/me/agents/${two.id}/keys`, { session: owner, body: { name: "k", current: PASSWORD } })).toMatchObject({ status: 409, body: { error: "agent.stopped" } });
    expect((await ask("GET", `/api/v1/me/agents/${two.id}`, { session: owner })).body.keys).toEqual([]);
  });

  test("AG5 at most 8 ended keys of an agent are kept, the one that ended longest ago going first", async () => {
    const owner = await signIn("owner@atom.test");
    const agent = await agentOf(owner);
    const keys: { token: string; id: Id }[] = [];
    for (let i = 0; i < 8; i++) keys.push(await keyOf(owner, agent.id));
    for (const key of keys) await ask("DELETE", `/api/v1/me/agents/${agent.id}/keys/${key.id}`, { session: owner });
    keys.push(await keyOf(owner, agent.id));
    await ask("DELETE", `/api/v1/me/agents/${agent.id}/keys/${keys[8]!.id}`, { session: owner });
    // when each ended, in their order: the first longest ago
    for (const [i, key] of keys.entries()) {
      const atomNow = (await kernel.get(key.id))!;
      await kernel.update(key.id, { doc: { ...atomNow.doc, ended: new Date(Date.now() - (20 - i) * 60_000).toISOString() } });
    }
    await keyOf(owner, agent.id);
    expect(await ask("GET", "/api/v1/me", { token: keys[0]!.token })).toMatchObject({ status: 401, body: { error: "token.unknown" } });
    for (const key of keys.slice(1)) expect(await ask("GET", "/api/v1/me", { token: key.token })).toMatchObject({ status: 401, body: { error: "token.ended" } });
  }, 30_000);

  test("AG4 AG11 an agent is renamed without proof, and removed with a session and no proof, its keys with it; DELETE /api/v1/me/tokens ends its keys too", async () => {
    const owner = await signIn("owner@atom.test");
    const agent = await agentOf(owner);
    const key = await keyOf(owner, agent.id);
    const renamed = await ask("PATCH", `/api/v1/me/agents/${agent.id}`, { session: owner, body: { name: `called ${agent.id}`, description: "now described" } });
    expect([renamed.status, renamed.body.name, renamed.body.description]).toEqual([200, `called ${agent.id}`, "now described"]);
    expect((await ask("GET", "/api/v1/me", { token: key.token })).status).toBe(200);
    // DELETE /api/v1/me/tokens: every key of its owner's ends, an agent's among them
    expect((await ask("DELETE", "/api/v1/me/tokens", { session: owner })).status).toBe(200);
    expect(await ask("GET", "/api/v1/me", { token: key.token })).toMatchObject({ status: 401, body: { error: "token.ended" } });
    // removed: the agent and its keys go
    const other = await agentOf(owner);
    const otherKey = await keyOf(owner, other.id);
    expect(await ask("DELETE", `/api/v1/me/agents/${other.id}`, { session: owner })).toMatchObject({ status: 200, body: { removed: other.id } });
    expect(await kernel.get(other.id)).toBeNull();
    expect(await kernel.get(otherKey.id)).toBeNull();
    expect(await ask("GET", "/api/v1/me", { token: otherKey.token })).toMatchObject({ status: 401, body: { error: "token.unknown" } });
    expect((await ask("GET", `/api/v1/me/agents/${other.id}`, { session: owner })).status).toBe(404);
  });

  test("AG3 MC8 settings/sign-in is not there to an agent, on any door", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const agent = await agentOf(admin, { permissions: ["atom.get", "atom.list", "system.get", "system.list"] }, ADMIN_PASSWORD);
    const { token } = await keyOf(admin, agent.id, {}, ADMIN_PASSWORD);
    const signIn_ = (await kernel.byUrn("settings/sign-in"))!;
    expect((await ask("GET", `/api/v1/atoms/${signIn_.id}`, { session: admin })).status).toBe(200);
    expect(await ask("GET", `/api/v1/atoms/${signIn_.id}`, { token })).toMatchObject({ status: 404, body: { error: "atom.not_found" } });
    expect((await ask("GET", `/api/v1/urn/${encodeURIComponent("settings/sign-in")}`, { token })).status).toBe(404);
    const children = await ask("GET", `/api/v1/atoms/${signIn_.parent_id}/children`, { token });
    expect(JSON.stringify(children.body)).not.toContain(signIn_.id);
    // search: found by the administrator's own key, never by the agent's
    const own = (await ask("POST", "/api/v1/me/tokens", { session: admin, body: { name: "own search", permissions: ["atom.get", "atom.list", "system.get", "system.list"], current: ADMIN_PASSWORD } })).body.token as string;
    const found = async (bearer: string) => JSON.stringify((await ask("POST", "/api/v1/search", { token: bearer, body: { q: "sign-in", in: "names" } })).body);
    expect(await found(own)).toContain(signIn_.id);
    expect(await found(token)).not.toContain(signIn_.id);
    // the watch: a change of it is told the administrator's key, never the agent's
    const watching = async (bearer: string) => {
      const ws = new WebSocket(`ws://127.0.0.1:${atom.port}/api/v1/watch`, { headers: { host: `localhost:${atom.port}`, authorization: `Bearer ${bearer}` } } as unknown as string[]);
      const said: any[] = [];
      ws.onmessage = event => said.push(JSON.parse(String(event.data)));
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error("no watch"));
      });
      ws.send(JSON.stringify({ watch: { atoms: [signIn_.id] } }));
      return { ws, said };
    };
    const ofOwn = await watching(own);
    const ofAgent = await watching(token);
    await Bun.sleep(200);
    const now = (await kernel.get(signIn_.id))!;
    await kernel.update(signIn_.id, { doc: now.doc });
    await Bun.sleep(1000);
    expect(JSON.stringify(ofOwn.said)).toContain(signIn_.id);
    expect(JSON.stringify(ofAgent.said)).not.toContain(signIn_.id);
    ofOwn.ws.close();
    ofAgent.ws.close();
  });

  test("AG12 MC5 on /mcp the agent in *_via is told its owner and the administrators, and `true` to anyone else", async () => {
    const owner = await signIn("owner@atom.test");
    const agent = await agentOf(owner);
    const { token } = await keyOf(owner, agent.id);
    const made = (await ask("POST", "/api/v1/atoms", { token, body: { parent_id: ids.elsewhere, doc: { name: `via mcp ${Date.now()}`, type: "atom" } } })).body;
    const shared = await folderIn(owner, ids.directory!, `shared via ${agent.id}`);
    await grant(shared, ids["owner@atom.test"]!, "owner");
    await grant(shared, ids["other@atom.test"]!, "owner");
    await kernel.move(made.id, shared);
    const tokenOf = async (session: Session, permissions = ["atom.get", "atom.list"]) => (await ask("POST", "/api/v1/me/tokens", { session, body: { name: "mcp", permissions, current: PASSWORD } })).body.token as string;
    const mcp = async (bearer: string) => {
      const post = (payload: unknown, sid?: string) =>
        fetch(`http://127.0.0.1:${atom.port}/mcp`, {
          method: "POST",
          headers: { host: `localhost:${atom.port}`, authorization: `Bearer ${bearer}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25", ...(sid ? { "mcp-session-id": sid } : {}) },
          body: JSON.stringify(payload),
        });
      const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "c", version: "1" } } });
      const sid = init.headers.get("mcp-session-id")!;
      return async (method: string, params: unknown) => ((await (await post({ jsonrpc: "2.0", id: 2, method, params }, sid)).json()) as any).result;
    };
    const other = await mcp(await tokenOf(await signIn("other@atom.test")));
    const got = await other("tools/call", { name: "atom_get", arguments: { id: made.id } });
    expect(got.structuredContent.untrusted_data.atom).toMatchObject({ created_via: true, updated_via: true });
    expect(JSON.stringify(got)).not.toContain(agent.id);
    const listed = await other("tools/call", { name: "atom_list_children", arguments: { id: shared } });
    expect(JSON.stringify(listed)).toContain(made.id);
    expect(JSON.stringify(listed)).not.toContain(agent.id);
    const read = await other("resources/read", { uri: `atom://${made.id}` });
    expect(JSON.stringify(read)).not.toContain(agent.id);
    // the results of writes: another user's update and move, and the agent's own create, name no agent
    const writer = await mcp(await tokenOf(await signIn("other@atom.test"), ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"]));
    const updated = await writer("tools/call", { name: "atom_update", arguments: { id: made.id, doc: { name: made.name, type: "atom", n: 1 } } });
    expect([updated.isError, updated.structuredContent.untrusted_data.atom.created_via]).toEqual([false, true]);
    expect(JSON.stringify(updated)).not.toContain(agent.id);
    const beside = await folderIn(owner, shared, `beside ${Date.now()}`);
    const moved = await writer("tools/call", { name: "atom_move", arguments: { id: made.id, parent_id: beside } });
    expect([moved.isError, moved.structuredContent.untrusted_data.atom.created_via]).toEqual([false, true]);
    expect(JSON.stringify(moved)).not.toContain(agent.id);
    const byAgent = await mcp(token);
    const created = await byAgent("tools/call", { name: "atom_create", arguments: { parent_id: ids.elsewhere, doc: { name: `made over mcp ${Date.now()}`, type: "atom" } } });
    expect([created.isError, created.structuredContent.untrusted_data.atom.created_via]).toEqual([false, true]);
    expect(JSON.stringify(created)).not.toContain(agent.id);
    const own = await mcp(await tokenOf(owner));
    expect((await own("tools/call", { name: "atom_get", arguments: { id: made.id } })).structuredContent.untrusted_data.atom).toMatchObject({ created_via: agent.id });
  });

  test("MC10 AG17 MCP sessions are counted and evicted by principal: an agent's never push its owner's out", async () => {
    const owner = await signIn("owner@atom.test");
    const own = (await ask("POST", "/api/v1/me/tokens", { session: owner, body: { name: "own mcp", permissions: ["atom.get"], current: PASSWORD } })).body.token as string;
    const agent = await agentOf(owner);
    const { token } = await keyOf(owner, agent.id);
    const post = (bearer: string, payload: unknown, sid?: string) =>
      fetch(`http://127.0.0.1:${atom.port}/mcp`, {
        method: "POST",
        headers: { host: `localhost:${atom.port}`, authorization: `Bearer ${bearer}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25", ...(sid ? { "mcp-session-id": sid } : {}) },
        body: JSON.stringify(payload),
      });
    const init = (bearer: string) => post(bearer, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "c", version: "1" } } });
    const mine = (await init(own)).headers.get("mcp-session-id")!;
    for (let i = 0; i < 20; i++) expect((await init(token)).status).toBe(200);
    expect((await post(own, { jsonrpc: "2.0", id: 2, method: "ping" }, mine)).status).toBe(200);
  });

  test("AG2 AG11 an open watch of an agent closes once the agent is changed, as a stop closes it", async () => {
    const owner = await signIn("owner@atom.test");
    const agent = await agentOf(owner);
    const { token } = await keyOf(owner, agent.id, { permissions: ["atom.get", "atom.list"] });
    const ws = new WebSocket(`ws://127.0.0.1:${atom.port}/api/v1/watch`, { headers: { host: `localhost:${atom.port}`, authorization: `Bearer ${token}` } } as unknown as string[]);
    const closed = new Promise<number>(resolve => (ws.onclose = event => resolve(event.code)));
    const first = new Promise<unknown>(resolve => (ws.onmessage = event => resolve(JSON.parse(String(event.data)))));
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("no watch"));
    });
    ws.send(JSON.stringify({ watch: { atoms: [ids.project] } }));
    await first;
    await ask("PATCH", `/api/v1/me/agents/${agent.id}`, { session: owner, body: { atoms: [ids.elsewhere] } });
    // a write in the store is what the watch's batch looks at
    await kernel.create({ parent_id: ids.project!, doc: { name: `nudge ${agent.id}`, type: "atom" } });
    const code = await Promise.race([closed, Bun.sleep(5000).then(() => 0)]);
    expect(code).toBe(4401);
  });

  test("AG11 a lapsed agent widened with proof to a later `until` keeps its old keys ended", async () => {
    const owner = await signIn("owner@atom.test");
    const agent = await agentOf(owner);
    const key = await keyOf(owner, agent.id, { days: 365 });
    await ask("PATCH", `/api/v1/me/agents/${agent.id}`, { session: owner, body: { until: new Date(Date.now() + 86_400_000).toISOString() } });
    const now = (await kernel.get(agent.id))!;
    await kernel.update(agent.id, { doc: { ...now.doc, until: new Date(Date.now() - 1000).toISOString() } });
    const later = new Date(Date.now() + 30 * 86_400_000).toISOString();
    expect((await ask("PATCH", `/api/v1/me/agents/${agent.id}`, { session: owner, body: { until: later, current: PASSWORD } })).status).toBe(200);
    expect(await ask("GET", "/api/v1/me", { token: key.token })).toMatchObject({ status: 401, body: { error: "token.ended" } });
  });

  test("AG11 an MCP stream of an agent closes once the agent changes", async () => {
    const owner = await signIn("owner@atom.test");
    const agent = await agentOf(owner);
    const { token } = await keyOf(owner, agent.id);
    const headers = { host: `localhost:${atom.port}`, authorization: `Bearer ${token}`, "mcp-protocol-version": "2025-11-25" };
    const init = await fetch(`http://127.0.0.1:${atom.port}/mcp`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "c", version: "1" } } }),
    });
    const sid = init.headers.get("mcp-session-id")!;
    const stream = await fetch(`http://127.0.0.1:${atom.port}/mcp`, { headers: { ...headers, accept: "text/event-stream", "mcp-session-id": sid } });
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    const ended = (async () => {
      for (;;) if ((await reader.read()).done) return true;
    })();
    await ask("PATCH", `/api/v1/me/agents/${agent.id}`, { session: owner, body: { atoms: [ids.elsewhere] } });
    expect(await Promise.race([ended, Bun.sleep(8000).then(() => false)])).toBe(true);
  }, 15_000);

  test("MC10 AG17 an agent holds at most 4 MCP sessions, an owner's agents 16 together, beside the owner's own: one person's agents never lock others out", async () => {
    const world = await mcpWorld();
    try {
      // sessions kept busy (each with its stream open), so that none is evicted to make room
      const a = await world.agent();
      for (let i = 0; i < 4; i++) expect(await world.busy(a)).toBe(200);
      expect(await world.initialize(a)).toBe(429);
      // three more of the owner's agents fill 16 together; a fifth agent of the same owner gets none
      for (let n = 0; n < 3; n++) {
        const next = await world.agent();
        for (let i = 0; i < 4; i++) expect(await world.busy(next)).toBe(200);
      }
      expect(await world.initialize(await world.agent())).toBe(429);
      // the owner's own sessions are counted apart, and so is another person's
      expect(await world.initialize(world.ownToken)).toBe(200);
      expect(await world.initialize(world.othersToken)).toBe(200);
      // an agent's new session evicts only its own idle ones: never its owner's
      const quiet = await world.agent();
      const owners = [];
      for (let i = 0; i < 3; i++) owners.push(await world.session(world.ownToken));
      expect(await world.initialize(quiet)).toBe(429);
      for (const sid of owners) expect(await world.ping(world.ownToken, sid)).toBe(200);
    } finally {
      await world.stop();
    }
  }, 60_000);

  test("MC10 AG17 an agent holds at most 4 MCP streams, an owner's agents 16 together", async () => {
    // with more sessions let than streams, so that what refuses is the cap of streams
    const world = await mcpWorld({ maxSessionsPerAgent: 8, maxSessionsOfAgents: 64 });
    try {
      const a = await world.agent();
      for (let i = 0; i < 4; i++) expect(await world.busy(a)).toBe(200);
      expect(await world.stream(a, await world.session(a))).toBe(429);
      for (let n = 0; n < 3; n++) {
        const next = await world.agent();
        for (let i = 0; i < 4; i++) expect(await world.busy(next)).toBe(200);
      }
      const fifth = await world.agent();
      expect(await world.stream(fifth, await world.session(fifth))).toBe(429);
      // the owner's own streams are counted apart
      expect(await world.stream(world.ownToken, await world.session(world.ownToken))).toBe(200);
    } finally {
      await world.stop();
    }
  }, 60_000);

  test("AC6 AG3 an administrator's agent's watch is refused activity (4400) while the administrator's session is told it", async () => {
    // What this shows is AC6: activity is session-only, so no agent's watch reaches activity-watch's
    // administrator cache at all. That cache is kept by principal (the agent's id, else the user) as a
    // defence should that change; no test can reach it with an agent today.
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const agent = await agentOf(admin, { permissions: ["atom.get", "atom.list"] }, ADMIN_PASSWORD);
    const { token } = await keyOf(admin, agent.id, {}, ADMIN_PASSWORD);
    const open = async (headers: Record<string, string>) => {
      const ws = new WebSocket(`ws://127.0.0.1:${atom.port}/api/v1/watch`, { headers: { host: `localhost:${atom.port}`, ...headers } } as unknown as string[]);
      const said: any[] = [];
      const closed = new Promise<number>(resolve => (ws.onclose = event => resolve(event.code)));
      ws.onmessage = event => said.push(JSON.parse(String(event.data)));
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error("no watch"));
      });
      return { ws, said, closed };
    };
    const ofSession = await open({ origin: atom.origin, cookie: admin.cookie });
    ofSession.ws.send(JSON.stringify({ guard: admin.guard, watch: { activity: true } }));
    const ofAgent = await open({ authorization: `Bearer ${token}` });
    ofAgent.ws.send(JSON.stringify({ watch: { activity: true } }));
    expect(await Promise.race([ofAgent.closed, Bun.sleep(3000).then(() => 0)])).toBe(4400);
    await Bun.sleep(300);
    expect(ofSession.said.length).toBeGreaterThan(0);
    ofSession.ws.close();
  });
});
