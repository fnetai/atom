// W13: other origins are let in by the start settings, and never with the cookie.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";

/** The headers of an answer that say what other origins may do. */
const told = (answer: Response) => [...answer.headers.keys()].filter(name => name.startsWith("access-control-"));

const NAMED = "https://app.example";
const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };
let atom: Started;

async function ask(method: string, path: string, headers: Record<string, string> = {}, body?: unknown): Promise<Response> {
  return fetch(`http://127.0.0.1:${atom.port}${path}`, {
    method,
    headers: { host: `localhost:${atom.port}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeAll(async () => {
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_ORIGINS: `${NAMED}, https://other.example` }), log);
});

afterAll(async () => {
  await atom.stop();
});

describe("server: other origins", () => {
  test("W13 an origin the start settings name may read an answer, by its name, and is never told to send the cookie", async () => {
    const answered = await ask("GET", "/health", { origin: NAMED });
    expect(answered.status).toBe(200);
    expect(answered.headers.get("access-control-allow-origin")).toBe(NAMED);
    expect(answered.headers.get("access-control-expose-headers")).toBe("ETag, Retry-After");
    expect(answered.headers.get("access-control-allow-credentials")).toBeNull();
    expect(answered.headers.get("vary")).toContain("Origin");
    // Each named origin is told its own name, never another's or `*`.
    expect((await ask("GET", "/health", { origin: "https://other.example" })).headers.get("access-control-allow-origin")).toBe("https://other.example");
  });

  test("W13 an origin the settings do not name, and a request that names none, are told nothing", async () => {
    for (const headers of [{ origin: "https://elsewhere.example" }, { origin: "null" }, {}] as Record<string, string>[]) {
      const answered = await ask("GET", "/health", headers);
      // SH14: a page of no origin is refused before anything else, unless it carries an app's token.
      expect(answered.status).toBe(headers.origin === "null" ? 403 : 200);
      expect(told(answered)).toEqual([]);
      expect(answered.headers.get("vary")).toContain("Origin");
    }
  });

  test("W13 a failure may be read by a named origin too", async () => {
    const unknown = await ask("GET", "/api/v1/me", { origin: NAMED, authorization: `Bearer atom_${"A".repeat(48)}` });
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toEqual({ error: "token.unknown" });
    expect(unknown.headers.get("access-control-allow-origin")).toBe(NAMED);
    expect(unknown.headers.get("access-control-allow-credentials")).toBeNull();
    expect(unknown.headers.get("vary")).toContain("Origin");
    // And told nothing when its origin is not named.
    expect(told(await ask("GET", "/api/v1/me", { origin: "https://elsewhere.example", authorization: `Bearer atom_${"A".repeat(48)}` }))).toEqual([]);
    const missing = await ask("GET", "/api/v1/nothing-here", { origin: NAMED });
    expect(missing.status).toBe(404);
    expect(missing.headers.get("access-control-allow-origin")).toBe(NAMED);
    expect(missing.headers.get("access-control-allow-credentials")).toBeNull();
  });

  test("W13 a browser's question before a request is answered for a named origin: the methods of the path and the headers it may send", async () => {
    const asked = await ask("OPTIONS", "/api/v1/atoms/some-id", { origin: NAMED, "access-control-request-method": "PATCH", "access-control-request-headers": "authorization, content-type" });
    expect(asked.status).toBe(204);
    expect(asked.headers.get("access-control-allow-origin")).toBe(NAMED);
    expect(asked.headers.get("access-control-allow-methods")!.split(", ").sort()).toEqual(["DELETE", "GET", "PATCH"]);
    expect(asked.headers.get("access-control-allow-headers")).toBe("authorization, content-type, if-match");
    expect(asked.headers.get("access-control-max-age")).toBe("600");
    expect(asked.headers.get("access-control-allow-credentials")).toBeNull();
    // W22: kept by no cache and read as nothing else; it has no body, and so no type.
    expect(asked.headers.get("cache-control")).toBe("no-store");
    expect(asked.headers.get("x-content-type-options")).toBe("nosniff");
    expect(asked.headers.get("vary")).toContain("Origin");
    expect(await asked.text()).toBe("");
    expect(asked.headers.get("content-type")).toBeNull();
    // For an origin the settings do not name, there is no such request.
    const other = await ask("OPTIONS", "/api/v1/atoms/some-id", { origin: "https://elsewhere.example", "access-control-request-method": "PATCH" });
    expect(other.status).toBe(405);
    expect(told(other)).toEqual([]);
    // Nor for a path that is no request.
    expect((await ask("OPTIONS", "/api/v1/nothing-here", { origin: NAMED })).status).toBe(404);
  });

  test("W13 W11 a named origin does not change anything with the cookie", async () => {
    const code = lines.findLast(line => line.startsWith("the setup code: "))!.slice("the setup code: ".length);
    const setup = await ask("POST", "/api/v1/setup", { origin: atom.origin }, { code, name: "admin@atom.test", password: "a long enough password" });
    expect(setup.status).toBe(201);
    const cookie = setup.headers.getSetCookie().find(set => set.startsWith("avioos-session-"))!.split(";")[0]!;
    const { guard } = (await setup.json()) as { guard: string };
    const changed = await ask("POST", "/api/v1/atoms", { origin: NAMED, cookie, "x-atom-guard": guard }, { parent_id: null, doc: { name: "from-the-app", type: "atom.folder" } });
    expect(changed.status).toBe(403);
    expect(await changed.json()).toEqual({ error: "request.forged" });
  });

  test("W13 Atom's own origin is never one of the others: made of the port, Atom does not start with it named", async () => {
    const free = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const port = free.port!;
    free.stop(true);
    const refused = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: String(port), AVIOOS_ORIGINS: `http://localhost:${port}` }), log).catch(error => error);
    expect(refused.code).toBe("settings.invalid");
    expect(refused.message).toContain("own origin");
    // And it let go of the port.
    const after = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: String(port) }), log);
    expect(after.port).toBe(port);
    await after.stop();
  });

  test("W13 an answer to a request Atom does not look at says it differs by Origin too", async () => {
    const misdirected = await fetch(`http://127.0.0.1:${atom.port}/health`, { headers: { host: "elsewhere.example", origin: NAMED } });
    expect(misdirected.status).toBe(421);
    expect(misdirected.headers.get("vary")).toContain("Origin");
    expect(told(misdirected)).toEqual([]);
    const forwarded = await fetch(`http://127.0.0.1:${atom.port}/health`, { headers: { host: `localhost:${atom.port}`, origin: NAMED, "x-forwarded-for": "192.0.2.1" } });
    expect(forwarded.status).toBe(400);
    expect(forwarded.headers.get("vary")).toContain("Origin");
    expect(told(forwarded)).toEqual([]);
  });
});
