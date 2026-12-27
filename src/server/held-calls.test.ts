// AG7, AG8, AG9, AG10, AG11, DI14 (Agents Part 2a — held calls on the server):
// hold rules on every door (API, `/mcp`, gateway flows, messages to runs), held call storage
// and caps/rates, agent reads (`GET /api/v1/held-calls/:id`, `held_call_get`, `held-call://<id>`),
// owner session-only single & batch answers with A27 proof for deletes, `refuse-waiting`,
// staleness checks (revision, delete count & newest change, run digest/version, message leg),
// concurrency races (two allows, allow vs expiry, allow vs agent stop, allowing -> lost never
// starting its run), AG8 owner-allowed-run message exception, AG2/AG3 refusal precedence, and
// DI14 zero-timer-at-idle behavior.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import { newest, since } from "./record/testing";
import { archive } from "./registry/files/testing";
import { type Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { hashOf, keepPassword } from "./store/passwords";
import { makeToken } from "./store/tokens";

const PASSWORD = "held-calls-owner-password-123";
const FLOW_FILE = "package/dist/index.js";

const ENGINE_V1 = `
import { appendFileSync } from "node:fs";
export default class Engine {
  constructor(context) { this.context = context; }
  flow(name) {
    const { run, wait } = this.context;
    if (name === "ping") {
      return {
        run: async params => {
          if (params.logFile) appendFileSync(params.logFile, "v1:" + JSON.stringify(params) + "\\n");
          return { v: 1, tag: params.tag ?? "ok" };
        },
      };
    }
    if (name === "waiter") {
      return {
        run: async params => {
          if (params.logFile) appendFileSync(params.logFile, "leg:" + run.leg + "\\n");
          if (run.leg === 1) return wait({ for: ["go"], tell: { key: run.key } });
          return { done: true, leg: run.leg };
        },
      };
    }
    throw new Error("unknown flow " + name);
  }
}
`;

const ENGINE_V2 = `
export default class Engine {
  flow(name) {
    if (name === "ping") return { run: async () => ({ v: 2 }) };
    throw new Error("unknown flow " + name);
  }
}
`;

type Session = { cookie: string; guard: string; userId: Id };

interface Env {
  dir: string;
  atom: Started;
  clock: () => number;
  advance: (ms: number) => void;
  setClock: (ms: number) => void;
  owner: Session;
  other: Session;
  admin: Session;
  ownerDir: Id;
  sharedDir: Id;
  ownerPersonalToken: string;
  req: (method: string, path: string, opts?: { session?: Session; token?: string; body?: unknown; headers?: Record<string, string>; host?: string }) => Promise<{ status: number; headers: Headers; body: any }>;
  makeAgent: (session: Session, opts?: { name?: string; permissions?: string[]; atoms?: Id[] | null; holds?: unknown; until?: string }) => Promise<{ id: Id; token: string; keyId: Id }>;
  publishFlow: (scope: string, name: string, version: string, code: string) => Promise<void>;
  mountFlow: (host: string, path: string, scope: string, name: string, flow: string, spec: { version?: string; range?: string }) => Promise<Id>;
}

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function makeEnv(opts: { beforeStartRun?: (heldCallId: string) => void | Promise<void> } = {}): Promise<Env> {
  const dir = mkdtempSync(join(tmpdir(), "atom-held-calls-"));
  dirs.push(dir);
  let nowMs = Date.now();
  const clock = () => nowMs;
  const log: Log = { info() {}, error() {} };
  const atom = await start(
    testSettings({
      AVIOOS_STORE: join(dir, "store.sqlite"),
      AVIOOS_FILES: join(dir, "files"),
      AVIOOS_KEY_FILE: join(dir, "key"),
      AVIOOS_PORT: "0",
      AVIOOS_GATEWAY_HOSTS: "api.localhost",
    }),
    log,
    {
      flows: { now: clock },
      mcp: { now: clock },
      agents: { now: clock },
      heldCalls: { beforeStartRun: opts.beforeStartRun },
    },
  );

  const req = async (
    method: string,
    path: string,
    ropts: { session?: Session; token?: string; body?: unknown; headers?: Record<string, string>; host?: string } = {},
  ) => {
    const headers: Record<string, string> = { ...(ropts.headers ?? {}) };
    if (ropts.host) headers.host = ropts.host;
    if (ropts.session) {
      headers.cookie = `${atom.gate.cookie}=${ropts.session.cookie}`;
      headers.origin ??= atom.origin;
      headers["x-atom-guard"] = ropts.session.guard;
    } else if (ropts.token) {
      headers.authorization = `Bearer ${ropts.token}`;
    }
    let body: string | undefined;
    if (ropts.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(ropts.body);
    }
    const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers, body });
    const text = await res.text();
    let parsed: any = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // leave raw text
    }
    return { status: res.status, headers: res.headers, body: parsed };
  };

  const makeUser = async (name: string, isAdmin = false): Promise<Session> => {
    const users = (await atom.kernel.byUrn("users"))!;
    const hash = await hashOf(atom.key, PASSWORD);
    const userId = await atom.kernel.transaction(async tx => {
      const u = await tx.create({ parent_id: users.id, doc: { name, type: "atom.user" } });
      await keepPassword(tx, u.id, hash);
      const userdirs = (await tx.byUrn("userdirs"))!;
      const udir = await tx.create({ parent_id: userdirs.id, doc: { name: u.id, type: "atom.user.directory" } });
      const rbac = (await tx.byUrn("rbac"))!;
      const list = await tx.create({ parent_id: rbac.id, doc: { name: udir.id, type: "atom.rbac" } });
      const ownerRole = (await tx.byUrn("role/owner"))!;
      const adminGroup = (await tx.byUrn("group/administrators"))!;
      await tx.create({ parent_id: list.id, doc: { name: u.id, type: "atom.rbac.user", role_id: ownerRole.id } });
      await tx.create({ parent_id: list.id, doc: { name: adminGroup.id, type: "atom.rbac.group", role_id: ownerRole.id } });
      if (isAdmin) {
        const members = (await tx.byUrn("group/administrators/members"))!;
        await tx.create({ parent_id: members.id, doc: { name: u.id, type: "atom.group.member", user_id: u.id } });
      }
      return u.id;
    });
    const login = await req("POST", "/api/v1/sign-in/password", { body: { name, password: PASSWORD } });
    expect(login.status).toBe(200);
    const cookie = login.headers.getSetCookie()[0]!.split(";")[0]!.split("=").slice(1).join("=");
    return { cookie, guard: String(login.body.guard), userId };
  };

  const admin = await makeUser("admin-held", true);
  const owner = await makeUser("owner-held", false);
  const other = await makeUser("other-held", false);

  const userdirs = (await atom.kernel.byUrn("userdirs"))!;
  const ownerDir = (await atom.kernel.child(userdirs.id, owner.userId))!.id;

  // Create a shared folder governed by both `owner` and `other` so `outside: true` holds writes there.
  const sharedDir = await atom.kernel.transaction(async tx => {
    const folder = await tx.create({ parent_id: ownerDir, doc: { name: "shared-space", type: "atom.folder" } });
    const rbac = (await tx.byUrn("rbac"))!;
    const list = await tx.create({ parent_id: rbac.id, doc: { name: folder.id, type: "atom.rbac" } });
    const ownerRole = (await tx.byUrn("role/owner"))!;
    const pubRole = (await tx.byUrn("role/publisher"))!;
    const adminGroup = (await tx.byUrn("group/administrators"))!;
    await tx.create({ parent_id: list.id, doc: { name: owner.userId, type: "atom.rbac.user", role_id: ownerRole.id } });
    await tx.create({ parent_id: list.id, doc: { name: other.userId, type: "atom.rbac.user", role_id: pubRole.id } });
    await tx.create({ parent_id: list.id, doc: { name: adminGroup.id, type: "atom.rbac.group", role_id: ownerRole.id } });
    return folder.id;
  });

  const ownerPersonalToken = await atom.kernel.transaction(async tx =>
    (await makeToken(tx, owner.userId, { label: "own-personal", permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete", "address.open"], atoms: null, days: 30 })).token,
  );

  let agentSeq = 0;
  const makeAgent = async (
    session: Session,
    aopts: { name?: string; permissions?: string[]; atoms?: Id[] | null; holds?: unknown; until?: string } = {},
  ) => {
    const a = await req("POST", "/api/v1/me/agents", {
      session,
      body: {
        name: aopts.name ?? `agent-${++agentSeq}`,
        permissions: aopts.permissions ?? ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete", "address.open"],
        ...(aopts.atoms !== undefined ? { atoms: aopts.atoms } : {}),
        ...(aopts.holds !== undefined ? { holds: aopts.holds } : {}),
        ...(aopts.until !== undefined ? { until: aopts.until } : {}),
        current: PASSWORD,
      },
    });
    expect(a.status).toBe(201);
    const k = await req("POST", `/api/v1/me/agents/${a.body.id}/keys`, {
      session,
      body: { name: `k-${agentSeq}`, current: PASSWORD },
    });
    expect(k.status).toBe(201);
    return { id: String(a.body.id), token: String(k.body.token), keyId: String(k.body.id) };
  };

  const publishFlow = async (scope: string, name: string, version: string, code: string) => {
    const sent = archive([
      { path: FLOW_FILE, content: code },
      { path: "package/VERSION", content: version },
    ]);
    const up = await fetch(`http://127.0.0.1:${atom.port}/api/v1/registry/${scope}/${name}/files/${sent.digest}`, {
      method: "PUT",
      headers: {
        cookie: `${atom.gate.cookie}=${admin.cookie}`,
        origin: atom.origin,
        "x-atom-guard": admin.guard,
        "content-type": "application/gzip",
        "content-length": String(sent.bytes.byteLength),
      },
      body: sent.bytes,
    });
    expect(up.status).toBeLessThan(202);
    const pub = await req("PUT", `/api/v1/registry/${scope}/${name}/${version}`, {
      session: admin,
      body: { kind: "fnet.flow", files: { build: sent.digest } },
    });
    expect(pub.status).toBe(201);
    const letRun = await req("PUT", `/api/v1/registry/${scope}/${name}/${version}/runs`, {
      session: admin,
      body: { runs: true, file: FLOW_FILE, flows: ["ping", "waiter"], current: PASSWORD },
    });
    expect(letRun.status).toBe(200);
  };

  const mountFlow = async (host: string, path: string, scope: string, name: string, flow: string, spec: { version?: string; range?: string }): Promise<Id> => {
    const gw = (await atom.kernel.byUrn("gateway"))!;
    let hostAtom = await atom.kernel.child(gw.id, host);
    if (hostAtom === null) {
      const h = await req("POST", "/api/v1/atoms", { session: admin, body: { parent_id: gw.id, doc: { name: host, type: "gateway.host" } } });
      expect(h.status).toBe(201);
      hostAtom = (await atom.kernel.get(h.body.id))!;
    }
    const addr = await req("POST", "/api/v1/atoms", {
      session: admin,
      body: {
        parent_id: hostAtom.id,
        doc: {
          name: path,
          type: "gateway.address",
          serves: { flow: { of: `${scope}/${name}`, flow, methods: ["POST", "GET"], ...spec } },
        },
      },
    });
    expect(addr.status).toBe(201);
    const addrId = String(addr.body.id);
    // Grant `owner` `address.open` via role/viewer or role/owner on the address so owner + owner's agents can open it.
    await atom.kernel.transaction(async tx => {
      const rbac = (await tx.byUrn("rbac"))!;
      const list = await tx.create({ parent_id: rbac.id, doc: { name: addrId, type: "atom.rbac" } });
      const ownerRole = (await tx.byUrn("role/owner"))!;
      const adminGroup = (await tx.byUrn("group/administrators"))!;
      await tx.create({ parent_id: list.id, doc: { name: owner.userId, type: "atom.rbac.user", role_id: ownerRole.id } });
      await tx.create({ parent_id: list.id, doc: { name: adminGroup.id, type: "atom.rbac.group", role_id: ownerRole.id } });
    });
    return addrId;
  };

  return {
    dir,
    atom,
    clock,
    advance: ms => {
      nowMs += ms;
    },
    setClock: ms => {
      nowMs = ms;
    },
    owner,
    other,
    admin,
    ownerDir,
    sharedDir,
    ownerPersonalToken,
    req,
    makeAgent,
    publishFlow,
    mountFlow,
  };
}

describe("Agents Part 2a: held calls on the server (AG7–AG10, AG11, DI14)", () => {
  test("AG7–AG10, AG12: end-to-end held create/update/move/delete over API & MCP, A27 proof for deletes, agent reads (REST, tool, resource), zero-oracle isolation, and audit allowed_by", async () => {
    const env = await makeEnv();
    try {
      const ag1 = await env.makeAgent(env.owner, { name: "e2e-agent-1" });
      const ag2 = await env.makeAgent(env.owner, { name: "e2e-agent-2" });

      // DI14: zero timers at idle before any held call exists.
      expect(env.atom.heldCalls.timerCount).toBe(0);

      // 1) Held CREATE outside owner's own place (with reason & custom until)
      const beforeCreate = await newest(env.atom.kernel);
      const untilIso = new Date(env.clock() + 2 * 60 * 60_000).toISOString();
      const heldCreate = await env.req("POST", "/api/v1/atoms", {
        token: ag1.token,
        body: { parent_id: env.sharedDir, doc: { name: "shared-note", type: "atom" }, reason: "Save shared summary", until: untilIso },
      });
      expect(heldCreate.status).toBe(202);
      expect(heldCreate.body).toEqual({ status: "waiting", held_call: { id: expect.any(String), until: untilIso } });
      const hcCreateId = String(heldCreate.body.held_call.id);
      // Nothing created yet!
      expect(await env.atom.kernel.child(env.sharedDir, "shared-note")).toBeNull();

      // Agent reads its own held call -> state & outcome ONLY (no args, no owner).
      const readOwn = await env.req("GET", `/api/v1/held-calls/${hcCreateId}`, { token: ag1.token });
      expect(readOwn.status).toBe(200);
      expect(readOwn.body).toEqual({ id: hcCreateId, state: "waiting", outcome: null, until: untilIso });
      expect(readOwn.body.args_json).toBeUndefined();
      expect(readOwn.body.owner).toBeUndefined();

      // Zero-oracle isolation: another agent of same owner, another user's session, personal token, guest -> all 404!
      expect((await env.req("GET", `/api/v1/held-calls/${hcCreateId}`, { token: ag2.token })).status).toBe(404);
      expect((await env.req("GET", `/api/v1/held-calls/${hcCreateId}`, { session: env.other })).status).toBe(404);
      expect((await env.req("GET", `/api/v1/held-calls/${hcCreateId}`, { token: env.ownerPersonalToken })).status).toBe(404);
      expect((await env.req("GET", `/api/v1/held-calls/${hcCreateId}`)).status).toBe(404);

      // A34: keys cannot answer (401 session.unknown); another user's session gets 404; Origin: null refused 403 before auth!
      expect((await env.req("POST", `/api/v1/held-calls/${hcCreateId}/answer`, { token: env.ownerPersonalToken, body: { answer: "allow" } })).status).toBe(401);
      expect((await env.req("POST", `/api/v1/held-calls/${hcCreateId}/answer`, { token: ag1.token, body: { answer: "allow" } })).status).toBe(401);
      expect((await env.req("POST", `/api/v1/held-calls/${hcCreateId}/answer`, { session: env.other, body: { answer: "allow" } })).status).toBe(404);
      const nullOrig = await fetch(`http://127.0.0.1:${env.atom.port}/api/v1/held-calls/${hcCreateId}/answer`, {
        method: "OPTIONS",
        headers: { origin: "null" },
      });
      expect(nullOrig.status).toBe(403);
      expect(nullOrig.headers.get("access-control-allow-origin")).toBeNull();

      // Owner allows the held create (no proof needed for non-delete).
      const allowCreate = await env.req("POST", `/api/v1/held-calls/${hcCreateId}/answer`, {
        session: env.owner,
        body: { answer: "allow" },
      });
      expect(allowCreate.status).toBe(200);
      const createdId = String(allowCreate.body.result.id);
      expect(allowCreate.body).toMatchObject({ id: hcCreateId, state: "ended", outcome: "done", result: { id: expect.any(String) } });
      const createdAtom = (await env.atom.kernel.get(createdId))!;
      expect(createdAtom.name).toBe("shared-note");
      expect(createdAtom.created_by).toBe(env.owner.userId);
      expect(createdAtom.created_via).toBe(ag1.id);
      const createChanges = (await since(env.atom.kernel, beforeCreate)).filter(c => c.id === createdId && c.kind === "created");
      expect(createChanges).toHaveLength(1);
      expect(createChanges[0]).toMatchObject({ by: ag1.id, for: env.owner.userId, allowed_by: env.owner.userId });

      // Answering an already-ended held call returns 410 held_call.ended.
      const again = await env.req("POST", `/api/v1/held-calls/${hcCreateId}/answer`, { session: env.owner, body: { answer: "allow" } });
      expect(again.status).toBe(410);
      expect(again.body).toEqual({ error: "held_call.ended" });

      // 2) Held UPDATE outside owner's own place
      const heldUpdate = await env.req("PATCH", `/api/v1/atoms/${createdId}`, {
        token: ag1.token,
        body: { doc: { name: "shared-note", type: "atom", body: "updated-text" } },
      });
      expect(heldUpdate.status).toBe(202);
      const hcUpdateId = String(heldUpdate.body.held_call.id);
      const allowUpdate = await env.req("POST", `/api/v1/held-calls/${hcUpdateId}/answer`, { session: env.owner, body: { answer: "allow" } });
      expect(allowUpdate.status).toBe(200);
      expect(allowUpdate.body.outcome).toBe("done");
      expect((await env.atom.kernel.get(createdId))!.doc.body).toBe("updated-text");

      // 3) Held MOVE within owner's directory
      const folderA = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.ownerDir, doc: { name: "dir-a", type: "atom.folder" } } })).body.id;
      const folderB = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.ownerDir, doc: { name: "dir-b", type: "atom.folder" } } })).body.id;
      const item = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: folderA, doc: { name: "item-1", type: "atom" } } })).body.id;
      const heldMove = await env.req("POST", `/api/v1/atoms/${item}/move`, { token: ag1.token, body: { parent_id: folderB } });
      expect(heldMove.status).toBe(202);
      const allowMove = await env.req("POST", `/api/v1/held-calls/${heldMove.body.held_call.id}/answer`, { session: env.owner, body: { answer: "allow" } });
      expect(allowMove.status).toBe(200);
      expect((await env.atom.kernel.get(item))!.parent_id).toBe(folderB);

      // 4) Held DELETE requires A27 fresh proof on allow (refused 401 without proof, allowed with proof!)
      const heldDel = await env.req("DELETE", `/api/v1/atoms/${item}`, { token: ag1.token, headers: { "x-atom-reason": "Clean up item-1" } });
      expect(heldDel.status).toBe(202);
      const hcDelId = String(heldDel.body.held_call.id);
      const noProof = await env.req("POST", `/api/v1/held-calls/${hcDelId}/answer`, { session: env.owner, body: { answer: "allow" } });
      expect(noProof.status).toBe(401);
      expect(noProof.body).toEqual({ error: "sign_in.again" });
      expect(await env.atom.kernel.get(item)).not.toBeNull();
      const withProof = await env.req("POST", `/api/v1/held-calls/${hcDelId}/answer`, {
        session: env.owner,
        body: { answer: "allow", current: PASSWORD },
      });
      expect(withProof.status).toBe(200);
      expect(withProof.body.outcome).toBe("done");
      expect(await env.atom.kernel.get(item)).toBeNull();

      // 5) MCP door: `held_call_get` tool + `held-call://<id>` resource + structured waiting result
      const mcpPost = async (token: string, payload: unknown, sid?: string) => {
        const res = await fetch(`http://127.0.0.1:${env.atom.port}/mcp`, {
          method: "POST",
          headers: {
            host: `localhost:${env.atom.port}`,
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-11-25",
            ...(sid ? { "mcp-session-id": sid } : {}),
          },
          body: JSON.stringify(payload),
        });
        return { status: res.status, headers: res.headers, body: (await res.json()) as any };
      };
      const init1 = await mcpPost(ag1.token, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "ag1", version: "1" } } });
      const sid1 = init1.headers.get("mcp-session-id")!;
      const init2 = await mcpPost(ag2.token, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "ag2", version: "1" } } });
      const sid2 = init2.headers.get("mcp-session-id")!;

      // `tools/list` includes `held_call_get` for agents, and `resources/templates/list` includes `held-call://{id}`.
      const listedTools = await mcpPost(ag1.token, { jsonrpc: "2.0", id: 2, method: "tools/list" }, sid1);
      expect(listedTools.body.result.tools.some((t: any) => t.name === "held_call_get")).toBe(true);
      const listedTpls = await mcpPost(ag1.token, { jsonrpc: "2.0", id: 3, method: "resources/templates/list" }, sid1);
      expect(listedTpls.body.result.resourceTemplates.some((t: any) => t.uriTemplate === "held-call://{id}")).toBe(true);

      // MCP `atom_delete` returns structured waiting result.
      const mcpDel = await mcpPost(ag1.token, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "atom_delete", arguments: { id: folderA, reason: "Remove dir-a" } } }, sid1);
      expect(mcpDel.body.result.isError).toBe(false);
      const mcpHcId = String(mcpDel.body.result.structuredContent.trusted.held_call.id);
      expect(mcpDel.body.result.structuredContent.trusted).toMatchObject({ tool: "atom_delete", status: "waiting", held_call: { id: mcpHcId } });

      // Agent 1 reads via `held_call_get` tool and `held-call://<id>` resource.
      const toolRead = await mcpPost(ag1.token, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "held_call_get", arguments: { id: mcpHcId } } }, sid1);
      expect(toolRead.body.result.isError).toBe(false);
      expect(toolRead.body.result.structuredContent.trusted).toMatchObject({ tool: "held_call_get", id: mcpHcId, state: "waiting", outcome: null });

      const resRead = await mcpPost(ag1.token, { jsonrpc: "2.0", id: 6, method: "resources/read", params: { uri: `held-call://${mcpHcId}` } }, sid1);
      expect(JSON.parse(resRead.body.result.contents[0].text).trusted).toMatchObject({ resource: `held-call://${mcpHcId}`, id: mcpHcId, state: "waiting", outcome: null });

      // Agent 2 gets `atom.not_found` on tool and `-32002` on resource!
      const otherTool = await mcpPost(ag2.token, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "held_call_get", arguments: { id: mcpHcId } } }, sid2);
      expect(otherTool.body.result.isError).toBe(true);
      expect(otherTool.body.result.structuredContent).toEqual({ error: "atom.not_found" });
      const otherRes = await mcpPost(ag2.token, { jsonrpc: "2.0", id: 8, method: "resources/read", params: { uri: `held-call://${mcpHcId}` } }, sid2);
      expect(otherRes.body.error.code).toBe(-32002);

      // Refuse the MCP held call -> agent learns `outcome: "not_allowed"` and DI14 timer disarms to 0!
      expect((await env.req("POST", `/api/v1/held-calls/${mcpHcId}/answer`, { session: env.owner, body: { answer: "refuse" } })).status).toBe(200);
      const afterRefuse = await mcpPost(ag1.token, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "held_call_get", arguments: { id: mcpHcId } } }, sid1);
      expect(afterRefuse.body.result.structuredContent.trusted).toMatchObject({ id: mcpHcId, state: "ended", outcome: "not_allowed" });

      await env.atom.heldCalls.look();
      expect(env.atom.heldCalls.timerCount).toBe(0);
    } finally {
      await env.atom.stop();
    }
  }, 30_000);

  test("AG4, AG7: hold rules API validation, widening requires A27 fresh proof, narrowing needs no proof; AG2/AG3 refused calls are never held", async () => {
    const env = await makeEnv();
    try {
      const ag = await env.makeAgent(env.owner, { name: "rules-agent", permissions: ["atom.get", "atom.list", "atom.create", "atom.edit"] });
      const sub = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.ownerDir, doc: { name: "sub", type: "atom.folder" } } })).body.id;

      // Invalid hold rules -> 400 input.invalid
      expect((await env.req("PATCH", `/api/v1/me/agents/${ag.id}`, { session: env.owner, body: { holds: [{ action: "delete", outside: true }], current: PASSWORD } })).status).toBe(400);
      expect((await env.req("PATCH", `/api/v1/me/agents/${ag.id}`, { session: env.owner, body: { holds: [{ action: "create", under: sub, outside: true }], current: PASSWORD } })).status).toBe(400);
      expect((await env.req("PATCH", `/api/v1/me/agents/${ag.id}`, { session: env.owner, body: { holds: [{ action: "create", entry: "@acme/x" }], current: PASSWORD } })).status).toBe(400);
      expect((await env.req("PATCH", `/api/v1/me/agents/${ag.id}`, { session: env.owner, body: { holds: [{ action: "run", under: sub }], current: PASSWORD } })).status).toBe(400);
      expect((await env.req("PATCH", `/api/v1/me/agents/${ag.id}`, { session: env.owner, body: { holds: [{ action: "create", under: "nonexistent-id" }], current: PASSWORD } })).status).toBe(404);

      // Narrowing (adding a hold rule) succeeds WITHOUT proof!
      const cur = (await env.req("GET", `/api/v1/me/agents/${ag.id}`, { session: env.owner })).body.holds as unknown[];
      const narrowed = await env.req("PATCH", `/api/v1/me/agents/${ag.id}`, {
        session: env.owner,
        body: { holds: [...cur, { action: "create", under: sub }] },
      });
      expect(narrowed.status).toBe(200);
      expect(narrowed.body.holds).toHaveLength(cur.length + 1);

      // Widening (removing a hold rule) fails 401 without proof, succeeds 200 with proof!
      const widenNoProof = await env.req("PATCH", `/api/v1/me/agents/${ag.id}`, { session: env.owner, body: { holds: [] } });
      expect(widenNoProof.status).toBe(401);
      const widenWithProof = await env.req("PATCH", `/api/v1/me/agents/${ag.id}`, { session: env.owner, body: { holds: [{ action: "delete" }], current: PASSWORD } });
      expect(widenWithProof.status).toBe(200);

      // AG2 refused call (agent lacks `atom.delete`) -> 403 permission.denied, ZERO held calls created!
      const beforeHeld = await env.atom.kernel.reading(async tx => {
        const root = (await tx.byUrn("held"))!;
        const own = await tx.child(root.id, env.owner.userId);
        return own === null ? 0 : (await tx.children(own.id)).atoms.length;
      });
      const ag2Refused = await env.req("DELETE", `/api/v1/atoms/${sub}`, { token: ag.token });
      expect(ag2Refused.status).toBe(403);
      expect(ag2Refused.body).toEqual({ error: "permission.denied", permission: "atom.delete" });

      // AG3 refused call (protected type `atom.agent`) -> 403 permission.denied, ZERO held calls created!
      const ag3Refused = await env.req("POST", "/api/v1/atoms", {
        token: ag.token,
        body: { parent_id: env.sharedDir, doc: { name: "evil", type: "atom.agent" } },
      });
      expect(ag3Refused.status).toBe(403);
      const afterHeld = await env.atom.kernel.reading(async tx => {
        const root = (await tx.byUrn("held"))!;
        const own = await tx.child(root.id, env.owner.userId);
        return own === null ? 0 : (await tx.children(own.id)).atoms.length;
      });
      expect(afterHeld).toBe(beforeHeld);
    } finally {
      await env.atom.stop();
    }
  }, 30_000);

  test("AG9, AG17: exact caps (512 KiB args, reason/until validation, 10/min rate, 32 waiting/agent, 100 waiting/owner)", async () => {
    const env = await makeEnv();
    try {
      const ag1 = await env.makeAgent(env.owner, { name: "cap-ag-1" });
      const ag2 = await env.makeAgent(env.owner, { name: "cap-ag-2" });
      const ag3 = await env.makeAgent(env.owner, { name: "cap-ag-3" });
      const ag4 = await env.makeAgent(env.owner, { name: "cap-ag-4" });
      const target = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.ownerDir, doc: { name: "cap-target", type: "atom" } } })).body.id;

      // 1) Args > 512 KiB -> 413 request.too_large, nothing kept!
      const huge = "x".repeat(520 * 1024);
      const tooBig = await env.req("POST", "/api/v1/atoms", {
        token: ag1.token,
        body: { parent_id: env.sharedDir, doc: { name: "big-one", type: "atom", blob: huge } },
      });
      expect(tooBig.status).toBe(413);
      expect(tooBig.body).toEqual({ error: "request.too_large" });

      // 2) Reason > 200 code points, U+E0001 tag char, and out-of-range until -> 400 input.invalid
      expect((await env.req("DELETE", `/api/v1/atoms/${target}`, { token: ag1.token, headers: { "x-atom-reason": "a".repeat(201) } })).status).toBe(400);
      expect((await env.req("POST", "/api/v1/atoms", { token: ag1.token, body: { parent_id: env.sharedDir, doc: { name: "t", type: "atom" }, reason: "hi\u{E0001}" } })).status).toBe(400);
      expect((await env.req("DELETE", `/api/v1/atoms/${target}`, { token: ag1.token, headers: { "x-atom-until": new Date(env.clock() + 60_000).toISOString() } })).status).toBe(400);
      expect((await env.req("DELETE", `/api/v1/atoms/${target}`, { token: ag1.token, headers: { "x-atom-until": new Date(env.clock() + 8 * 86_400_000).toISOString() } })).status).toBe(400);

      // 3) Exact 10/min rate cap per agent -> 11th returns 429 held_call.too_fast with Retry-After + wait!
      for (let i = 0; i < 10; i++) {
        expect((await env.req("DELETE", `/api/v1/atoms/${target}`, { token: ag1.token })).status).toBe(202);
      }
      const eleventh = await env.req("DELETE", `/api/v1/atoms/${target}`, { token: ag1.token });
      expect(eleventh.status).toBe(429);
      expect(eleventh.body).toEqual({ error: "held_call.too_fast", wait: 60 });
      expect(eleventh.headers.get("retry-after")).toBe("60");

      // Advance 61s -> rate window clears, fill ag1 to exact 32 waiting (10 already + 10 + 10 + 2 = 32)!
      for (const batch of [10, 10, 2]) {
        env.advance(61_000);
        for (let i = 0; i < batch; i++) {
          expect((await env.req("DELETE", `/api/v1/atoms/${target}`, { token: ag1.token })).status).toBe(202);
        }
      }
      // 33rd waiting for ag1 -> 409 held_call.full!
      const overAgent = await env.req("DELETE", `/api/v1/atoms/${target}`, { token: ag1.token });
      expect(overAgent.status).toBe(409);
      expect(overAgent.body).toEqual({ error: "held_call.full" });

      // 4) Fill owner total to exact 100 across ag2 (32), ag3 (32), ag4 (4) -> 101st returns 409 held_call.full!
      const fill = async (token: string, total: number) => {
        let left = total;
        while (left > 0) {
          env.advance(61_000);
          const n = Math.min(10, left);
          for (let i = 0; i < n; i++) {
            expect((await env.req("DELETE", `/api/v1/atoms/${target}`, { token })).status).toBe(202);
          }
          left -= n;
        }
      };
      await fill(ag2.token, 32);
      await fill(ag3.token, 32);
      await fill(ag4.token, 4);
      // Owner now has 32 + 32 + 32 + 4 = 100 waiting calls; ag4 has only 4 of its own, yet 101st is 409 held_call.full!
      const overOwner = await env.req("DELETE", `/api/v1/atoms/${target}`, { token: ag4.token });
      expect(overOwner.status).toBe(409);
      expect(overOwner.body).toEqual({ error: "held_call.full" });

      // `refuse-waiting` on ag4 frees its 4 slots cleanly without proof, leaving ag1/ag2/ag3 untouched!
      const refused = await env.req("POST", `/api/v1/me/agents/${ag4.id}/refuse-waiting`, { session: env.owner });
      expect(refused.status).toBe(200);
      expect(refused.body).toEqual({ refused: 4 });
      expect((await env.req("DELETE", `/api/v1/atoms/${target}`, { token: ag4.token })).status).toBe(202);
    } finally {
      await env.atom.stop();
    }
  }, 60_000);

  test("AG10: staleness detection (revision, delete count, delete newest change, run digest/version) refuses 409 held_call.stale with nothing done; batch deletes with one proof", async () => {
    const env = await makeEnv();
    try {
      const ag = await env.makeAgent(env.owner, { name: "stale-agent" });

      // 1) Stale revision on update
      const note = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.sharedDir, doc: { name: "stale-note", type: "atom", v: 1 } } })).body.id;
      const hcUpd = (await env.req("PATCH", `/api/v1/atoms/${note}`, { token: ag.token, body: { doc: { name: "stale-note", type: "atom", v: 2 } } })).body.held_call.id;
      // Owner edits note meanwhile
      expect((await env.req("PATCH", `/api/v1/atoms/${note}`, { session: env.owner, body: { doc: { name: "stale-note", type: "atom", v: 99 } } })).status).toBe(200);
      const staleUpd = await env.req("POST", `/api/v1/held-calls/${hcUpd}/answer`, { session: env.owner, body: { answer: "allow" } });
      expect(staleUpd.status).toBe(409);
      expect(staleUpd.body).toEqual({ error: "held_call.stale" });
      expect((await env.atom.kernel.get(note))!.doc.v).toBe(99);
      expect((await env.req("GET", `/api/v1/held-calls/${hcUpd}`, { token: ag.token })).body).toMatchObject({ state: "ended", outcome: "stale" });

      // 2) Stale delete COUNT (child added to subtree meanwhile)
      const box1 = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.ownerDir, doc: { name: "box-1", type: "atom.folder" } } })).body.id;
      const hcDelCount = (await env.req("DELETE", `/api/v1/atoms/${box1}`, { token: ag.token })).body.held_call.id;
      expect((await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: box1, doc: { name: "new-kid", type: "atom" } } })).status).toBe(201);
      const staleCount = await env.req("POST", `/api/v1/held-calls/${hcDelCount}/answer`, { session: env.owner, body: { answer: "allow", current: PASSWORD } });
      expect(staleCount.status).toBe(409);
      expect(staleCount.body).toEqual({ error: "held_call.stale" });
      expect(await env.atom.kernel.get(box1)).not.toBeNull();

      // 3) Stale delete NEWEST CHANGE (child added AND deleted so count & root revision stayed identical!)
      const box2 = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.ownerDir, doc: { name: "box-2", type: "atom.folder" } } })).body.id;
      const hcDelChange = (await env.req("DELETE", `/api/v1/atoms/${box2}`, { token: ag.token })).body.held_call.id;
      const tempKid = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: box2, doc: { name: "ephemeral-kid", type: "atom" } } })).body.id;
      expect((await env.req("DELETE", `/api/v1/atoms/${tempKid}`, { session: env.owner })).status).toBe(200);
      const staleChange = await env.req("POST", `/api/v1/held-calls/${hcDelChange}/answer`, { session: env.owner, body: { answer: "allow", current: PASSWORD } });
      expect(staleChange.status).toBe(409);
      expect(staleChange.body).toEqual({ error: "held_call.stale" });
      expect(await env.atom.kernel.get(box2)).not.toBeNull();

      // 4) Stale run DIGEST / VERSION (address serves range ^1.0.0; 1.1.0 published before allow!)
      await env.publishFlow("@acme", "demo", "1.0.0", ENGINE_V1);
      await env.mountFlow("api.localhost", "ping", "@acme", "demo", "ping", { version: "^1.0.0" });
      const logFile = join(env.dir, "flow.log");
      const hcRun = (await env.req("POST", "/ping", { token: ag.token, host: "api.localhost", body: { logFile, tag: "held" } })).body.held_call.id;
      // Publish 1.1.0 with different archive digest!
      await env.publishFlow("@acme", "demo", "1.1.0", ENGINE_V2);
      const staleRun = await env.req("POST", `/api/v1/held-calls/${hcRun}/answer`, { session: env.owner, body: { answer: "allow" } });
      expect(staleRun.status).toBe(409);
      expect(staleRun.body).toEqual({ error: "held_call.stale" });
      expect(() => readFileSync(logFile, "utf8")).toThrow(); // Flow NEVER ran!

      // 4b) Stale move COUNT (child added inside folder between hold and allow) & EDIT (child edited inside) & legacy move without fields still answers!
      const mvFolder1 = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.ownerDir, doc: { name: "mv-box-1", type: "atom.folder" } } })).body.id;
      const mvDest = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.ownerDir, doc: { name: "mv-dest", type: "atom.folder" } } })).body.id;
      const hcMvAdd = (await env.req("POST", `/api/v1/atoms/${mvFolder1}/move`, { token: ag.token, body: { parent_id: mvDest } })).body.held_call.id;
      expect((await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: mvFolder1, doc: { name: "added-kid", type: "atom" } } })).status).toBe(201);
      const staleMvAdd = await env.req("POST", `/api/v1/held-calls/${hcMvAdd}/answer`, { session: env.owner, body: { answer: "allow" } });
      expect(staleMvAdd.status).toBe(409);
      expect(staleMvAdd.body).toEqual({ error: "held_call.stale" });
      expect((await env.atom.kernel.get(mvFolder1))!.parent_id).toBe(env.ownerDir);

      const mvFolder2 = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.ownerDir, doc: { name: "mv-box-2", type: "atom.folder" } } })).body.id;
      const mvKid2 = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: mvFolder2, doc: { name: "kid-2", type: "atom", v: 1 } } })).body.id;
      const hcMvEdit = (await env.req("POST", `/api/v1/atoms/${mvFolder2}/move`, { token: ag.token, body: { parent_id: mvDest } })).body.held_call.id;
      expect((await env.req("PATCH", `/api/v1/atoms/${mvKid2}`, { session: env.owner, body: { doc: { name: "kid-2", type: "atom", v: 2 } } })).status).toBe(200);
      const staleMvEdit = await env.req("POST", `/api/v1/held-calls/${hcMvEdit}/answer`, { session: env.owner, body: { answer: "allow" } });
      expect(staleMvEdit.status).toBe(409);
      expect(staleMvEdit.body).toEqual({ error: "held_call.stale" });
      expect((await env.atom.kernel.get(mvFolder2))!.parent_id).toBe(env.ownerDir);

      // Legacy held move without descendants/newest_change snapshot fields still answers `done`.
      const mvFolder3 = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.ownerDir, doc: { name: "mv-box-3", type: "atom.folder" } } })).body.id;
      const hcMvLegacy = (await env.req("POST", `/api/v1/atoms/${mvFolder3}/move`, { token: ag.token, body: { parent_id: mvDest } })).body.held_call.id as Id;
      const legacyAtom = (await env.atom.kernel.get(hcMvLegacy))!;
      const legacyDoc = { ...(legacyAtom.doc as Record<string, unknown>) };
      const legacySnap = { ...(legacyDoc.snapshot as Record<string, unknown>) };
      delete legacySnap.descendants;
      delete legacySnap.descendants_more;
      delete legacySnap.newest_change;
      legacyDoc.snapshot = legacySnap;
      await env.atom.kernel.update(hcMvLegacy, legacyDoc as any, env.owner.userId);
      const okLegacy = await env.req("POST", `/api/v1/held-calls/${hcMvLegacy}/answer`, { session: env.owner, body: { answer: "allow" } });
      expect(okLegacy.status).toBe(200);
      expect(okLegacy.body).toMatchObject({ state: "ended", outcome: "done" });
      expect((await env.atom.kernel.get(mvFolder3))!.parent_id).toBe(mvDest);

      // 5) Batch deletes: ONE fresh proof allows up to 10 deletes of ONE agent together (with mixed valid + stale)!
      env.advance(61_000);
      const agBatch = await env.makeAgent(env.owner, { name: "batch-agent" });
      const agOther = await env.makeAgent(env.owner, { name: "batch-other" });
      const delTargets: Id[] = [];
      const batchIds: Id[] = [];
      for (let i = 0; i < 10; i++) {
        const t = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.ownerDir, doc: { name: `b-${i}`, type: "atom" } } })).body.id;
        delTargets.push(t);
        const h = await env.req("DELETE", `/api/v1/atoms/${t}`, { token: agBatch.token });
        expect(h.status).toBe(202);
        batchIds.push(h.body.held_call.id);
      }
      // Make item #9 stale
      expect((await env.req("PATCH", `/api/v1/atoms/${delTargets[9]}`, { session: env.owner, body: { doc: { name: "b-9", type: "atom", changed: true } } })).status).toBe(200);

      // Mixing two agents in one delete batch -> 400 input.invalid
      const otherDel = (await env.req("DELETE", `/api/v1/atoms/${delTargets[0]}`, { token: agOther.token })).body.held_call.id;
      expect((await env.req("POST", "/api/v1/held-calls/answer", { session: env.owner, body: { ids: [batchIds[0], otherDel], answer: "allow", current: PASSWORD } })).status).toBe(400);
      // 11 ids -> 400 input.invalid
      expect((await env.req("POST", "/api/v1/held-calls/answer", { session: env.owner, body: { ids: [...batchIds, otherDel], answer: "allow", current: PASSWORD } })).status).toBe(400);

      // Answer all 10 of agBatch with ONE proof: 9 deleted (`done`), 1 `held_call.stale`!
      const batchRes = await env.req("POST", "/api/v1/held-calls/answer", {
        session: env.owner,
        body: { ids: batchIds, answer: "allow", current: PASSWORD },
      });
      expect(batchRes.status).toBe(200);
      expect(batchRes.body.results).toHaveLength(10);
      for (let i = 0; i < 9; i++) {
        expect(batchRes.body.results[i]).toMatchObject({ id: batchIds[i], state: "ended", outcome: "done" });
        expect(await env.atom.kernel.get(delTargets[i]!)).toBeNull();
      }
      expect(batchRes.body.results[9]).toEqual({ id: batchIds[9], error: "held_call.stale", state: "ended", outcome: "stale" });
      expect(await env.atom.kernel.get(delTargets[9]!)).not.toBeNull();
    } finally {
      await env.atom.stop();
    }
  }, 60_000);

  test("AG8, AG9, AG10, AG11: gateway flow run + AG8 allowed-run message exception, races (two allows, allow vs expiry, allow vs stop), and allowing->lost never starts its run", async () => {
    let pauseRunHook: ((id: string) => Promise<void>) | null = null;
    const env = await makeEnv({
      beforeStartRun: async id => {
        if (pauseRunHook !== null) await pauseRunHook(id);
      },
    });
    try {
      await env.publishFlow("@acme", "jobs", "1.0.0", ENGINE_V1);
      await env.mountFlow("api.localhost", "waiter", "@acme", "jobs", "waiter", { version: "1.0.0" });
      await env.mountFlow("api.localhost", "ping2", "@acme", "jobs", "ping", { version: "1.0.0" });

      const ag = await env.makeAgent(env.owner, { name: "race-agent" });

      // 1) Gateway waiting flow run -> held -> owner allows -> run starts outside write tx -> AG8 exception:
      //    agent's message to THAT run it began via an owner-allowed held call is NOT held again!
      const logWaiter = join(env.dir, "waiter.log");
      const hcWaiter = (await env.req("POST", "/waiter", { token: ag.token, host: "api.localhost", body: { logFile: logWaiter } })).body.held_call.id;
      const allowWaiter = await env.req("POST", `/api/v1/held-calls/${hcWaiter}/answer`, { session: env.owner, body: { answer: "allow" } });
      expect(allowWaiter.status).toBe(200);
      const runId = String(allowWaiter.body.result.run.id);
      expect(allowWaiter.body).toMatchObject({ state: "ended", outcome: "done", result: { run: { id: expect.any(String) } } });
      // Fetch the run's message key (from the run's tell / leg 1 wait) via kernel for test convenience.
      const runAtom = (await env.atom.kernel.byUrn(`run/${runId}`))!;
      expect(runAtom.created_via).toBe(ag.id);
      expect(runAtom.doc.allowed_agent).toBe(ag.id);

      // Start a SECOND waiting run by the owner directly (NOT via this agent's allowed call):
      const ownerRunRes = await env.req("POST", "/waiter", { token: env.ownerPersonalToken, host: "api.localhost", body: {} });
      expect(ownerRunRes.status).toBe(202);
      const ownerRunId = String(ownerRunRes.body.run.id);
      const ownerRunKey = String(ownerRunRes.body.tell.key);

      // Agent messaging the owner's run IS held (`202 { status: "waiting", held_call }`)!
      const heldMsg = await env.req("POST", `/api/v1/runs/${ownerRunId}/message`, {
        token: ag.token,
        body: { name: "go", key: ownerRunKey },
      });
      expect(heldMsg.status).toBe(202);
      const heldMsgId = String(heldMsg.body.held_call.id);
      expect(heldMsg.body).toMatchObject({ status: "waiting", held_call: { id: expect.any(String) } });
      // Owner allows the held message -> run moves to `owed` leg 2!
      const allowMsg = await env.req("POST", `/api/v1/held-calls/${heldMsgId}/answer`, { session: env.owner, body: { answer: "allow" } });
      expect(allowMsg.status).toBe(200);
      expect(allowMsg.body).toMatchObject({ outcome: "done", result: { run: { id: ownerRunId }, leg: 2 } });

      // Agent messaging its OWN allowed run (first get a fresh key via a second allowed run whose tell key we capture):
      // Wait: since `run` atom stores `key` digest, verify AG8 directly by setting up a second run with known key or reading via `runs.keep`?
      // Even better: trigger `POST /waiter` with a flow that writes `run.key` into `params.logFile`! Let's verify using a dedicated key-logging flow below.
      await env.publishFlow("@acme", "jobs", "1.0.1", `
        import { writeFileSync } from "node:fs";
        export default class Engine {
          constructor(ctx) { this.ctx = ctx; }
          flow() {
            const { run, wait } = this.ctx;
            return {
              run: async params => {
                if (run.leg === 1) {
                  writeFileSync(params.keyFile, run.key);
                  return wait({ for: ["go"] });
                }
                return { ok: true };
              },
            };
          }
        }
      `);
      await env.mountFlow("api.localhost", "waiter2", "@acme", "jobs", "ping", { version: "1.0.1" });
      const keyFile = join(env.dir, "run.key");
      const hcW2 = (await env.req("POST", "/waiter2", { token: ag.token, host: "api.localhost", body: { keyFile } })).body.held_call.id;
      const allowW2 = await env.req("POST", `/api/v1/held-calls/${hcW2}/answer`, { session: env.owner, body: { answer: "allow" } });
      expect(allowW2.status).toBe(200);
      const agRunId = String(allowW2.body.result.run.id);
      const agRunKey = readFileSync(keyFile, "utf8");
      // AG8 exception: agent's message to the run it began via an owner-allowed held call is delivered DIRECTLY (NOT held)!
      const directMsg = await env.req("POST", `/api/v1/runs/${agRunId}/message`, {
        token: ag.token,
        body: { name: "go", key: agRunKey },
      });
      expect(directMsg.status).toBe(202);
      expect(directMsg.body).toEqual({ run: { id: agRunId }, leg: 2 });

      // 2) Two allows at once (`Promise.all`) -> exactly 1 succeeds (200), 1 gets 410 held_call.ended!
      env.advance(61_000);
      const hcTwo = (await env.req("POST", "/api/v1/atoms", { token: ag.token, body: { parent_id: env.sharedDir, doc: { name: "once-only", type: "atom" } } })).body.held_call.id;
      const [a1, a2] = await Promise.all([
        env.req("POST", `/api/v1/held-calls/${hcTwo}/answer`, { session: env.owner, body: { answer: "allow" } }),
        env.req("POST", `/api/v1/held-calls/${hcTwo}/answer`, { session: env.owner, body: { answer: "allow" } }),
      ]);
      expect([a1.status, a2.status].sort()).toEqual([200, 410]);

      // 3) Allow racing with expiry -> 410 held_call.ended, ended `expired` by nobody (C3), nothing created!
      const hcExp = (await env.req("POST", "/api/v1/atoms", {
        token: ag.token,
        body: { parent_id: env.sharedDir, doc: { name: "never-exp", type: "atom" }, until: new Date(env.clock() + 10 * 60_000).toISOString() },
      })).body.held_call.id;
      const beforeExp = await newest(env.atom.kernel);
      env.advance(11 * 60_000);
      const expRes = await env.req("POST", `/api/v1/held-calls/${hcExp}/answer`, { session: env.owner, body: { answer: "allow" } });
      expect(expRes.status).toBe(410);
      expect(expRes.body).toEqual({ error: "held_call.ended" });
      expect(await env.atom.kernel.child(env.sharedDir, "never-exp")).toBeNull();
      const expChanges = (await since(env.atom.kernel, beforeExp)).filter(c => c.id === hcExp);
      expect(expChanges.at(-1)!.by).toBeNull(); // C3: expired by nobody!

      // 4) Ending a call (`allowing -> lost` at +5min) NEVER starts its run!
      const lostLog = join(env.dir, "lost.log");
      const hcLost = (await env.req("POST", "/ping2", { token: ag.token, host: "api.localhost", body: { logFile: lostLog, tag: "must-not-run" } })).body.held_call.id;
      pauseRunHook = async id => {
        if (id !== hcLost) return;
        // Between Tx 1 (`waiting -> allowing`) and Tx 2 (`allowing -> started`), 5 minutes pass and the look ends it `lost`!
        env.advance(5 * 60_000 + 1_000);
        const looked = await env.atom.heldCalls.look();
        expect(looked.lost).toBe(1);
      };
      const lostRes = await env.req("POST", `/api/v1/held-calls/${hcLost}/answer`, { session: env.owner, body: { answer: "allow" } });
      pauseRunHook = null;
      expect(lostRes.status).toBe(410);
      expect(lostRes.body).toEqual({ error: "held_call.ended" });
      expect(() => readFileSync(lostLog, "utf8")).toThrow(); // Flow NEVER ran!
      expect((await env.req("GET", `/api/v1/held-calls/${hcLost}`, { token: ag.token })).body).toMatchObject({ state: "ended", outcome: "lost" });

      // 5) Allow racing with stopping the agent (AG11) -> either stop wins (ended not_allowed by owner, allow 410) or allow wins (done)!
      const hcStop = (await env.req("POST", "/api/v1/atoms", { token: ag.token, body: { parent_id: env.sharedDir, doc: { name: "stop-race", type: "atom" } } })).body.held_call.id;
      // Also create a second waiting call that is definitely ended by stop (written by owner per AG11).
      const hcStop2 = (await env.req("POST", "/api/v1/atoms", { token: ag.token, body: { parent_id: env.sharedDir, doc: { name: "stop-only", type: "atom" } } })).body.held_call.id;
      const beforeStop = await newest(env.atom.kernel);
      const [allowStopRes, stopRes] = await Promise.all([
        env.req("POST", `/api/v1/held-calls/${hcStop}/answer`, { session: env.owner, body: { answer: "allow" } }),
        env.req("POST", `/api/v1/me/agents/${ag.id}/stop`, { session: env.owner }),
      ]);
      expect(stopRes.status).toBe(200);
      expect([200, 410]).toContain(allowStopRes.status);
      // `hcStop2` MUST be ended `not_allowed`, written by who stopped it (`env.owner.userId`, AG11)!
      const stop2View = await env.req("GET", `/api/v1/held-calls/${hcStop2}`, { session: env.owner });
      expect(stop2View.body).toMatchObject({ state: "ended", outcome: "not_allowed" });
      const stop2Changes = (await since(env.atom.kernel, beforeStop)).filter(c => c.id === hcStop2);
      expect(stop2Changes.at(-1)!.by).toBe(env.owner.userId);
    } finally {
      await env.atom.stop();
    }
  }, 60_000);

  test("Security & Kernel regressions: quote-heavy 512 KiB args_b64, gateway/run-message 429, post-refuse rate, lapsed agent by:null, revoked key, ancestor move staleness, Origin: null, and non-agent templates", async () => {
    const env = await makeEnv();
    try {
      // 1) Quote-heavy ~500 KiB payload (raw JSON <= 512 KiB; would double past 1 MiB DOC_LIMIT if stored as escaped JSON string)
      //    must NOT break refuse-waiting, stopAgent, or allow!
      const agQuote = await env.makeAgent(env.owner, { name: "quote-agent" });
      // Each `"` in `doc.blob` takes 2 bytes in JSON (`\"`), so 240,000 quotes => ~480 KiB raw JSON (< 512 KiB).
      const quotes = '"'.repeat(240_000);
      const q1 = await env.req("POST", "/api/v1/atoms", {
        token: agQuote.token,
        body: { parent_id: env.sharedDir, doc: { name: "quote-refuse", type: "atom", blob: quotes } },
      });
      expect(q1.status).toBe(202);
      const q2 = await env.req("POST", "/api/v1/atoms", {
        token: agQuote.token,
        body: { parent_id: env.sharedDir, doc: { name: "quote-allow", type: "atom", blob: quotes } },
      });
      expect(q2.status).toBe(202);
      // Allow q2 succeeds cleanly and writes the full 240,000-quote blob!
      const q2Allow = await env.req("POST", `/api/v1/held-calls/${q2.body.held_call.id}/answer`, {
        session: env.owner,
        body: { answer: "allow" },
      });
      expect(q2Allow.status).toBe(200);
      const createdQuote = await env.atom.kernel.child(env.sharedDir, "quote-allow");
      expect(createdQuote?.doc.blob).toBe(quotes);
      // Refuse-waiting on q1 succeeds cleanly!
      const qRefuse = await env.req("POST", `/api/v1/me/agents/${agQuote.id}/refuse-waiting`, { session: env.owner });
      expect(qRefuse.status).toBe(200);
      expect(qRefuse.body.refused).toBe(1);
      // Third quote-heavy payload + stopAgent (kill switch) succeeds cleanly!
      const q3 = await env.req("POST", "/api/v1/atoms", {
        token: agQuote.token,
        body: { parent_id: env.sharedDir, doc: { name: "quote-stop", type: "atom", blob: quotes } },
      });
      expect(q3.status).toBe(202);
      const qStop = await env.req("POST", `/api/v1/me/agents/${agQuote.id}/stop`, { session: env.owner });
      expect(qStop.status).toBe(200);
      expect((await env.req("GET", `/api/v1/held-calls/${q3.body.held_call.id}`, { session: env.owner })).body).toMatchObject({
        state: "ended",
        outcome: "not_allowed",
      });

      // 2) 429 held_call.too_fast on BOTH gateway and run-message doors + enforced after refuse-waiting!
      await env.publishFlow("@acme", "rateflow", "1.0.0", ENGINE_V1);
      await env.mountFlow("api.localhost", "rate-ping", "@acme", "rateflow", "ping", { version: "1.0.0" });
      await env.mountFlow("api.localhost", "rate-wait", "@acme", "rateflow", "waiter", { version: "1.0.0" });
      const startedWait = await env.req("POST", "/rate-wait", { token: env.ownerPersonalToken, host: "api.localhost", body: {} });
      expect(startedWait.status).toBe(202);
      const waitRunId = String(startedWait.body.run.id);
      const waitRunKey = String(startedWait.body.tell.key);

      const agRate = await env.makeAgent(env.owner, { name: "rate-door-agent" });
      for (let i = 0; i < 10; i++) {
        const r = await env.req("POST", "/api/v1/atoms", {
          token: agRate.token,
          body: { parent_id: env.sharedDir, doc: { name: `rl-${i}`, type: "atom" } },
        });
        expect(r.status).toBe(202);
      }
      // Refuse all 10 waiting calls — the 10/min creation rate MUST STILL hold!
      expect((await env.req("POST", `/api/v1/me/agents/${agRate.id}/refuse-waiting`, { session: env.owner })).status).toBe(200);
      // 11th via API -> 429 held_call.too_fast
      const rlApi = await env.req("POST", "/api/v1/atoms", {
        token: agRate.token,
        body: { parent_id: env.sharedDir, doc: { name: "rl-api-11", type: "atom" } },
      });
      expect(rlApi.status).toBe(429);
      expect(rlApi.body.error).toBe("held_call.too_fast");
      expect(Number(rlApi.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
      expect(rlApi.body.wait).toBeGreaterThanOrEqual(1);
      // 11th via gateway -> 429 held_call.too_fast with Retry-After and { error, wait }
      const rlGw = await env.req("POST", "/rate-ping", { token: agRate.token, host: "api.localhost", body: { tag: "rl" } });
      expect(rlGw.status).toBe(429);
      expect(rlGw.body.error).toBe("held_call.too_fast");
      expect(Number(rlGw.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
      expect(rlGw.body.wait).toBeGreaterThanOrEqual(1);
      // 11th via run-message -> 429 held_call.too_fast with Retry-After and { error, wait }
      const rlMsg = await env.req("POST", `/api/v1/runs/${waitRunId}/message`, {
        token: agRate.token,
        body: { name: "go", key: waitRunKey },
      });
      expect(rlMsg.status).toBe(429);
      expect(rlMsg.body.error).toBe("held_call.too_fast");
      expect(Number(rlMsg.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
      expect(rlMsg.body.wait).toBeGreaterThanOrEqual(1);

      // 3) Lapsed agent PATCH and START end waiting held calls with by: null (nobody, C3)!
      const lapsePatchUntil = new Date(env.clock() + 10 * 60_000).toISOString();
      const agLapsePatch = await env.makeAgent(env.owner, { name: "lapse-patch", until: lapsePatchUntil });
      const hcLapsePatch = (await env.req("POST", "/api/v1/atoms", {
        token: agLapsePatch.token,
        body: { parent_id: env.sharedDir, doc: { name: "lp-item", type: "atom" }, until: new Date(env.clock() + 60 * 60_000).toISOString() },
      })).body.held_call.id;

      const agLapseStart = await env.makeAgent(env.owner, { name: "lapse-start", until: lapsePatchUntil });
      const hcLapseStart = (await env.req("POST", "/api/v1/atoms", {
        token: agLapseStart.token,
        body: { parent_id: env.sharedDir, doc: { name: "ls-item", type: "atom" }, until: new Date(env.clock() + 60 * 60_000).toISOString() },
      })).body.held_call.id;

      env.advance(11 * 60_000);
      const beforeLapse = await newest(env.atom.kernel);
      const patchLapsed = await env.req("PATCH", `/api/v1/me/agents/${agLapsePatch.id}`, {
        session: env.owner,
        body: { description: "after lapse" },
      });
      expect(patchLapsed.status).toBe(200);
      expect((await env.req("GET", `/api/v1/held-calls/${hcLapsePatch}`, { session: env.owner })).body).toMatchObject({
        state: "ended",
        outcome: "not_allowed",
      });
      const startLapsed = await env.req("POST", `/api/v1/me/agents/${agLapseStart.id}/start`, {
        session: env.owner,
        body: { until: new Date(env.clock() + 30 * 24 * 60 * 60_000).toISOString(), current: PASSWORD },
      });
      expect(startLapsed.status).toBe(200);
      expect((await env.req("GET", `/api/v1/held-calls/${hcLapseStart}`, { session: env.owner })).body).toMatchObject({
        state: "ended",
        outcome: "not_allowed",
      });
      const lapseChanges = await since(env.atom.kernel, beforeLapse);
      expect(lapseChanges.filter(c => c.id === hcLapsePatch).at(-1)!.by).toBeNull();
      expect(lapseChanges.filter(c => c.id === hcLapseStart).at(-1)!.by).toBeNull();

      // 4) Revoked submitting key causes allow to end outcome: "failed", failure: "token.ended" (nothing created)!
      const agRevoke = await env.makeAgent(env.owner, { name: "revoke-key-agent" });
      const hcRevoke = (await env.req("POST", "/api/v1/atoms", {
        token: agRevoke.token,
        body: { parent_id: env.sharedDir, doc: { name: "must-not-exist", type: "atom" } },
      })).body.held_call.id;
      expect((await env.req("DELETE", `/api/v1/me/agents/${agRevoke.id}/keys/${agRevoke.keyId}`, { session: env.owner })).status).toBe(200);
      const allowRevoked = await env.req("POST", `/api/v1/held-calls/${hcRevoke}/answer`, {
        session: env.owner,
        body: { answer: "allow" },
      });
      expect(allowRevoked.status).toBe(200);
      expect(allowRevoked.body).toMatchObject({ state: "ended", outcome: "failed", failure: "token.ended" });
      expect(await env.atom.kernel.child(env.sharedDir, "must-not-exist")).toBeNull();

      // 5) Ancestor move causes 409 held_call.stale on held create, update, move, AND delete!
      const agAnc = await env.makeAgent(env.owner, { name: "ancestor-agent" });
      const ancA = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.sharedDir, doc: { name: "anc-a", type: "atom.folder" } } })).body.id;
      const ancB = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.sharedDir, doc: { name: "anc-b", type: "atom.folder" } } })).body.id;
      // Put a nested folder inside sharedDir so creates/updates/moves/deletes under it are held, then move that ancestor folder!
      const wrap1 = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.sharedDir, doc: { name: "wrap-1", type: "atom.folder" } } })).body.id;
      const wrap2 = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: env.sharedDir, doc: { name: "wrap-2", type: "atom.folder" } } })).body.id;
      const inner = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: wrap1, doc: { name: "inner", type: "atom.folder" } } })).body.id;
      const targetUpd = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: inner, doc: { name: "leaf-upd", type: "atom", v: "before" } } })).body.id;
      const targetDel = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: inner, doc: { name: "leaf-del", type: "atom" } } })).body.id;
      const targetMov = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: inner, doc: { name: "leaf-mov", type: "atom" } } })).body.id;

      const hcAncCreate = (await env.req("POST", "/api/v1/atoms", { token: agAnc.token, body: { parent_id: inner, doc: { name: "anc-new", type: "atom" } } })).body.held_call.id;
      const hcAncUpdate = (await env.req("PATCH", `/api/v1/atoms/${targetUpd}`, { token: agAnc.token, body: { doc: { name: "leaf-upd", type: "atom", v: "after" } } })).body.held_call.id;
      const hcAncMove = (await env.req("POST", `/api/v1/atoms/${targetMov}/move`, { token: agAnc.token, body: { parent_id: ancB } })).body.held_call.id;
      const hcAncDelete = (await env.req("DELETE", `/api/v1/atoms/${targetDel}`, { token: agAnc.token })).body.held_call.id;
      // Move ancestor `inner` from `wrap1` to `wrap2` (revisions of `inner`, `targetUpd`, `targetDel`, `targetMov` unchanged, but ancestor path changed!)
      expect((await env.req("POST", `/api/v1/atoms/${inner}/move`, { session: env.owner, body: { parent_id: wrap2 } })).status).toBe(200);
      expect(await env.req("POST", `/api/v1/held-calls/${hcAncCreate}/answer`, { session: env.owner, body: { answer: "allow" } })).toMatchObject({ status: 409, body: { error: "held_call.stale" } });
      expect(await env.req("POST", `/api/v1/held-calls/${hcAncUpdate}/answer`, { session: env.owner, body: { answer: "allow" } })).toMatchObject({ status: 409, body: { error: "held_call.stale" } });
      expect((await env.atom.kernel.get(targetUpd))?.doc.v).toBe("before");
      expect(await env.req("POST", `/api/v1/held-calls/${hcAncMove}/answer`, { session: env.owner, body: { answer: "allow" } })).toMatchObject({ status: 409, body: { error: "held_call.stale" } });
      expect(await env.req("POST", `/api/v1/held-calls/${hcAncDelete}/answer`, { session: env.owner, body: { answer: "allow", current: PASSWORD } })).toMatchObject({ status: 409, body: { error: "held_call.stale" } });
      // Also test move destination ancestor move!
      const dstInner = (await env.req("POST", "/api/v1/atoms", { session: env.owner, body: { parent_id: ancA, doc: { name: "dst-inner", type: "atom.folder" } } })).body.id;
      const hcDstAnc = (await env.req("POST", `/api/v1/atoms/${targetMov}/move`, { token: agAnc.token, body: { parent_id: dstInner } })).body.held_call.id;
      expect((await env.req("POST", `/api/v1/atoms/${dstInner}/move`, { session: env.owner, body: { parent_id: ancB } })).status).toBe(200);
      expect(await env.req("POST", `/api/v1/held-calls/${hcDstAnc}/answer`, { session: env.owner, body: { answer: "allow" } })).toMatchObject({ status: 409, body: { error: "held_call.stale" } });

      // 6) Origin: null pre-auth 403 request.forged (no ACAO) on OPTIONS, GET, and POST for held-call routes!
      const nullOriginChecks: Array<[string, string]> = [
        ["OPTIONS", "/api/v1/held-calls/answer"],
        ["POST", "/api/v1/held-calls/answer"],
        ["OPTIONS", `/api/v1/held-calls/${hcAncCreate}/answer`],
        ["POST", `/api/v1/held-calls/${hcAncCreate}/answer`],
        ["OPTIONS", `/api/v1/held-calls/${hcAncCreate}`],
        ["GET", `/api/v1/held-calls/${hcAncCreate}`],
        ["OPTIONS", `/api/v1/me/agents/${agAnc.id}/refuse-waiting`],
        ["POST", `/api/v1/me/agents/${agAnc.id}/refuse-waiting`],
      ];
      for (const [method, path] of nullOriginChecks) {
        const res = await fetch(`http://127.0.0.1:${env.atom.port}${path}`, {
          method,
          headers: { origin: "null" },
        });
        expect([method, path, res.status]).toEqual([method, path, 403]);
        expect(res.headers.get("access-control-allow-origin")).toBeNull();
        expect(await res.json()).toEqual({ error: "request.forged" });
      }

      // 7) MCP resources/templates/list omits held-call://{id} for a non-agent personal token, includes it for an agent!
      const mcpInit = async (token: string) => {
        const r = await fetch(`http://127.0.0.1:${env.atom.port}/mcp`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-11-25",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
        });
        expect(r.status).toBe(200);
        const sid = r.headers.get("mcp-session-id")!;
        const list = await fetch(`http://127.0.0.1:${env.atom.port}/mcp`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-11-25",
            "mcp-session-id": sid,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "resources/templates/list", params: {} }),
        });
        expect(list.status).toBe(200);
        return ((await list.json()) as { result: { resourceTemplates: Array<{ uriTemplate: string }> } }).result.resourceTemplates;
      };
      const personalTemplates = await mcpInit(env.ownerPersonalToken);
      expect(personalTemplates.some(t => t.uriTemplate === "held-call://{id}")).toBe(false);
      expect(personalTemplates.some(t => t.uriTemplate === "atom://{id}")).toBe(true);
      const agentTemplates = await mcpInit(agAnc.token);
      expect(agentTemplates.some(t => t.uriTemplate === "held-call://{id}")).toBe(true);
    } finally {
      await env.atom.stop();
    }
  }, 60_000);
});
