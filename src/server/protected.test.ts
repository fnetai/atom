// FL3, FL18: session-only protected-folder listing (`GET /api/v1/protected/:id/children`),
// keeping W14 absolute on general atom routes, enforcing W13 pre-auth `Origin: null` refusal,
// W10/A34/SH14/MC8 session-only auth order, W3 zero existence oracle, exact 6-key locked item
// shape, opaque sealed cursors bound to `(user, folder)`, and the 1,000-atom scan cap (SC11).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { HELD_CALL, HELD_FOLDER } from "./agents/held";
import { recordAsker } from "./asker";
import { SECRET_FOLDERS } from "./atoms";
import { PROTECTED_MAX_BATCHES, protectedRoutes } from "./protected";
import { archive } from "./registry/files/testing";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { makeToken } from "./store/tokens";

const ADMIN_PASSWORD = "a very strong protected admin password";
const USER_PASSWORD = "a very strong protected user password";

const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };

let atom: Started;
const ids: Record<string, Id> = {};

interface Session {
  cookie: string;
  guard: string;
}

interface Answer {
  status: number;
  body: any;
  headers: Headers;
}

async function raw(
  method: string,
  path: string,
  options: { body?: unknown; rawBody?: Uint8Array; session?: Session; headers?: Record<string, string>; noGuard?: boolean } = {},
): Promise<Answer> {
  const headers: Record<string, string> = {
    host: `localhost:${atom.port}`,
    origin: atom.origin,
    ...options.headers,
  };
  let body: string | Uint8Array | undefined;
  if (options.rawBody !== undefined) {
    body = options.rawBody;
  } else if (options.body !== undefined) {
    headers["content-type"] ??= "application/json";
    body = JSON.stringify(options.body);
  }
  if (options.session) {
    headers.cookie = options.session.cookie;
    if (method !== "GET" && method !== "OPTIONS" && !options.noGuard && headers["x-atom-guard"] === undefined) {
      headers["x-atom-guard"] = options.session.guard;
    }
  }
  const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers, body });
  const text = await res.text();
  let parsed: unknown = null;
  if (text !== "") {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return { status: res.status, body: parsed, headers: res.headers };
}

async function signIn(name: string, password: string): Promise<Session> {
  const res = await raw("POST", "/api/v1/sign-in/password", { body: { name, password } });
  expect([name, res.status]).toEqual([name, 200]);
  const cookie = res.headers
    .getSetCookie()
    .find(c => /^(__Host-)?avioos-session/.test(c))!
    .split(";")[0]!;
  return { cookie, guard: res.body.guard };
}

