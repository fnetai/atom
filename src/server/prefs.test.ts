// FL2, FL10: per-user shell preferences (`GET` / `PUT /api/v1/me/prefs`), stored in `user.prefs`
// at `sign-in/<user>/prefs` (`W14`, `A35`), session-only (`A34`, `W10`, `W11`, `W13`, `W9`, `SH14`).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id, JsonObject } from "../../contract/model";
import { makeToken } from "./store/tokens";
import { hasWay } from "./store/users";
import { folderOf } from "./store/folders";
import { archive } from "./registry/files/testing";
import { PREFS, keepPrefs } from "./yours/prefs";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";

const ADMIN_PASSWORD = "a very strong admin password";
const USER_PASSWORD = "a very strong user password";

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
  options: { body?: unknown; rawBody?: string | Uint8Array; session?: Session; headers?: Record<string, string>; noGuard?: boolean } = {},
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
  for (const name of ["alice@atom.test", "bob@atom.test", "wayless@atom.test"]) {
    const made = await raw("POST", "/api/v1/atoms", {
      session: admin,
      body: { parent_id: users, doc: { name, type: "atom.user" } },
    });
    expect(made.status).toBe(201);
    ids[name] = made.body.id;
    if (name !== "wayless@atom.test") {
      const pw = await raw("PUT", `/api/v1/users/${made.body.id}/password`, {
        session: admin,
        body: { password: USER_PASSWORD, current: ADMIN_PASSWORD },
      });
      expect(pw.status).toBe(200);
    }
  }
});

afterAll(async () => {
  await atom.stop();
});

