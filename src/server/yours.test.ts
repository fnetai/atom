// A8, A27 to A30, A34, A35, A53: what is a user's own, and what the administrators see of it.

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Atom, Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import { keepPasskey } from "./store/passkeys";
import { hashOf, keepPassword, passwordOf } from "./store/passwords";
import { makeSession, SESSIONS_AT_MOST } from "./store/sessions";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";

const PASSWORD = "a long enough password";
/** The administrator's own, unlike every other user's, so that whose proof is asked shows. */
const ADMIN_PASSWORD = "the administrator's own password";
const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };

let atom: Started;
let kernel: Kernel;
let from = "127.0.9.1";
let tests = 0;
const ids: Record<string, Id> = {};

interface Answer {
  status: number;
  body: any;
  cookie: string | null;
}

async function ask(method: string, path: string, options: { body?: unknown; session?: Session; headers?: Record<string, string> } = {}): Promise<Answer> {
  const headers: Record<string, string> = { host: `localhost:${atom.port}`, origin: atom.origin, "x-forwarded-for": from, ...options.headers };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.session) {
    headers.cookie = options.session.cookie;
    if (method !== "GET" && headers["x-atom-guard"] === undefined) headers["x-atom-guard"] = options.session.guard;
  }
  const answer = await fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  const text = await answer.text();
  return { status: answer.status, body: text === "" ? null : JSON.parse(text), cookie: answer.headers.getSetCookie().filter(set => !/^(__Host-)?avioos-known/.test(set)).join(", ") || null };
}

interface Session {
  cookie: string;
  guard: string;
}

async function signIn(name: string, password = PASSWORD): Promise<Session> {
  const answer = await ask("POST", "/api/v1/sign-in/password", { body: { name, password } });
  expect([name, answer.status]).toEqual([name, 200]);
  return { cookie: answer.cookie!.split(";")[0]!, guard: answer.body.guard };
}

beforeAll(async () => {
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_FRONT: "127.0.0.1" }), log);
  kernel = atom.kernel;
  const code = lines.findLast(line => line.startsWith("the setup code: "))!.slice("the setup code: ".length);
  const setup = await ask("POST", "/api/v1/setup", { body: { code, name: "admin@atom.test", password: ADMIN_PASSWORD } });
  ids.admin = setup.body.user.id;
  const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
  const people = (await kernel.byUrn("users"))!.id;
  for (const name of ["user@atom.test", "other@atom.test", "guessed@atom.test", "counted@atom.test"]) {
    const made = await ask("POST", "/api/v1/atoms", { session: admin, body: { parent_id: people, doc: { name, type: "atom.user" } } });
    ids[name] = made.body.id;
    expect((await ask("PUT", `/api/v1/users/${made.body.id}/password`, { session: admin, body: { password: PASSWORD, current: ADMIN_PASSWORD } })).status).toBe(200);
  }
});

afterAll(async () => {
  await atom.stop();
});

beforeEach(() => {
  from = `127.0.9.${++tests}`;
});

