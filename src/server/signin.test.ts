// A1, A4, A6 to A15, A17, A38, A39, A44, A55, W10 to W12, W15: signing in, as a browser and a
// program would, with real cookies.

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { availableParallelism } from "node:os";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomError } from "../../contract/model";
import { Kernel } from "../kernel/kernel";
import { keyed } from "./secrets";
import { addressFrom, type Log } from "./serve";
import { testSettings } from "./testing/settings";
import { cookieNameOf, markCookieOf } from "./signin/gate";
import { recoveryStamp } from "./signin/setup";
import { start, type Started } from "./start";
import { addressKey, AtOnce, COUNTED_AT_MOST, Counted, triesOf } from "./throttle";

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
  /** A16: the browser's mark, when the answer gives one. */
  mark: string | null;
}

/** Each test asks from an address of its own, through the front server the tests name (A17), so that tries counted by address (A15) do not mix. */
let from = "127.0.2.1";

async function ask(method: string, path: string, options: { body?: unknown; cookie?: string | null; headers?: Record<string, string>; origin?: string | null } = {}): Promise<Answer> {
  const headers: Record<string, string> = { host: `localhost:${atom.port}`, "x-forwarded-for": from, ...options.headers };
  if (options.origin !== null) headers.origin = options.origin ?? origin;
  if (options.body !== undefined && headers["content-type"] === undefined) headers["content-type"] = "application/json";
  if (options.cookie) headers.cookie = options.cookie;
  const answer = await fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  const text = await answer.text();
  return { status: answer.status, body: text === "" ? null : JSON.parse(text), cookie: answer.headers.getSetCookie().filter(set => !/^(__Host-)?avioos-known/.test(set)).join(", ") || null, mark: answer.headers.getSetCookie().find(set => /^(__Host-)?avioos-known/.test(set)) ?? null };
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
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_FRONT: "127.0.0.1" }), log);
  kernel = atom.kernel;
  origin = atom.origin;
});

afterAll(async () => {
  await atom.stop();
});