describe("FL2, FL10: /api/v1/me/prefs and user.prefs", () => {
  test("seed carries Atom-owned type/user.prefs (T11, FL10)", async () => {
    const typeAtom = await atom.kernel.byUrn("type/user.prefs");
    expect(typeAtom).not.toBeNull();
    expect(typeAtom!.name).toBe("user.prefs");
    expect(typeAtom!.type).toBe("atom.type");
    expect(typeAtom!.system).toBe(true);
  });

  test("defaults to false, persists at sign-in/<user>/prefs (W14), isolated per user, and sends no-store + nosniff", async () => {
    const alice = await signIn("alice@atom.test", USER_PASSWORD);
    const bob = await signIn("bob@atom.test", USER_PASSWORD);

    const def = await raw("GET", "/api/v1/me/prefs", { session: alice });
    expect(def.status).toBe(200);
    expect(def.body).toEqual({
      show_system_atoms: false,
      show_properties: true,
      atoms_view: "explorer",
      atoms_order: { by: "name", dir: "asc" },
    });
    expect(def.headers.get("cache-control")).toBe("no-store");
    expect(def.headers.get("x-content-type-options")).toBe("nosniff");

    // Flip alice to true via partial PUT (keeps default show_properties, atoms_view & atoms_order).
    const on = await raw("PUT", "/api/v1/me/prefs", { session: alice, body: { show_system_atoms: true } });
    expect(on.status).toBe(200);
    expect(on.body).toEqual({
      show_system_atoms: true,
      show_properties: true,
      atoms_view: "explorer",
      atoms_order: { by: "name", dir: "asc" },
    });
    expect(on.headers.get("cache-control")).toBe("no-store");
    expect(on.headers.get("x-content-type-options")).toBe("nosniff");

    // Partial PUT of show_properties, atoms_view, and atoms_order preserves the other fields.
    const propPut = await raw("PUT", "/api/v1/me/prefs", { session: alice, body: { show_properties: false } });
    expect(propPut.status).toBe(200);
    expect(propPut.body).toEqual({
      show_system_atoms: true,
      show_properties: false,
      atoms_view: "explorer",
      atoms_order: { by: "name", dir: "asc" },
    });
    const viewPut = await raw("PUT", "/api/v1/me/prefs", { session: alice, body: { atoms_view: "list" } });
    expect(viewPut.status).toBe(200);
    expect(viewPut.body).toEqual({
      show_system_atoms: true,
      show_properties: false,
      atoms_view: "list",
      atoms_order: { by: "name", dir: "asc" },
    });
    const orderPut = await raw("PUT", "/api/v1/me/prefs", { session: alice, body: { atoms_order: { by: "changed", dir: "desc" } } });
    expect(orderPut.status).toBe(200);
    expect(orderPut.body).toEqual({
      show_system_atoms: true,
      show_properties: false,
      atoms_view: "list",
      atoms_order: { by: "changed", dir: "desc" },
    });

    // Persisted on subsequent GET for alice, while bob stays at defaults.
    expect((await raw("GET", "/api/v1/me/prefs", { session: alice })).body).toEqual({
      show_system_atoms: true,
      show_properties: false,
      atoms_view: "list",
      atoms_order: { by: "changed", dir: "desc" },
    });
    expect((await raw("GET", "/api/v1/me/prefs", { session: bob })).body).toEqual({
      show_system_atoms: false,
      show_properties: true,
      atoms_view: "explorer",
      atoms_order: { by: "name", dir: "asc" },
    });

    // Stored under sign-in/<alice>/prefs of type user.prefs and unreachable via /api/v1/atoms/* (W14).
    const folder = await folderOf(atom.kernel, "sign-in", ids["alice@atom.test"]!, false);
    expect(folder).not.toBeNull();
    const prefsAtom = await atom.kernel.child(folder!.id, "prefs");
    expect(prefsAtom).not.toBeNull();
    expect(prefsAtom!.type).toBe(PREFS);
    expect(prefsAtom!.doc.show_system_atoms).toBe(true);
    expect(prefsAtom!.doc.show_properties).toBe(false);
    expect(prefsAtom!.doc.atoms_view).toBe("list");
    expect(prefsAtom!.doc.atoms_order).toEqual({ by: "changed", dir: "desc" });

    // Unknown stored values fall back cleanly to defaults, AND unknown keys survive every partial PUT!
    await atom.kernel.update(prefsAtom!.id, {
      doc: {
        name: "prefs",
        type: PREFS,
        show_system_atoms: true,
        show_properties: "invalid",
        atoms_view: "future-view",
        atoms_order: { by: "size", dir: "up" },
        future_flag: { kept: true },
      },
    });
    expect((await raw("GET", "/api/v1/me/prefs", { session: alice })).body).toEqual({
      show_system_atoms: true,
      show_properties: true,
      atoms_view: "explorer",
      atoms_order: { by: "name", dir: "asc" },
    });

    // Each of the four preference writes preserves future_flag on the stored atom.
    for (const patch of [
      { show_system_atoms: false },
      { show_properties: false },
      { atoms_view: "tiles" },
      { atoms_order: { by: "kind", dir: "desc" } },
    ]) {
      expect((await raw("PUT", "/api/v1/me/prefs", { session: alice, body: patch })).status).toBe(200);
      const after = await atom.kernel.child(folder!.id, "prefs");
      expect(after!.doc.future_flag).toEqual({ kept: true });
    }

    // Dangerous stored keys (including own "__proto__" from raw JSON) are skipped on write while legitimate unknown keys survive.
    const dirtyDoc = JSON.parse(
      `{"name":"prefs","type":${JSON.stringify(PREFS)},"show_system_atoms":false,"show_properties":true,"atoms_view":"tiles","atoms_order":{"by":"kind","dir":"desc"},"future_flag":{"kept":true},"constructor":{"bad":1},"prototype":{"bad":2},"__proto__":{"bad":3}}`,
    ) as JsonObject;
    expect(Object.prototype.hasOwnProperty.call(dirtyDoc, "__proto__")).toBe(true);
    await atom.kernel.update(prefsAtom!.id, { doc: dirtyDoc });
    const storedDirty = await atom.kernel.child(folder!.id, "prefs");
    expect(Object.prototype.hasOwnProperty.call(storedDirty!.doc, "__proto__")).toBe(true);
    expect((await raw("PUT", "/api/v1/me/prefs", { session: alice, body: { show_properties: false } })).status).toBe(200);
    const cleaned = await atom.kernel.child(folder!.id, "prefs");
    expect(cleaned!.doc.future_flag).toEqual({ kept: true });
    expect(Object.prototype.hasOwnProperty.call(cleaned!.doc, "constructor")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(cleaned!.doc, "prototype")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(cleaned!.doc, "__proto__")).toBe(false);
    expect(Object.getPrototypeOf(cleaned!.doc)).toBe(Object.prototype);

    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const viaAtoms = await raw("GET", `/api/v1/atoms/${prefsAtom!.id}`, { session: admin });
    expect(viaAtoms.status).toBe(404);
    expect(viaAtoms.body.error).toBe("atom.not_found");

    // Reset alice back to defaults.
    const off = await raw("PUT", "/api/v1/me/prefs", {
      session: alice,
      body: { show_system_atoms: false, show_properties: true, atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } },
    });
    expect(off.status).toBe(200);
    expect(off.body).toEqual({
      show_system_atoms: false,
      show_properties: true,
      atoms_view: "explorer",
      atoms_order: { by: "name", dir: "asc" },
    });
    expect((await raw("GET", "/api/v1/me/prefs", { session: alice })).body).toEqual({
      show_system_atoms: false,
      show_properties: true,
      atoms_view: "explorer",
      atoms_order: { by: "name", dir: "asc" },
    });
  });

  test("prefs atom is ignored by /api/v1/me/ways, /api/v1/users/:id/sign-in, DELETE /me/ways/:id, and hasWay()", async () => {
    const alice = await signIn("alice@atom.test", USER_PASSWORD);
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    expect((await raw("PUT", "/api/v1/me/prefs", { session: alice, body: { show_system_atoms: true } })).status).toBe(200);

    const myWays = await raw("GET", "/api/v1/me/ways", { session: alice });
    expect(myWays.status).toBe(200);
    expect(myWays.body.ways.some((w: { kind: string }) => w.kind === PREFS)).toBe(false);

    const adminWays = await raw("GET", `/api/v1/users/${ids["alice@atom.test"]}/sign-in`, { session: admin });
    expect(adminWays.status).toBe(200);
    expect(adminWays.body.ways.some((w: { kind: string }) => w.kind === PREFS)).toBe(false);

    // Trying to delete the prefs atom via DELETE /api/v1/me/ways/:id is refused with 400 input.invalid.
    const folder = await folderOf(atom.kernel, "sign-in", ids["alice@atom.test"]!, false);
    const prefsAtom = await atom.kernel.child(folder!.id, "prefs");
    const delWay = await raw("DELETE", `/api/v1/me/ways/${prefsAtom!.id}`, {
      session: alice,
      body: { current: USER_PASSWORD },
    });
    expect(delWay.status).toBe(400);
    expect(delWay.body.error).toBe("input.invalid");

    // A user with ONLY a prefs atom in sign-in/<user> still has hasWay() === false (A38).
    const waylessId = ids["wayless@atom.test"]!;
    expect(await hasWay(atom.kernel, waylessId)).toBe(false);
    await atom.kernel.transaction(tx => keepPrefs(tx, waylessId, { show_system_atoms: true }));
    expect(await hasWay(atom.kernel, waylessId)).toBe(false);
  });

  test("strict auth order (W10, A34, W11, W13): Origin: null pre-auth, invalid/ended tokens, guest/bearer/agent/app tokens, and CSRF guard", async () => {
    const alice = await signIn("alice@atom.test", USER_PASSWORD);
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);

    // 1. Pre-auth Origin: null refused 403 request.forged on GET, PUT, AND OPTIONS with Vary: Origin and NO ACAO: null.
    for (const method of ["GET", "PUT", "OPTIONS"] as const) {
      const res = await raw(method, "/api/v1/me/prefs", {
        session: alice,
        headers: { origin: "null" },
        body: method === "PUT" ? { show_system_atoms: true } : undefined,
      });
      expect([method, res.status, res.body?.error]).toEqual([method, 403, "request.forged"]);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      expect(res.headers.get("vary")).toContain("Origin");
    }

    // 2. Guest -> 401 session.unknown.
    expect((await raw("GET", "/api/v1/me/prefs")).status).toBe(401);
    expect((await raw("GET", "/api/v1/me/prefs")).body.error).toBe("session.unknown");
    expect((await raw("PUT", "/api/v1/me/prefs", { body: { show_system_atoms: true } })).body.error).toBe("session.unknown");

    // 3. Invalid bearer token -> 401 token.unknown (W10).
    const badTok = await raw("GET", "/api/v1/me/prefs", {
      headers: { authorization: "Bearer atom_definitely_not_a_real_token" },
    });
    expect(badTok.status).toBe(401);
    expect(badTok.body.error).toBe("token.unknown");

    // 4. Ended bearer token -> 401 token.ended (W10); valid personal bearer token -> 401 session.unknown (A34).
    const madeToken = await atom.kernel.transaction(
      tx => makeToken(tx, ids["alice@atom.test"]!, { label: "prefs-test-tok", permissions: ["atom.get", "atom.edit"], atoms: [], days: 1 }),
      ids["alice@atom.test"]!,
    );
    const liveTokGet = await raw("GET", "/api/v1/me/prefs", { headers: { authorization: `Bearer ${madeToken.token}` } });
    expect(liveTokGet.status).toBe(401);
    expect(liveTokGet.body.error).toBe("session.unknown");
    const liveTokPut = await raw("PUT", "/api/v1/me/prefs", {
      headers: { authorization: `Bearer ${madeToken.token}` },
      body: { show_system_atoms: true },
    });
    expect(liveTokPut.status).toBe(401);
    expect(liveTokPut.body.error).toBe("session.unknown");

    // Revoke the token and verify 401 token.ended.
    const rev = await raw("DELETE", `/api/v1/me/tokens/${madeToken.atom.id}`, { session: alice });
    expect(rev.status).toBe(200);
    const endedTok = await raw("GET", "/api/v1/me/prefs", { headers: { authorization: `Bearer ${madeToken.token}` } });
    expect(endedTok.status).toBe(401);
    expect(endedTok.body.error).toBe("token.ended");

    // 5. Genuine live app token (SH10) -> 401 session.unknown (and Origin: null with app token -> 403 request.forged pre-auth).
    const appArc = archive([{ path: "package/app/index.js", content: "export default {};" }]);
    const appUp = await raw("PUT", `/api/v1/registry/@acme/prefsviewer/files/${appArc.digest}`, {
      session: admin,
      rawBody: appArc.bytes,
      headers: { "content-type": "application/gzip" },
    });
    expect([200, 201]).toContain(appUp.status);
    const appPub = await raw("PUT", "/api/v1/registry/@acme/prefsviewer/1.0.0", {
      session: admin,
      body: {
        kind: "fnet.flow",
        doc: { app: { entry: "app/index.js", opens: ["atom.folder"], asks: ["atom.get"] } },
        files: { build: appArc.digest },
      },
    });
    expect([200, 201]).toContain(appPub.status);
    const appGrant = await raw("PUT", "/api/v1/registry/@acme/prefsviewer/1.0.0/app", {
      session: admin,
      body: { app: true, opens: ["atom.folder"], grants: ["atom.get"], current: ADMIN_PASSWORD },
    });
    expect(appGrant.status).toBe(200);
    const appsList = await raw("GET", "/api/v1/apps", { session: admin });
    const appId = (appsList.body.apps as Array<{ id: Id; scope: string; name: string }>).find(a => a.scope === "@acme" && a.name === "prefsviewer")!.id;
    const adminDir = (await atom.kernel.child((await atom.kernel.byUrn("userdirs"))!.id, ids.admin!))!.id;
    const appFolder = (await atom.kernel.create({ parent_id: adminDir, doc: { name: "prefs-app-folder", type: "atom.folder" } })).id;
    const openApp = await raw("POST", `/api/v1/apps/${appId}/open`, {
      session: admin,
      body: { atom: appFolder, consent: appFolder, grants: ["atom.get", "atom.list", "atom.edit"] },
    });
    expect(openApp.status).toBe(200);
    const appTok = openApp.body.token as string;
    const appRes = await raw("GET", "/api/v1/me/prefs", { headers: { authorization: `Bearer ${appTok}` } });
    expect(appRes.status).toBe(401);
    expect(appRes.body.error).toBe("session.unknown");
    const appNullOrigin = await raw("GET", "/api/v1/me/prefs", {
      headers: { origin: "null", authorization: `Bearer ${appTok}` },
    });
    expect(appNullOrigin.status).toBe(403);
    expect(appNullOrigin.body.error).toBe("request.forged");
    expect(appNullOrigin.headers.get("access-control-allow-origin")).toBeNull();

    // 6. Valid agent key -> 401 session.unknown.
    const createdAgent = await raw("POST", "/api/v1/me/agents", {
      session: admin,
      body: {
        name: "Prefs Test Agent",
        places: [],
        permissions: ["atom.get"],
        days: 7,
        key_name: "k1",
        current: ADMIN_PASSWORD,
      },
    });
    expect(createdAgent.status).toBe(201);
    const agentKey = createdAgent.body.key.token as string;
    const agentRes = await raw("GET", "/api/v1/me/prefs", { headers: { authorization: `Bearer ${agentKey}` } });
    expect(agentRes.status).toBe(401);
    expect(agentRes.body.error).toBe("session.unknown");

    // 7. Missing CSRF guard or cross-origin on PUT -> 403 request.forged (W11).
    const noGuard = await raw("PUT", "/api/v1/me/prefs", {
      session: alice,
      noGuard: true,
      body: { show_system_atoms: true },
    });
    expect(noGuard.status).toBe(403);
    expect(noGuard.body.error).toBe("request.forged");

    const badOrigin = await raw("PUT", "/api/v1/me/prefs", {
      session: alice,
      headers: { origin: "https://evil.example" },
      body: { show_system_atoms: true },
    });
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.body.error).toBe("request.forged");
  });

  test("strict body validation (W9 64 KiB cap, Content-Type, onlyKeys, boolean) and 405 methods", async () => {
    const alice = await signIn("alice@atom.test", USER_PASSWORD);

    // Non-JSON content-type -> 400 input.invalid.
    const badCt = await raw("PUT", "/api/v1/me/prefs", {
      session: alice,
      headers: { "content-type": "text/plain" },
      rawBody: '{"show_system_atoms":true}',
    });
    expect(badCt.status).toBe(400);
    expect(badCt.body.error).toBe("input.invalid");

    // Missing key, extra keys, and non-boolean values -> 400 input.invalid.
    for (const bad of [
      {},
      { show_system_atoms: "true" },
      { show_system_atoms: 1 },
      { show_system_atoms: null },
      { show_system_atoms: true, extra: false },
      { show_properties: "true" },
      { show_properties: 1 },
      { show_properties: null },
      { show_properties: false, extra: true },
      { atoms_view: "grid" },
      { atoms_view: 42 },
      { atoms_order: "name" },
      { atoms_order: { by: "size", dir: "asc" } },
      { atoms_order: { by: "name", dir: "up" } },
      { atoms_order: { by: "name", dir: "asc", extra: true } },
    ]) {
      const res = await raw("PUT", "/api/v1/me/prefs", { session: alice, body: bad });
      expect([JSON.stringify(bad), res.status, res.body?.error]).toEqual([JSON.stringify(bad), 400, "input.invalid"]);
    }

    // Body > 64 KiB -> 413 request.too_large (W9).
    const huge = `{"show_system_atoms":true,"pad":"${"a".repeat(66_000)}"}`;
    const tooBig = await raw("PUT", "/api/v1/me/prefs", {
      session: alice,
      headers: { "content-type": "application/json" },
      rawBody: huge,
    });
    expect(tooBig.status).toBe(413);
    expect(tooBig.body.error).toBe("request.too_large");

    // Disallowed methods -> 405 method.unknown.
    for (const method of ["POST", "DELETE", "PATCH"] as const) {
      const res = await raw(method, "/api/v1/me/prefs", { session: alice });
      expect(res.status).toBe(405);
      expect(res.body.error).toBe("method.unknown");
    }
  });
});
