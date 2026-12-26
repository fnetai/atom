// AG17: per-agent (120/min) and per-owner-agents (240/min) rate limits across every door
// (API, `/mcp`, and gateway), counted apart from the owner's own requests, and taking precedence
// over MC10 (`mcp.too_many`) when both limits are passed.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_RATE_PER_MINUTE, OWNER_AGENTS_RATE_PER_MINUTE } from "./agents/rate";
import { MCP_REQUESTS_PER_MINUTE } from "./mcp/rate";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { hashOf, keepPassword } from "./store/passwords";
import { makeToken } from "./store/tokens";

const quiet: Log = { info: () => {}, error: () => {} };
const PASSWORD = "correct horse battery staple";
const OWNER_GATEWAY_HOST = "agents.atom.test";

async function boot(now: () => number): Promise<{
  atom: Started;
  cleanup: () => Promise<void>;
  ask: (method: string, path: string, opts?: { session?: { cookie: string; guard: string }; token?: string; body?: unknown; host?: string }) => Promise<{ status: number; headers: Headers; body: any }>;
  mcpPost: (token: string, payload: unknown, sid?: string) => Promise<{ status: number; headers: Headers; body: any }>;
  signIn: (name: string) => Promise<{ cookie: string; guard: string }>;
  makeAgentAndKey: (session: { cookie: string; guard: string }, name: string, permissions?: string[]) => Promise<{ id: string; token: string }>;
  ownerId: string;
  otherId: string;
  ownerToken: string;
  gatewayAddress: string;
}> {
  const dir = mkdtempSync(join(tmpdir(), "atom-ag17-"));
  const atom = await start(
    testSettings({
      AVIOOS_STORE: ":memory:",
      AVIOOS_FILES: join(dir, "files"),
      AVIOOS_PORT: "0",
      AVIOOS_GATEWAY_HOSTS: OWNER_GATEWAY_HOST,
    }),
    quiet,
    {
      agents: { now },
      mcp: { now },
    },
  );
  const kernel = atom.kernel;
  const users = (await kernel.byUrn("users"))!;
  const hash = await hashOf(atom.key, PASSWORD);
  const makeUser = async (name: string) =>
    kernel.transaction(async tx => {
      const user = await tx.create({ parent_id: users.id, doc: { name, type: "atom.user" } });
      await keepPassword(tx, user.id, hash);
      const userdirs = (await tx.byUrn("userdirs"))!;
      const ud = await tx.create({ parent_id: userdirs.id, doc: { name: user.id, type: "atom.user.directory" }, urn: `userdir/${name}` });
      const rbac = (await tx.byUrn("rbac"))!;
      const ownerRole = (await tx.byUrn("role/owner"))!;
      const list = await tx.create({ parent_id: rbac.id, doc: { name: ud.id, type: "atom.rbac" } });
      await tx.create({ parent_id: list.id, doc: { name: user.id, type: "atom.rbac.user", role_id: ownerRole.id } });
      return user.id;
    });
  const ownerId = await makeUser("owner@atom.test");
  const otherId = await makeUser("other@atom.test");

  // Create a gateway host & redirect address so we can test the gateway door with an agent's key.
  const gatewayAddress = "/hello";
  await kernel.transaction(async tx => {
    const gateway = (await tx.byUrn("gateway"))!;
    const host = await tx.create({ parent_id: gateway.id, doc: { name: OWNER_GATEWAY_HOST, type: "gateway.host" } });
    const addr = await tx.create({
      parent_id: host.id,
      doc: { name: "hello", type: "gateway.address", serves: { redirect: { to: "/target" } } },
    });
    const rbac = (await tx.byUrn("rbac"))!;
    const visitorRole = (await tx.byUrn("role/visitor"))!;
    const list = await tx.create({ parent_id: rbac.id, doc: { name: addr.id, type: "atom.rbac" } });
    await tx.create({ parent_id: list.id, doc: { name: ownerId, type: "atom.rbac.user", role_id: visitorRole.id } });
    await tx.create({ parent_id: list.id, doc: { name: otherId, type: "atom.rbac.user", role_id: visitorRole.id } });
  });

  const ownerToken = await kernel.transaction(async tx =>
    (await makeToken(tx, ownerId, { label: "owner-own", permissions: ["atom.get", "atom.list", "address.open"], atoms: null, days: 30 })).token,
  );

  const ask = async (
    method: string,
    path: string,
    opts: { session?: { cookie: string; guard: string }; token?: string; body?: unknown; host?: string } = {},
  ) => {
    const headers: Record<string, string> = {
      host: opts.host ?? `localhost:${atom.port}`,
    };
    if (opts.session) {
      headers.cookie = opts.session.cookie;
      if (method !== "GET" && method !== "HEAD") {
        headers.origin = atom.origin;
        headers["x-atom-guard"] = opts.session.guard;
      }
    }
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      redirect: "manual",
    });
    const text = await res.text();
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {
      // Non-JSON (e.g. gateway plain text).
    }
    return { status: res.status, headers: res.headers, body };
  };

  const mcpPost = async (token: string, payload: unknown, sid?: string) => {
    const res = await fetch(`http://127.0.0.1:${atom.port}/mcp`, {
      method: "POST",
      headers: {
        host: `localhost:${atom.port}`,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
        ...(sid ? { "mcp-session-id": sid } : {}),
      },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {
      // Raw text.
    }
    return { status: res.status, headers: res.headers, body };
  };

  const signIn = async (name: string) => {
    const res = await ask("POST", "/api/v1/sign-in/password", { body: { name, password: PASSWORD } });
    expect(res.status).toBe(200);
    const cookie = res.headers.getSetCookie()[0]!.split(";")[0]!;
    return { cookie, guard: res.body.guard as string };
  };

  const makeAgentAndKey = async (
    session: { cookie: string; guard: string },
    name: string,
    permissions: string[] = ["atom.get", "atom.list", "address.open"],
  ) => {
    const created = await ask("POST", "/api/v1/me/agents", {
      session,
      body: { name, permissions, current: PASSWORD },
    });
    expect(created.status).toBe(201);
    const key = await ask("POST", `/api/v1/me/agents/${created.body.id}/keys`, {
      session,
      body: { name: `${name}-key`, current: PASSWORD },
    });
    expect(key.status).toBe(201);
    return { id: created.body.id as string, token: key.body.token as string };
  };

  return {
    atom,
    cleanup: async () => {
      await atom.stop();
      rmSync(dir, { recursive: true, force: true });
    },
    ask,
    mcpPost,
    signIn,
    makeAgentAndKey,
    ownerId,
    otherId,
    ownerToken,
    gatewayAddress,
  };
}

describe("server: agent rate limits (AG17)", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  test("AG17: exact 120/min per agent and 240/min per owner's agents together, apart from the owner's own requests, resetting after 60s", async () => {
    expect(AGENT_RATE_PER_MINUTE).toBe(120);
    expect(OWNER_AGENTS_RATE_PER_MINUTE).toBe(240);
    let clock = 1_700_000_000_000;
    const env = await boot(() => clock);
    cleanups.push(env.cleanup);

    const owner = await env.signIn("owner@atom.test");
    const other = await env.signIn("other@atom.test");
    const a1 = await env.makeAgentAndKey(owner, "agent-1");
    const a2 = await env.makeAgentAndKey(owner, "agent-2");
    const a3 = await env.makeAgentAndKey(owner, "agent-3");
    const otherAgent = await env.makeAgentAndKey(other, "other-agent");

    // Agent 1: exact 120 calls allowed, 121st refused `429 agent.too_fast` with Retry-After and `{ error, wait }`.
    for (let i = 0; i < 120; i++) {
      const r = await env.ask("GET", "/api/v1/me", { token: a1.token });
      expect(r.status).toBe(200);
    }
    const a1Over = await env.ask("GET", "/api/v1/me", { token: a1.token });
    expect(a1Over.status).toBe(429);
    expect(a1Over.body).toEqual({ error: "agent.too_fast", wait: 60 });
    expect(a1Over.headers.get("retry-after")).toBe("60");

    // Extra rejected calls on Agent 1 MUST NOT consume Agent 2's share of the owner's 240/min budget!
    for (let i = 0; i < 5; i++) {
      const extra = await env.ask("GET", "/api/v1/me", { token: a1.token });
      expect(extra.status).toBe(429);
      expect(extra.body.error).toBe("agent.too_fast");
    }

    // Agent 2 (same owner): exact 120 calls allowed (bringing owner's agents to 240), 121st refused.
    for (let i = 0; i < 120; i++) {
      const r = await env.ask("GET", "/api/v1/me", { token: a2.token });
      expect(r.status).toBe(200);
    }
    const a2Over = await env.ask("GET", "/api/v1/me", { token: a2.token });
    expect(a2Over.status).toBe(429);
    expect(a2Over.body.error).toBe("agent.too_fast");

    // Agent 3 (same owner, 0 calls of its own!): immediately refused by owner's 240/min cap!
    const a3Over = await env.ask("GET", "/api/v1/me", { token: a3.token });
    expect(a3Over.status).toBe(429);
    expect(a3Over.body).toEqual({ error: "agent.too_fast", wait: 60 });
    expect(a3Over.headers.get("retry-after")).toBe("60");

    // Owner's own session, personal token, and `/mcp` are completely unaffected (counted apart).
    expect((await env.ask("GET", "/api/v1/me", { session: owner })).status).toBe(200);
    expect((await env.ask("GET", "/api/v1/me", { token: env.ownerToken })).status).toBe(200);
    const ownerMcp = await env.mcpPost(env.ownerToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "owner", version: "1" } },
    });
    expect(ownerMcp.status).toBe(200);

    // Another owner's agent is unaffected.
    expect((await env.ask("GET", "/api/v1/me", { token: otherAgent.token })).status).toBe(200);

    // Advance clock by 60 seconds: windows clear and Agent 3 immediately gets its calls!
    clock += 60_000;
    expect((await env.ask("GET", "/api/v1/me", { token: a3.token })).status).toBe(200);
    expect((await env.ask("GET", "/api/v1/me", { token: a1.token })).status).toBe(200);
  });

  test("AG17: counted on every door together (API + /mcp + gateway) and agent.too_fast answers before MC10 when both limits are passed", async () => {
    expect(MCP_REQUESTS_PER_MINUTE).toBe(120);
    let clock = 1_700_000_000_000;
    const env = await boot(() => clock);
    cleanups.push(env.cleanup);

    const owner = await env.signIn("owner@atom.test");
    const agent = await env.makeAgentAndKey(owner, "multi-door");

    // 1) Cross-door test: 50 API + 40 /mcp + 30 Gateway = 120 calls -> all 120 succeed!
    for (let i = 0; i < 50; i++) {
      expect((await env.ask("GET", "/api/v1/me", { token: agent.token })).status).toBe(200);
    }
    const init = await env.mcpPost(agent.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "multi", version: "1" } },
    });
    expect(init.status).toBe(200);
    const sid = init.headers.get("mcp-session-id")!;
    for (let i = 0; i < 39; i++) {
      const r = await env.mcpPost(agent.token, { jsonrpc: "2.0", id: i + 2, method: "ping" }, sid);
      expect(r.status).toBe(200);
    }
    for (let i = 0; i < 30; i++) {
      const gw = await env.ask("GET", env.gatewayAddress, { token: agent.token, host: OWNER_GATEWAY_HOST });
      expect(gw.status).toBe(302);
    }

    // Call #121 on EVERY door (gateway, /mcp, API) answers `429 agent.too_fast` with Retry-After and `{ error, wait }`!
    const gwOver = await env.ask("GET", env.gatewayAddress, { token: agent.token, host: OWNER_GATEWAY_HOST });
    expect(gwOver.status).toBe(429);
    expect(gwOver.body).toEqual({ error: "agent.too_fast", wait: 60 });
    expect(gwOver.headers.get("retry-after")).toBe("60");

    const mcpOver = await env.mcpPost(agent.token, { jsonrpc: "2.0", id: 99, method: "ping" }, sid);
    expect(mcpOver.status).toBe(429);
    expect(mcpOver.body).toEqual({ error: "agent.too_fast", wait: 60 });
    expect(mcpOver.headers.get("retry-after")).toBe("60");

    const apiOver = await env.ask("GET", "/api/v1/me", { token: agent.token });
    expect(apiOver.status).toBe(429);
    expect(apiOver.body).toEqual({ error: "agent.too_fast", wait: 60 });

    // 2) MC10 vs AG17 precedence + owner `/mcp` isolation:
    clock += 60_000;
    const mcpAgent = await env.makeAgentAndKey(owner, "mcp-precedence");
    const mInit = await env.mcpPost(mcpAgent.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "prec", version: "1" } },
    });
    expect(mInit.status).toBe(200);
    const mSid = mInit.headers.get("mcp-session-id")!;
    for (let i = 0; i < 119; i++) {
      expect((await env.mcpPost(mcpAgent.token, { jsonrpc: "2.0", id: i + 2, method: "ping" }, mSid)).status).toBe(200);
    }
    // 121st `/mcp` call passes BOTH MC10 (120/min) AND AG17 (120/min): `agent.too_fast` MUST answer!
    const bothOver = await env.mcpPost(mcpAgent.token, { jsonrpc: "2.0", id: 200, method: "ping" }, mSid);
    expect(bothOver.status).toBe(429);
    expect(bothOver.body).toEqual({ error: "agent.too_fast", wait: 60 });
    expect(bothOver.headers.get("retry-after")).toBe("60");

    // Owner's own `/mcp` calls are counted apart from the agent's MC10 bucket -> 120 allowed, 121st answers `mcp.too_many`!
    const ownerMcp = await env.mcpPost(env.ownerToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "owner", version: "1" } },
    });
    expect(ownerMcp.status).toBe(200);
    const ownerSid = ownerMcp.headers.get("mcp-session-id")!;
    for (let i = 0; i < 119; i++) {
      expect((await env.mcpPost(env.ownerToken, { jsonrpc: "2.0", id: i + 2, method: "ping" }, ownerSid)).status).toBe(200);
    }
    const ownerOver = await env.mcpPost(env.ownerToken, { jsonrpc: "2.0", id: 300, method: "ping" }, ownerSid);
    expect(ownerOver.status).toBe(429);
    expect(ownerOver.body).toEqual({ error: "mcp.too_many", wait: 60 });
    expect(ownerOver.headers.get("retry-after")).toBe("60");
  });
});