beforeAll(async () => {
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log);
  const code = lines.findLast(l => l.startsWith("the setup code: "))!.slice("the setup code: ".length);
  const setup = await raw("POST", "/api/v1/setup", { body: { code, name: "admin@atom.test", password: ADMIN_PASSWORD } });
  expect(setup.status).toBe(201);
  ids.admin = setup.body.user.id;
  const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);

  const users = (await atom.kernel.byUrn("users"))!.id;
  for (const name of ["alice@atom.test", "bob@atom.test"]) {
    const made = await raw("POST", "/api/v1/atoms", {
      session: admin,
      body: { parent_id: users, doc: { name, type: "atom.user" } },
    });
    expect(made.status).toBe(201);
    ids[name] = made.body.id;
    const pw = await raw("PUT", `/api/v1/users/${made.body.id}/password`, {
      session: admin,
      body: { password: USER_PASSWORD, current: ADMIN_PASSWORD },
    });
    expect(pw.status).toBe(200);
  }

  for (const urn of [...SECRET_FOLDERS, "system"]) {
    ids[urn] = (await atom.kernel.byUrn(urn))!.id;
  }

  // Seed 3 Vault secrets (each with a secret value + rotated version to prove vault.version is never listed).
  for (const name of ["alpha_secret", "beta_secret", "gamma_secret"]) {
    const put = await raw("PUT", `/api/v1/vault/${name}`, {
      session: admin,
      body: { value: `SUPER_SECRET_${name}_VALUE_999`, description: `desc ${name}`, current: ADMIN_PASSWORD },
    });
    expect(put.status).toBe(201);
  }
  const rot = await raw("PUT", "/api/v1/vault/alpha_secret", {
    session: admin,
    body: { value: "SUPER_SECRET_alpha_v2_999", current: ADMIN_PASSWORD },
  });
  expect(rot.status).toBe(200);

  // Create agents for alice (2), bob (1), and admin (1).
  const alice = await signIn("alice@atom.test", USER_PASSWORD);
  const bob = await signIn("bob@atom.test", USER_PASSWORD);
  const makeAgent = async (sess: Session, pw: string, label: string): Promise<{ id: Id; key: string }> => {
    const made = await raw("POST", "/api/v1/me/agents", {
      session: sess,
      body: { name: label, description: "test agent", permissions: ["atom.get", "atom.delete"], key_name: "k1", current: pw },
    });
    expect([label, made.status]).toEqual([label, 201]);
    return { id: made.body.id as Id, key: made.body.key.token as string };
  };
  const aliceA1 = await makeAgent(alice, USER_PASSWORD, "Alice Research Agent");
  const aliceA2 = await makeAgent(alice, USER_PASSWORD, "Alice Notes Agent");
  const bobA1 = await makeAgent(bob, USER_PASSWORD, "Bob Helper Agent");
  const adminA1 = await makeAgent(admin, ADMIN_PASSWORD, "Admin Ops Agent");
  ids.aliceAgent1 = aliceA1.id;
  ids.aliceAgent2 = aliceA2.id;
  ids.bobAgent1 = bobA1.id;
  ids.adminAgent1 = adminA1.id;
  ids.aliceAgentKey = aliceA1.key as Id;

  // Seed held calls directly in `held/<owner>`: active waiting (delete + create), expired waiting (must be excluded), and ended (must be excluded).
  const futureUntil = new Date(Date.now() + 3_600_000).toISOString();
  const pastUntil = new Date(Date.now() - 60_000).toISOString();
  const heldAt = new Date().toISOString();
  await atom.kernel.transaction(async tx => {
    const aliceHeldFolder = await tx.create({ parent_id: ids.held!, doc: { name: ids["alice@atom.test"]!, type: HELD_FOLDER } });
    const bobHeldFolder = await tx.create({ parent_id: ids.held!, doc: { name: ids["bob@atom.test"]!, type: HELD_FOLDER } });
    ids.aliceHeldFolder = aliceHeldFolder.id;
    const baseScope = { token: "tok1", permissions: ["atom.delete"], atoms: null };
    const argsB64 = Buffer.from(JSON.stringify({ secret_arg: "NEVER_LEAK_ARGS_123" }), "utf8").toString("base64");
    const makeHeld = async (parentId: Id, doc: Record<string, unknown>): Promise<Id> => {
      const created = await tx.create({ parent_id: parentId, doc: { ...doc, name: `tmp-${Math.random().toString(36).slice(2)}`, type: HELD_CALL } });
      await tx.update(created.id, { doc: { ...created.doc, name: created.id } });
      return created.id;
    };
    ids.aliceHeldDelete = await makeHeld(aliceHeldFolder.id, {
      agent: ids.aliceAgent1!,
      owner: ids["alice@atom.test"]!,
      door: "mcp",
      action: "delete",
      args_b64: argsB64,
      snapshot: { atom_id: "x" },
      scope: baseScope,
      reason: "INJECTED_AGENT_REASON_DO_NOT_SHOW",
      held_at: heldAt,
      until: futureUntil,
      state: "waiting",
    });
    ids.aliceHeldCreate = await makeHeld(aliceHeldFolder.id, {
      agent: ids.aliceAgent1!,
      owner: ids["alice@atom.test"]!,
      door: "api",
      action: "create",
      args_b64: argsB64,
      snapshot: { parent_id: "y" },
      scope: baseScope,
      reason: "ANOTHER_REASON_SECRET",
      held_at: heldAt,
      until: futureUntil,
      state: "waiting",
    });
    ids.aliceHeldExpired = await makeHeld(aliceHeldFolder.id, {
      agent: ids.aliceAgent1!,
      owner: ids["alice@atom.test"]!,
      door: "api",
      action: "move",
      args_b64: argsB64,
      snapshot: {},
      scope: baseScope,
      reason: "EXPIRED_REASON",
      held_at: heldAt,
      until: pastUntil,
      state: "waiting",
    });
    ids.aliceHeldEnded = await makeHeld(aliceHeldFolder.id, {
      agent: ids.aliceAgent1!,
      owner: ids["alice@atom.test"]!,
      door: "api",
      action: "update",
      snapshot: {},
      scope: baseScope,
      held_at: heldAt,
      until: futureUntil,
      state: "ended",
      outcome: "done",
    });
    ids.bobHeldRun = await makeHeld(bobHeldFolder.id, {
      agent: ids.bobAgent1!,
      owner: ids["bob@atom.test"]!,
      door: "gateway",
      action: "run",
      args_b64: argsB64,
      snapshot: {},
      scope: baseScope,
      reason: "BOB_PRIVATE_REASON",
      held_at: heldAt,
      until: futureUntil,
      state: "waiting",
    });
  });
}, 30_000);