let tests = 0;
beforeEach(() => {
  from = `127.0.2.${++tests}`;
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
    // A16: setting up is a sign-in, and marks the browser.
    expect(taken.mark).toStartWith(`avioos-known-${atom.port}=`);
    const user = taken.body.user.id;
    expect(await kernel.child((await kernel.byUrn("group/administrators/members"))!.id, user)).not.toBeNull();
    expect(await kernel.child((await kernel.byUrn("group/authenticated/members"))!.id, user)).not.toBeNull();
    expect(await kernel.child((await kernel.byUrn("userdirs"))!.id, user)).not.toBeNull();
    // Once.
    expect(await ask("POST", "/api/v1/setup", { body: { code, name: "second@atom.test", password: PASSWORD } })).toMatchObject({ status: 403, body: { error: "setup.refused" } });
  });

  test("A11 a password is kept as argon2id of its HMAC with the key, with Bun's own settings", async () => {
    const user = (await kernel.child((await kernel.byUrn("users"))!.id, "first@atom.test"))!;
    const hash = (await kernel.child((await kernel.child((await kernel.byUrn("sign-in"))!.id, user.id))!.id, "password"))!.doc.hash as string;
    expect(hash).toStartWith("$argon2id$v=19$m=65536,t=2,p=1$");
    expect(Bun.password.verifySync(PASSWORD, hash)).toBe(false);
  });

  test("A12 a password is at least 10 characters and at most 1,024 bytes", async () => {
    const { checkPassword } = await import("./store/passwords");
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
    expect(cookie).toStartWith(`avioos-session-${atom.port}=`);
    for (const part of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]) expect(cookie).toContain(part);
    expect(cookie).not.toContain("Domain");
    expect(cookie).not.toContain("Max-Age");
    const token = sent(cookie).split("=")[1]!;
    const sessions = (await kernel.subtree((await kernel.byUrn("sessions"))!.id, { limit: 1000 })).atoms;
    expect(JSON.stringify(sessions)).not.toContain(token);
    expect(sessions.some(session => session.urn === `session/${new Bun.CryptoHasher("sha256").update(token).digest("hex")}`)).toBe(true);
    expect(cookieNameOf("https://atom.test")).toBe("__Host-avioos-session");
    // A16: and the browser's mark, named as the session is.
    expect(markCookieOf({ cookie: cookieNameOf("https://atom.test") })).toBe("__Host-avioos-known");
    expect(signed.mark).toStartWith(`avioos-known-${atom.port}=`);
  });

  test("A1 W10 W15 a request with a session is asked by its user; /me says how, and gives the guard", async () => {
    const signed = await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD } });
    const me = await ask("GET", "/api/v1/me", { cookie: sent(signed.cookie) });
    expect(me.body.user.name).toBe("first@atom.test");
    expect(me.body.guest).toBe(false);
    expect(me.body.session.how).toBe("password");
    expect(me.body.guard).toBe(signed.body.guard);
    // W15: one's own directory, the atom.user.directory directly under user.directories named by one's id.
    const own = (await kernel.child((await kernel.byUrn("userdirs"))!.id, me.body.user.id))!;
    expect([own.type, me.body.directory]).toEqual(["atom.user.directory", own.id]);
    const guest = (await ask("GET", "/api/v1/me")).body;
    expect([guest.guest, guest.directory]).toEqual([true, null]);
    // Put away (A49), and a plain folder made in its place: none.
    await kernel.update(own.id, { doc: { ...own.doc, name: `${own.name}-away` } });
    const stand = await kernel.create({ parent_id: (await kernel.byUrn("userdirs"))!.id, doc: { name: me.body.user.id, type: "atom.folder" } });
    expect((await ask("GET", "/api/v1/me", { cookie: sent(signed.cookie) })).body.directory).toBe(null);
    await kernel.remove(stand.id);
    await kernel.update(own.id, { doc: { ...(await kernel.get(own.id))!.doc, name: own.name } });
    expect((await ask("GET", "/api/v1/me", { cookie: sent(signed.cookie) })).body.directory).toBe(own.id);
    // A bearer token is never the guest: one Atom never gave is unknown.
    expect(await ask("GET", "/api/v1/me", { headers: { authorization: "Bearer atom_x" } })).toMatchObject({ status: 401, body: { error: "token.unknown" } });
  });

  test("A13 a sign-in that fails says one thing, whatever failed", async () => {
    const people = (await kernel.byUrn("users"))!;
    await kernel.create({ parent_id: people.id, doc: { name: "nopassword@atom.test", type: "atom.user" } });
    const fresh = await Promise.all([["first@atom.test", "wrong again!"], ["nobody2@atom.test", PASSWORD]].map(([name, password]) => ask("POST", "/api/v1/sign-in/password", { body: { name, password } })));
    for (const answer of fresh) expect(answer).toMatchObject({ status: 401, body: { error: "sign_in.refused" }, cookie: null });
    // A hash that cannot be read, as of a damaged store, is no password that holds.
    const nopw = (await kernel.child(people.id, "nopassword@atom.test"))!;
    const { folderOf } = await import("./store/folders");
    const ways = (await folderOf(kernel, "sign-in", nopw.id, true))!;
    await kernel.create({ parent_id: ways.id, doc: { name: "password", type: "atom.user.password", hash: "not a hash" } });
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
    expect(await ask("GET", "/api/v1/me", { cookie: `avioos-session-${atom.port}=${"A".repeat(43)}` })).toMatchObject({ status: 401, body: { error: "session.unknown" } });
    expect(await ask("GET", "/api/v1/me", { cookie: `avioos-session-${atom.port}=not-a-token` })).toMatchObject({ status: 401, body: { error: "session.unknown" } });

    for (const [field, when] of [["used", "2000-01-01T00:00:00.000Z"], ["ends", "2000-01-01T00:00:00.000Z"]] as const) {
      const again = await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD } });
      const token = sent(again.cookie).split("=")[1]!;
      const session = (await kernel.byUrn(`session/${new Bun.CryptoHasher("sha256").update(token).digest("hex")}`))!;
      await kernel.update(session.id, { doc: { ...session.doc, [field]: when } });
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
    expect(await kernel.child(null, "no-guard")).toBeNull();
  });

  test("W12 a request that makes a session is Atom's own too, and JSON", async () => {
    expect(await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD }, origin: "https://evil.test" })).toMatchObject({ status: 403, body: { error: "request.forged" } });
    expect(await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD }, headers: { "content-type": "text/plain" } })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
  });

  test("A44 a way that is off answers sign_in.way_off", async () => {
    const settings = (await kernel.byUrn("settings/sign-in"))!;
    await kernel.update(settings.id, { doc: { ...settings.doc, ways: { ...(settings.doc.ways as object), password: false } } });
    try {
      expect(await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD } })).toMatchObject({ status: 403, body: { error: "sign_in.way_off" } });
    } finally {
      await kernel.update(settings.id, { doc: settings.doc });
    }
  });

  test("A4 a user switched off is asked by nobody, and switching it back on brings no session back; removed, its sessions are unknown", async () => {
    const people = (await kernel.byUrn("users"))!;
    const signed = await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD } });
    const guard = { "x-atom-guard": signed.body.guard };
    const cookie = sent(signed.cookie);
    const made = await ask("POST", "/api/v1/atoms", { cookie, headers: guard, body: { parent_id: people.id, doc: { name: "second@atom.test", type: "atom.user" } } });
    expect(made.status).toBe(201);
    const second = made.body;
    const { hashOf, keepPassword } = await import("./store/passwords");
    const hash = await hashOf(atom.key, PASSWORD);
    await kernel.transaction(tx => keepPassword(tx, second.id, hash));
    const theirs = sent((await ask("POST", "/api/v1/sign-in/password", { body: { name: "second@atom.test", password: PASSWORD } })).cookie);
    expect((await ask("GET", "/api/v1/me", { cookie: theirs })).body.user.id).toBe(second.id);

    // Switched off by any means, its session is asked by nobody.
    const meantime = (await kernel.get(second.id))!;
    await kernel.update(second.id, { doc: { ...meantime.doc, off: true } });
    expect((await ask("GET", "/api/v1/me", { cookie: theirs })).body).toEqual({ error: "session.ended" });
    await kernel.update(second.id, { doc: { ...meantime.doc } });
    // Switched back on, it stays ended.
    expect((await ask("GET", "/api/v1/me", { cookie: theirs })).body).toEqual({ error: "session.ended" });
    const theirsAgain = sent((await ask("POST", "/api/v1/sign-in/password", { body: { name: "second@atom.test", password: PASSWORD } })).cookie);
    expect((await ask("GET", "/api/v1/me", { cookie: theirsAgain })).body.user.id).toBe(second.id);
    const off = await ask("PATCH", `/api/v1/atoms/${second.id}`, { cookie, headers: guard, body: { doc: { ...(await kernel.get(second.id))!.doc, off: true } } });
    expect(off.status).toBe(200);
    // At once: ended in the store before anyone asks with it.
    const theirSessions = (await kernel.children((await kernel.child((await kernel.byUrn("sessions"))!.id, second.id))!.id, { limit: 1000 })).atoms;
    expect(theirSessions.every(session => typeof session.doc.ended === "string")).toBe(true);
    expect((await ask("GET", "/api/v1/me", { cookie: theirsAgain })).body).toEqual({ error: "session.ended" });
    expect(await ask("POST", "/api/v1/sign-in/password", { body: { name: "second@atom.test", password: PASSWORD } })).toMatchObject({ status: 401, body: { error: "sign_in.refused" } });
    await ask("PATCH", `/api/v1/atoms/${second.id}`, { cookie, headers: guard, body: { doc: { ...second.doc, off: false } } });
    expect((await ask("GET", "/api/v1/me", { cookie: theirsAgain })).body).toEqual({ error: "session.ended" });
    // Switched off while its password is checked: no session is made.
    const now = (await kernel.get(second.id))!;
    const verify = Bun.password.verify;
    const racing = spyOn(Bun.password, "verify").mockImplementation(async (password, hash) => {
      await kernel.update(second.id, { doc: { ...now.doc, off: true } });
      return verify(password, hash);
    });
    try {
      expect(await ask("POST", "/api/v1/sign-in/password", { body: { name: "second@atom.test", password: PASSWORD } })).toMatchObject({ status: 401, body: { error: "sign_in.refused" }, cookie: null });
    } finally {
      racing.mockRestore();
      await kernel.update(second.id, { doc: { ...now.doc } });
    }

    const again = sent((await ask("POST", "/api/v1/sign-in/password", { body: { name: "second@atom.test", password: PASSWORD } })).cookie);
    expect((await ask("DELETE", `/api/v1/atoms/${second.id}`, { cookie, headers: guard })).status).toBe(200);
    expect((await ask("GET", "/api/v1/me", { cookie: again })).body).toEqual({ error: "session.unknown" });
    expect(await kernel.child((await kernel.byUrn("sign-in"))!.id, second.id)).toBeNull();
    expect(await kernel.child((await kernel.byUrn("sessions"))!.id, second.id)).toBeNull();
  });

  test("A13 the password function runs once whatever fails: no user, no password, switched off, a wrong password", async () => {
    const people = (await kernel.byUrn("users"))!;
    const off = await kernel.create({ parent_id: people.id, doc: { name: "off@atom.test", type: "atom.user", off: true } });
    const { hashOf, keepPassword } = await import("./store/passwords");
    const hash = await hashOf(atom.key, PASSWORD);
    await kernel.transaction(tx => keepPassword(tx, off.id, hash));
    const verify = spyOn(Bun.password, "verify");
    try {
      for (const [name, password] of [["nobody-at-all@atom.test", PASSWORD], ["nopassword@atom.test", PASSWORD], ["off@atom.test", PASSWORD], ["first@atom.test", "not the password"]]) {
        from = `127.0.3.${100 + verify.mock.calls.length}`;
        const before = verify.mock.calls.length;
        expect(await ask("POST", "/api/v1/sign-in/password", { body: { name, password } })).toMatchObject({ status: 401, body: { error: "sign_in.refused" } });
        expect([name, verify.mock.calls.length - before]).toEqual([name, 1]);
      }
    } finally {
      verify.mockRestore();
    }
  });

  test("A11 the hash is of the HMAC with this installation's key, and one made otherwise is made again", async () => {
    const user = (await kernel.child((await kernel.byUrn("users"))!.id, "first@atom.test"))!;
    const ways = (await kernel.child((await kernel.byUrn("sign-in"))!.id, user.id))!;
    const password = (await kernel.child(ways.id, "password"))!;
    const hash = password.doc.hash as string;
    expect(await Bun.password.verify(keyed(atom.key, "password", PASSWORD), hash)).toBe(true);
    expect(await Bun.password.verify(keyed(Buffer.alloc(32), "password", PASSWORD), hash)).toBe(false);
    // Made with other settings: made again at the next sign-in that succeeds.
    const weaker = await Bun.password.hash(keyed(atom.key, "password", PASSWORD), { algorithm: "argon2id", memoryCost: 19456, timeCost: 2 });
    await kernel.update(password.id, { doc: { ...password.doc, hash: weaker } });
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD } })).status).toBe(200);
    expect((await kernel.get(password.id))!.doc.hash).toStartWith("$argon2id$v=19$m=65536,t=2,p=1$");
  });

  test("A7 the idle time and the latest end are the settings'", async () => {
    const settings = (await kernel.byUrn("settings/sign-in"))!;
    await kernel.update(settings.id, { doc: { ...settings.doc, session: { idle_days: 1, latest_days: 2 } } });
    try {
      const signed = await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD } });
      const ends = Date.parse(signed.body.ends);
      expect(Math.abs(ends - (Date.now() + 2 * 86_400_000))).toBeLessThan(60_000);
      const token = sent(signed.cookie).split("=")[1]!;
      const session = (await kernel.byUrn(`session/${new Bun.CryptoHasher("sha256").update(token).digest("hex")}`))!;
      // Used a day and a half ago: idle past one day, though not past fourteen.
      await kernel.update(session.id, { doc: { ...session.doc, used: new Date(Date.now() - 1.5 * 86_400_000).toISOString() } });
      expect((await ask("GET", "/api/v1/me", { cookie: sent(signed.cookie) })).body).toEqual({ error: "session.ended" });
    } finally {
      await kernel.update(settings.id, { doc: settings.doc });
    }
  });

  test("A10 on this machine, Atom says that other servers on localhost receive the cookie", () => {
    expect(lines.some(line => line.startsWith(`the session cookie is avioos-session-${atom.port}: other servers on localhost receive it`))).toBe(true);
  });

  test("W10 W18 a session that ended is not the guest for the requests about atoms either; session/ and token/ are Atom's urns", async () => {
    const signed = await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD } });
    const cookie = sent(signed.cookie);
    const guard = { "x-atom-guard": signed.body.guard };
    for (const urn of ["session/abc", "token/abc"]) {
      expect(await ask("POST", "/api/v1/atoms", { cookie, headers: guard, body: { parent_id: null, doc: { name: urn.replace("/", "-"), type: "atom.folder" }, urn } })).toMatchObject({ status: 400, body: { error: "atom.urn_invalid" } });
    }
    await ask("POST", "/api/v1/sign-out", { cookie, headers: guard });
    expect(await ask("GET", `/api/v1/atoms/${(await kernel.byUrn("users"))!.id}`, { cookie })).toMatchObject({ status: 401, body: { error: "session.ended" } });
    // Who asks is found before what is asked: a body that is not JSON, with an ended session, is the session's answer.
    expect(await ask("POST", "/api/v1/atoms", { cookie, headers: { ...guard, "content-type": "text/plain" }, body: "x" })).toMatchObject({ status: 401, body: { error: "session.ended" } });
    const unknown = await ask("GET", "/api/v1/roots", { cookie: `avioos-session-${atom.port}=${"B".repeat(43)}` });
    expect(unknown).toMatchObject({ status: 401, body: { error: "session.unknown" } });
    expect(unknown.cookie).toContain("Max-Age=0");
    // A1: only a bearer token is a token.
    expect((await ask("GET", "/api/v1/me", { headers: { authorization: "Basic eDp5" } })).body.guest).toBe(true);
  });

  test("A6 a session is only what lies in a user's folder under sessions", async () => {
    const token = "C".repeat(43);
    const digest = new Bun.CryptoHasher("sha256").update(token).digest("hex");
    const first = (await kernel.child((await kernel.byUrn("users"))!.id, "first@atom.test"))!;
    const elsewhere = await kernel.create({ parent_id: null, doc: { name: first.id, type: "atom.folder" } });
    await kernel.create({ parent_id: elsewhere.id, doc: { name: "fake", type: "atom.user.session", began: new Date().toISOString(), used: new Date().toISOString(), ends: new Date(Date.now() + 86_400_000).toISOString(), how: "password" }, urn: `session/${digest}` });
    expect((await ask("GET", "/api/v1/me", { cookie: `avioos-session-${atom.port}=${token}` })).body).toEqual({ error: "session.unknown" });
    await kernel.remove(elsewhere.id);
  });

  test("A14 the server checks as many passwords at once as the machine has cores, and a sign-in goes through that", async () => {
    expect(atom.gate.atOnce.most).toBe(availableParallelism());
    const cores = atom.gate.atOnce;
    atom.gate.atOnce = new AtOnce(0);
    try {
      expect(await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD } })).toMatchObject({ status: 429, body: { error: "sign_in.too_many" } });
    } finally {
      atom.gate.atOnce = cores;
    }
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

    // At most so many counted: past that, what was tried longest ago is forgotten first.
    const full = new Counted();
    for (let i = 0; i < 5; i++) full.begin("name first", tries, 0);
    expect(() => full.begin("name first", tries, 10)).toThrow("sign_in.too_many");
    for (let i = 0; i < COUNTED_AT_MOST; i++) full.begin(`name ${i}`, tries, 20);
    full.begin("name first", tries, 30);
    // Never longer than the longest wait.
    const capped = new Counted();
    for (let i = 0; i < 30; i++) {
      try {
        capped.begin("name z", tries, i * 10_000_000);
      } catch {}
    }
    capped.begin("name z", tries, 29 * 10_000_000 + 901_000);

    // A success is no failure of the address, and does not clear what failed from it.
    from = "127.51.100.150";
    for (let i = 0; i < 4; i++) await ask("POST", "/api/v1/sign-in/password", { body: { name: `four-${i}@atom.test`, password: "wrong password" } });
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD } })).status).toBe(200);
    await ask("POST", "/api/v1/sign-in/password", { body: { name: "four-9@atom.test", password: "wrong password" } });
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "four-10@atom.test", password: "wrong password" } })).status).toBe(429);
    // Over HTTP, by the address: five names tried wrong from one address, and the sixth try from it waits.
    for (let i = 0; i < 5; i++) await ask("POST", "/api/v1/sign-in/password", { body: { name: `someone-${i}@atom.test`, password: "wrong password" } });
    expect(await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD } })).toMatchObject({ status: 429 });
    // By the name: five tries of one name from five addresses, and the sixth from a sixth waits.
    for (let i = 0; i < 5; i++) {
      from = `127.51.100.${i + 1}`;
      await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: "wrong password" } });
    }
    from = "127.51.100.99";
    expect(await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password: PASSWORD } })).toMatchObject({ status: 429 });
    from = "127.51.100.100";
    // Another name from the sixth address is not held.
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "nobody-else@atom.test", password: "wrong password" } })).status).toBe(401);
    // Over HTTP: five wrong passwords for a name, and the sixth try waits, even with the right one.
    from = "127.51.100.200";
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

  test("A15 over TLS from elsewhere, an IPv6 address is counted by its /64", async () => {
    const fixtures = join(import.meta.dir, "fixtures");
    const tls = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_FRONT: "127.0.0.1", AVIOOS_CERT: join(fixtures, "localhost.cert.pem"), AVIOOS_CERT_KEY: join(fixtures, "localhost.key.pem") }), log);
    const attempt = (address: string, name: string) =>
      fetch(`https://127.0.0.1:${tls.port}/api/v1/sign-in/password`, {
        method: "POST",
        headers: { host: `localhost:${tls.port}`, "content-type": "application/json", "x-forwarded-for": address },
        body: JSON.stringify({ name, password: "wrong password" }),
        tls: { rejectUnauthorized: false },
      }).then(answer => answer.status);
    for (let i = 0; i < 5; i++) expect(await attempt(`2001:db8:1:2::${i + 1}`, `six-${i}@atom.test`)).toBe(401);
    expect(await attempt("2001:db8:1:2::99", "six-9@atom.test")).toBe(429);
    expect(await attempt("2001:db8:1:3::1", "six-9@atom.test")).toBe(401);
    await tls.stop();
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
    expect(addressFrom(req({ "x-forwarded-for": "192.0.2.9" }), "127.51.100.1", ["127.0.0.1"])).toBeNull();
    expect(addressFrom(req({ "x-forwarded-for": "203.0.113.5, 192.0.2.9, 127.0.0.1" }), "127.0.0.1", ["127.0.0.1"])).toBe("192.0.2.9");
    // From a front server, X-Forwarded-For alone: Forwarded and X-Real-IP, which a front can leave as the client wrote them, are not read.
    expect(addressFrom(req({ forwarded: "for=192.0.2.60" }), "127.0.0.1", ["127.0.0.1"])).toBe("127.0.0.1");
    expect(addressFrom(req({ "x-real-ip": "203.0.113.9", "x-forwarded-for": "127.51.100.1, 192.0.2.5" }), "127.0.0.1", ["127.0.0.1"])).toBe("192.0.2.5");
    // From no front server, any of them is refused.
    expect(addressFrom(req({ "x-real-ip": "203.0.113.9" }), "127.0.0.1", [])).toBeNull();
    expect(addressFrom(req({ forwarded: "for=192.0.2.60" }), "127.0.0.1", [])).toBeNull();
  });
});

