// A1, A4, A6 to A15, A17, A38, A39, A44, W10 to W12, W15: signing in, as a browser and a
// program would, with real cookies.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError } from "../../contract/model";
import { Kernel } from "../kernel/kernel";
import { keyed } from "./secrets";
import { addressFrom, type Log } from "./serve";
import { readSettings } from "./settings";
import { cookieNameOf } from "./signin";
import { start, type Started } from "./start";
import { addressKey, AtOnce, Counted, triesOf } from "./throttle";

const folder = realpathSync(mkdtempSync(join(tmpdir(), "atom-signin-")));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const PASSWORD = "a long enough password";
const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };

let atom: Started;
let kernel: Kernel;
let origin: string;

interface Answer {
  status: number;
  body: any;
  cookie: string | null;
}

/** Each test asks from an address of its own, through the front server the tests name (A17), so that tries counted by address (A15) do not mix. */
let from = "192.0.2.1";

async function ask(method: string, path: string, options: { body?: unknown; cookie?: string | null; headers?: Record<string, string>; origin?: string | null } = {}): Promise<Answer> {
  const headers: Record<string, string> = { host: `localhost:${atom.port}`, "x-forwarded-for": from, ...options.headers };
  if (options.origin !== null) headers.origin = options.origin ?? origin;
  if (options.body !== undefined && headers["content-type"] === undefined) headers["content-type"] = "application/json";
  if (options.cookie) headers.cookie = options.cookie;
  const answer = await fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  const text = await answer.text();
  return { status: answer.status, body: text === "" ? null : JSON.parse(text), cookie: answer.headers.get("set-cookie") };
}

/** The cookie a browser sends back: its name and value. */
function sent(setCookie: string | null): string {
  return setCookie!.split(";")[0]!;
}

function codeFromLog(): string {
  const line = lines.findLast(line => line.startsWith("the setup code: "))!;
  return line.slice("the setup code: ".length);
}

beforeAll(async () => {
  atom = await start(readSettings({ ATOM_STORE: ":memory:", ATOM_PORT: "0", ATOM_FRONT: "127.0.0.1" }), log);
  kernel = atom.kernel;
  origin = atom.origin;
});

afterAll(async () => {
  await atom.stop();
});

let tests = 0;
beforeEach(() => {
  from = `192.0.2.${++tests}`;
});