afterAll(async () => {
  await atom.stop();
});

describe("FL3, FL18: GET /api/v1/protected/:id/children", () => {
  test("W14 stays absolute on general atom, urn, search, changes, and /mcp routes", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    for (const urn of ["vault", "agents", "held"] as const) {
      const ch = await raw("GET", `/api/v1/atoms/${ids[urn]}/children`, { session: admin });
      expect([urn, ch.status, ch.body]).toEqual([urn, 404, { error: "atom.not_found" }]);
      const got = await raw("GET", `/api/v1/atoms/${ids[urn]}`, { session: admin });
      expect([urn, got.status, got.body]).toEqual([urn, 404, { error: "atom.not_found" }]);
      const byUrn = await raw("GET", `/api/v1/urn/${urn}`, { session: admin });
      expect([urn, byUrn.status, byUrn.body]).toEqual([urn, 404, { error: "atom.not_found" }]);
    }
    const search = await raw("POST", "/api/v1/search", { session: admin, body: { q: "alpha_secret" } });
    expect(search.status).toBe(200);
    expect(search.body.atoms).toEqual([]);
    const changes = await raw("GET", "/api/v1/changes?after=0&limit=100", { session: admin });
    expect(changes.status).toBe(200);
    const changesText = JSON.stringify(changes.body);
    expect(changesText).not.toContain("alpha_secret");
    expect(changesText).not.toContain(ids.aliceAgent1!);
    expect(changesText).not.toContain(ids.aliceHeldDelete!);

    // MC8: /mcp exposes no protected-listing tool and refuses atom_list_children on vault/agents/held.
    const mcpToken = await atom.kernel.transaction(
      tx => makeToken(tx, ids.admin!, { label: "mcp-w14-check", permissions: ["atom.get", "atom.list", "system.get", "system.list"], atoms: null, days: 1 }),
      ids.admin!,
    );
    const mcpHeaders = {
      authorization: `Bearer ${mcpToken.token}`,
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
    };
    const init = await raw("POST", "/mcp", {
      headers: mcpHeaders,
      body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
    });
    expect(init.status).toBe(200);
    const sid = init.headers.get("mcp-session-id")!;
    expect(typeof sid).toBe("string");
    const tools = await raw("POST", "/mcp", {
      headers: { ...mcpHeaders, "mcp-session-id": sid },
      body: { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    });
    expect(tools.status).toBe(200);
    const toolNames = (tools.body.result.tools as Array<{ name: string }>).map(t => t.name);
    expect(toolNames.some(n => n.includes("protected"))).toBe(false);
    for (const urn of ["vault", "agents", "held"] as const) {
      const call = await raw("POST", "/mcp", {
        headers: { ...mcpHeaders, "mcp-session-id": sid },
        body: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "atom_list_children", arguments: { id: ids[urn] } } },
      });
      expect(call.status).toBe(200);
      expect(call.body.result.isError).toBe(true);
      expect(JSON.stringify(call.body.result)).toContain("atom.not_found");
    }
  });

  test("W13 refuses Origin: null pre-auth on GET, OPTIONS, and POST with no ACAO: null (even with a genuine app token)", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    // Publish and open a genuine app to obtain a real SH10 app token.
    const adminDir = (await atom.kernel.child((await atom.kernel.byUrn("userdirs"))!.id, ids.admin!))!.id;
    const folder = await raw("POST", "/api/v1/atoms", { session: admin, body: { parent_id: adminDir, doc: { name: "app-place", type: "atom.folder" } } });
    expect(folder.status).toBe(201);
    const entry = "dist/app/esm/index.js";
    const tgz = archive([{ path: `package/${entry}`, content: "export function createApp() { return { run() { return { dispose() {} }; } }; }\n" }]);
    expect((await raw("PUT", `/api/v1/registry/@fl3/viewer/files/${tgz.digest}`, { session: admin, rawBody: tgz.bytes, headers: { "content-type": "application/gzip" } })).status).toBeLessThan(202);
    expect((await raw("PUT", "/api/v1/registry/@fl3/viewer/1.0.0", { session: admin, body: { kind: "fnet.flow", doc: { app: { entry, opens: ["atom.folder"], asks: ["atom.get"] } }, files: { build: tgz.digest } } })).status).toBe(201);
    expect((await raw("PUT", "/api/v1/registry/@fl3/viewer/1.0.0/app", { session: admin, body: { app: true, opens: ["atom.folder"], grants: ["atom.get"], current: ADMIN_PASSWORD } })).status).toBe(200);
    const apps = await raw("GET", `/api/v1/apps?for=${folder.body.id}`, { session: admin });
    expect(apps.status).toBe(200);
    const appId = apps.body.apps[0].id as Id;
    const opened = await raw("POST", `/api/v1/apps/${appId}/open`, { session: admin, body: { atom: folder.body.id, consent: folder.body.id, grants: ["atom.get"] } });
    expect(opened.status).toBe(200);
    const appToken = opened.body.token as string;
    ids.appToken = appToken as Id;

    for (const method of ["GET", "OPTIONS", "POST"] as const) {
      const res = await raw(method, `/api/v1/protected/${ids.vault}/children`, {
        headers: { origin: "null", authorization: `Bearer ${appToken}` },
      });
      expect([method, res.status, res.body]).toEqual([method, 403, { error: "request.forged" }]);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      expect(res.headers.get("vary")).toContain("Origin");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  test("W10, A34, SH14, MC8: auth order refuses invalid/ended tokens first, then rejects guest, personal token, agent key, and app token with 401 session.unknown", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const personal = await atom.kernel.transaction(
      tx => makeToken(tx, ids.admin!, { label: "admin-full", permissions: ["atom.get", "atom.list", "system.get", "system.list", "vault.read"], atoms: null, days: 1 }),
      ids.admin!,
    );
    const ended = await atom.kernel.transaction(
      tx => makeToken(tx, ids.admin!, { label: "admin-ended", permissions: ["atom.get"], atoms: null, days: 1 }),
      ids.admin!,
    );
    await atom.kernel.transaction(async tx => {
      const tokAtom = (await tx.get(ended.atom.id))!;
      await tx.update(tokAtom.id, { doc: { ...tokAtom.doc, ends: new Date(Date.now() - 10_000).toISOString() } });
    });

    const invalid = await raw("GET", `/api/v1/protected/${ids.vault}/children`, {
      headers: { authorization: "Bearer atom_invalid_token_value_0000000000000000000000000000" },
    });
    expect([invalid.status, invalid.body]).toEqual([401, { error: "token.unknown" }]);

    const expired = await raw("GET", `/api/v1/protected/${ids.vault}/children`, {
      headers: { authorization: `Bearer ${ended.token}` },
    });
    expect([expired.status, expired.body]).toEqual([401, { error: "token.ended" }]);

    const guest = await raw("GET", `/api/v1/protected/${ids.vault}/children`);
    expect([guest.status, guest.body]).toEqual([401, { error: "session.unknown" }]);

    for (const [label, bearer] of [
      ["personal", personal.token],
      ["agent", ids.aliceAgentKey!],
      ["app", ids.appToken!],
    ] as const) {
      const res = await raw("GET", `/api/v1/protected/${ids.agents}/children`, {
        headers: { authorization: `Bearer ${bearer}` },
      });
      expect([label, res.status, res.body]).toEqual([label, 401, { error: "session.unknown" }]);
    }

    // Method guard: non-GET returns 405.
    const post = await raw("POST", `/api/v1/protected/${ids.vault}/children`, { session: admin, body: {} });
    expect([post.status, post.body]).toEqual([405, { error: "method.unknown" }]);
  });

  test("W3 zero existence oracle: missing, non-protected, all 8 non-app secret folders, and non-admin vault all answer 404 atom.not_found alike (even with bad query params)", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const alice = await signIn("alice@atom.test", USER_PASSWORD);
    const nonAppSecret = ["sign-in", "sessions", "tokens", "idps", "uploads", "archives", "firings", "runs"] as const;

    for (const [label, sess, target] of [
      ["missing", admin, "0".repeat(26)],
      ["non-protected system", admin, ids.system!],
      ...nonAppSecret.map(urn => [`non-app ${urn}`, admin, ids[urn]!] as const),
      ["non-admin vault", alice, ids.vault!],
      ["non-admin vault bad query", alice, `${ids.vault!}`],
    ] as const) {
      const qs = label.includes("bad query") ? "?limit=0&after=tampered" : "";
      const res = await raw("GET", `/api/v1/protected/${target}/children${qs}`, { session: sess });
      expect([label, res.status, res.body]).toEqual([label, 404, { error: "atom.not_found" }]);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  test("FL3 vault: admin lists vault.secret children only with exact 6-key shape, never vault.version or secret values, paginated via sealed cursor", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const p1 = await raw("GET", `/api/v1/protected/${ids.vault}/children?limit=2`, { session: admin });
    expect(p1.status).toBe(200);
    expect(p1.body.locked).toBe(true);
    expect(p1.body.app).toBe("vault");
    expect(p1.body.items).toHaveLength(2);
    expect(typeof p1.body.next).toBe("string");

    const p2 = await raw("GET", `/api/v1/protected/${ids.vault}/children?limit=2&after=${encodeURIComponent(p1.body.next)}`, { session: admin });
    expect(p2.status).toBe(200);
    expect(p2.body.items).toHaveLength(1);
    expect(p2.body.next).toBeNull();

    const all = [...p1.body.items, ...p2.body.items];
    expect(all.map((i: any) => i.name)).toEqual(["alpha_secret", "beta_secret", "gamma_secret"]);
    for (const item of all) {
      expect(Object.keys(item).sort()).toEqual(["created_at", "id", "locked", "name", "type", "updated_at"]);
      expect(item.type).toBe("vault.secret");
      expect(item.locked).toBe(true);
    }
    const serialized = JSON.stringify([p1.body, p2.body]);
    expect(serialized).not.toContain("SUPER_SECRET");
    expect(serialized).not.toContain("vault.version");
  });

  test("FL3 agents: owner sees only own agents by doc.label; admin sees all owners with sealed cursor leaking zero owner user IDs", async () => {
    const alice = await signIn("alice@atom.test", USER_PASSWORD);
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);

    // Alice sees only her own 2 agents with doc.label names.
    const alicePage = await raw("GET", `/api/v1/protected/${ids.agents}/children`, { session: alice });
    expect(alicePage.status).toBe(200);
    expect(alicePage.body.locked).toBe(true);
    expect(alicePage.body.app).toBe("agents");
    expect(alicePage.body.next).toBeNull();
    expect(alicePage.body.items.map((i: any) => i.name).sort()).toEqual(["Alice Notes Agent", "Alice Research Agent"]);
    const aliceText = JSON.stringify(alicePage.body);
    expect(aliceText).not.toContain("Bob Helper Agent");
    expect(aliceText).not.toContain(ids["alice@atom.test"]!);
    expect(aliceText).not.toContain(ids["bob@atom.test"]!);

    // Admin paginates 1 item at a time across all 3 owners' agent.owner folders.
    const seenNames: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const qs = cursor === null ? "?limit=1" : `?limit=1&after=${encodeURIComponent(cursor)}`;
      const page = await raw("GET", `/api/v1/protected/${ids.agents}/children${qs}`, { session: admin });
      expect(page.status).toBe(200);
      expect(page.body.app).toBe("agents");
      for (const item of page.body.items) {
        expect(Object.keys(item).sort()).toEqual(["created_at", "id", "locked", "name", "type", "updated_at"]);
        expect(item.type).toBe("atom.agent");
        expect(item.locked).toBe(true);
        seenNames.push(item.name);
      }
      if (page.body.next !== null) {
        // Sealed cursor never leaks any owner user ID in plaintext.
        expect(page.body.next).not.toContain(ids["alice@atom.test"]!);
        expect(page.body.next).not.toContain(ids["bob@atom.test"]!);
        expect(page.body.next).not.toContain(ids.admin!);
      }
      cursor = page.body.next;
      if (cursor === null) break;
    }
    expect(seenNames.sort()).toEqual(["Admin Ops Agent", "Alice Notes Agent", "Alice Research Agent", "Bob Helper Agent"]);
  });

  test("FL3 held: caller sees only own active pending holds (until > now) with safe server summary, never doc.reason, args_b64, expired/ended holds, or another user's holds", async () => {
    const alice = await signIn("alice@atom.test", USER_PASSWORD);
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);

    const aliceHeld = await raw("GET", `/api/v1/protected/${ids.held}/children`, { session: alice });
    expect(aliceHeld.status).toBe(200);
    expect(aliceHeld.body.locked).toBe(true);
    expect(aliceHeld.body.app).toBe("waiting");
    expect(aliceHeld.body.next).toBeNull();
    expect(aliceHeld.body.items).toHaveLength(2);
    expect(aliceHeld.body.items.map((i: any) => i.name).sort()).toEqual(["Create atom", "Delete atom"]);
    expect(aliceHeld.body.items.map((i: any) => i.id).sort()).toEqual([ids.aliceHeldCreate, ids.aliceHeldDelete].sort());
    for (const item of aliceHeld.body.items) {
      expect(Object.keys(item).sort()).toEqual(["created_at", "id", "locked", "name", "type", "updated_at"]);
      expect(item.type).toBe(HELD_CALL);
      expect(item.locked).toBe(true);
    }
    const serialized = JSON.stringify(aliceHeld.body);
    expect(serialized).not.toContain("INJECTED_AGENT_REASON");
    expect(serialized).not.toContain("ANOTHER_REASON_SECRET");
    expect(serialized).not.toContain("EXPIRED_REASON");
    expect(serialized).not.toContain("NEVER_LEAK_ARGS");
    expect(serialized).not.toContain(ids.aliceHeldExpired!);
    expect(serialized).not.toContain(ids.aliceHeldEnded!);
    expect(serialized).not.toContain(ids.bobHeldRun!);
    expect(serialized).not.toContain(ids["alice@atom.test"]!);

    // Admin has no held calls of their own and must NEVER see alice's or bob's held calls.
    const adminHeld = await raw("GET", `/api/v1/protected/${ids.held}/children`, { session: admin });
    expect(adminHeld.status).toBe(200);
    expect(adminHeld.body).toEqual({ locked: true, app: "waiting", items: [], next: null });
  });

  test("FL3 cursor integrity & 1,000-atom scan cap (SC11): cross-user, cross-folder, tampered cursors, and invalid limits return 400 page.invalid; >1,000 ended rows resume cleanly", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const alice = await signIn("alice@atom.test", USER_PASSWORD);

    // Invalid limits.
    for (const bad of ["0", "-1", "101", "abc", "1.5"]) {
      const res = await raw("GET", `/api/v1/protected/${ids.vault}/children?limit=${bad}`, { session: admin });
      expect([bad, res.status, res.body]).toEqual([bad, 400, { error: "page.invalid" }]);
    }

    // Grab valid cursors from vault (admin) and agents (alice).
    const vaultP1 = await raw("GET", `/api/v1/protected/${ids.vault}/children?limit=1`, { session: admin });
    const aliceAgentsP1 = await raw("GET", `/api/v1/protected/${ids.agents}/children?limit=1`, { session: alice });
    const adminAgentsP1 = await raw("GET", `/api/v1/protected/${ids.agents}/children?limit=1`, { session: admin });
    expect(typeof vaultP1.body.next).toBe("string");
    expect(typeof aliceAgentsP1.body.next).toBe("string");
    expect(typeof adminAgentsP1.body.next).toBe("string");

    // Tampered / malformed / oversized / cross-folder / cross-user cursors -> 400 page.invalid.
    // One letter in the middle is always another one: a fixed ending can be the one the cursor has.
    const sealed: string = vaultP1.body.next;
    const mid = sealed.length >> 1;
    const tampered = `${sealed.slice(0, mid)}${sealed[mid] === "A" ? "B" : "A"}${sealed.slice(mid + 1)}`;
    for (const [label, sess, target, cursor] of [
      ["tampered", admin, ids.vault!, tampered],
      ["bad chars", admin, ids.vault!, "not!valid!cursor"],
      ["oversized", admin, ids.vault!, "a".repeat(2100)],
      ["cross-folder vault->agents", admin, ids.agents!, vaultP1.body.next],
      ["cross-user alice->admin", admin, ids.agents!, aliceAgentsP1.body.next],
      ["cross-user admin->alice", alice, ids.agents!, adminAgentsP1.body.next],
    ] as const) {
      const res = await raw("GET", `/api/v1/protected/${target}/children?after=${encodeURIComponent(cursor)}`, { session: sess });
      expect([label, res.status, res.body]).toEqual([label, 400, { error: "page.invalid" }]);
    }

    // Dedicated 1,000-atom scan cap (SC11): insert 1,050 ended holds sorting before base62 IDs (`0-` < `0..9A..Za..z` when prefixed with `!`).
    const futureUntil = new Date(Date.now() + 3_600_000).toISOString();
    const heldAt = new Date().toISOString();
    const baseScope = { token: "tok1", permissions: ["atom.delete"], atoms: null };
    const createdIds: Id[] = [];
    await atom.kernel.transaction(async tx => {
      for (let i = 0; i < 1050; i++) {
        const made = await tx.create({
          parent_id: ids.aliceHeldFolder!,
          doc: {
            name: `!ended-${String(i).padStart(4, "0")}`,
            type: HELD_CALL,
            agent: ids.aliceAgent1!,
            owner: ids["alice@atom.test"]!,
            door: "api",
            action: "update",
            snapshot: {},
            scope: baseScope,
            held_at: heldAt,
            until: futureUntil,
            state: "ended",
            outcome: "done",
          },
        });
        createdIds.push(made.id);
      }
    });

    try {
      // Page 1 hits the 1,000-atom scan cap on ended holds and returns a shorter (empty) page with a valid `next` cursor.
      const cap1 = await raw("GET", `/api/v1/protected/${ids.held}/children?limit=50`, { session: alice });
      expect(cap1.status).toBe(200);
      expect(cap1.body.items).toEqual([]);
      expect(typeof cap1.body.next).toBe("string");

      // Page 2 resumes from the sealed cursor, scans the remaining 50 ended holds + original holds, and returns both active holds!
      const cap2 = await raw("GET", `/api/v1/protected/${ids.held}/children?limit=50&after=${encodeURIComponent(cap1.body.next)}`, { session: alice });
      expect(cap2.status).toBe(200);
      expect(cap2.body.items.map((i: any) => i.id).sort()).toEqual([ids.aliceHeldCreate, ids.aliceHeldDelete].sort());
      expect(cap2.body.next).toBeNull();

      // SC11 batch ceiling: `?limit=1` over 1,050 ended holds stops cleanly at PROTECTED_MAX_BATCHES (64) instead of 1,000 sequential queries.
      let childQueries = 0;
      const origReading = atom.kernel.reading.bind(atom.kernel);
      const countingKernel = new Proxy(atom.kernel, {
        get(target, prop, receiver) {
          if (prop === "reading") {
            return (fn: (tx: any) => Promise<any>) =>
              origReading(tx =>
                fn(
                  new Proxy(tx, {
                    get(t, p, r) {
                      if (p === "children") {
                        return (...a: Parameters<typeof t.children>) => {
                          childQueries++;
                          return t.children(...a);
                        };
                      }
                      const v = Reflect.get(t, p, r);
                      return typeof v === "function" ? v.bind(t) : v;
                    },
                  }),
                ),
              );
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const directHandler = protectedRoutes({
        kernel: countingKernel,
        key: atom.gate.key,
        askerOf: () => ({ user: ids["alice@atom.test"]!, how: "session", session: "s1" }),
      })["/api/v1/protected/:id/children"]!.GET!;
      const limit1Res = await directHandler(new Request(`http://localhost/api/v1/protected/${ids.held}/children?limit=1`), { id: ids.held! });
      expect(limit1Res.status).toBe(200);
      const limit1Body = (await limit1Res.json()) as { items: unknown[]; next: string | null };
      expect(limit1Body.items).toEqual([]);
      expect(typeof limit1Body.next).toBe("string");
      expect(childQueries).toBeLessThanOrEqual(PROTECTED_MAX_BATCHES);
    } finally {
      await atom.kernel.transaction(async tx => {
        for (const id of createdIds) await tx.remove(id);
      });
    }
  });

  test("FL3 admin demotion & multi-folder scanCap boundary: demoted admin cursor rejected (400 page.invalid); tight scanCap never skips an agent.owner folder", async () => {
    const bob = await signIn("bob@atom.test", USER_PASSWORD);
    const adminsMembers = (await atom.kernel.child((await atom.kernel.byUrn("group/administrators"))!.id, "members"))!;
    const memberAtom = await atom.kernel.create({
      parent_id: adminsMembers.id,
      doc: { name: ids["bob@atom.test"]!, type: "atom.group.member", user_id: ids["bob@atom.test"]! },
    });
    try {
      // As temporary admin, bob receives an admin multi-owner cursor (`k: "aa"`).
      const asAdmin = await raw("GET", `/api/v1/protected/${ids.agents}/children?limit=1`, { session: bob });
      expect(asAdmin.status).toBe(200);
      expect(typeof asAdmin.body.next).toBe("string");
      // Demote bob back to non-admin: reusing his own `k: "aa"` cursor must be refused with 400 page.invalid.
      await atom.kernel.remove(memberAtom.id);
      const afterDemote = await raw("GET", `/api/v1/protected/${ids.agents}/children?limit=1&after=${encodeURIComponent(asAdmin.body.next)}`, { session: bob });
      expect([afterDemote.status, afterDemote.body]).toEqual([400, { error: "page.invalid" }]);
    } finally {
      try {
        await atom.kernel.remove(memberAtom.id);
      } catch {}
    }

    // Admin multi-folder scanCap boundary: add an empty owner folder sorting before/among populated folders and walk with scanCap = 3.
    const usersId = (await atom.kernel.byUrn("users"))!.id;
    const emptyUser = await atom.kernel.create({ parent_id: usersId, doc: { name: "empty-owner@atom.test", type: "atom.user" } });
    const emptyAgentFolder = await atom.kernel.create({ parent_id: ids.agents!, doc: { name: emptyUser.id, type: "agent.owner" } });
    try {
      const tightHandler = protectedRoutes({
        kernel: atom.kernel,
        key: atom.gate.key,
        askerOf: () => recordAsker({ user: ids.admin!, how: "session", session: "s-admin" }),
        scanCap: 3,
      })["/api/v1/protected/:id/children"]!.GET!;
      const collected: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      for (let step = 0; step < 30; step++) {
        pages += 1;
        const url =
          cursor === null
            ? `http://localhost/api/v1/protected/${ids.agents}/children?limit=50`
            : `http://localhost/api/v1/protected/${ids.agents}/children?limit=50&after=${encodeURIComponent(cursor)}`;
        const res = await tightHandler(new Request(url), { id: ids.agents! });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { items: Array<{ name: string }>; next: string | null };
        for (const item of body.items) collected.push(item.name);
        cursor = body.next;
        if (cursor === null) break;
      }
      expect(pages).toBeGreaterThan(2);
      expect(cursor).toBeNull();
      expect(collected.sort()).toEqual(["Admin Ops Agent", "Alice Notes Agent", "Alice Research Agent", "Bob Helper Agent"]);
    } finally {
      await atom.kernel.remove(emptyAgentFolder.id);
      await atom.kernel.remove(emptyUser.id);
    }
  });
});