describe("server: the setup code of a store in a file", () => {
  const post = (port: number, path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { host: `localhost:${port}`, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const place = (name: string) => ({ AVIOOS_STORE: join(folder, name), AVIOOS_PORT: "0", XDG_CONFIG_HOME: join(folder, "config") });

  test("A38 written for its owner alone, said only to a terminal, and gone once taken; a new start gives a new one; taken once by two at once", async () => {
    const env = place("setup.db");
    const file = `${env.AVIOOS_STORE}.setup`;
    const first = await start(testSettings({ ...env }), log, { terminal: false });
    // A17: without a front server named, a forwarded address is refused.
    const forwarded = await fetch(`http://127.0.0.1:${first.port}/api/v1/me`, { headers: { host: `localhost:${first.port}`, "x-forwarded-for": "192.0.2.9" } });
    expect([forwarded.status, await forwarded.json()]).toEqual([400, { error: "request.forwarded" }]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const code = readFileSync(file, "utf8").trim();
    expect(lines.some(line => line.includes(code))).toBe(false);
    await first.stop();

    const second = await start(testSettings({ ...env }), log, { terminal: false });
    const code2 = readFileSync(file, "utf8").trim();
    expect(code2).not.toBe(code);
    // Two at once with the right code: one is taken, the other refused.
    const both = await Promise.all(["one@atom.test", "two@atom.test"].map(name => post(second.port, "/api/v1/setup", { code: code2, name, password: PASSWORD }).then(answer => answer.status)));
    expect(both.sort()).toEqual([201, 403]);
    expect(existsSync(file)).toBe(false);
    await second.stop();

    // An administrator has a password: no setup code at the next start.
    const third = await start(testSettings({ ...env }), log, { terminal: false });
    expect(existsSync(file)).toBe(false);
    const names = ["one@atom.test", "two@atom.test"];
    const statuses = await Promise.all(names.map(name => post(third.port, "/api/v1/sign-in/password", { name, password: PASSWORD }).then(answer => answer.status)));
    expect(statuses.sort()).toEqual([200, 401]);
    await third.stop();
  });

  test("A39 not from elsewhere, even through a front server and with a name of this machine in Host", async () => {
    // Over TLS, where A43 does not turn the setup code off: still only from this machine.
    const env = place("elsewhere.db");
    const fixtures = join(import.meta.dir, "fixtures");
    const atom = await start(testSettings({ ...env, AVIOOS_FRONT: "127.0.0.1", AVIOOS_CERT: join(fixtures, "localhost.cert.pem"), AVIOOS_CERT_KEY: join(fixtures, "localhost.key.pem") }), log, { terminal: false });
    const code = readFileSync(`${env.AVIOOS_STORE}.setup`, "utf8").trim();
    const answer = await fetch(`https://127.0.0.1:${atom.port}/api/v1/setup`, {
      method: "POST",
      headers: { host: `localhost:${atom.port}`, "content-type": "application/json", "x-forwarded-for": "192.0.2.77" },
      body: JSON.stringify({ code, name: "root", password: PASSWORD }),
      tls: { rejectUnauthorized: false },
    });
    expect([answer.status, await answer.json()]).toEqual([403, { error: "setup.refused" }]);
    await atom.stop();
  });

  test("A38 A39 the code is good for an hour, said to a terminal; its tries count; a loopback name in Host; not for a user who is not an administrator", async () => {
    const env = place("rules.db");
    const atom = await start(testSettings({ ...env, AVIOOS_HOSTS: "atom.test" }), log, { terminal: true });
    const code = readFileSync(`${env.AVIOOS_STORE}.setup`, "utf8").trim();
    expect(lines.some(line => line === `the setup code: ${code}`)).toBe(true);
    expect(Math.abs(atom.gate.setup!.until - (Date.now() + 3_600_000))).toBeLessThan(60_000);
    // Past its hour, it is taken by nobody.
    const until = atom.gate.setup!.until;
    atom.gate.setup!.until = Date.now() - 1;
    const late = await post(atom.port, "/api/v1/setup", { code, name: "root", password: PASSWORD });
    expect([late.status, await late.json()]).toEqual([403, { error: "setup.refused" }]);
    atom.gate.setup!.until = until;
    // A name the settings give is answered (A41), and is not a loopback name: setup refused.
    const named = await post(atom.port, "/api/v1/setup", { code, name: "root", password: PASSWORD }, { host: "atom.test" });
    expect([named.status, await named.json()]).toEqual([403, { error: "setup.refused" }]);
    // A user who is not an administrator is not given a password by it.
    await atom.kernel.create({ parent_id: (await atom.kernel.byUrn("users"))!.id, doc: { name: "plain@atom.test", type: "atom.user" } });
    const plainUser = await post(atom.port, "/api/v1/setup", { code, name: "plain@atom.test", password: PASSWORD });
    expect([plainUser.status, await plainUser.json()]).toEqual([403, { error: "setup.refused" }]);
    // Wrong codes count under A15, by the address.
    for (let i = 0; i < 4; i++) await post(atom.port, "/api/v1/setup", { code: "0".repeat(32), name: "root", password: PASSWORD });
    const waits = await post(atom.port, "/api/v1/setup", { code, name: "root", password: PASSWORD });
    expect(waits.status).toBe(429);
    await atom.stop();
  });

  test("A43 over plain http from elsewhere, passwords, the setup code and sessions are off; tokens are taken", async () => {
    const env = place("plain.db");
    const atom = await start(testSettings({ ...env, AVIOOS_LISTEN: "127.0.0.1", AVIOOS_PLAIN_HTTP: "yes", AVIOOS_FRONT: "127.0.0.1" }), log);
    const code = readFileSync(`${env.AVIOOS_STORE}.setup`, "utf8").trim();
    const elsewhere = { "x-forwarded-for": "192.0.2.50" };
    const setupAway = await post(atom.port, "/api/v1/setup", { code, name: "root", password: PASSWORD }, elsewhere);
    expect([setupAway.status, await setupAway.json()]).toEqual([403, { error: "sign_in.way_off" }]);
    expect((await post(atom.port, "/api/v1/setup", { code, name: "root", password: PASSWORD })).status).toBe(201);
    const away = await post(atom.port, "/api/v1/sign-in/password", { name: "root", password: PASSWORD }, elsewhere);
    expect([away.status, await away.json()]).toEqual([403, { error: "sign_in.way_off" }]);
    const here = await post(atom.port, "/api/v1/sign-in/password", { name: "root", password: PASSWORD });
    expect(here.status).toBe(200);
    // Only tokens are taken there: a session's cookie from elsewhere is not, and so no proof is asked there either.
    const cookie = here.headers.get("set-cookie")!.split(";")[0]!;
    const { guard } = (await here.json()) as { guard: string };
    const me = (headers: Record<string, string>) => fetch(`http://127.0.0.1:${atom.port}/api/v1/me`, { headers: { host: `localhost:${atom.port}`, ...headers } });
    const cookieAway = await me({ cookie, ...elsewhere });
    expect([cookieAway.status, await cookieAway.json()]).toEqual([403, { error: "sign_in.way_off" }]);
    const madeAway = await post(atom.port, "/api/v1/me/tokens", { name: "away", permissions: ["atom.get"], current: PASSWORD }, { cookie, "x-atom-guard": guard, ...elsewhere });
    expect([madeAway.status, await madeAway.json()]).toEqual([403, { error: "sign_in.way_off" }]);
    const made = await post(atom.port, "/api/v1/me/tokens", { name: "the build", permissions: ["atom.get"], current: PASSWORD }, { cookie, "x-atom-guard": guard });
    expect(made.status).toBe(201);
    const { token } = (await made.json()) as { token: string };
    expect((await me({ authorization: `Bearer ${token}`, ...elsewhere })).status).toBe(200);
    await atom.stop();
    // Through a front server that speaks http to its clients, the same.
    const fronted = await start(testSettings({ ...place("plain-front.db"), AVIOOS_LISTEN: "0.0.0.0", AVIOOS_FRONT: "127.0.0.1", AVIOOS_ORIGIN: "http://atom.test", AVIOOS_HOSTS: "atom.test" }), log, { terminal: false });
    const through = await post(fronted.port, "/api/v1/sign-in/password", { name: "root", password: PASSWORD }, { host: "atom.test", origin: "http://atom.test", "x-forwarded-for": "203.0.113.9" });
    expect([through.status, await through.json()]).toEqual([403, { error: "sign_in.way_off" }]);
    await fronted.stop();
  });

  test("A39 the setup code gives an administrator a password again", async () => {
    const env = place("root.db");
    const atom = await start(testSettings({ ...env }), log, { terminal: false });
    const code = readFileSync(`${env.AVIOOS_STORE}.setup`, "utf8").trim();
    expect((await post(atom.port, "/api/v1/setup", { code, name: "root", password: PASSWORD })).status).toBe(201);
    expect((await post(atom.port, "/api/v1/sign-in/password", { name: "root", password: PASSWORD })).status).toBe(200);
    // Not to a user who is not one.
    await atom.stop();
    expect(keyed(Buffer.alloc(32), "password", "x")).not.toBe(keyed(Buffer.alloc(32, 1), "password", "x"));
  });

  test("A55 an administrator who lost its second step is let back in from this machine, said for one start", async () => {
    const env = place("recover.db");
    let atom = await start(testSettings({ ...env }), log, { terminal: false });
    const code = readFileSync(`${env.AVIOOS_STORE}.setup`, "utf8").trim();
    const made = await post(atom.port, "/api/v1/setup", { code, name: "root", password: PASSWORD });
    expect(made.status).toBe(201);
    // A second administrator, and an app as root's second step.
    const cookie = made.headers.getSetCookie().find(set => set.startsWith("avioos-session-"))!.split(";")[0]!;
    const { guard } = (await made.json()) as { guard: string };
    const as = { cookie, "x-atom-guard": guard };
    const users = (await atom.kernel.byUrn("users"))!.id;
    const other = await post(atom.port, "/api/v1/atoms", { parent_id: users, doc: { name: "other@atom.test", type: "atom.user" } }, as);
    const otherId = ((await other.json()) as { id: string }).id;
    await atom.kernel.create({ parent_id: (await atom.kernel.byUrn("group/administrators/members"))!.id, doc: { name: otherId, type: "atom.group.member" } });
    // The other administrator signs in; root makes a token for a program.
    expect((await fetch(`http://127.0.0.1:${atom.port}/api/v1/users/${otherId}/password`, { method: "PUT", headers: { host: `localhost:${atom.port}`, "content-type": "application/json", ...as }, body: JSON.stringify({ password: PASSWORD, current: PASSWORD }) })).status).toBe(200);
    const otherSigned = await post(atom.port, "/api/v1/sign-in/password", { name: "other@atom.test", password: PASSWORD });
    const otherCookie = otherSigned.headers.getSetCookie().find(set => set.startsWith("avioos-session-"))!.split(";")[0]!;
    const { token } = (await (await post(atom.port, "/api/v1/me/tokens", { name: "a program", permissions: ["atom.get"], current: PASSWORD }, as)).json()) as { token: string };
    // And one ended, which does not stay; and a passkey, which does.
    const ended = (await (await post(atom.port, "/api/v1/me/tokens", { name: "ended", permissions: ["atom.get"], current: PASSWORD }, as)).json()) as { id: string };
    expect((await fetch(`http://127.0.0.1:${atom.port}/api/v1/me/tokens/${ended.id}`, { method: "DELETE", headers: { host: `localhost:${atom.port}`, ...as } })).status).toBe(200);
    const rootWays = (await atom.kernel.child((await atom.kernel.byUrn("sign-in"))!.id, (await atom.kernel.byUrn("user/root"))!.id))!;
    const passkey = await atom.kernel.create({ parent_id: rootWays.id, doc: { name: "passkey-planted", type: "atom.user.passkey", label: "a key", at: new Date().toISOString() } });
    // An administrator whose name has a colon in it.
    const colon = await atom.kernel.create({ parent_id: users, doc: { name: "ops:admin", type: "atom.user" } });
    await atom.kernel.create({ parent_id: (await atom.kernel.byUrn("group/administrators/members"))!.id, doc: { name: colon.id, type: "atom.group.member" } });
    const added = (await (await post(atom.port, "/api/v1/me/ways/app", { current: PASSWORD }, as)).json()) as { secret: string };
    const { codeAt, stepOf } = await import("./steps");
    const secret = Buffer.from(added.secret.split("").map(c => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("").match(/.{8}/g)!.map(b => parseInt(b, 2)));
    expect((await post(atom.port, "/api/v1/me/ways/app/confirm", { code: codeAt(secret, stepOf(Date.now())) }, as)).status).toBe(200);
    expect(((await (await post(atom.port, "/api/v1/sign-in/password", { name: "root", password: PASSWORD })).json()) as { error: string }).error).toBe("sign_in.step_required");
    await atom.stop();
    // Without it, no code: root has a way to sign in.
    atom = await start(testSettings({ ...env }), log, { terminal: false });
    expect(existsSync(`${env.AVIOOS_STORE}.setup`)).toBe(false);
    await atom.stop();
    // Naming no administrator, Atom does not start, and lets go of its port.
    const free = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const port = String(free.port);
    free.stop(true);
    for (const recover of ["nobody@atom.test", "guest"]) {
      const refused = await start(testSettings({ ...env, AVIOOS_PORT: port, AVIOOS_RECOVER: recover }), log, { terminal: false }).catch(error => error);
      expect(refused.code).toBe("settings.invalid");
    }
    const after = await start(testSettings({ ...env, AVIOOS_PORT: port }), log, { terminal: false });
    expect(after.port).toBe(Number(port));
    await after.stop();
    // Said by its name alone, Atom says the value to start with, bound to how root signs in now, and does not start.
    const told = await start(testSettings({ ...env, AVIOOS_RECOVER: "root" }), log, { terminal: false }).catch(error => error);
    expect(told.code).toBe("settings.invalid");
    const recover = /AVIOOS_RECOVER=(root:[0-9a-f]{16})/.exec(told.message)![1]!;
    const withColon = await start(testSettings({ ...env, AVIOOS_RECOVER: "ops:admin" }), log, { terminal: false }).catch(error => error);
    expect(withColon.message).toMatch(/AVIOOS_RECOVER=ops:admin:[0-9a-f]{16}/);
    // A value with a stamp that names no administrator, or a stamp of nothing, gives nothing and stops nothing.
    for (const value of ["nobody@atom.test:0123456789abcdef", "guest:0123456789abcdef", "root:", "root:0123456789abcdef"]) {
      lines.length = 0;
      const started = await start(testSettings({ ...env, AVIOOS_RECOVER: value }), log, { terminal: false });
      expect([value, existsSync(`${env.AVIOOS_STORE}.setup`), lines.some(line => line.includes("nothing is given"))]).toEqual([value, false, true]);
      await started.stop();
    }
    // A code said for one start and not taken is gone at the next start without it.
    await (await start(testSettings({ ...env, AVIOOS_RECOVER: recover }), log, { terminal: false })).stop();
    expect(existsSync(`${env.AVIOOS_STORE}.setup`)).toBe(true);
    await (await start(testSettings({ ...env }), log, { terminal: false })).stop();
    expect(existsSync(`${env.AVIOOS_STORE}.setup`)).toBe(false);
    // Said for root: a code for root alone.
    lines.length = 0;
    atom = await start(testSettings({ ...env, AVIOOS_RECOVER: recover }), log, { terminal: false });
    expect(lines.some(line => line.includes("root is let back in from this machine"))).toBe(true);
    const again = readFileSync(`${env.AVIOOS_STORE}.setup`, "utf8").trim();
    expect((await post(atom.port, "/api/v1/setup", { code: again, name: "other@atom.test", password: "another long password" })).status).toBe(403);
    const back = await post(atom.port, "/api/v1/setup", { code: again, name: "root", password: "root's new password" });
    expect(back.status).toBe(201);
    // It is told what stays, for it to look at: its token, and its passkeys (none here).
    const stays = ((await back.json()) as { stays: { tokens: { name: string }[]; passkeys: unknown[] } }).stays;
    expect(stays.tokens.map(t => t.name)).toEqual(["a program"]);
    expect(stays.passkeys).toEqual([{ id: passkey.id, name: "a key", at: passkey.doc.at }]);
    expect(await atom.kernel.get(passkey.id)).not.toBeNull();
    // Its second step is gone with its recovery codes, its old session ended, its password the new one.
    const folder = (await atom.kernel.child((await atom.kernel.byUrn("sign-in"))!.id, (await atom.kernel.byUrn("user/root"))!.id))!;
    expect((await atom.kernel.children(folder.id)).atoms.map(way => way.type).sort()).toEqual(["atom.user.passkey", "atom.user.password"]);
    // The stamp is of the password and of the second step, each.
    const root = (await atom.kernel.byUrn("user/root"))!.id;
    const stamp = await recoveryStamp(atom.kernel, root);
    const kept = (await atom.kernel.child(folder.id, "password"))!;
    await atom.kernel.update(kept.id, { doc: { ...kept.doc, hash: `${kept.doc.hash}x` } });
    expect(await recoveryStamp(atom.kernel, root)).not.toBe(stamp);
    await atom.kernel.update(kept.id, { doc: kept.doc });
    expect(await recoveryStamp(atom.kernel, root)).toBe(stamp);
    const app = await atom.kernel.create({ parent_id: folder.id, doc: { name: "totp", type: "atom.user.totp", at: new Date().toISOString() } });
    expect(await recoveryStamp(atom.kernel, root)).not.toBe(stamp);
    await atom.kernel.remove(app.id);
    // The cookie is named by the port, which a new start chose anew.
    const me = await fetch(`http://127.0.0.1:${atom.port}/api/v1/me`, { headers: { host: `localhost:${atom.port}`, cookie: `avioos-session-${atom.port}=${cookie.split("=")[1]}` } });
    expect(((await me.json()) as { error: string }).error).toBe("session.ended");
    expect((await post(atom.port, "/api/v1/sign-in/password", { name: "root", password: "root's new password" })).status).toBe(200);
    // Its token stays; the other administrator's session stays.
    const asked = (headers: Record<string, string>) => fetch(`http://127.0.0.1:${atom.port}/api/v1/me`, { headers: { host: `localhost:${atom.port}`, ...headers } });
    expect((await asked({ authorization: `Bearer ${token}` })).status).toBe(200);
    expect(((await (await asked({ cookie: `avioos-session-${atom.port}=${otherCookie.split("=")[1]}` })).json()) as { user: { name: string } }).user.name).toBe("other@atom.test");
    // Good once.
    expect((await post(atom.port, "/api/v1/setup", { code: again, name: "root", password: "root's newer password" })).status).toBe(403);
    await atom.stop();
    // And the next start without it gives none; nor one with it left behind, which stops nothing.
    atom = await start(testSettings({ ...env }), log, { terminal: false });
    expect(existsSync(`${env.AVIOOS_STORE}.setup`)).toBe(false);
    await atom.stop();
    lines.length = 0;
    atom = await start(testSettings({ ...env, AVIOOS_RECOVER: recover }), log, { terminal: false });
    expect(existsSync(`${env.AVIOOS_STORE}.setup`)).toBe(false);
    expect(lines.some(line => line.includes("nothing is given"))).toBe(true);
    await atom.stop();
  });

  test("A35 no name typed into a sign-in that failed, and no password, is in a log or a failure", async () => {
    const before = lines.length;
    const name = "a-name-nobody-has@atom.test";
    const password = "a password typed wrong";
    const refused = await ask("POST", "/api/v1/sign-in/password", { body: { name, password } });
    expect(refused.status).toBe(401);
    expect(JSON.stringify(refused.body)).not.toContain(name);
    expect(JSON.stringify(refused.body)).not.toContain(password);
    const wrong = await ask("POST", "/api/v1/sign-in/password", { body: { name: "first@atom.test", password } });
    expect(JSON.stringify(wrong.body)).not.toContain(password);
    const logged = lines.slice(before).join("\n");
    expect(logged).not.toContain(name);
    expect(logged).not.toContain(password);
    expect(logged).not.toContain("first@atom.test");
  });
});