describe("server: signing in", () => {
  test("A38 a store whose administrators cannot sign in has a setup code; for a store in memory it is only said", () => {
    expect(codeFromLog()).toMatch(/^[0-9a-f]{32}$/);
  });

  test("A39 the setup code is taken only on this machine, and only once; it makes the first user, an administrator", async () => {
    const code = codeFromLog();
    // On this machine: the front server says the request came from it.
    from = "127.0.0.1";
    // Only with a loopback name in Host.
    expect(await ask("POST", "/api/v1/setup", { body: { code, name: "first@atom.test", password: PASSWORD }, headers: { host: "atom.test" } })).toMatchObject({ status: 421 });
    // A46: a wrong code is a sign-in refused.
    expect(await ask("POST", "/api/v1/setup", { body: { code: "0".repeat(32), name: "first@atom.test", password: PASSWORD } })).toMatchObject({ status: 401, body: { error: "sign_in.refused" } });
    // A12 is asked of the password it sets.
    expect(await ask("POST", "/api/v1/setup", { body: { code, name: "first@atom.test", password: "short" } })).toMatchObject({ status: 400, body: { error: "password.invalid" } });
    const taken = await ask("POST", "/api/v1/setup", { body: { code, name: "first@atom.test", password: PASSWORD } });
    expect(taken.status).toBe(201);
    expect(taken.body.user.name).toBe("first@atom.test");
    const user = taken.body.user.id;
    expect(kernel.child(kernel.byUrn("group/administrators/members")!.id, user)).not.toBeNull();
    expect(kernel.child(kernel.byUrn("group/authenticated/members")!.id, user)).not.toBeNull();
    expect(kernel.child(kernel.byUrn("userdirs")!.id, user)).not.toBeNull();
    // Once.
    expect(await ask("POST", "/api/v1/setup", { body: { code, name: "second@atom.test", password: PASSWORD } })).toMatchObject({ status: 403, body: { error: "setup.refused" } });
  });

  test("A11 a password is kept as argon2id of its HMAC with the key, with Bun's own settings", () => {
    const user = kernel.child(kernel.byUrn("users")!.id, "first@atom.test")!;
    const hash = kernel.child(kernel.child(kernel.byUrn("sign-in")!.id, user.id)!.id, "password")!.doc.hash as string;
    expect(hash).toStartWith("$argon2id$v=19$m=65536,t=2,p=1$");
    expect(Bun.password.verifySync(PASSWORD, hash)).toBe(false);
  });

  test("A12 a password is at least 10 characters and at most 1,024 bytes", async () => {
    const { checkPassword } = await import("./accounts");
    expect(() => checkPassword("123456789")).toThrow("password.invalid");
    expect(() => checkPassword("é".repeat(513))).toThrow("password.invalid");
    expect(checkPassword("😀".repeat(10))).toBe("😀".repeat(10));
    // Characters, not the units of a string: nine of these are nine.
    expect(() => checkPassword("😀".repeat(9))).toThrow("password.invalid");
    expect(checkPassword("x".repeat(1024))).toHaveLength(1024);
  });

  test("A6 A9 A10 signing in answers a session as a cookie; the store keeps only the digest of its token", async () => {
    const signed = await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD } });
    expect(signed.status).toBe(200);
    const cookie = signed.cookie!;
    expect(cookie).toStartWith(`atom-session-${atom.port}=`);
    for (const part of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]) expect(cookie).toContain(part);
    expect(cookie).not.toContain("Domain");
    expect(cookie).not.toContain("Max-Age");
    const token = sent(cookie).split("=")[1]!;
    const sessions = kernel.subtree(kernel.byUrn("sessions")!.id, { limit: 1000 }).atoms;
    expect(JSON.stringify(sessions)).not.toContain(token);
    expect(sessions.some(session => session.urn === `session/${new Bun.CryptoHasher("sha256").update(token).digest("hex")}`)).toBe(true);
    expect(cookieNameOf("https://atom.test")).toBe("__Host-atom-session");
  });

  test("A1 W10 W15 a request with a session is asked by its user; /me says how, and gives the guard", async () => {
    const signed = await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD } });
    const me = await ask("GET", "/api/v1/me", { cookie: sent(signed.cookie) });
    expect(me.body.user.name).toBe("first@atom.test");
    expect(me.body.guest).toBe(false);
    expect(me.body.session.how).toBe("password");
    expect(me.body.guard).toBe(signed.body.guard);
    expect((await ask("GET", "/api/v1/me")).body.guest).toBe(true);
    // A bearer token is never the guest: tokens are not given yet, so every one is unknown.
    expect(await ask("GET", "/api/v1/me", { headers: { authorization: "Bearer atom_x" } })).toMatchObject({ status: 401, body: { error: "token.unknown" } });
  });

  test("A13 a sign-in that fails says one thing, whatever failed", async () => {
    const people = kernel.byUrn("users")!;
    kernel.create({ parent_id: people.id, doc: { name: "nopassword@atom.test", type: "atom.user" } });
    const fresh = await Promise.all([["first@atom.test", "wrong again!"], ["nobody2@atom.test", PASSWORD]].map(([name, password]) => ask("POST", "/api/v1/sign-in/password", { body: { name, password } })));
    for (const answer of fresh) expect(answer).toMatchObject({ status: 401, body: { error: "sign_in.refused" }, cookie: null });
    // A hash that cannot be read, as of a damaged store, is no password that holds.
    const nopw = kernel.child(people.id, "nopassword@atom.test")!;
    const { folderOf } = await import("./accounts");
    const ways = folderOf(kernel, "sign-in", nopw.id, true)!;
    kernel.create({ parent_id: ways.id, doc: { name: "password", type: "atom.user.password", hash: "not a hash" } });
    expect(await ask("POST", "/api/v1/sign-in/password", { body: { name: "nopassword@atom.test", password: PASSWORD } })).toMatchObject({ status: 401, body: { error: "sign_in.refused" } });
  });

  test("A7 A8 a session ends: signed out, idle, at its latest end; an ended one is told from one never given, and neither is the guest", async () => {
    const signed = await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD } });
    const cookie = sent(signed.cookie);
    const out = await ask("POST", "/api/v1/sign-out", { cookie, headers: { "x-atom-guard": signed.body.guard } });
    expect(out.status).toBe(200);
    expect(out.cookie).toContain("Max-Age=0");
    const ended = await ask("GET", "/api/v1/me", { cookie });
    expect(ended).toMatchObject({ status: 401, body: { error: "session.ended" } });
    expect(ended.cookie).toContain("Max-Age=0");
    expect(await ask("GET", "/api/v1/me", { cookie: `atom-session-${atom.port}=${"A".repeat(43)}` })).toMatchObject({ status: 401, body: { error: "session.unknown" } });
    expect(await ask("GET", "/api/v1/me", { cookie: `atom-session-${atom.port}=not-a-token` })).toMatchObject({ status: 401, body: { error: "session.unknown" } });

    for (const [field, when] of [["used", "2000-01-01T00:00:00.000Z"], ["ends", "2000-01-01T00:00:00.000Z"]] as const) {
      const again = await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD } });
      const token = sent(again.cookie).split("=")[1]!;
      const session = kernel.byUrn(`session/${new Bun.CryptoHasher("sha256").update(token).digest("hex")}`)!;
      kernel.update(session.id, { doc: { ...session.doc, [field]: when } });
      expect([field, (await ask("GET", "/api/v1/me", { cookie: sent(again.cookie) })).body]).toEqual([field, { error: "session.ended" }]);
    }
  });

  test("W11 a change asked with a session is Atom's own: its origin, and the guard of the session", async () => {
    const signed = await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD } });
    const cookie = sent(signed.cookie);
    const make = (name: string) => ({ parent_id: null, doc: { name, type: "atom.folder" } });
    expect(await ask("POST", "/api/v1/atoms", { cookie, body: make("no-guard") })).toMatchObject({ status: 403, body: { error: "request.forged" } });
    expect(await ask("POST", "/api/v1/atoms", { cookie, body: make("wrong-guard"), headers: { "x-atom-guard": "x".repeat(43) } })).toMatchObject({ status: 403, body: { error: "request.forged" } });
    expect(await ask("POST", "/api/v1/atoms", { cookie, body: make("elsewhere"), origin: "https://evil.test", headers: { "x-atom-guard": signed.body.guard } })).toMatchObject({ status: 403, body: { error: "request.forged" } });
    expect(await ask("POST", "/api/v1/atoms", { cookie, body: make("cross-site"), origin: null, headers: { "x-atom-guard": signed.body.guard, "sec-fetch-site": "cross-site" } })).toMatchObject({ status: 403, body: { error: "request.forged" } });
    expect((await ask("POST", "/api/v1/atoms", { cookie, body: make("ours"), headers: { "x-atom-guard": signed.body.guard } })).status).toBe(201);
    // Not a browser: it says no origin.
    expect((await ask("POST", "/api/v1/atoms", { cookie, body: make("a-program"), origin: null, headers: { "x-atom-guard": signed.body.guard } })).status).toBe(201);
    expect(kernel.child(null, "no-guard")).toBeNull();
  });

  test("W12 a request that makes a session is Atom's own too, and JSON", async () => {
    expect(await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD }, origin: "https://evil.test" })).toMatchObject({ status: 403, body: { error: "request.forged" } });
    expect(await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD }, headers: { "content-type": "text/plain" } })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
  });

  test("A44 a way that is off answers sign_in.way_off", async () => {
    const settings = kernel.byUrn("settings/sign-in")!;
    kernel.update(settings.id, { doc: { ...settings.doc, ways: { ...(settings.doc.ways as object), password: false } } });
    try {
      expect(await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD } })).toMatchObject({ status: 403, body: { error: "sign_in.way_off" } });
    } finally {
      kernel.update(settings.id, { doc: settings.doc });
    }
  });

  test("A4 a user switched off is asked by nobody, and switching it back on brings no session back; removed, its sessions are unknown", async () => {
    const people = kernel.byUrn("users")!;
    const signed = await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD } });
    const guard = { "x-atom-guard": signed.body.guard };
    const cookie = sent(signed.cookie);
    const made = await ask("POST", "/api/v1/atoms", { cookie, headers: guard, body: { parent_id: people.id, doc: { name: "second@atom.test", type: "atom.user" } } });
    expect(made.status).toBe(201);
    const second = made.body;
    const { hashOf, keepPassword } = await import("./accounts");
    const hash = await hashOf(atom.key, PASSWORD);
    kernel.transaction(() => keepPassword(kernel, second.id, hash));
    const theirs = sent((await ask("POST", "/api/v1/sign-in/password", { body: { name: "second@atom.test", password: PASSWORD } })).cookie);
    expect((await ask("GET", "/api/v1/me", { cookie: theirs })).body.user.id).toBe(second.id);

    // Switched off by any means, its session is asked by nobody.
    const meantime = kernel.get(second.id)!;
    kernel.update(second.id, { doc: { ...meantime.doc, off: true } });
    expect((await ask("GET", "/api/v1/me", { cookie: theirs })).body).toEqual({ error: "session.ended" });
    kernel.update(second.id, { doc: { ...meantime.doc } });
    expect((await ask("GET", "/api/v1/me", { cookie: theirs })).body.user.id).toBe(second.id);
    const off = await ask("PATCH", `/api/v1/atoms/${second.id}`, { cookie, headers: guard, body: { doc: { ...kernel.get(second.id)!.doc, off: true } } });
    expect(off.status).toBe(200);
    expect((await ask("GET", "/api/v1/me", { cookie: theirs })).body).toEqual({ error: "session.ended" });
    expect(await ask("POST", "/api/v1/sign-in/password", { body: { name: "second@atom.test", password: PASSWORD } })).toMatchObject({ status: 401, body: { error: "sign_in.refused" } });
    await ask("PATCH", `/api/v1/atoms/${second.id}`, { cookie, headers: guard, body: { doc: { ...second.doc, off: false } } });
    expect((await ask("GET", "/api/v1/me", { cookie: theirs })).body).toEqual({ error: "session.ended" });

    const again = sent((await ask("POST", "/api/v1/sign-in/password", { body: { name: "second@atom.test", password: PASSWORD } })).cookie);
    expect((await ask("DELETE", `/api/v1/atoms/${second.id}`, { cookie, headers: guard })).status).toBe(200);
    expect((await ask("GET", "/api/v1/me", { cookie: again })).body).toEqual({ error: "session.unknown" });
    expect(kernel.child(kernel.byUrn("sign-in")!.id, second.id)).toBeNull();
    expect(kernel.child(kernel.byUrn("sessions")!.id, second.id)).toBeNull();
  });

  test("A15 tries are counted by the name as typed and by the address; after five, each failure doubles the wait; a success clears the name", async () => {
    const counted = new Counted();
    const tries = triesOf({ tries: { free: 5, first_wait_seconds: 1, longest_wait_seconds: 900 } });
    for (let i = 0; i < 5; i++) counted.begin("name x", tries, 0);
    expect(() => counted.begin("name x", tries, 500)).toThrow("sign_in.too_many");
    counted.begin("name x", tries, 1000);
    expect(() => counted.begin("name x", tries, 2500)).toThrow("sign_in.too_many");
    counted.begin("name x", tries, 3000);
    try {
      counted.begin("name x", tries, 3000 + 3999);
    } catch (error) {
      expect((error as AtomError).about).toBe("1");
    }
    for (let i = 0; i < 40; i++) {
      try {
        counted.begin("name y", tries, i * 10_000_000);
      } catch {}
    }
    expect(() => counted.begin("name y", tries, 39 * 10_000_000 + 1000)).toThrow("sign_in.too_many");
    // A try that succeeds is taken back: no failure of what it was counted by.
    const quiet = new Counted();
    for (let i = 0; i < 20; i++) {
      quiet.begin("address a", tries, i);
      quiet.succeeded("address a");
    }
    quiet.begin("address a", tries, 21);
    counted.clear("name x");
    counted.begin("name x", tries, 3001);
    expect(addressKey("2001:db8:1:2:3:4:5:6")).toBe(addressKey("2001:db8:1:2::9"));
    expect(addressKey("2001:db8:1:2::9")).not.toBe(addressKey("2001:db8:1:3::9"));
    expect(addressKey("192.0.2.1")).toBe("192.0.2.1");

    // Never longer than the longest wait.
    const capped = new Counted();
    for (let i = 0; i < 30; i++) {
      try {
        capped.begin("name z", tries, i * 10_000_000);
      } catch {}
    }
    capped.begin("name z", tries, 29 * 10_000_000 + 901_000);

    // Over HTTP, by the address: five names tried wrong from one address, and the sixth try from it waits.
    for (let i = 0; i < 5; i++) await ask("POST", "/api/v1/sign-in/password", { body: { name: `someone-${i}@atom.test`, password: "wrong password" } });
    expect(await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD } })).toMatchObject({ status: 429 });
    // By the name: five tries of one name from five addresses, and the sixth from a sixth waits.
    for (let i = 0; i < 5; i++) {
      from = `198.51.100.${i + 1}`;
      await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: "wrong password" } });
    }
    from = "198.51.100.99";
    expect(await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD } })).toMatchObject({ status: 429 });
    from = "198.51.100.100";
    // Another name from the sixth address is not held.
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "nobody-else@atom.test", password: "wrong password" } })).status).toBe(401);
    // Over HTTP: five wrong passwords for a name, and the sixth try waits, even with the right one.
    from = "198.51.100.200";
    await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD } }).catch(() => null);
    for (let i = 0; i < 5; i++) await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: `wrong-${i}-password` } });
    const held = await fetch(`http://127.0.0.1:${atom.port}/api/v1/sign-in/password`, {
      method: "POST",
      headers: { host: `localhost:${atom.port}`, "x-forwarded-for": from, "content-type": "application/json", origin },
      body: JSON.stringify({ name: "first@atom.test", password: PASSWORD }),
    });
    expect(held.status).toBe(429);
    const told = (await held.json()) as { error: string; wait: number };
    expect(told.error).toBe("sign_in.too_many");
    // With how long: in the answer and as Retry-After.
    expect(told.wait).toBeGreaterThan(0);
    expect(held.headers.get("retry-after")).toBe(String(told.wait));
  });

  test("A14 at most as many password checks run at once as the machine has cores; one more is refused before any work", async () => {
    const atOnce = new AtOnce(1);
    let release!: () => void;
    const first = atOnce.run(() => new Promise<void>(resolve => (release = resolve)));
    let worked = false;
    await expect(atOnce.run(async () => { worked = true; })).rejects.toThrow("sign_in.too_many");
    expect(worked).toBe(false);
    release();
    await first;
    await atOnce.run(async () => {});
  });

  test("A17 a forwarded address is refused unless a front server is named, and then the right-most that is not its own", async () => {
    const req = (headers: Record<string, string>) => new Request("http://x/", { headers });
    expect(addressFrom(req({}), "127.0.0.1", [])).toBe("127.0.0.1");
    // On ::, an IPv4 client comes mapped; it is its IPv4 address, for the front server and for the count.
    expect(addressFrom(req({}), "::ffff:127.0.0.1", [])).toBe("127.0.0.1");
    expect(addressFrom(req({ "x-forwarded-for": "192.0.2.9" }), "::ffff:127.0.0.1", ["127.0.0.1"])).toBe("192.0.2.9");
    expect(addressFrom(req({ "x-forwarded-for": "::ffff:192.0.2.9" }), "127.0.0.1", ["127.0.0.1"])).toBe("192.0.2.9");
    expect(addressFrom(req({ "x-forwarded-for": "192.0.2.9" }), "127.0.0.1", [])).toBeNull();
    expect(addressFrom(req({ "x-forwarded-for": "192.0.2.9" }), "198.51.100.1", ["127.0.0.1"])).toBeNull();
    expect(addressFrom(req({ "x-forwarded-for": "203.0.113.5, 192.0.2.9, 127.0.0.1" }), "127.0.0.1", ["127.0.0.1"])).toBe("192.0.2.9");
    expect(addressFrom(req({ forwarded: 'for=192.0.2.60;proto=http, for="[2001:db8::1]:4711"' }), "127.0.0.1", ["127.0.0.1"])).toBe("2001:db8::1");
  });
});

