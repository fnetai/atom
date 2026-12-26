// A21, A22, A27, A36, A44: the second step, an authenticator app and recovery codes.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import type { Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import { newest, since, writers } from "./record/testing";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { createDecipheriv } from "node:crypto";
import { digestOf, keyed, seal, unseal } from "./secrets";
import { base32, codeAt, newRecoveryCodes, recoveryDigest, stepOf, totpStep } from "./steps";

const PASSWORD = "a long enough password";
const ADMIN_PASSWORD = "the administrator's own password";
const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };

let atom: Started;
let kernel: Kernel;
let from = "127.0.30.1";
let tests = 0;
const ids: Record<string, Id> = {};
/** The secret of each user's app, as it was given when added. */
const secrets: Record<string, string> = {};

interface Answer {
  status: number;
  body: any;
  cookies: string[];
}

interface Session {
  cookie: string;
  guard: string;
}

async function ask(method: string, path: string, options: { body?: unknown; session?: Session; cookie?: string; headers?: Record<string, string> } = {}): Promise<Answer> {
  const headers: Record<string, string> = { host: `localhost:${atom.port}`, origin: atom.origin, "x-forwarded-for": from, ...options.headers };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const cookies = [options.session?.cookie, options.cookie].filter(Boolean);
  if (cookies.length > 0) headers.cookie = cookies.join("; ");
  if (options.session && method !== "GET" && headers["x-atom-guard"] === undefined) headers["x-atom-guard"] = options.session.guard;
  const answer = await fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  const text = await answer.text();
  return { status: answer.status, body: text === "" ? null : JSON.parse(text), cookies: answer.headers.getSetCookie() };
}

const first = (cookies: string[], name: string) => cookies.find(cookie => cookie.startsWith(`${name}=`))?.split(";")[0];

async function signIn(name: string, password = PASSWORD): Promise<Session> {
  const answer = await ask("POST", "/api/v1/sign-in/password", { body: { name, password } });
  expect([name, answer.status]).toEqual([name, 200]);
  return { cookie: first(answer.cookies, `avioos-session-${atom.port}`)!, guard: answer.body.guard };
}

/** The code of an app now, or of the step after the last one taken. */
function codeOf(secret: string, at = Date.now()): string {
  return codeAt(fromBase32(secret), stepOf(at));
}

function fromBase32(text: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of text) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A user gets an app as its second step; its secret and its recovery codes. */
async function withApp(session: Session, password = PASSWORD): Promise<{ secret: string; recovery: string[] }> {
  const before = await newest(kernel);
  const added = await ask("POST", "/api/v1/me/ways/app", { session, body: { current: password } });
  expect(added.status).toBe(201);
  const confirmed = await ask("POST", "/api/v1/me/ways/app/confirm", { session, body: { code: codeOf(added.body.secret) } });
  expect(confirmed.status).toBe(200);
  const me = (await ask("GET", "/api/v1/me", { session })).body.user.name;
  // C3 (the-record-of-changes.md): the app being added, the app, and its recovery codes are written in the name of the user who asked.
  expect([me, await writers(kernel, before)]).toEqual([me, [ids[me]!]]);
  secrets[me] = added.body.secret;
  return { secret: added.body.secret, recovery: confirmed.body.recovery };
}

/** The tries counted of a name so far are forgotten, so that a part of a test begins as a new one. */
function forgive(name: string): void {
  atom.gate.names.clear(`name ${digestOf(name)}`);
}

/** The next step's code, so that one already taken is not asked again. */
function laterCode(secret: string, steps = 1): string {
  return codeAt(fromBase32(secret), stepOf(Date.now()) + steps);
}

beforeAll(async () => {
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_FRONT: "127.0.0.1" }), log);
  kernel = atom.kernel;
  const code = lines.findLast(line => line.startsWith("the setup code: "))!.slice("the setup code: ".length);
  const setup = await ask("POST", "/api/v1/setup", { body: { code, name: "admin@atom.test", password: ADMIN_PASSWORD } });
  ids.admin = setup.body.user.id;
  const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
  const people = (await kernel.byUrn("users"))!.id;
  for (const name of ["app@atom.test", "codes@atom.test", "lost@atom.test", "guess@atom.test", "race@atom.test", "plain@atom.test", "nobody@atom.test", "second@atom.test", "edge@atom.test", "partial@atom.test", "counted@atom.test", "marked@atom.test"]) {
    const made = await ask("POST", "/api/v1/atoms", { session: admin, body: { parent_id: people, doc: { name, type: "atom.user" } } });
    ids[name] = made.body.id;
    expect((await ask("PUT", `/api/v1/users/${made.body.id}/password`, { session: admin, body: { password: PASSWORD, current: ADMIN_PASSWORD } })).status).toBe(200);
  }
});

afterAll(async () => {
  await atom.stop();
});

beforeEach(() => {
  from = `127.0.30.${++tests}`;
  // The clock stands still in a test, so that no step of thirty seconds ends between two codes
  // a test means to be of one step; a test that wants another step moves it.
  setSystemTime(new Date());
});

afterEach(() => {
  setSystemTime();
});