describe("server: what is yours", () => {
  test("A30 A35 a user sees its sessions that are on, as when and how, this one marked, and nothing of a token", async () => {
    const one = await signIn("user@atom.test");
    const two = await signIn("user@atom.test");
    await signIn("other@atom.test");
    const seen = await ask("GET", "/api/v1/me/sessions", { session: one });
    expect(seen.status).toBe(200);
    expect(seen.body.sessions.length).toBeGreaterThanOrEqual(2);
    expect(seen.body.sessions.filter((s: { this: boolean }) => s.this).length).toBe(1);
    for (const session of seen.body.sessions) expect(Object.keys(session).sort()).toEqual(["began", "ends", "how", "id", "label", "this", "used"]);
    expect(JSON.stringify(seen.body)).not.toContain(one.cookie.split("=")[1]!);
    expect(JSON.stringify(seen.body)).not.toContain("session/");
    // Another's are not among them.
    const others = (await kernel.children((await kernel.child((await kernel.byUrn("sessions"))!.id, ids["other@atom.test"]!))!.id)).atoms.map(a => a.id);
    for (const session of seen.body.sessions) expect(others).not.toContain(session.id);
    expect((await ask("GET", "/api/v1/me/sessions", { session: two })).body.sessions.find((s: { this: boolean }) => s.this).id).not.toBe(seen.body.sessions.find((s: { this: boolean }) => s.this).id);
  });

  test("A30 a user ends one of its sessions; not another's; ending this one clears the cookie", async () => {
    const one = await signIn("user@atom.test");
    const two = await signIn("user@atom.test");
    const twoId = (await ask("GET", "/api/v1/me/sessions", { session: two })).body.sessions.find((s: { this: boolean }) => s.this).id;
    expect((await ask("DELETE", `/api/v1/me/sessions/${twoId}`, { session: one })).status).toBe(200);
    expect((await ask("GET", "/api/v1/me", { session: two })).body).toEqual({ error: "session.ended" });
    // An ended one is no longer among them.
    expect((await ask("GET", "/api/v1/me/sessions", { session: one })).body.sessions.map((s: { id: Id }) => s.id)).not.toContain(twoId);
    const theirs = await signIn("other@atom.test");
    const theirId = (await ask("GET", "/api/v1/me/sessions", { session: theirs })).body.sessions.find((s: { this: boolean }) => s.this).id;
    expect(await ask("DELETE", `/api/v1/me/sessions/${theirId}`, { session: one })).toMatchObject({ status: 404 });
    expect((await ask("GET", "/api/v1/me", { session: theirs })).status).toBe(200);
    const oneId = (await ask("GET", "/api/v1/me/sessions", { session: one })).body.sessions.find((s: { this: boolean }) => s.this).id;
    const self = await ask("DELETE", `/api/v1/me/sessions/${oneId}`, { session: one });
    expect(self.body).toEqual({ ended: 1 });
    expect(self.cookie).toContain("Max-Age=0");
    // One that already ended ends none.
    const three = await signIn("user@atom.test");
    expect((await ask("DELETE", `/api/v1/me/sessions/${twoId}`, { session: three })).body).toEqual({ ended: 0 });
    expect((await ask("GET", "/api/v1/me", { session: one })).body).toEqual({ error: "session.ended" });
  });

  test("A7 A30 a session that lapsed has ended: ending it again ends none, and writes it as ended when it lapsed", async () => {
    const user = ids["counted@atom.test"]!;
    const one = await signIn("counted@atom.test");
    const folder = (await kernel.child((await kernel.byUrn("sessions"))!.id, user))!;
    const now = Date.now();
    // One past its latest end, one not used for longer than the idle time.
    const late = await kernel.create({ parent_id: folder.id, doc: { name: "late", type: "atom.user.session", began: new Date(now - 100 * 86_400_000).toISOString(), used: new Date(now - 60_000).toISOString(), ends: new Date(now - 89 * 86_400_000).toISOString(), how: "password" } });
    const idle = await kernel.create({ parent_id: folder.id, doc: { name: "idle", type: "atom.user.session", began: new Date(now - 30 * 86_400_000).toISOString(), used: new Date(now - 15 * 86_400_000).toISOString(), ends: new Date(now + 60 * 86_400_000).toISOString(), how: "password" } });
    expect(await ask("DELETE", `/api/v1/me/sessions/${late.id}`, { session: one })).toMatchObject({ status: 200, body: { ended: 0 } });
    expect((await ask("DELETE", "/api/v1/me/sessions", { session: one })).body).toEqual({ ended: 0 });
    // Written as ended when it lapsed, not now.
    expect((await kernel.get(late.id))!.doc.ended).toBe(late.doc.ends);
    expect(Date.parse(String((await kernel.get(idle.id))!.doc.ended))).toBe(Date.parse(String(idle.doc.used)) + 14 * 86_400_000);
    await kernel.transaction(async tx => {
      await tx.remove(late.id);
      await tx.remove(idle.id);
    });
  });

  test("A4 A28 A29 a session that lapsed when it was ended stays ended when the idle time is made longer", async () => {
    const user = ids["counted@atom.test"]!;
    const settings = (await kernel.byUrn("settings/sign-in"))!;
    const name = (await signIn("counted@atom.test")).cookie.split("=")[0]!;
    const idleOne = async () => {
      const { token, session } = await kernel.transaction(tx => makeSession(tx, user, "password"));
      await kernel.update(session.id, { doc: { ...session.doc, used: new Date(Date.now() - 20 * 86_400_000).toISOString() } });
      return { cookie: `${name}=${token}`, guard: "" };
    };
    const longer = async (check: Session) => {
      await kernel.update(settings.id, { doc: { ...settings.doc, session: { idle_days: 30 } } });
      try {
        expect((await ask("GET", "/api/v1/me", { session: check })).body).toEqual({ error: "session.ended" });
      } finally {
        await kernel.update(settings.id, { doc: settings.doc });
      }
    };
    // A28
    let idle = await idleOne();
    let one = await signIn("counted@atom.test");
    expect((await ask("PUT", "/api/v1/me/password", { session: one, body: { password: "counted's next password", current: PASSWORD } })).status).toBe(200);
    await longer(idle);
    expect((await ask("PUT", "/api/v1/me/password", { session: one, body: { password: PASSWORD, current: "counted's next password" } })).status).toBe(200);
    // A29
    idle = await idleOne();
    expect((await ask("DELETE", "/api/v1/me/sessions?everywhere=yes", { session: one })).status).toBe(200);
    await longer(idle);
    // A4
    idle = await idleOne();
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const doc = (await kernel.get(user))!.doc;
    expect((await ask("PATCH", `/api/v1/atoms/${user}`, { session: admin, body: { doc: { ...doc, off: true } } })).status).toBe(200);
    expect((await ask("PATCH", `/api/v1/atoms/${user}`, { session: admin, body: { doc } })).status).toBe(200);
    await longer(idle);
    one = await signIn("counted@atom.test");
    expect((await ask("GET", "/api/v1/me", { session: one })).status).toBe(200);
  });

  test("A7 a session that lapsed and that nothing ended is judged by the idle time as it is set now", async () => {
    const user = ids["counted@atom.test"]!;
    const settings = (await kernel.byUrn("settings/sign-in"))!;
    const name = (await signIn("counted@atom.test")).cookie.split("=")[0]!;
    const { token, session } = await kernel.transaction(tx => makeSession(tx, user, "password"));
    await kernel.update(session.id, { doc: { ...session.doc, used: new Date(Date.now() - 20 * 86_400_000).toISOString() } });
    const idle = { cookie: `${name}=${token}`, guard: "" };
    expect((await ask("GET", "/api/v1/me", { session: idle })).body).toEqual({ error: "session.ended" });
    await kernel.update(settings.id, { doc: { ...settings.doc, session: { idle_days: 30 } } });
    try {
      expect((await ask("GET", "/api/v1/me", { session: idle })).status).toBe(200);
    } finally {
      await kernel.update(settings.id, { doc: settings.doc });
    }
    await kernel.remove(session.id);
  });

  test("A30 A29 every session but this one, or every session", async () => {
    const one = await signIn("user@atom.test");
    const two = await signIn("user@atom.test");
    const three = await signIn("user@atom.test");
    const butThis = await ask("DELETE", "/api/v1/me/sessions", { session: one });
    expect(butThis.body.ended).toBeGreaterThanOrEqual(2);
    expect((await ask("GET", "/api/v1/me", { session: one })).status).toBe(200);
    for (const session of [two, three]) expect((await ask("GET", "/api/v1/me", { session })).body).toEqual({ error: "session.ended" });
    const four = await signIn("user@atom.test");
    const everywhere = await ask("DELETE", "/api/v1/me/sessions?everywhere=yes", { session: one });
    expect(everywhere.cookie).toContain("Max-Age=0");
    for (const session of [one, four]) expect((await ask("GET", "/api/v1/me", { session })).body).toEqual({ error: "session.ended" });
  });

  test("A34 W11 these need a session, and a change carries its guard", async () => {
    expect(await ask("GET", "/api/v1/me/sessions")).toMatchObject({ status: 401, body: { error: "session.unknown" } });
    expect(await ask("DELETE", "/api/v1/me/sessions")).toMatchObject({ status: 401, body: { error: "session.unknown" } });
    expect(await ask("GET", "/api/v1/me/ways")).toMatchObject({ status: 401, body: { error: "session.unknown" } });
    expect(await ask("DELETE", `/api/v1/users/${ids["user@atom.test"]}/sessions`)).toMatchObject({ status: 401, body: { error: "session.unknown" } });
    const one = await signIn("user@atom.test");
    expect(await ask("DELETE", "/api/v1/me/sessions", { session: one, headers: { "x-atom-guard": "nope" } })).toMatchObject({ status: 403, body: { error: "request.forged" } });
    expect(await ask("PUT", "/api/v1/me/password", { session: one, headers: { "x-atom-guard": "nope" }, body: { password: "another long password", current: PASSWORD } })).toMatchObject({ status: 403, body: { error: "request.forged" } });
  });

  test("A30 A35 a user sees its ways as that they are there", async () => {
    const one = await signIn("user@atom.test");
    const ways = await ask("GET", "/api/v1/me/ways", { session: one });
    expect(ways.body.ways.map((w: { kind: string }) => w.kind)).toEqual(["password"]);
    expect(JSON.stringify(ways.body)).not.toContain("argon2");
  });

  test("A27 A28 a new password carries the current one; it ends the other sessions, and the old one no longer signs in", async () => {
    const one = await signIn("user@atom.test");
    const two = await signIn("user@atom.test");
    const next = "a brand new password";
    expect(await ask("PUT", "/api/v1/me/password", { session: one, body: { password: next } })).toMatchObject({ status: 401, body: { error: "sign_in.again" } });
    expect(await ask("PUT", "/api/v1/me/password", { session: one, body: { password: next, current: "not the password" } })).toMatchObject({ status: 401, body: { error: "sign_in.again" } });
    expect(await ask("PUT", "/api/v1/me/password", { session: one, body: { password: "short", current: PASSWORD } })).toMatchObject({ status: 400, body: { error: "password.invalid" } });
    const changed = await ask("PUT", "/api/v1/me/password", { session: one, body: { password: next, current: PASSWORD } });
    expect(changed.status).toBe(200);
    expect(changed.body.ended).toBeGreaterThanOrEqual(1);
    expect(changed.body.tokens).toEqual([]);
    expect((await ask("GET", "/api/v1/me", { session: one })).status).toBe(200);
    expect((await ask("GET", "/api/v1/me", { session: two })).body).toEqual({ error: "session.ended" });
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "user@atom.test", password: PASSWORD } })).status).toBe(401);
    await signIn("user@atom.test", next);
    // Back, for the tests after.
    expect((await ask("PUT", "/api/v1/me/password", { session: one, body: { password: PASSWORD, current: next } })).status).toBe(200);
  });

  test("A28 a sign-in whose password was changed while it was checked gets no session, and writes nothing back", async () => {
    const user = ids["other@atom.test"]!;
    // A hash made with other settings, so that a sign-in would make it again.
    const weaker = await Bun.password.hash((await import("./secrets")).keyed(atom.key, "password", PASSWORD), { algorithm: "argon2id", memoryCost: 19456, timeCost: 2 });
    await kernel.transaction(tx => keepPassword(tx, user, weaker));
    const next = await hashOf(atom.key, "changed while checked");
    const verify = Bun.password.verify;
    const racing = spyOn(Bun.password, "verify").mockImplementation(async (password, hash) => {
      await kernel.transaction(tx => keepPassword(tx, user, next));
      return verify(password, hash);
    });
    try {
      expect(await ask("POST", "/api/v1/sign-in/password", { body: { name: "other@atom.test", password: PASSWORD } })).toMatchObject({ status: 401, body: { error: "sign_in.refused" }, cookie: null });
    } finally {
      racing.mockRestore();
    }
    expect(await passwordOf(kernel, user)).toBe(next);
    const back = await hashOf(atom.key, PASSWORD);
    await kernel.transaction(tx => keepPassword(tx, user, back));
  });

  test("A27 A15 a wrong proof counts with the tries of signing in as that user, and the sixth waits", async () => {
    const one = await signIn("guessed@atom.test");
    // By the user, from addresses of their own: the sixth, from yet another, waits.
    for (let i = 0; i < 5; i++) {
      from = `127.0.10.${i + 1}`;
      await ask("PUT", "/api/v1/me/password", { session: one, body: { password: "a brand new password", current: `wrong ${i}` } });
    }
    from = "127.0.10.99";
    expect(await ask("PUT", "/api/v1/me/password", { session: one, body: { password: "a brand new password", current: PASSWORD } })).toMatchObject({ status: 429 });
    // One count: signing in as that user waits too.
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "guessed@atom.test", password: PASSWORD } })).status).toBe(429);
  });

  test("A27 a wrong proof counts by the address too; a right one clears the user's count", async () => {
    const one = await signIn("counted@atom.test");
    from = "127.0.11.1";
    for (let i = 0; i < 5; i++) await ask("PUT", "/api/v1/me/password", { session: one, body: { password: "a brand new password", current: `wrong ${i}` } });
    // The address waits, for a sign-in as anyone.
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "user@atom.test", password: PASSWORD } })).status).toBe(429);
    // The user's count is cleared by a right proof: four wrong, a right one, four wrong, a right one, each from an address of its own.
    const two = await (async () => { from = "127.0.12.250"; return signIn("user@atom.test"); })();
    for (const round of [0, 1]) {
      for (let i = 0; i < 4; i++) {
        from = `127.0.12.${round * 10 + i + 1}`;
        await ask("PUT", "/api/v1/me/password", { session: two, body: { password: PASSWORD, current: `wrong ${i}` } });
      }
      from = `127.0.12.${round * 10 + 9}`;
      expect((await ask("PUT", "/api/v1/me/password", { session: two, body: { password: PASSWORD, current: PASSWORD } })).status).toBe(200);
    }
  });

  test("the administrators see and end another's sessions, and set its password with proof of their own", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const theirs = await signIn("user@atom.test");
    const user = ids["user@atom.test"]!;
    const seen = await ask("GET", `/api/v1/users/${user}/sign-in`, { session: admin });
    expect(seen.status).toBe(200);
    expect(seen.body.ways.map((w: { kind: string }) => w.kind)).toEqual(["password"]);
    expect(seen.body.sessions.length).toBeGreaterThan(0);
    expect(seen.body.sessions.every((s: { this: boolean }) => !s.this)).toBe(true);
    // W11: with its guard.
    expect(await ask("DELETE", `/api/v1/users/${user}/sessions`, { session: admin, headers: { "x-atom-guard": "nope" } })).toMatchObject({ status: 403, body: { error: "request.forged" } });
    const endedTheirs = await ask("DELETE", `/api/v1/users/${user}/sessions`, { session: admin });
    expect(endedTheirs.status).toBe(200);
    expect(endedTheirs.body.ended).toBeGreaterThanOrEqual(1);
    expect((await ask("GET", "/api/v1/me", { session: theirs })).body).toEqual({ error: "session.ended" });
    const again = await signIn("user@atom.test");
    expect(await ask("PUT", `/api/v1/users/${user}/password`, { session: admin, body: { password: "set by an administrator" } })).toMatchObject({ status: 401, body: { error: "sign_in.again" } });
    // The proof is of the one who asks: the user's own password is none.
    expect(await ask("PUT", `/api/v1/users/${user}/password`, { session: admin, body: { password: "set by an administrator", current: PASSWORD } })).toMatchObject({ status: 401, body: { error: "sign_in.again" } });
    expect((await ask("PUT", `/api/v1/users/${user}/password`, { session: admin, body: { password: "set by an administrator", current: ADMIN_PASSWORD } })).status).toBe(200);
    expect((await ask("GET", "/api/v1/me", { session: again })).body).toEqual({ error: "session.ended" });
    await signIn("user@atom.test", "set by an administrator");
    expect((await ask("PUT", `/api/v1/users/${user}/password`, { session: admin, body: { password: PASSWORD, current: ADMIN_PASSWORD } })).status).toBe(200);
  });

  test("A28 A30 an administrator acting on itself as another keeps the session it asks with, and ends its others", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const elsewhere = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const ended = await ask("DELETE", `/api/v1/users/${ids.admin}/sessions`, { session: admin });
    expect(ended.body.ended).toBeGreaterThanOrEqual(1);
    expect((await ask("GET", "/api/v1/me", { session: admin })).status).toBe(200);
    expect((await ask("GET", "/api/v1/me", { session: elsewhere })).body).toEqual({ error: "session.ended" });
    const another = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const next = "the administrator's next password";
    expect((await ask("PUT", `/api/v1/users/${ids.admin}/password`, { session: admin, body: { password: next, current: ADMIN_PASSWORD } })).status).toBe(200);
    expect((await ask("GET", "/api/v1/me", { session: admin })).status).toBe(200);
    expect((await ask("GET", "/api/v1/me", { session: another })).body).toEqual({ error: "session.ended" });
    // Back, for the tests after.
    expect((await ask("PUT", `/api/v1/users/${ids.admin}/password`, { session: admin, body: { password: ADMIN_PASSWORD, current: next } })).status).toBe(200);
  });

  test("W3 W4 another user's sign-in is not there for whom may not read the user, and refused by name for whom may and may not see it", async () => {
    const one = await signIn("user@atom.test");
    const other = ids["other@atom.test"]!;
    expect(await ask("GET", `/api/v1/users/${other}/sign-in`, { session: one })).toMatchObject({ status: 404 });
    expect(await ask("DELETE", `/api/v1/users/${other}/sessions`, { session: one })).toMatchObject({ status: 404 });
    // Let the user read the other user, and nothing of its sign-in.
    const roles = (await kernel.byUrn("roles"))!;
    const reading = await kernel.create({ parent_id: roles.id, doc: { name: "reading-users", type: "atom.role" } });
    await kernel.create({ parent_id: reading.id, doc: { name: (await kernel.byUrn("permission/atom.get"))!.id, type: "atom.role.permission" } });
    const list = await kernel.create({ parent_id: (await kernel.byUrn("rbac"))!.id, doc: { name: other, type: "atom.rbac" } });
    await kernel.create({ parent_id: list.id, doc: { name: ids["user@atom.test"]!, type: "atom.rbac.user", role_id: reading.id } });
    await kernel.create({ parent_id: list.id, doc: { name: (await kernel.byUrn("group/administrators"))!.id, type: "atom.rbac.group", role_id: (await kernel.byUrn("role/owner"))!.id } });
    expect(await ask("GET", `/api/v1/users/${other}/sign-in`, { session: one })).toMatchObject({ status: 403, body: { error: "permission.denied", permission: "system.get" } });
    expect(await ask("DELETE", `/api/v1/users/${other}/sessions`, { session: one })).toMatchObject({ status: 403, body: { error: "permission.denied", permission: "system.edit" } });
    expect(await ask("PUT", `/api/v1/users/${other}/password`, { session: one, body: { password: "not yours to set", current: PASSWORD } })).toMatchObject({ status: 403, body: { error: "permission.denied", permission: "system.edit" } });
    // Refused before any proof is asked: a wrong one is not counted, nor answered.
    expect(await ask("PUT", `/api/v1/users/${other}/password`, { session: one, body: { password: "not yours to set", current: "wrong" } })).toMatchObject({ status: 403, body: { error: "permission.denied" } });
    // Seeing the sessions is not seeing the ways: both are asked.
    const sessions = (await kernel.byUrn("sessions"))!;
    const roles2 = (await kernel.byUrn("roles"))!;
    const systemReading = await kernel.create({ parent_id: roles2.id, doc: { name: "system-reading", type: "atom.role" } });
    await kernel.create({ parent_id: systemReading.id, doc: { name: (await kernel.byUrn("permission/system.get"))!.id, type: "atom.role.permission" } });
    const sessionsList = await kernel.create({ parent_id: (await kernel.byUrn("rbac"))!.id, doc: { name: sessions.id, type: "atom.rbac" } });
    await kernel.create({ parent_id: sessionsList.id, doc: { name: ids["user@atom.test"]!, type: "atom.rbac.user", role_id: systemReading.id } });
    await kernel.create({ parent_id: sessionsList.id, doc: { name: (await kernel.byUrn("group/administrators"))!.id, type: "atom.rbac.group", role_id: (await kernel.byUrn("role/owner"))!.id } });
    expect(await ask("GET", `/api/v1/users/${other}/sign-in`, { session: one })).toMatchObject({ status: 403, body: { permission: "system.get" } });
    await kernel.remove(sessionsList.id);
    // And seeing the ways is not seeing the sessions; editing the ways is not ending the sessions.
    const signInFolder = (await kernel.byUrn("sign-in"))!;
    const both = await kernel.create({ parent_id: roles2.id, doc: { name: "system-reading-editing", type: "atom.role" } });
    for (const permission of ["system.get", "system.edit"]) await kernel.create({ parent_id: both.id, doc: { name: (await kernel.byUrn(`permission/${permission}`))!.id, type: "atom.role.permission" } });
    const signInList = await kernel.create({ parent_id: (await kernel.byUrn("rbac"))!.id, doc: { name: signInFolder.id, type: "atom.rbac" } });
    await kernel.create({ parent_id: signInList.id, doc: { name: ids["user@atom.test"]!, type: "atom.rbac.user", role_id: both.id } });
    await kernel.create({ parent_id: signInList.id, doc: { name: (await kernel.byUrn("group/administrators"))!.id, type: "atom.rbac.group", role_id: (await kernel.byUrn("role/owner"))!.id } });
    expect(await ask("GET", `/api/v1/users/${other}/sign-in`, { session: one })).toMatchObject({ status: 403, body: { permission: "system.get" } });
    expect(await ask("DELETE", `/api/v1/users/${other}/sessions`, { session: one })).toMatchObject({ status: 403, body: { permission: "system.edit" } });
    await kernel.remove(signInList.id);
  });

  test("A8 A53 an ended session is remembered ninety days and then goes; a user has at most a hundred sessions on", async () => {
    const user = ids["other@atom.test"]!;
    const folder = (await kernel.child((await kernel.byUrn("sessions"))!.id, user))!;
    const old = await kernel.create({ parent_id: folder.id, doc: { name: "old", type: "atom.user.session", began: "2000-01-01T00:00:00.000Z", used: "2000-01-01T00:00:00.000Z", ends: "2000-03-01T00:00:00.000Z", how: "password", ended: new Date(Date.now() - 91 * 86_400_000).toISOString() } });
    // Ended by its latest end, not by anyone: remembered as long.
    const lapsed = await kernel.create({ parent_id: folder.id, doc: { name: "lapsed", type: "atom.user.session", began: "2000-01-01T00:00:00.000Z", used: new Date().toISOString(), ends: new Date(Date.now() - 91 * 86_400_000).toISOString(), how: "password" } });
    const lapsing = await kernel.create({ parent_id: folder.id, doc: { name: "lapsing", type: "atom.user.session", began: "2000-01-01T00:00:00.000Z", used: new Date().toISOString(), ends: new Date(Date.now() - 89 * 86_400_000).toISOString(), how: "password" } });
    const recent = await kernel.create({ parent_id: folder.id, doc: { name: "recent", type: "atom.user.session", began: "2000-01-01T00:00:00.000Z", used: "2000-01-01T00:00:00.000Z", ends: "2000-03-01T00:00:00.000Z", how: "password", ended: new Date(Date.now() - 89 * 86_400_000).toISOString() } });
    // A hundred and five on, each used a minute after the one before.
    const made: Id[] = [];
    await kernel.transaction(async tx => {
      for (let i = 0; i < SESSIONS_AT_MOST + 5; i++) {
        const { session } = await makeSession(tx, user, "password");
        await tx.update(session.id, { doc: { ...session.doc, used: new Date(Date.now() - (200 - i) * 60_000).toISOString() } });
        made.push(session.id);
      }
    });
    from = "127.0.9.200";
    await signIn("other@atom.test");
    expect(await kernel.get(old.id)).toBeNull();
    expect(await kernel.get(recent.id)).not.toBeNull();
    expect(await kernel.get(lapsed.id)).toBeNull();
    expect(await kernel.get(lapsing.id)).not.toBeNull();
    const on = (await kernel.children(folder.id, { limit: 1000 })).atoms.filter(s => s.type === "atom.user.session" && typeof s.doc.ended !== "string" && Date.parse(String(s.doc.ends)) > Date.now());
    expect(on.length).toBe(SESSIONS_AT_MOST);
    // A hundred ended are kept at most: the ones that ended longest ago go first.
    const endedNow = (await kernel.children(folder.id, { limit: 1000 })).atoms.filter(x => typeof x.doc.ended === "string");
    expect(endedNow.length).toBeLessThanOrEqual(SESSIONS_AT_MOST);
    await kernel.transaction(async tx => {
      for (let i = 0; i < SESSIONS_AT_MOST + 20; i++) {
        await tx.create({ parent_id: folder.id, doc: { name: `ended-${i}`, type: "atom.user.session", began: "2026-01-01T00:00:00.000Z", used: "2026-01-01T00:00:00.000Z", ends: "2099-01-01T00:00:00.000Z", how: "password", ended: new Date(Date.now() - (i + 1) * 60_000).toISOString() } });
      }
    });
    from = "127.0.9.201";
    await signIn("other@atom.test");
    const keptEnded = (await kernel.children(folder.id, { limit: 1000 })).atoms.filter(x => typeof x.doc.ended === "string");
    expect(keptEnded.length).toBeLessThanOrEqual(SESSIONS_AT_MOST);
    expect(await kernel.child(folder.id, `ended-${SESSIONS_AT_MOST + 19}`)).toBeNull();
    expect(await kernel.child(folder.id, "ended-0")).not.toBeNull();
    // Those used longest ago are the ones that ended.
    const firstMade = await kernel.get(made[0]!);
    expect(firstMade === null || typeof firstMade.doc.ended === "string").toBe(true);
    expect(typeof (await kernel.get(made.at(-1)!))!.doc.ended).toBe("undefined");
  });

  test("A44 A7 A15 A27 A34 A38 W4 W11 the settings of sign-in are seen as in effect, and changed with system.edit on them and proof, keeping a way of the one who changes them", async () => {
    const settings = (await kernel.byUrn("settings/sign-in"))!;
    const before = settings.doc;
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    try {
      const seen = await ask("GET", "/api/v1/sign-in/settings", { session: admin });
      expect(seen.body).toEqual({
        ways: { password: true, passkey: true, totp: true, provider: false },
        session: { idle_days: 14, latest_days: 90 },
        tries: { free: 5, first_wait_seconds: 1, longest_wait_seconds: 900 },
      });
      // W4: another user holds neither; A34: a token is not enough.
      const user = await signIn("user@atom.test");
      expect((await ask("GET", "/api/v1/sign-in/settings", { session: user })).body).toEqual({ error: "permission.denied", permission: "system.get" });
      expect((await ask("PUT", "/api/v1/sign-in/settings", { session: user, body: { ways: { provider: true }, current: PASSWORD } })).body).toEqual({ error: "permission.denied", permission: "system.edit" });
      const token = await ask("POST", "/api/v1/me/tokens", { session: admin, body: { name: "a token", permissions: ["system.get"], current: ADMIN_PASSWORD } });
      expect((await ask("GET", "/api/v1/sign-in/settings", { headers: { authorization: `Bearer ${token.body.token}` } })).body.error).toBe("session.unknown");
      expect((await ask("PUT", "/api/v1/sign-in/settings", { body: { ways: { provider: true }, current: ADMIN_PASSWORD }, headers: { authorization: `Bearer ${token.body.token}` } })).body.error).toBe("session.unknown");
      // A27: with proof; W11: with the guard.
      expect((await ask("PUT", "/api/v1/sign-in/settings", { session: admin, body: { ways: { provider: true } } })).body.error).toBe("sign_in.again");
      expect((await ask("PUT", "/api/v1/sign-in/settings", { session: admin, body: { ways: { provider: true }, current: ADMIN_PASSWORD }, headers: { "x-atom-guard": "wrong" } })).body.error).toBe("request.forged");
      // What is said replaces, what is not stays.
      const changed = await ask("PUT", "/api/v1/sign-in/settings", { session: admin, body: { ways: { provider: true }, session: { idle_days: 7 }, tries: { free: 3 }, current: ADMIN_PASSWORD } });
      expect(changed.body).toEqual({
        ways: { password: true, passkey: true, totp: true, provider: true },
        session: { idle_days: 7, latest_days: 90 },
        tries: { free: 3, first_wait_seconds: 1, longest_wait_seconds: 900 },
      });
      expect((await kernel.byUrn("settings/sign-in"))!.doc).toMatchObject({ name: "sign-in", type: "atom.settings", system: true, ways: { provider: true }, session: { idle_days: 7 } });
      // What cannot be is refused, and nothing is changed.
      for (const bad of [
        { ways: { password: false, passkey: false, provider: false } },
        { ways: { provider: "yes" } },
        { ways: { email: true } },
        { session: { idle_days: 0 } },
        { session: { latest_days: 3651 } },
        { session: { idle_days: 1.5 } },
        { tries: { free: -1 } },
        { tries: { first_wait_seconds: 3601 } },
        { tries: { first_wait_seconds: 0 } },
        { tries: { longest_wait_seconds: 0 } },
        { tries: { free: 101 } },
        { tries: { longest_wait_seconds: 86401 } },
        { tries: { first_wait_seconds: 100, longest_wait_seconds: 10 } },
        { tries: [] },
        { origin: "https://elsewhere.example.org" },
      ]) {
        expect([bad, (await ask("PUT", "/api/v1/sign-in/settings", { session: admin, body: { ...bad, current: ADMIN_PASSWORD } })).body.error]).toEqual([bad, "input.invalid"]);
      }
      expect((await ask("GET", "/api/v1/sign-in/settings", { session: admin })).body).toEqual(changed.body);
      const restored = await ask("PUT", "/api/v1/sign-in/settings", { session: admin, body: { tries: { free: 3, first_wait_seconds: 1, longest_wait_seconds: 900 }, current: ADMIN_PASSWORD } });
      expect(restored.status).toBe(200);
      // The edges of the numbers are taken; and passwords alone, which the administrator has, are enough.
      const edges = await ask("PUT", "/api/v1/sign-in/settings", { session: admin, body: { ways: { passkey: false, provider: false }, session: { idle_days: 1, latest_days: 3650 }, tries: { free: 0, first_wait_seconds: 1, longest_wait_seconds: 1 }, current: ADMIN_PASSWORD } });
      expect(edges.body).toEqual({ ways: { password: true, passkey: false, totp: true, provider: false }, session: { idle_days: 1, latest_days: 3650 }, tries: { free: 0, first_wait_seconds: 1, longest_wait_seconds: 1 } });
      // No try is free now: the tries are set back before the next proof is counted.
      const edged = (await kernel.byUrn("settings/sign-in"))!;
      await kernel.update(edged.id, { doc: { ...edged.doc, tries: { free: 5, first_wait_seconds: 1, longest_wait_seconds: 900 } } });
      expect((await ask("PUT", "/api/v1/sign-in/settings", { session: admin, body: { ways: { passkey: true, provider: true }, session: { idle_days: 7, latest_days: 90 }, tries: { free: 100, first_wait_seconds: 3600, longest_wait_seconds: 86400 }, current: ADMIN_PASSWORD } })).body.tries).toEqual({ free: 100, first_wait_seconds: 3600, longest_wait_seconds: 86400 });
      // A44: a way is on only when it is said to be.
      const now = (await kernel.byUrn("settings/sign-in"))!;
      await kernel.update(now.id, { doc: { ...now.doc, ways: { ...(now.doc.ways as object), passkey: "yes" }, session: { idle_days: 1.5, latest_days: 90 } } });
      const odd = (await ask("GET", "/api/v1/sign-in/settings", { session: admin })).body;
      expect([odd.ways.passkey, odd.session.idle_days]).toEqual([false, 14]);
      await kernel.update(now.id, { doc: now.doc });
      // A38: the one who changes them keeps a way of its own: a switch on that it has no way for does not count.
      for (const ways of [{ password: false, passkey: false }, { password: false, passkey: true, provider: false }]) {
        expect([ways, (await ask("PUT", "/api/v1/sign-in/settings", { session: admin, body: { ways, current: ADMIN_PASSWORD } })).body.error]).toEqual([ways, "input.invalid"]);
      }
      // With a link to a provider there is, providers alone are enough.
      const { keepLink } = await import("./store/providers");
      const idp = await kernel.create({ parent_id: (await kernel.byUrn("idps"))!.id, doc: { name: "a-provider", type: "atom.idp", label: "A provider", issuer: "https://idp.example.org", client_id: "c", admits: "nobody" } });
      const link = await kernel.transaction(tx => keepLink(tx, ids.admin!, idp, "https://idp.example.org", "admin-subject", null));
      try {
        expect((await ask("PUT", "/api/v1/sign-in/settings", { session: admin, body: { ways: { password: false, passkey: false }, current: ADMIN_PASSWORD } })).body.ways).toEqual({ password: false, passkey: false, totp: true, provider: true });
        // A44: what is turned off is off at once.
        expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "user@atom.test", password: PASSWORD } })).body.error).toBe("sign_in.way_off");
        // A link to a provider that is no longer there is no way.
        expect((await ask("PUT", "/api/v1/sign-in/settings", { session: admin, body: { ways: { password: true, passkey: true }, current: ADMIN_PASSWORD } })).status).toBe(200);
        await kernel.remove(idp.id);
        expect((await ask("PUT", "/api/v1/sign-in/settings", { session: admin, body: { ways: { password: false, passkey: false }, current: ADMIN_PASSWORD } })).body.error).toBe("input.invalid");
      } finally {
        await kernel.remove(link.id);
        if ((await kernel.get(idp.id)) !== null) await kernel.remove(idp.id);
      }
    } finally {
      await kernel.update(settings.id, { doc: before });
    }
  });

  test("A30 A32 using a session or a token never undoes its end", async () => {
    const { used, endSession } = await import("./store/sessions");
    const { endToken, makeToken } = await import("./store/tokens");
    const uid = ids["user@atom.test"]!;
    const staleDate = new Date(Date.now() - 5 * 60_000).toISOString();

    // An ended session stays ended when it is used.
    const sessMade = await kernel.transaction(tx => makeSession(tx, uid, "password"));
    await kernel.update(sessMade.session.id, { doc: { ...sessMade.session.doc, used: staleDate } });
    const staleSess = (await kernel.get(sessMade.session.id))!;
    await kernel.transaction(tx => endSession(tx, staleSess, "signed out"));
    await kernel.transaction(tx => used(tx, staleSess));
    const afterSess = (await kernel.get(sessMade.session.id))!;
    expect(typeof afterSess.doc.ended).toBe("string");
    expect(afterSess.doc.used).toBe(staleDate);

    // An ended token stays ended when it is used.
    const tokMade = await kernel.transaction(tx => makeToken(tx, uid, { label: "a program", permissions: ["atom.get"], atoms: null, days: 30 }));
    await kernel.update(tokMade.atom.id, { doc: { ...tokMade.atom.doc, used: staleDate } });
    const staleTok = (await kernel.get(tokMade.atom.id))!;
    await kernel.transaction(tx => endToken(tx, staleTok, "revoked"));
    await kernel.transaction(tx => used(tx, staleTok));
    const afterTok = (await kernel.get(tokMade.atom.id))!;
    expect(typeof afterTok.doc.ended).toBe("string");
    expect(afterTok.doc.used).toBe(staleDate);
  });

  test("A28 setting one's own password stops when the asking session ended during proof", async () => {
    const sessA = await signIn("user@atom.test");
    const sessB = await signIn("user@atom.test");
    const listA = await ask("GET", "/api/v1/me/sessions", { session: sessA });
    const idA = listA.body.sessions.find((s: { this: boolean }) => s.this).id as string;
    const origRun = atom.gate.atOnce.run.bind(atom.gate.atOnce);
    let endedOnce = false;
    const spy = spyOn(atom.gate.atOnce, "run").mockImplementation(async <T>(fn: () => Promise<T>) => {
      const res = await origRun(fn);
      if (!endedOnce) {
        endedOnce = true;
        expect((await ask("DELETE", `/api/v1/me/sessions/${idA}`, { session: sessB })).status).toBe(200);
      }
      return res;
    });
    try {
      const ans = await ask("PUT", "/api/v1/me/password", { session: sessA, body: { password: "should-not-stick-2026!", current: PASSWORD } });
      expect(ans.status).toBe(401);
      expect(ans.body.error).toBe("session.ended");
    } finally {
      spy.mockRestore();
    }
    expect(endedOnce).toBe(true);
    // Old password still signs in, and session B still stands.
    expect((await ask("GET", "/api/v1/me", { session: sessB })).status).toBe(200);
    expect((await ask("POST", "/api/v1/sign-in/password", { body: { name: "user@atom.test", password: PASSWORD } })).status).toBe(200);
  });

  test("A27 W4 removing another user's way checks system.edit on sign-in again inside the write", async () => {
    const { keepPasskey } = await import("./store/passkeys");
    const { ALGORITHMS } = await import("./passkeys");
    const helper = await signIn("user@atom.test");
    const target = ids["other@atom.test"]!;
    const pk = await kernel.transaction(tx =>
      keepPasskey(tx, target, {
        id: new Uint8Array(16).fill(42),
        key: { jwk: { kty: "EC", crv: "P-256", x: "AA", y: "BB" }, alg: ALGORITHMS[0]! },
        counter: 0,
        label: "stays-key",
      }),
    );
    // user@atom.test may read other@atom.test, and has system.edit on sign-in while it proves who it is.
    const rbac = (await kernel.byUrn("rbac"))!;
    const roles = (await kernel.byUrn("roles"))!;
    const signInFolder = (await kernel.byUrn("sign-in"))!;
    const adminGroup = (await kernel.byUrn("group/administrators"))!.id;
    const ownerRole = (await kernel.byUrn("role/owner"))!.id;
    const readerRole = await kernel.create({ parent_id: roles.id, doc: { name: "way reader", type: "atom.role" } });
    await kernel.create({ parent_id: readerRole.id, doc: { name: (await kernel.byUrn("permission/atom.get"))!.id, type: "atom.role.permission" } });
    const editRole = await kernel.create({ parent_id: roles.id, doc: { name: "way editor", type: "atom.role" } });
    await kernel.create({ parent_id: editRole.id, doc: { name: (await kernel.byUrn("permission/system.edit"))!.id, type: "atom.role.permission" } });
    const existingTargetList = await kernel.child(rbac.id, target);
    const targetList = existingTargetList ?? (await kernel.create({ parent_id: rbac.id, doc: { name: target, type: "atom.rbac" } }));
    const existingTargetGrant = await kernel.child(targetList.id, ids["user@atom.test"]!);
    const targetGrant =
      existingTargetGrant === null
        ? await kernel.create({ parent_id: targetList.id, doc: { name: ids["user@atom.test"]!, type: "atom.rbac.user", role_id: readerRole.id } })
        : await kernel.update(existingTargetGrant.id, { doc: { ...existingTargetGrant.doc, role_id: readerRole.id } });
    if (existingTargetList === null) {
      await kernel.create({ parent_id: targetList.id, doc: { name: adminGroup, type: "atom.rbac.group", role_id: ownerRole } });
    }
    const existingSignInList = await kernel.child(rbac.id, signInFolder.id);
    const signInList = existingSignInList ?? (await kernel.create({ parent_id: rbac.id, doc: { name: signInFolder.id, type: "atom.rbac" } }));
    const grantAtom = await kernel.create({ parent_id: signInList.id, doc: { name: ids["user@atom.test"]!, type: "atom.rbac.user", role_id: editRole.id } });
    if (existingSignInList === null) {
      await kernel.create({ parent_id: signInList.id, doc: { name: adminGroup, type: "atom.rbac.group", role_id: ownerRole } });
    }

    const origRun = atom.gate.atOnce.run.bind(atom.gate.atOnce);
    let revokedOnce = false;
    const spy = spyOn(atom.gate.atOnce, "run").mockImplementation(async <T>(fn: () => Promise<T>) => {
      const res = await origRun(fn);
      if (!revokedOnce) {
        revokedOnce = true;
        await kernel.remove(grantAtom.id);
      }
      return res;
    });
    try {
      const ans = await ask("DELETE", `/api/v1/users/${target}/ways/${pk.id}`, { session: helper, body: { current: PASSWORD } });
      expect(ans.status).toBe(403);
      expect(ans.body.error).toBe("permission.denied");
    } finally {
      spy.mockRestore();
      if (existingSignInList === null) await kernel.remove(signInList.id);
      else if ((await kernel.get(grantAtom.id)) !== null) await kernel.remove(grantAtom.id);
      if (existingTargetList === null) await kernel.remove(targetList.id);
      else if (existingTargetGrant !== null) await kernel.update(existingTargetGrant.id, { doc: existingTargetGrant.doc });
      else await kernel.remove(targetGrant.id);
      await kernel.remove(editRole.id);
      await kernel.remove(readerRole.id);
    }
    expect(revokedOnce).toBe(true);
    expect(await kernel.get(pk.id)).not.toBeNull();
    await kernel.remove(pk.id);
  });

  /** Asks, and has the session or the token it asks with end once Atom knows who asks, before anything is written. */
  async function askAsItEnds(method: string, path: string, by: { session?: Session; headers?: Record<string, string> }, body?: unknown): Promise<Answer> {
    const { endSession } = await import("./store/sessions");
    const { endToken } = await import("./store/tokens");
    const reading = kernel.reading.bind(kernel);
    let ended = false;
    let app: Atom | undefined;
    const spy = spyOn(kernel, "reading").mockImplementation((async (work: never) => {
      const got = (await reading(work)) as { state?: string; session?: Atom; token?: Atom } | boolean | null | undefined;
      if (typeof got === "object" && got?.state === "on" && typeof got.token?.doc.app === "string") {
        app = got.token;
      } else if (!ended && ((typeof got === "object" && got?.state === "on") || (app !== undefined && got === true))) {
        ended = true;
        await kernel.transaction(async tx => {
          // SH10: what ends an app's token is the end of its session.
          const session = app === undefined ? (got as { session?: Atom }).session : (await tx.byUrn(`session/${app.doc.session}`))!;
          if (session !== undefined) await endSession(tx, session, "ended by its user");
          else await endToken(tx, (got as { token: Atom }).token, "ended by its user");
        });
      }
      return got;
    }) as typeof kernel.reading);
    try {
      return await ask(method, path, { ...by, body });
    } finally {
      spy.mockRestore();
      expect(ended).toBe(true);
    }
  }

  test("A28 what is asked with a session is written only while it stands", async () => {
    const { codeAt, stepOf } = await import("./steps");
    const user = "user@atom.test";
    const admin = { name: "admin@atom.test", password: ADMIN_PASSWORD };
    const plain = { name: user, password: PASSWORD };
    let secret = Buffer.alloc(0);
    const members = (await kernel.byUrn("group/administrators/members"))!.id;
    const users = (await kernel.byUrn("users"))!.id;
    const home = (await kernel.child((await kernel.byUrn("userdirs"))!.id, ids[user]!))!;
    const note = await kernel.create({ parent_id: home.id, doc: { name: "note.md", type: "atom.file", text: "a note" } });
    const agent = await signIn(user);
    const made = await ask("POST", "/api/v1/me/agents", { session: agent, body: { name: "stands", permissions: ["atom.get"], current: PASSWORD } });
    expect(made.status).toBe(201);
    expect((await ask("POST", `/api/v1/me/agents/${made.body.id}/stop`, { session: agent })).status).toBe(200);
    const asked = await ask("POST", "/api/v1/approvals", { body: { kind: "key", name: "late" } });
    expect(asked.status).toBe(201);
    const pkPair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const pkJwk = (await crypto.subtle.exportKey("jwk", pkPair.publicKey)) as Record<string, string>;
    const pk = await kernel.transaction(tx =>
      keepPasskey(tx, ids[user]!, { id: crypto.getRandomValues(new Uint8Array(16)), key: { jwk: pkJwk, alg: -7 }, counter: 0, label: "original-key" }),
    );
    const rows: { who: { name: string; password: string }; method: string; path: string; body?: () => Record<string, unknown>; before?: (session: Session) => Promise<void> }[] = [
      {
        who: plain,
        method: "POST",
        path: "/api/v1/me/ways/app/confirm",
        before: async session => {
          const added = await ask("POST", "/api/v1/me/ways/app", { session, body: { current: PASSWORD } });
          expect(added.status).toBe(201);
          const bits = [...added.body.secret].map((c: string) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("");
          secret = Buffer.from(bits.match(/.{8}/g)!.map(b => parseInt(b, 2)));
        },
        body: () => ({ code: codeAt(secret, stepOf(Date.now())) }),
      },
      { who: plain, method: "POST", path: "/api/v1/me/ways/app", body: () => ({ current: PASSWORD }) },
      { who: plain, method: "PATCH", path: `/api/v1/me/ways/${pk.id}`, body: () => ({ name: "late-name", current: PASSWORD }) },
      { who: plain, method: "PUT", path: "/api/v1/me/password", body: () => ({ password: "a-late-replacement-password", current: PASSWORD }) },
      { who: plain, method: "POST", path: "/api/v1/me/tokens", body: () => ({ name: "late", permissions: ["atom.get"], current: PASSWORD }) },
      { who: plain, method: "POST", path: "/api/v1/me/agents", body: () => ({ name: "late", permissions: ["atom.get"], current: PASSWORD }) },
      { who: plain, method: "PATCH", path: `/api/v1/me/agents/${made.body.id}`, body: () => ({ name: "renamed" }) },
      { who: plain, method: "POST", path: `/api/v1/me/agents/${made.body.id}/start`, body: () => ({ current: PASSWORD }) },
      { who: plain, method: "POST", path: `/api/v1/me/agents/${made.body.id}/stop` },
      { who: plain, method: "POST", path: "/api/v1/me/agents/stop" },
      { who: plain, method: "POST", path: `/api/v1/me/agents/${made.body.id}/refuse-waiting` },
      { who: plain, method: "DELETE", path: "/api/v1/me/sessions" },
      { who: plain, method: "DELETE", path: "/api/v1/me/tokens" },
      { who: plain, method: "POST", path: `/api/v1/approvals/${asked.body.id}/allow`, body: () => ({ verify: asked.body.code, current: PASSWORD }) },
      { who: admin, method: "POST", path: "/api/v1/me/recoveries/none/dismiss", body: () => ({}) },
      { who: admin, method: "POST", path: "/api/v1/me/recoveries/none/revoke", body: () => ({}) },
      { who: admin, method: "PUT", path: `/api/v1/users/${ids["other@atom.test"]}/password`, body: () => ({ password: "another long password", current: ADMIN_PASSWORD }) },
      { who: admin, method: "POST", path: "/api/v1/atoms", body: () => ({ parent_id: members, doc: { name: ids["other@atom.test"], type: "atom.group.member" } }) },
      { who: admin, method: "POST", path: "/api/v1/atoms", body: () => ({ parent_id: users, doc: { name: "late@atom.test", type: "atom.user" } }) },
      { who: admin, method: "PATCH", path: `/api/v1/atoms/${ids["other@atom.test"]}`, body: () => ({ doc: { name: "other@atom.test", type: "atom.user", off: true } }) },
      { who: admin, method: "DELETE", path: `/api/v1/atoms/${ids["other@atom.test"]}` },
      { who: plain, method: "DELETE", path: "/api/v1/me/bin" },
      { who: plain, method: "PUT", path: `/api/v1/atoms/${note.id}/draft`, body: () => ({ revision: note.revision, base: null, text: "late" }) },
      { who: admin, method: "PUT", path: "/api/v1/sign-in/settings", body: () => ({ session: { idle_days: 3 }, current: ADMIN_PASSWORD }) },
    ];
    for (const [at, row] of rows.entries()) {
      from = `127.0.8.${at + 1}`;
      const asking = await signIn(row.who.name, row.who.password);
      await row.before?.(asking);
      const got = await askAsItEnds(row.method, row.path, { session: asking }, row.body?.());
      expect([row.method, row.path, got.status, got.body]).toEqual([row.method, row.path, 401, { error: "session.ended" }]);
      // A8: and its cookie is cleared.
      expect([row.path, got.cookie]).toEqual([row.path, expect.stringContaining("Max-Age=0")]);
    }
    // Nothing of it was written.
    const after = await signIn(user);
    expect((await ask("GET", "/api/v1/me/tokens", { session: after })).body.tokens.map((one: { name: string }) => one.name)).not.toContain("late");
    const agents = (await ask("GET", "/api/v1/me/agents", { session: after })).body.agents as { name: string; stopped: unknown }[];
    expect(agents.map(one => one.name)).toEqual(["stands"]);
    expect(agents[0]!.stopped).not.toBeNull();
    expect(await kernel.child(members, ids["other@atom.test"]!)).toBeNull();
    expect(await kernel.child(users, "late@atom.test")).toBeNull();
    expect((await kernel.get(pk.id))?.doc.label).toBe("original-key");
    // Whoever it was about signs in as before.
    await signIn("other@atom.test");
  });

  test("A28 A32 AG11 what is asked with a token or an agent's key is written only while it stands", async () => {
    const user = "user@atom.test";
    const owner = await signIn(user);
    const home = (await kernel.child((await kernel.byUrn("userdirs"))!.id, ids[user]!))!;
    const made = await ask("POST", "/api/v1/me/tokens", { session: owner, body: { name: "writer", permissions: ["atom.get", "atom.create"], current: PASSWORD } });
    const agent = await ask("POST", "/api/v1/me/agents", { session: owner, body: { name: "writer", permissions: ["atom.get", "atom.create"], current: PASSWORD } });
    const key = await ask("POST", `/api/v1/me/agents/${agent.body.id}/keys`, { session: owner, body: { name: "one", current: PASSWORD } });
    expect([made.status, agent.status, key.status]).toEqual([201, 201, 201]);
    for (const [name, token] of [["by a token", made.body.token], ["by an agent", key.body.token]]) {
      const body = { parent_id: home.id, doc: { name, type: "atom.folder" } };
      const got = await askAsItEnds("POST", "/api/v1/atoms", { headers: { authorization: `Bearer ${token}` } }, body);
      expect([name, got.status, got.body]).toEqual([name, 401, { error: "token.ended" }]);
      expect(await kernel.child(home.id, name!)).toBeNull();
    }
    // SH10: an app's token ends with the session it was opened in.
    const note = await kernel.create({ parent_id: home.id, doc: { name: "open.txt", type: "atom.file.text", text: "as it was" } });
    const editor = ((await ask("GET", "/api/v1/apps", { session: owner })).body.apps as { id: Id; scope: string; name: string }[]).find(one => one.scope === "@avioos" && one.name === "editor")!;
    for (const [at, method, path, body] of [
      [1, "PATCH", `/api/v1/atoms/${note.id}`, { doc: { name: "open.txt", type: "atom.file.text", text: "late" } }],
      [2, "PUT", `/api/v1/atoms/${note.id}/draft`, { revision: note.revision, base: null, text: "late" }],
    ] as const) {
      from = `127.0.9.${at}`;
      const session = await signIn(user);
      const opened = await ask("POST", `/api/v1/apps/${editor.id}/open`, { session, body: { atom: note.id, mode: "edit" } });
      expect(opened.status).toBe(200);
      const got = await askAsItEnds(method, path, { headers: { authorization: `Bearer ${opened.body.token}` } }, body);
      expect([method, got.status, got.body]).toEqual([method, 401, { error: "token.ended" }]);
    }
    expect((await kernel.get(note.id))!.doc.text).toBe("as it was");
  });

  test("A27 W4 changing the providers and the settings of sign-in asks the permission again within the write", async () => {
    const { keepProvider } = await import("./store/providers");
    const issuer = "https://issuer.example";
    const provider = await kernel.transaction(tx => keepProvider(tx, atom.gate.key, { name: "kept", label: "Kept", issuer, clientId: "a", clientSecret: null, admits: "nobody" }, null));
    const members = (await kernel.byUrn("group/administrators/members"))!;
    const helper = await signIn("user@atom.test");
    const rows = [
      { method: "PUT", path: "/api/v1/sign-in/settings", body: { session: { idle_days: 3 } } },
      { method: "PUT", path: `/api/v1/sign-in/providers/${provider.id}`, body: { name: "kept", label: "Changed", issuer, client_id: "a", admits: "nobody" } },
      { method: "DELETE", path: `/api/v1/sign-in/providers/${provider.id}`, body: {} },
    ];
    const run = atom.gate.atOnce.run.bind(atom.gate.atOnce);
    for (const row of rows) {
      const member = await kernel.create({ parent_id: members.id, doc: { name: ids["user@atom.test"]!, type: "atom.group.member" } });
      const spy = spyOn(atom.gate.atOnce, "run").mockImplementation(async <T>(work: () => Promise<T>) => {
        const got = await run(work);
        if ((await kernel.get(member.id)) !== null) await kernel.remove(member.id);
        return got;
      });
      try {
        const got = await ask(row.method, row.path, { session: helper, body: { ...row.body, current: PASSWORD } });
        expect([row.method, row.path, got.status, got.body.error]).toEqual([row.method, row.path, 403, "permission.denied"]);
      } finally {
        spy.mockRestore();
      }
      expect(await kernel.get(member.id)).toBeNull();
    }
    expect((await kernel.get(provider.id))!.doc.label).toBe("Kept");
    await kernel.remove(provider.id);
  });

  test("AG11 an agent whose time ended stops as it is now, with what its owner changed since", async () => {
    const { endFound } = await import("./agents/stop");
    const owner = await signIn("user@atom.test");
    const made = await ask("POST", "/api/v1/me/agents", { session: owner, body: { name: "narrowed", permissions: ["atom.get", "atom.edit"], current: PASSWORD } });
    const read = (await kernel.get(made.body.id))!;
    await kernel.update(read.id, { doc: { ...read.doc, permissions: ["atom.get"] } });
    const late = Date.parse(String(read.doc.until)) + 1;
    const found = { state: "ended", lapsed: read } as never;
    // Not past its time any more: left as it is.
    await endFound(kernel, found, late - 2);
    expect((await kernel.get(read.id))!.doc).toMatchObject({ permissions: ["atom.get"] });
    expect((await kernel.get(read.id))!.doc.stopped).toBeUndefined();
    await endFound(kernel, found, late);
    expect((await kernel.get(read.id))!.doc).toMatchObject({ permissions: ["atom.get"], stopped: { why: "its time ended" } });
    // One removed meanwhile: nothing to stop.
    expect((await ask("DELETE", `/api/v1/me/agents/${read.id}`, { session: owner })).status).toBe(200);
    await endFound(kernel, found, late);
    expect(await kernel.get(read.id)).toBeNull();
  });
});