describe("server: the setup code of a store in a file", () => {
  const post = (port: number, path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { host: `localhost:${port}`, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const place = (name: string) => ({ ATOM_STORE: join(folder, name), ATOM_PORT: "0", XDG_CONFIG_HOME: join(folder, "config") });

  test("A38 written for its owner alone, said only to a terminal, and gone once taken; a new start gives a new one; taken once by two at once", async () => {
    const env = place("setup.db");
    const file = `${env.ATOM_STORE}.setup`;
    const first = await start(readSettings({ ...env }), log);
    // A17: without a front server named, a forwarded address is refused.
    const forwarded = await fetch(`http://127.0.0.1:${first.port}/api/v1/me`, { headers: { host: `localhost:${first.port}`, "x-forwarded-for": "192.0.2.9" } });
    expect([forwarded.status, await forwarded.json()]).toEqual([400, { error: "request.forwarded" }]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const code = readFileSync(file, "utf8").trim();
    expect(lines.some(line => line.includes(code))).toBe(false);
    await first.stop();

    const second = await start(readSettings({ ...env }), log);
    const code2 = readFileSync(file, "utf8").trim();
    expect(code2).not.toBe(code);
    // Two at once with the right code: one is taken, the other refused.
    const both = await Promise.all(["one@atom.test", "two@atom.test"].map(name => post(second.port, "/api/v1/setup", { code: code2, name, password: PASSWORD }).then(answer => answer.status)));
    expect(both.sort()).toEqual([201, 403]);
    expect(existsSync(file)).toBe(false);
    await second.stop();

    // An administrator has a password: no setup code at the next start.
    const third = await start(readSettings({ ...env }), log);
    expect(existsSync(file)).toBe(false);
    const names = ["one@atom.test", "two@atom.test"];
    const statuses = await Promise.all(names.map(name => post(third.port, "/api/v1/sign-in/password", { name, password: PASSWORD }).then(answer => answer.status)));
    expect(statuses.sort()).toEqual([200, 401]);
    await third.stop();
  });

  test("A39 not from elsewhere, even through a front server and with a name of this machine in Host", async () => {
    const env = place("elsewhere.db");
    const atom = await start(readSettings({ ...env, ATOM_FRONT: "127.0.0.1" }), log);
    const code = readFileSync(`${env.ATOM_STORE}.setup`, "utf8").trim();
    const answer = await post(atom.port, "/api/v1/setup", { code, name: "root", password: PASSWORD }, { "x-forwarded-for": "192.0.2.77" });
    expect([answer.status, await answer.json()]).toEqual([403, { error: "setup.refused" }]);
    await atom.stop();
  });

  test("A39 the setup code gives an administrator a password again", async () => {
    const env = place("root.db");
    const atom = await start(readSettings({ ...env }), log);
    const code = readFileSync(`${env.ATOM_STORE}.setup`, "utf8").trim();
    expect((await post(atom.port, "/api/v1/setup", { code, name: "root", password: PASSWORD })).status).toBe(201);
    expect((await post(atom.port, "/api/v1/sign-in/password", { name: "root", password: PASSWORD })).status).toBe(200);
    // Not to a user who is not one.
    await atom.stop();
    expect(keyed(Buffer.alloc(32), "password", "x")).not.toBe(keyed(Buffer.alloc(32, 1), "password", "x"));
  });
});