describe("server: the second step", () => {
  test("RFC 6238: the codes of the standard's own secret, and recovery codes of 80 bits", () => {
    // RFC 6238, appendix B, SHA-1: the secret "12345678901234567890".
    const secret = Buffer.from("12345678901234567890");
    expect(codeAt(secret, stepOf(59_000))).toBe("287082");
    expect(codeAt(secret, stepOf(1_111_111_109_000))).toBe("081804");
    expect(codeAt(secret, stepOf(2_000_000_000_000))).toBe("279037");
    expect(base32(Buffer.from("12345678901234567890"))).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    // A code is taken near now, after the last one taken, and not twice.
    const at = 1_111_111_109_000;
    expect(totpStep(secret, "081804", 0, at)).toBe(stepOf(at));
    expect(totpStep(secret, "081804", stepOf(at), at)).toBeNull();
    expect(totpStep(secret, "081804", 0, at + 5 * 60_000)).toBeNull();
    // The step before now, and the one after, are taken too, for a clock a little off; two away is not.
    expect(totpStep(secret, codeAt(secret, stepOf(at) - 1), 0, at)).toBe(stepOf(at) - 1);
    expect(totpStep(secret, codeAt(secret, stepOf(at) + 1), 0, at)).toBe(stepOf(at) + 1);
    expect(totpStep(secret, codeAt(secret, stepOf(at) - 2), 0, at)).toBeNull();
    const { codes, digests } = newRecoveryCodes();
    expect(codes.length).toBe(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code.replace(/-/g, "")).toMatch(/^[0-9a-f]{20}$/);
    expect(recoveryDigest(codes[0]!.toUpperCase().replace(/-/g, " "))).toBe(digests[0]!);
    // A36: sealed by a key made for sealing alone, and bound: neither the key of the installation
    // itself nor another binding opens it.
    const key = Buffer.alloc(32, 9);
    const sealed = seal(key, "atom-1\nsecret", Buffer.from("the secret"));
    expect(unseal(key, "atom-1\nsecret", sealed)!.toString()).toBe("the secret");
    expect(unseal(key, "atom-2\nsecret", sealed)).toBeNull();
    expect(unseal(Buffer.alloc(32, 8), "atom-1\nsecret", sealed)).toBeNull();
    const raw = Buffer.from(sealed, "base64url");
    const direct = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    direct.setAAD(Buffer.from("atom-1\nsecret"));
    direct.setAuthTag(raw.subarray(raw.length - 16));
    direct.update(raw.subarray(12, raw.length - 16));
    expect(() => direct.final()).toThrow();
  });

  test("A21 A22 an app is added with proof, confirmed by a code of it, and answers ten recovery codes once", async () => {
    const session = await signIn("app@atom.test");
    expect(await ask("POST", "/api/v1/me/ways/app", { session, body: {} })).toMatchObject({ status: 401, body: { error: "sign_in.again" } });
    expect(await ask("POST", "/api/v1/me/ways/app", { session, body: { current: PASSWORD }, headers: { "x-atom-guard": "nope" } })).toMatchObject({ status: 403 });
    const added = await ask("POST", "/api/v1/me/ways/app", { session, body: { current: PASSWORD } });
    expect(added.status).toBe(201);
    expect(added.body.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(added.body.uri).toStartWith("otpauth://totp/");
    expect(added.body.uri).toContain(`secret=${added.body.secret}`);
    // Not a second step until it is confirmed: a password alone still signs in.
    await signIn("app@atom.test");
    expect((await ask("GET", "/api/v1/me/ways", { session })).body.ways.map((w: { kind: string }) => w.kind)).toEqual(["password"]);
    expect(await ask("POST", "/api/v1/me/ways/app/confirm", { session, body: { code: "000000" === codeOf(added.body.secret) ? "111111" : "000000" } })).toMatchObject({ status: 401, body: { error: "sign_in.refused" } });
    const confirmed = await ask("POST", "/api/v1/me/ways/app/confirm", { session, body: { code: codeOf(added.body.secret) } });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.recovery.length).toBe(10);
    const ways = (await ask("GET", "/api/v1/me/ways", { session })).body.ways;
    expect(ways.map((w: { kind: string }) => w.kind).sort()).toEqual(["app", "password", "recovery"]);
    expect(ways.find((w: { kind: string }) => w.kind === "recovery").left).toBe(10);
    // A36: the secret is sealed, and nothing of it or of the codes is kept as it is.
    const folder = (await kernel.child((await kernel.byUrn("sign-in"))!.id, ids["app@atom.test"]!))!;
    const kept = JSON.stringify((await kernel.children(folder.id)).atoms);
    expect(kept).not.toContain(added.body.secret);
    expect(kept).not.toContain(fromBase32(added.body.secret).toString("hex"));
    for (const code of confirmed.body.recovery) expect(kept).not.toContain(code);
    // Confirmed once: there is nothing more to confirm.
    expect(await ask("POST", "/api/v1/me/ways/app/confirm", { session, body: { code: laterCode(added.body.secret) } })).toMatchObject({ status: 404 });
    // One being added is confirmed within ten minutes, or not at all.
    const later = await ask("POST", "/api/v1/me/ways/app", { session, body: { current: PASSWORD, code: laterCode(added.body.secret) } });
    expect(later.status).toBe(201);
    setSystemTime(new Date(Date.now() + 11 * 60_000));
    try {
      expect(await ask("POST", "/api/v1/me/ways/app/confirm", { session, body: { code: codeOf(later.body.secret) } })).toMatchObject({ status: 404 });
    } finally {
      setSystemTime();
    }
  });

  test("A36 a sealed secret is bound to its atom: copied to another, it does not open", async () => {
    const session = await signIn("race@atom.test");
    const { secret } = await withApp(session);
    const folder = (await kernel.child((await kernel.byUrn("sign-in"))!.id, ids["race@atom.test"]!))!;
    const app = (await kernel.child(folder.id, "totp"))!;
    const other = await signIn("plain@atom.test");
    const theirs = await withApp(other);
    const otherFolder = (await kernel.child((await kernel.byUrn("sign-in"))!.id, ids["plain@atom.test"]!))!;
    const otherApp = (await kernel.child(otherFolder.id, "totp"))!;
    // The other user's sealed secret replaced by this one's: neither app's code signs in.
    await kernel.update(otherApp.id, { doc: { ...otherApp.doc, secret: app.doc.secret! } });
    const step = await ask("POST", "/api/v1/sign-in/password", { body: { name: "plain@atom.test", password: PASSWORD } });
    for (const code of [laterCode(secret), laterCode(theirs.secret), codeAt(Buffer.alloc(20), stepOf(Date.now()) + 1)]) {
      expect((await ask("POST", "/api/v1/sign-in/step", { body: { handle: step.body.handle, code }, cookie: first(step.cookies, `avioos-step-${atom.port}`) })).status).toBe(401);
    }
    await kernel.update(otherApp.id, { doc: otherApp.doc });
  });

  test("A21 with a second step, a password alone gets no session: the step, in the browser that began it, within five minutes", async () => {
    const session = await signIn("codes@atom.test");
    const { secret } = await withApp(session);
    const asked = await ask("POST", "/api/v1/sign-in/password", { body: { name: "codes@atom.test", password: PASSWORD } });
    expect(asked).toMatchObject({ status: 401, body: { error: "sign_in.step_required" } });
    expect(typeof asked.body.handle).toBe("string");
    expect(first(asked.cookies, `avioos-session-${atom.port}`)).toBeUndefined();
    const browser = first(asked.cookies, `avioos-step-${atom.port}`)!;
    expect(asked.cookies.find(c => c.startsWith("avioos-step-"))).toContain("HttpOnly");
    // A wrong password is refused as before, with no handle.
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "codes@atom.test", password: "not the password" } })).body).toEqual({ error: "sign_in.refused" });
    // Another browser, or no handle, or a handle of nothing: refused.
    expect(await ask("POST", "/api/v1/sign-in/step", { body: { handle: asked.body.handle, code: laterCode(secret) } })).toMatchObject({ status: 401, body: { error: "sign_in.refused" } });
    expect(await ask("POST", "/api/v1/sign-in/step", { body: { handle: asked.body.handle, code: laterCode(secret) }, cookie: `avioos-step-${atom.port}=elsewhere` })).toMatchObject({ status: 401 });
    expect(await ask("POST", "/api/v1/sign-in/step", { body: { handle: "nothing", code: laterCode(secret) }, cookie: browser })).toMatchObject({ status: 401 });
    // The step makes the session, says how, and clears the step's cookie.
    const stepped = await ask("POST", "/api/v1/sign-in/step", { body: { handle: asked.body.handle, code: laterCode(secret) }, cookie: browser });
    expect(stepped.status).toBe(200);
    const made = { cookie: first(stepped.cookies, `avioos-session-${atom.port}`)!, guard: stepped.body.guard };
    expect((await ask("GET", "/api/v1/me", { session: made })).body.session.how).toBe("password+totp");
    expect(stepped.cookies.find(c => c.startsWith("avioos-step-"))).toContain("Max-Age=0");
    // A22: that code is not taken twice, and the handle is gone. Each code after is of a step of its
    // own: the clock is moved on half a minute or more for each.
    const base = Date.now();
    const stepIn = async (handle: string, cookie: string | undefined) => (await ask("POST", "/api/v1/sign-in/step", { body: { handle, code: codeOf(secret) }, cookie })).status;
    const password = async () => {
      const asked = await ask("POST", "/api/v1/sign-in/password", { body: { name: "codes@atom.test", password: PASSWORD } });
      return { handle: asked.body.handle as string, cookie: first(asked.cookies, `avioos-step-${atom.port}`) };
    };
    try {
      from = "127.0.32.1";
      const again = await password();
      expect((await ask("POST", "/api/v1/sign-in/step", { body: { handle: again.handle, code: laterCode(secret) }, cookie: again.cookie })).status).toBe(401);
      setSystemTime(new Date(base + 60_000));
      expect(await stepIn(asked.body.handle, browser)).toBe(401);
      // A28, A4: a password changed, or the user switched off, between the password and the step: no session.
      from = "127.0.32.3";
      forgive("codes@atom.test");
      setSystemTime(new Date(base + 90_000));
      const changed = await password();
      const folder = (await kernel.child((await kernel.byUrn("sign-in"))!.id, ids["codes@atom.test"]!))!;
      const kept = (await kernel.child(folder.id, "password"))!;
      await kernel.update(kept.id, { doc: { ...kept.doc, hash: `${kept.doc.hash}x` } });
      expect(await stepIn(changed.handle, changed.cookie)).toBe(401);
      await kernel.update(kept.id, { doc: kept.doc });
      const off = await password();
      const user = (await kernel.get(ids["codes@atom.test"]!))!;
      await kernel.update(user.id, { doc: { ...user.doc, off: true } });
      expect(await stepIn(off.handle, off.cookie)).toBe(401);
      await kernel.update(user.id, { doc: user.doc });
      // The same code, with neither in the way, signs in.
      forgive("codes@atom.test");
      const holds = await password();
      expect(await stepIn(holds.handle, holds.cookie)).toBe(200);
      // Past five minutes: refused.
      from = "127.0.32.2";
      const late = await password();
      setSystemTime(new Date(base + 7 * 60_000));
      expect(await stepIn(late.handle, late.cookie)).toBe(401);
    } finally {
      setSystemTime();
    }
  });

  test("A22 a recovery code is good once, typed as it is or without its dashes", async () => {
    const session = await signIn("lost@atom.test");
    const { recovery } = await withApp(session);
    const step = async () => {
      const asked = await ask("POST", "/api/v1/sign-in/password", { body: { name: "lost@atom.test", password: PASSWORD } });
      return (code: string) => ask("POST", "/api/v1/sign-in/step", { body: { handle: asked.body.handle, code }, cookie: first(asked.cookies, `avioos-step-${atom.port}`) });
    };
    const used = await (await step())(recovery[0]!.replace(/-/g, "").toUpperCase());
    expect(used.status).toBe(200);
    const made = { cookie: first(used.cookies, `avioos-session-${atom.port}`)!, guard: used.body.guard };
    expect((await ask("GET", "/api/v1/me", { session: made })).body.session.how).toBe("password+recovery");
    expect((await (await step())(recovery[0]!)).status).toBe(401);
    expect((await ask("GET", "/api/v1/me/ways", { session })).body.ways.find((w: { kind: string }) => w.kind === "recovery").left).toBe(9);
    // New ones, with proof of both steps, in place of the old.
    expect(await ask("POST", "/api/v1/me/ways/recovery", { session, body: { current: PASSWORD } })).toMatchObject({ status: 401, body: { error: "sign_in.again" } });
    const renewing = await newest(kernel);
    const renewed = await ask("POST", "/api/v1/me/ways/recovery", { session, body: { current: PASSWORD, code: recovery[1] } });
    expect(renewed.body.recovery.length).toBe(10);
    // C3 (the-record-of-changes.md): the code the proof took, and the codes made anew, are written in the name of the user who asked: three writes.
    expect((await since(kernel, renewing)).map(change => change.by)).toEqual(Array(3).fill(ids["lost@atom.test"]!));
    expect((await (await step())(recovery[2]!)).status).toBe(401);
    expect((await (await step())(renewed.body.recovery[0])).status).toBe(200);
  });

  test("A22 A15 a wrong code counts with the tries of signing in as that user, and a right password does not clear them", async () => {
    const session = await signIn("guess@atom.test");
    const { secret } = await withApp(session);
    const wrong = codeOf(secret) === "000000" ? "111111" : "000000";
    for (let round = 0; round < 3; round++) {
      // A right password, then two wrong codes: the count grows across handles.
      from = `127.0.31.${round + 1}`;
      const asked = await ask("POST", "/api/v1/sign-in/password", { body: { name: "guess@atom.test", password: PASSWORD } });
      if (asked.status === 429) break;
      for (let i = 0; i < 2; i++) await ask("POST", "/api/v1/sign-in/step", { body: { handle: asked.body.handle, code: wrong }, cookie: first(asked.cookies, `avioos-step-${atom.port}`) });
    }
    from = "127.0.31.99";
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "guess@atom.test", password: PASSWORD } })).status).toBe(429);
  });

  test("A27 with a second step, a proof is the password and a code", async () => {
    const secret = secrets["plain@atom.test"]!;
    const base = Date.now();
    // Each code of its own step: the clock is moved on half a minute for each.
    const codeIn = (k: number) => {
      setSystemTime(new Date(base + k * 30_000));
      return codeOf(secret, base + k * 30_000);
    };
    try {
      const asked = await ask("POST", "/api/v1/sign-in/password", { body: { name: "plain@atom.test", password: PASSWORD } });
      const stepped = await ask("POST", "/api/v1/sign-in/step", { body: { handle: asked.body.handle, code: codeIn(2) }, cookie: first(asked.cookies, `avioos-step-${atom.port}`) });
      expect(stepped.status).toBe(200);
      const session = { cookie: first(stepped.cookies, `avioos-session-${atom.port}`)!, guard: stepped.body.guard };
      const next = "plain's next password";
      expect(await ask("PUT", "/api/v1/me/password", { session, body: { password: next, current: PASSWORD } })).toMatchObject({ status: 401, body: { error: "sign_in.again" } });
      // A code taken already is no proof.
      expect(await ask("PUT", "/api/v1/me/password", { session, body: { password: next, current: PASSWORD, code: codeOf(secret, base + 2 * 30_000) } })).toMatchObject({ status: 401, body: { error: "sign_in.again" } });
      expect((await ask("PUT", "/api/v1/me/password", { session, body: { password: next, current: PASSWORD, code: codeIn(3) } })).status).toBe(200);
      expect((await ask("PUT", "/api/v1/me/password", { session, body: { password: PASSWORD, current: next, code: codeIn(4) } })).status).toBe(200);
    } finally {
      setSystemTime();
    }
  });

  test("A21 removing the second step takes proof; the administrators remove another's with theirs", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const asked = await ask("POST", "/api/v1/sign-in/password", { body: { name: "codes@atom.test", password: PASSWORD } });
    expect(asked.status).toBe(401);
    const user = ids["codes@atom.test"]!;
    const ways = (await ask("GET", `/api/v1/users/${user}/sign-in`, { session: admin })).body.ways;
    const app = ways.find((w: { kind: string }) => w.kind === "app").id;
    const password = ways.find((w: { kind: string }) => w.kind === "password").id;
    expect(await ask("DELETE", `/api/v1/users/${user}/ways/${app}`, { session: admin, body: {} })).toMatchObject({ status: 401, body: { error: "sign_in.again" } });
    // Not by a user who may not: not there for it.
    const nobody = await signIn("nobody@atom.test");
    // Nor are there recovery codes without a second step.
    expect((await ask("POST", "/api/v1/me/ways/recovery", { session: nobody, body: { current: PASSWORD } })).status).toBe(404);
    expect((await ask("DELETE", `/api/v1/users/${user}/ways/${app}`, { session: nobody, body: { current: PASSWORD } })).status).toBe(404);
    expect(await ask("DELETE", `/api/v1/users/${user}/ways/${password}`, { session: admin, body: { current: ADMIN_PASSWORD } })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    expect((await ask("DELETE", `/api/v1/users/${user}/ways/${app}`, { session: admin, body: { current: ADMIN_PASSWORD } })).body).toEqual({ removed: true });
    // A password alone signs in again, and the recovery codes went with it.
    await signIn("codes@atom.test");
    expect((await ask("GET", `/api/v1/users/${user}/sign-in`, { session: admin })).body.ways.map((w: { kind: string }) => w.kind)).toEqual(["password"]);
  });

  test("A44 the second step that is off is not added; one a user has is still asked", async () => {
    const settings = (await kernel.byUrn("settings/sign-in"))!;
    await kernel.update(settings.id, { doc: { ...settings.doc, ways: { ...(settings.doc.ways as object), totp: false } } });
    try {
      const fresh = await ask("POST", "/api/v1/sign-in/password", { body: { name: "admin@atom.test", password: ADMIN_PASSWORD } });
      const admin = { cookie: first(fresh.cookies, `avioos-session-${atom.port}`)!, guard: fresh.body.guard };
      expect(await ask("POST", "/api/v1/me/ways/app", { session: admin, body: { current: ADMIN_PASSWORD } })).toMatchObject({ status: 403, body: { error: "sign_in.way_off" } });
    expect(await ask("POST", "/api/v1/me/ways/app/confirm", { session: admin, body: { code: "000000" } })).toMatchObject({ status: 403, body: { error: "sign_in.way_off" } });
      expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "lost@atom.test", password: PASSWORD } })).body.error).toBe("sign_in.step_required");
    } finally {
      await kernel.update(settings.id, { doc: settings.doc });
    }
  });

  test("A21 A27 removing one's own app takes proof, and the recovery codes go with it", async () => {
    const session = await signIn("second@atom.test");
    const { secret, recovery } = await withApp(session);
    const ways = (await ask("GET", "/api/v1/me/ways", { session })).body.ways;
    const app = ways.find((w: { kind: string }) => w.kind === "app").id;
    const codes = ways.find((w: { kind: string }) => w.kind === "recovery").id;
    expect(await ask("DELETE", `/api/v1/me/ways/${app}`, { session, body: { current: PASSWORD } })).toMatchObject({ status: 401, body: { error: "sign_in.again" } });
    expect(await ask("DELETE", `/api/v1/me/ways/${codes}`, { session, body: { current: PASSWORD, code: recovery[0] } })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    expect((await ask("DELETE", `/api/v1/me/ways/${app}`, { session, body: { current: PASSWORD, code: laterCode(secret) } })).body).toEqual({ removed: true });
    expect((await ask("GET", "/api/v1/me/ways", { session })).body.ways.map((w: { kind: string }) => w.kind)).toEqual(["password"]);
    await signIn("second@atom.test");
  });

  test("A22 the code that confirms an app is taken; a new app takes the place of the old and of its recovery codes", async () => {
    const session = await signIn("edge@atom.test");
    const added = await ask("POST", "/api/v1/me/ways/app", { session, body: { current: PASSWORD } });
    const code = codeOf(added.body.secret);
    const confirmed = await ask("POST", "/api/v1/me/ways/app/confirm", { session, body: { code } });
    expect(confirmed.status).toBe(200);
    const step = async (with_: string) => {
      const asked = await ask("POST", "/api/v1/sign-in/password", { body: { name: "edge@atom.test", password: PASSWORD } });
      return (await ask("POST", "/api/v1/sign-in/step", { body: { handle: asked.body.handle, code: with_ }, cookie: first(asked.cookies, `avioos-step-${atom.port}`) })).status;
    };
    expect(await step(code)).toBe(401);
    forgive("edge@atom.test");
    // A second app, added with proof of the first and confirmed by a code of its own.
    const next = await ask("POST", "/api/v1/me/ways/app", { session, body: { current: PASSWORD, code: laterCode(added.body.secret) } });
    expect(next.status).toBe(201);
    const nextCode = codeOf(next.body.secret);
    const again = await ask("POST", "/api/v1/me/ways/app/confirm", { session, body: { code: nextCode } });
    expect(again.status).toBe(200);
    setSystemTime(new Date(Date.now() + 60_000));
    expect(await step(codeOf(added.body.secret))).toBe(401);
    expect(await step(confirmed.body.recovery[0])).toBe(401);
    forgive("edge@atom.test");
    expect(await step(codeOf(next.body.secret))).toBe(200);
    expect((await ask("GET", "/api/v1/me/ways", { session })).body.ways.filter((w: { kind: string }) => w.kind === "app").length).toBe(1);
  });

  test("W12 A43 A44 a step is Atom's own, is not taken over plain http from elsewhere, nor once passwords are off", async () => {
    const asked = await ask("POST", "/api/v1/sign-in/password", { body: { name: "edge@atom.test", password: PASSWORD } });
    const step = (headers: Record<string, string> = {}) =>
      ask("POST", "/api/v1/sign-in/step", { body: { handle: asked.body.handle, code: laterCode(secrets["edge@atom.test"] ?? "") }, cookie: first(asked.cookies, `avioos-step-${atom.port}`), headers });
    expect(await step({ origin: "https://elsewhere.example" })).toMatchObject({ status: 403, body: { error: "request.forged" } });
    expect(await step({ "x-forwarded-for": "192.0.2.10" })).toMatchObject({ status: 403, body: { error: "sign_in.way_off" } });
    const settings = (await kernel.byUrn("settings/sign-in"))!;
    await kernel.update(settings.id, { doc: { ...settings.doc, ways: { ...(settings.doc.ways as object), password: false } } });
    try {
      expect(await step()).toMatchObject({ status: 403, body: { error: "sign_in.way_off" } });
    } finally {
      await kernel.update(settings.id, { doc: settings.doc });
    }
  });

  test("A15 A22 a step and the confirmation of an app count by the address too", async () => {
    from = "127.0.34.1";
    for (let i = 0; i < 5; i++) await ask("POST", "/api/v1/sign-in/step", { body: { handle: `nothing ${i}`, code: "000000" } });
    expect((await ask("POST", "/api/v1/sign-in/step", { body: { handle: "nothing", code: "000000" } })).status).toBe(429);
    from = "127.0.34.2";
    const session = await signIn("counted@atom.test");
    const added = await ask("POST", "/api/v1/me/ways/app", { session, body: { current: PASSWORD } });
    const wrong = codeOf(added.body.secret) === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) expect((await ask("POST", "/api/v1/me/ways/app/confirm", { session, body: { code: wrong } })).status).toBe(401);
    expect((await ask("POST", "/api/v1/me/ways/app/confirm", { session, body: { code: codeOf(added.body.secret) } })).status).toBe(429);
    // By the address: another user from it waits too.
    forgive("counted@atom.test");
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "partial@atom.test", password: PASSWORD } })).status).toBe(429);
  });

  test("A21 the limits: a step within five minutes and its cookie as long, an app confirmed within ten, at most ten thousand waiting", async () => {
    const session = await signIn("partial@atom.test");
    const base = Date.now();
    const added = await ask("POST", "/api/v1/me/ways/app", { session, body: { current: PASSWORD } });
    setSystemTime(new Date(base + 9 * 60_000));
    expect((await ask("POST", "/api/v1/me/ways/app/confirm", { session, body: { code: codeOf(added.body.secret) } })).status).toBe(200);
    const asked = await ask("POST", "/api/v1/sign-in/password", { body: { name: "partial@atom.test", password: PASSWORD } });
    expect(asked.cookies.find(c => c.startsWith("avioos-step-"))).toContain("Max-Age=300");
    setSystemTime(new Date(base + 13 * 60_000));
    expect((await ask("POST", "/api/v1/sign-in/step", { body: { handle: asked.body.handle, code: codeOf(added.body.secret) }, cookie: first(asked.cookies, `avioos-step-${atom.port}`) })).status).toBe(200);
    // At most ten of one user wait: past that, that user's that waited longest goes.
    atom.gate.steps.clear();
    const handles: string[] = [];
    for (let i = 0; i < 11; i++) {
      forgive("partial@atom.test");
      handles.push((await ask("POST", "/api/v1/sign-in/password", { body: { name: "partial@atom.test", password: PASSWORD } })).body.handle);
    }
    expect(atom.gate.steps.size).toBe(10);
    expect(atom.gate.steps.has(digestOf(handles[0]!))).toBe(false);
    expect(atom.gate.steps.has(digestOf(handles[1]!))).toBe(true);
    // At most ten thousand wait: past that, the one that waited longest goes.
    const steps = atom.gate.steps;
    steps.clear();
    for (let i = 0; i < 10_000; i++) steps.set(`waiting ${i}`, { user: "nobody", browser: "", until: Date.now() + 60_000, hash: "", again: null, byName: "" });
    await ask("POST", "/api/v1/sign-in/password", { body: { name: "partial@atom.test", password: PASSWORD } });
    expect(steps.size).toBe(10_000);
    expect(steps.has("waiting 0")).toBe(false);
    expect(steps.has("waiting 1")).toBe(true);
    steps.clear();
  });

  test("W4 removing another's app asks system.edit on sign-in", async () => {
    const partial = await signIn("nobody@atom.test");
    const target = ids["lost@atom.test"]!;
    const role = async (permissions: string[]) => {
      const made = await kernel.create({ parent_id: (await kernel.byUrn("roles"))!.id, doc: { name: `steps-${permissions.join("-")}`, type: "atom.role" } });
      for (const permission of permissions) await kernel.create({ parent_id: made.id, doc: { name: (await kernel.byUrn(`permission/${permission}`))!.id, type: "atom.role.permission" } });
      return made.id;
    };
    const grant = async (on: Id, role_id: Id) => {
      const list = await kernel.create({ parent_id: (await kernel.byUrn("rbac"))!.id, doc: { name: on, type: "atom.rbac" } });
      await kernel.create({ parent_id: list.id, doc: { name: ids["nobody@atom.test"]!, type: "atom.rbac.user", role_id } });
      await kernel.create({ parent_id: list.id, doc: { name: (await kernel.byUrn("group/administrators"))!.id, type: "atom.rbac.group", role_id: (await kernel.byUrn("role/owner"))!.id } });
      return list.id;
    };
    const lists = [await grant(target, await role(["atom.get"])), await grant((await kernel.byUrn("sign-in"))!.id, await role(["system.get"]))];
    const app = (await kernel.child((await kernel.child((await kernel.byUrn("sign-in"))!.id, target))!.id, "totp"))!.id;
    expect(await ask("DELETE", `/api/v1/users/${target}/ways/${app}`, { session: partial, body: { current: PASSWORD } })).toMatchObject({ status: 403, body: { permission: "system.edit" } });
    for (const list of lists) await kernel.remove(list);
  });

  test("A16 a browser that signed in as a user is marked, and its tries of that name are counted apart", async () => {
    const markName = `avioos-known-${atom.port}`;
    from = "127.0.35.1";
    const signed = await ask("POST", "/api/v1/sign-in/password", { body: { name: "nobody@atom.test", password: PASSWORD } });
    const set = signed.cookies.find(c => c.startsWith(`${markName}=`))!;
    for (const part of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/", `Max-Age=${365 * 86400}`]) expect(set).toContain(part);
    const mark = first(signed.cookies, markName)!;
    // Someone elsewhere holds the name out with wrong passwords.
    forgive("nobody@atom.test");
    for (let i = 0; i < 5; i++) {
      from = `127.0.36.${i + 1}`;
      await ask("POST", "/api/v1/sign-in/password", { body: { name: "nobody@atom.test", password: `wrong ${i}` } });
    }
    from = "127.0.36.99";
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "nobody@atom.test", password: PASSWORD } })).status).toBe(429);
    // The marked browser is not held out by it.
    from = "127.0.35.2";
    const again = await ask("POST", "/api/v1/sign-in/password", { body: { name: "nobody@atom.test", password: PASSWORD }, cookie: mark });
    expect(again.status).toBe(200);
    // Each sign-in gives a mark of its own; a mark alone signs nobody in.
    const second = first(again.cookies, markName)!;
    expect(second).not.toBe(mark);
    expect((await ask("GET", "/api/v1/me", { cookie: mark })).body.guest).toBe(true);
    // A mark that Atom did not make, made without its key, or of another user, counts as none.
    const [user, issued, nonce] = mark.split("=")[1]!.split(".");
    const folder = (await kernel.child((await kernel.byUrn("sign-in"))!.id, user!))!;
    const now = digestOf(`${(await kernel.child(folder.id, "password"))!.doc.hash}\n`);
    const made = (key: Buffer) => `${markName}=${user}.${issued}.${nonce}.${keyed(key, "mark", `${user}\n${issued}\n${nonce}\n${now}`)}`;
    expect(made(atom.key)).toBe(mark);
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "nobody@atom.test", password: PASSWORD }, cookie: made(Buffer.alloc(32, 1)) })).status).toBe(429);
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "nobody@atom.test", password: PASSWORD }, cookie: `${markName}=${user}.${issued}.${nonce}.forged` })).status).toBe(429);
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "nobody@atom.test", password: PASSWORD }, cookie: `${markName}=${user}.${Number(issued) + 1}.${nonce}.${mark.split(".")[3]}` })).status).toBe(429);
    from = "127.0.35.3";
    const other = await ask("POST", "/api/v1/sign-in/password", { body: { name: "admin@atom.test", password: ADMIN_PASSWORD } });
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "nobody@atom.test", password: PASSWORD }, cookie: first(other.cookies, markName) })).status).toBe(429);
    // A mark is good for a year from when it was given.
    setSystemTime(new Date(Date.now() + 366 * 86_400_000));
    forgive("nobody@atom.test");
    for (let i = 0; i < 5; i++) {
      from = `127.0.39.${i + 1}`;
      await ask("POST", "/api/v1/sign-in/password", { body: { name: "nobody@atom.test", password: `late ${i}` } });
    }
    from = "127.0.35.5";
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "nobody@atom.test", password: PASSWORD }, cookie: mark })).status).toBe(429);
    setSystemTime(new Date(Date.now() - 366 * 86_400_000));
    // Every mark of a user counts as one: the wrong tries of one hold out the other.
    from = "127.0.35.4";
    for (let i = 0; i < 5; i++) await ask("POST", "/api/v1/sign-in/password", { body: { name: "nobody@atom.test", password: `mine ${i}` }, cookie: mark });
    from = "127.0.35.7";
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "nobody@atom.test", password: PASSWORD }, cookie: second })).status).toBe(429);
    atom.gate.names.clear(`name ${digestOf("nobody@atom.test")} known`);
    // A proof (A27) asked in the marked browser is counted with it too.
    from = "127.0.35.6";
    const session = { cookie: first(signed.cookies, `avioos-session-${atom.port}`)!, guard: signed.body.guard };
    expect((await ask("PUT", "/api/v1/me/password", { session, body: { password: PASSWORD, current: PASSWORD } })).status).toBe(429);
    expect((await ask("PUT", "/api/v1/me/password", { session, cookie: mark, body: { password: PASSWORD, current: PASSWORD } })).status).toBe(200);
    // A new password makes the marks given before it count as none.
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "nobody@atom.test", password: PASSWORD }, cookie: second })).status).toBe(429);
    forgive("nobody@atom.test");
  });

  test("A16 A21 with a second step, the marked browser's step is counted as its password was; a second step added makes older marks none", async () => {
    from = "127.0.37.1";
    const signed = await ask("POST", "/api/v1/sign-in/password", { body: { name: "second@atom.test", password: PASSWORD } });
    const before = first(signed.cookies, `avioos-known-${atom.port}`)!;
    const { secret } = await withApp({ cookie: first(signed.cookies, `avioos-session-${atom.port}`)!, guard: signed.body.guard });
    const asked = await ask("POST", "/api/v1/sign-in/password", { body: { name: "second@atom.test", password: PASSWORD } });
    const stepped = await ask("POST", "/api/v1/sign-in/step", { body: { handle: asked.body.handle, code: laterCode(secret) }, cookie: first(asked.cookies, `avioos-step-${atom.port}`) });
    const mark = first(stepped.cookies, `avioos-known-${atom.port}`)!;
    setSystemTime(new Date(Date.now() + 60_000));
    forgive("second@atom.test");
    for (let i = 0; i < 5; i++) {
      from = `127.0.38.${i + 1}`;
      await ask("POST", "/api/v1/sign-in/password", { body: { name: "second@atom.test", password: `wrong ${i}` } });
    }
    from = "127.0.37.2";
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "second@atom.test", password: PASSWORD }, cookie: before })).status).toBe(429);
    const marked = await ask("POST", "/api/v1/sign-in/password", { body: { name: "second@atom.test", password: PASSWORD }, cookie: mark });
    expect(marked.body.error).toBe("sign_in.step_required");
    const step = await ask("POST", "/api/v1/sign-in/step", { body: { handle: marked.body.handle, code: codeOf(secret) }, cookie: `${first(marked.cookies, `avioos-step-${atom.port}`)}; ${mark}` });
    expect(step.status).toBe(200);
    // The step that held clears the marked count only: elsewhere, the name is still held out.
    from = "127.0.37.3";
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "second@atom.test", password: PASSWORD } })).status).toBe(429);
  });

  test("A16 A22 confirming an app in the marked browser is counted with its mark", async () => {
    from = "127.0.40.1";
    const signed = await ask("POST", "/api/v1/sign-in/password", { body: { name: "marked@atom.test", password: PASSWORD } });
    const mark = first(signed.cookies, `avioos-known-${atom.port}`)!;
    const session = { cookie: first(signed.cookies, `avioos-session-${atom.port}`)!, guard: signed.body.guard };
    const added = await ask("POST", "/api/v1/me/ways/app", { session, cookie: mark, body: { current: PASSWORD } });
    forgive("marked@atom.test");
    for (let i = 0; i < 5; i++) {
      from = `127.0.41.${i + 1}`;
      await ask("POST", "/api/v1/sign-in/password", { body: { name: "marked@atom.test", password: `wrong ${i}` } });
    }
    from = "127.0.40.2";
    const wrong = codeOf(added.body.secret) === "000000" ? "111111" : "000000";
    expect((await ask("POST", "/api/v1/me/ways/app/confirm", { session, body: { code: wrong } })).status).toBe(429);
    expect((await ask("POST", "/api/v1/me/ways/app/confirm", { session, cookie: mark, body: { code: wrong } })).status).toBe(401);
    expect((await ask("POST", "/api/v1/me/ways/app/confirm", { session, cookie: mark, body: { code: codeOf(added.body.secret) } })).status).toBe(200);
  });
});
