// C3 and C8 (the-record-of-changes.md): who the server's writes are by, asked of the kernel's
// `changes`, as most of them lie in the secret folders; and the record as an administrator
// reads it over HTTP.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Change, Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import { FORMAT } from "../kernel/store";
import { SECRET_FOLDERS } from "./atoms";
import { newest, since as read } from "./record/testing";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";

const PASSWORD = "a long enough password";
const ADMIN_PASSWORD = "the administrator's own password";
const C = "/api/v1/changes";
const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };

let atom: Started;
let kernel: Kernel;
let from = "127.0.30.1";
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

async function ask(method: string, path: string, options: { body?: unknown; session?: Session; token?: string; on?: Started } = {}): Promise<Answer> {
  const on = options.on ?? atom;
  const headers: Record<string, string> = { host: `localhost:${on.port}`, "x-forwarded-for": from };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.session) {
    headers.origin = on.origin;
    headers.cookie = options.session.cookie;
    if (method !== "GET") headers["x-atom-guard"] = options.session.guard;
  }
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
  const answer = await fetch(`http://127.0.0.1:${on.port}${path}`, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  const text = await answer.text();
  return { status: answer.status, body: text === "" ? null : JSON.parse(text), cookie: answer.headers.getSetCookie().filter(set => !/^(__Host-)?avioos-known/.test(set)).join(", ") || null };
}

async function signIn(name: string, password = PASSWORD, on?: Started): Promise<Session> {
  const answer = await ask("POST", "/api/v1/sign-in/password", { body: { name, password }, on });
  expect([name, answer.status]).toEqual([name, 200]);
  return { cookie: answer.cookie!.split(";")[0]!, guard: answer.body.guard };
}

async function tokenFor(session: Session, spec: Record<string, unknown>, current = PASSWORD): Promise<string> {
  const made = await ask("POST", "/api/v1/me/tokens", { session, body: { current, ...spec } });
  expect(made.status).toBe(201);
  return made.body.token;
}

/** The newest number of the record. */
const last = (of: Kernel = kernel): Promise<number> => newest(of);

/** The changes after a number, read to the end, as the kernel says them. */
const since = (after: number, of: Kernel = kernel): Promise<Change[]> => read(of, after);

/** The ids of the secret folders that are there. */
const secret = async (of: Kernel = kernel): Promise<Id[]> => {
  const out: Id[] = [];
  for (const urn of SECRET_FOLDERS) {
    const atom = await of.byUrn(urn);
    if (atom !== null) out.push(atom.id);
  }
  return out;
};
const inSecret = (change: Change, folders: Id[]): boolean => folders.some(folder => change.path.includes(folder) || change.from?.path.includes(folder) === true);

async function setUp(on: Started): Promise<Id> {
  const code = lines.findLast(line => line.startsWith("the setup code: "))!.slice("the setup code: ".length);
  const setup = await ask("POST", "/api/v1/setup", { body: { code, name: "admin@atom.test", password: ADMIN_PASSWORD }, on });
  expect(setup.status).toBe(201);
  return setup.body.user.id;
}

beforeAll(async () => {
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_FRONT: "127.0.0.1" }), log);
  kernel = atom.kernel;
  ids.seeded = String(await last());
  ids.admin = await setUp(atom);
  ids.setUp = String(await last());
  const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
  const people = (await kernel.byUrn("users"))!.id;
  for (const name of ["writer@atom.test", "other@atom.test"]) {
    const made = await ask("POST", "/api/v1/atoms", { session: admin, body: { parent_id: people, doc: { name, type: "atom.user" } } });
    ids[name] = made.body.id;
    expect((await ask("PUT", `/api/v1/users/${made.body.id}/password`, { session: admin, body: { password: PASSWORD, current: ADMIN_PASSWORD } })).status).toBe(200);
  }
  ids.directory = (await kernel.child((await kernel.byUrn("userdirs"))!.id, ids["writer@atom.test"]!))!.id;
});

afterAll(async () => {
  await atom.stop();
});

beforeEach(() => {
  from = `127.0.30.${++tests}`;
});

describe("server: who a write is by", () => {
  test("C1 C3 the load of the seed is in the record, each operation of it, by nobody", async () => {
    const seeded = (await since(0)).slice(0, Number(ids.seeded));
    expect(seeded.length).toBeGreaterThan(150);
    expect(seeded.every(change => change.by === null)).toBe(true);
    // every atom of the seed was made once; one that names another was changed after
    expect(seeded.filter(change => change.kind === "created").map(change => change.id)).toContain((await kernel.byUrn("permission/changes.read"))!.id);
    expect(new Set(seeded.map(change => change.kind))).toEqual(new Set(["created", "updated"]));
  });

  test("C3 setting up writes as nobody the user, its password and its membership of the administrators; what is made for the user is by it", async () => {
    const written = (await since(Number(ids.seeded))).slice(0, Number(ids.setUp) - Number(ids.seeded));
    const admin = ids.admin!;
    const by = (where: (change: Change) => boolean) => written.filter(where).map(change => change.by);
    const under = async (urn: string) => {
      const id = (await kernel.byUrn(urn))!.id;
      return (change: Change) => change.path.includes(id);
    };
    // the user, its membership of the administrators, its folder of signing in and its password: nobody asked who is signed in
    expect(by(change => change.id === admin)).toEqual([null]);
    expect(by(await under("group/administrators/members"))).toEqual([null]);
    const underSignIn = await under("sign-in");
    expect(by(underSignIn).every(who => who === null)).toBe(true);
    expect(by(underSignIn).length).toBeGreaterThan(0);
    // A3, A48: its membership of `authenticated`, its directory, the list of it and its grants
    expect(by(await under("group/authenticated/members"))).toEqual([admin]);
    expect(by(await under("userdirs"))).toEqual([admin]);
    expect(by(await under("rbac"))).toEqual([admin, admin, admin]);
    // and nothing else was written
    expect(written.every(change => change.by === null || change.by === admin)).toBe(true);
  });

  test("C3 signing in writes its session as nobody", async () => {
    const before = await last();
    await signIn("writer@atom.test");
    const written = await since(before);
    const sessionsId = (await kernel.byUrn("sessions"))!.id;
    expect(written.length).toBeGreaterThan(0);
    expect(written.every(change => change.by === null && change.path.includes(sessionsId))).toBe(true);
    expect(written.some(change => change.kind === "created" && change.type === "atom.user.session")).toBe(true);
  });

  test("C3 what a request about atoms writes is by the one who asks: what it makes, changes, moves and removes", async () => {
    const writer = await signIn("writer@atom.test");
    const who = ids["writer@atom.test"]!;
    const before = await last();
    const folder = (await ask("POST", "/api/v1/atoms", { session: writer, body: { parent_id: ids.directory, doc: { name: "folder", type: "atom.folder" } } })).body.id as Id;
    const page = (await ask("POST", "/api/v1/atoms", { session: writer, body: { parent_id: ids.directory, doc: { name: "page", type: "atom" } } })).body.id as Id;
    expect((await ask("PATCH", `/api/v1/atoms/${page}`, { session: writer, body: { doc: { name: "page", type: "atom", text: "more" } } })).status).toBe(200);
    expect((await ask("POST", `/api/v1/atoms/${page}/move`, { session: writer, body: { parent_id: folder } })).status).toBe(200);
    expect((await ask("DELETE", `/api/v1/atoms/${folder}`, { session: writer })).status).toBe(200);
    const afterChanges = await since(before);
    expect(afterChanges.map(change => [change.kind, change.id, change.by])).toEqual([
      ["created", folder, who],
      ["created", page, who],
      ["updated", page, who],
      ["moved", page, who],
      // a remove took no user before: it says who asked, and how many went
      ["removed", folder, who],
    ]);
    expect(afterChanges.at(-1)!.atoms).toBe(2);
    // a request that is refused writes nothing
    const refused = await last();
    expect((await ask("DELETE", `/api/v1/atoms/${(await kernel.byUrn("types"))!.id}`, { session: writer })).status).toBeGreaterThanOrEqual(400);
    expect((await ask("POST", "/api/v1/atoms", { session: writer, body: { parent_id: ids.directory, doc: { name: "no type" } } })).status).toBe(400);
    expect(await last()).toBe(refused);
  });

  test("C3 a user that an administrator makes and removes: all that is made for it and goes with it is by the administrator", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const before = await last();
    const made = await ask("POST", "/api/v1/atoms", { session: admin, body: { parent_id: (await kernel.byUrn("users"))!.id, doc: { name: "gone@atom.test", type: "atom.user" } } });
    expect(made.status).toBe(201);
    expect((await ask("PUT", `/api/v1/users/${made.body.id}/password`, { session: admin, body: { password: PASSWORD, current: ADMIN_PASSWORD } })).status).toBe(200);
    // the user, its membership, its directory, the list and its two grants; its folder of signing in and its password
    const making = await since(before);
    expect(making.length).toBeGreaterThanOrEqual(8);
    expect(making.every(change => change.by === ids.admin)).toBe(true);

    const removing = await last();
    expect((await ask("DELETE", `/api/v1/atoms/${made.body.id}`, { session: admin })).status).toBe(200);
    const went = await since(removing);
    // the user, and what Atom keeps of it: each a removal, each by who asked
    expect(went.map(change => change.kind)).toContain("removed");
    expect(went.find(change => change.id === made.body.id)).toMatchObject({ kind: "removed", by: ids.admin });
    expect(went.every(change => change.by === ids.admin)).toBe(true);
    expect(went.length).toBeGreaterThan(1);
  });

  test("C3 what a request writes of signing in is by the one who asks: a password, a token and its end, the settings", async () => {
    const writer = await signIn("writer@atom.test");
    const who = ids["writer@atom.test"]!;
    const before = await last();
    expect((await ask("PUT", "/api/v1/me/password", { session: writer, body: { password: PASSWORD, current: PASSWORD } })).status).toBe(200);
    const made = await ask("POST", "/api/v1/me/tokens", { session: writer, body: { current: PASSWORD, name: "a program", permissions: ["atom.get"] } });
    expect(made.status).toBe(201);
    expect((await ask("DELETE", `/api/v1/me/tokens/${made.body.id}`, { session: writer })).status).toBe(200);
    const written = await since(before);
    const secretFolders = await secret();
    expect(written.map(change => change.type)).toEqual(expect.arrayContaining(["atom.user.password", "atom.user.token"]));
    expect(written.filter(change => change.id === made.body.id).map(change => [change.kind, change.by])).toEqual([
      ["created", who],
      ["updated", who],
    ]);
    expect(written.every(change => change.by === who && inSecret(change, secretFolders))).toBe(true);

    // the settings of sign-in lie outside the secret folders: the change says the administrator, and so does the atom (R10)
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const setting = await last();
    const settings = (await kernel.byUrn("settings/sign-in"))!;
    expect((await ask("PUT", "/api/v1/sign-in/settings", { session: admin, body: { tries: { free: 6 }, current: ADMIN_PASSWORD } })).status).toBe(200);
    expect((await since(setting)).map(change => [change.kind, change.id, change.by])).toEqual([["updated", settings.id, ids.admin!]]);
    expect((await kernel.get(settings.id))!.updated_by).toEqual(ids.admin!);
  });

  test("C3 a token writes in the name of its user: a version published, taken back and given again", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const token = await tokenFor(admin, { name: "publishes", permissions: ["atom.get", "atom.list", "atom.create", "atom.edit"] }, ADMIN_PASSWORD);
    const before = await last();
    const R = "/api/v1/registry/@acme/notes/1.0.0";
    expect((await ask("PUT", R, { token, body: { kind: "fnet.flow", doc: { runtime: "bun" } } })).status).toBe(201);
    expect((await ask("PUT", `${R}/yanked`, { token, body: { yanked: true } })).status).toBe(200);
    expect((await ask("PUT", `${R}/yanked`, { token, body: { yanked: false } })).status).toBe(200);
    // the scope, its list and the two grants of it, the entry, the version, the mark, and the mark taken away
    // (beside them, by nobody: when the token was last used, which Atom keeps for itself)
    const written = await since(before);
    const secretFolders = await secret();
    expect(written.filter(change => inSecret(change, secretFolders)).map(change => [change.type, change.by])).toEqual([["atom.user.token", null]]);
    expect(written.filter(change => !inSecret(change, secretFolders)).map(change => [change.kind, change.type, change.by])).toEqual([
      ["created", "registry.scope", ids.admin!],
      ["created", "atom.rbac", ids.admin!],
      ["created", "atom.rbac.user", ids.admin!],
      ["created", "atom.rbac.group", ids.admin!],
      ["created", "fnet.flow", ids.admin!],
      ["created", "fnet.flow.version", ids.admin!],
      ["created", "registry.mark", ids.admin!],
      ["removed", "registry.mark", ids.admin!],
    ]);

    // a version withdrawn, which only a session of an administrator does: its mark is made in that name too
    const withdrawing = await last();
    expect((await ask("PUT", `${R}/withdrawn`, { session: admin, body: { withdrawn: true } })).status).toBe(200);
    const withdrawn = await since(withdrawing);
    expect(withdrawn.length).toBeGreaterThan(0);
    expect(withdrawn.map(change => change.by)).toEqual(Array(withdrawn.length).fill(ids.admin!));
    expect(withdrawn.map(change => change.name)).toContain("withdrawn:1.0.0");
  });

  test("C3 the guest writes in the guest's name, where it may write", async () => {
    const guest = (await kernel.byUrn("user/guest"))!.id;
    // The guest is made an owner of a folder of its own, as an administrator can.
    const open = await kernel.create({ parent_id: ids.directory!, doc: { name: "open to all", type: "atom.folder" } });
    const list = await kernel.create({ parent_id: (await kernel.byUrn("rbac"))!.id, doc: { name: open.id, type: "atom.rbac" } });
    await kernel.create({ parent_id: list.id, doc: { name: guest, type: "atom.rbac.user", role_id: (await kernel.byUrn("role/owner"))!.id } });
    const before = await last();
    const made = await ask("POST", "/api/v1/atoms", { body: { parent_id: open.id, doc: { name: "left by a guest", type: "atom" } } });
    expect(made.status).toBe(201);
    expect((await ask("DELETE", `/api/v1/atoms/${made.body.id}`)).status).toBe(200);
    expect((await since(before)).map(change => [change.kind, change.by])).toEqual([
      ["created", guest],
      ["removed", guest],
    ]);
  });

  test("C3 a session is ended in the name of who ended it: its user, by one request or by signing out, and an administrator", async () => {
    const who = ids["other@atom.test"]!;
    const one = await signIn("other@atom.test");
    await signIn("other@atom.test");
    await signIn("other@atom.test");
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const ended = async (after: number) => (await since(after)).map(change => [change.kind, change.type, change.by]);

    // one of its own, by its id
    const sessions = (await ask("GET", "/api/v1/me/sessions", { session: one })).body.sessions as { id: Id; this: boolean }[];
    const another = sessions.find(session => !session.this)!.id;
    let before = await last();
    expect((await ask("DELETE", `/api/v1/me/sessions/${another}`, { session: one })).body).toEqual({ ended: 1 });
    expect((await since(before)).map(change => [change.kind, change.id, change.by])).toEqual([["updated", another, who]]);

    // the others, by an administrator
    before = await last();
    const byAdmin = await ask("DELETE", `/api/v1/users/${who}/sessions`, { session: admin });
    expect(byAdmin.status).toBe(200);
    expect(byAdmin.body.ended).toBeGreaterThanOrEqual(2);
    expect(await ended(before)).toEqual(Array(byAdmin.body.ended).fill(["updated", "atom.user.session", ids.admin!]));

    // and the one it signs out of
    const again = await signIn("other@atom.test");
    before = await last();
    expect((await ask("POST", "/api/v1/sign-out", { session: again })).status).toBe(200);
    expect(await ended(before)).toEqual([["updated", "atom.user.session", who]]);
  });

  test("C3 switching a user off ends its sessions and tokens in the administrator's name; one that Atom finds ended while it finds who asks is by nobody", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const who = ids["other@atom.test"]!;
    const theirs = await signIn("other@atom.test");
    const token = await tokenFor(theirs, { name: "a program", permissions: ["atom.get"] });
    const doc = (await kernel.get(who))!.doc;

    const before = await last();
    expect((await ask("PATCH", `/api/v1/atoms/${who}`, { session: admin, body: { doc: { ...doc, off: true } } })).status).toBe(200);
    const written = await since(before);
    // the user, then each session and token of it that was not yet written as ended: all in the name of who asked
    expect(written[0]).toMatchObject({ kind: "updated", id: who, by: ids.admin });
    expect(written.slice(1).map(change => change.type).sort()).toEqual(expect.arrayContaining(["atom.user.session", "atom.user.token"]));
    expect(written.every(change => change.by === ids.admin)).toBe(true);
    expect((await ask("GET", "/api/v1/me", { session: theirs })).status).toBe(401);
    expect((await ask("GET", "/api/v1/me", { token })).status).toBe(401);
    expect((await ask("PATCH", `/api/v1/atoms/${who}`, { session: admin, body: { doc } })).status).toBe(200);

    // A user switched off without its sessions being ended (written past the request that ends them): the next request with one ends it, and nobody asked for that.
    const late = await signIn("other@atom.test");
    await kernel.update(who, { doc: { ...doc, off: true } });
    const found = await last();
    expect((await ask("GET", "/api/v1/me", { session: late })).status).toBe(401);
    expect((await since(found)).map(change => [change.kind, change.type, change.by])).toEqual([["updated", "atom.user.session", null]]);
    await kernel.update(who, { doc });
  });

  test("C3 what Atom keeps while it finds who asks is by nobody: when a session was last used", async () => {
    const writer = await signIn("writer@atom.test");
    const sessions = (await kernel.child((await kernel.byUrn("sessions"))!.id, ids["writer@atom.test"]!))!;
    // A30: it is written at most once a minute: each of the user's sessions was used two minutes ago
    for (const session of (await kernel.children(sessions.id, { limit: 1000 })).atoms) {
      await kernel.update(session.id, { doc: { ...session.doc, used: new Date(Date.now() - 120_000).toISOString() } });
    }
    const before = await last();
    expect((await ask("GET", "/api/v1/me", { session: writer })).status).toBe(200);
    const written = await since(before);
    expect(written.map(change => [change.kind, change.type, change.by])).toEqual([["updated", "atom.user.session", null]]);
    // and the atom goes on naming nobody, as nobody wrote it with a name
    expect((await kernel.get(written[0]!.id))!.updated_by).toBeNull();
  });
});

describe("server: a store of an earlier format", () => {
  test("ST6 C9 a server that brings a store to the format of this Atom says where the copy of it is, and its record begins with what the server writes", async () => {
    const folder = mkdtempSync(join(tmpdir(), "atom-earlier-"));
    const file = join(folder, "atom.db");
    copyFileSync(join(import.meta.dir, "..", "kernel", "fixtures", "format-2.sqlite"), file);
    const said: string[] = [];
    // The store in the repository has the fingerprint of a key that never was. It is given one a server can be told of, and a new key takes that one's place, said on purpose (A45).
    const fingerprint = "0123456789abcdef".repeat(4);
    const db = new Database(file);
    db.run("update store set value = ? where name = 'key_fingerprint'", [fingerprint]);
    db.close(true);
    const settings = { AVIOOS_STORE: file, AVIOOS_KEY_FILE: join(folder, "atom.key"), AVIOOS_PORT: "0", AVIOOS_KEY_REPLACED: fingerprint.slice(0, 16) };
    const older = await start(testSettings(settings), { info: line => said.push(line), error: line => said.push(line) });
    try {
      const copy = `${file}.format-2.copy`;
      expect(said.filter(line => line.startsWith(`the store was brought to format ${FORMAT}`))).toEqual([`the store was brought to format ${FORMAT}; as it was before, it is in ${copy}: keep it as carefully as the store, and remove it when nobody will go back to it`]);
      expect(existsSync(copy)).toBe(true);
      // what the store held before is not in the record
      const record = await older.kernel.changes(0, 1000);
      expect(record.changes.some(change => change.name === "notes" || change.name === "first")).toBe(false);
      // SU3, SU5, SU9: a store from an earlier seed revision is brought forward (not loaded whole again), gaining `changes.read`.
      expect(said.some(line => line.startsWith("the seed: revision 7 (inferred) to "))).toBe(true);
      expect(await older.kernel.byUrn("permission/changes.read")).not.toBeNull();
    } finally {
      await older.stop();
      rmSync(folder, { recursive: true, force: true });
    }
    // one that is at this format says nothing of a copy
    expect(lines.some(line => line.startsWith("the store was brought to format"))).toBe(false);
  });
});

describe("server: the record of changes, read", () => {
  test("C8 it is read by a member of the administrators and nobody else: in a session, or with a token that names changes.read and no atoms", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const writer = await signIn("writer@atom.test");
    const denied = { status: 403, body: { error: "permission.denied", permission: "changes.read" } };

    expect((await ask("GET", C, { session: admin })).status).toBe(200);
    expect(await ask("GET", C)).toMatchObject(denied);
    expect(await ask("GET", C, { session: writer })).toMatchObject(denied);
    // whatever is granted: the owner of everything is no administrator
    const everything = await kernel.child((await kernel.byUrn("rbac"))!.id, (await kernel.byUrn("system"))!.id);
    expect(everything).not.toBeNull();
    await kernel.create({ parent_id: everything!.id, doc: { name: ids["other@atom.test"]!, type: "atom.rbac.user", role_id: (await kernel.byUrn("role/owner"))!.id } });
    expect(await ask("GET", C, { session: await signIn("other@atom.test") })).toMatchObject(denied);

    // a token is its user with less (A33)
    const reads = await tokenFor(admin, { name: "reads", permissions: ["changes.read"] }, ADMIN_PASSWORD);
    expect((await ask("GET", C, { token: reads })).status).toBe(200);
    const other = await tokenFor(admin, { name: "other", permissions: ["atom.get", "flow.run"] }, ADMIN_PASSWORD);
    expect(await ask("GET", C, { token: other })).toMatchObject(denied);
    // one that names atoms is its user on those atoms alone, and the record is of the whole store
    const narrow = await tokenFor(admin, { name: "narrow", permissions: ["changes.read"], atoms: [(await kernel.byUrn("userdirs"))!.id] }, ADMIN_PASSWORD);
    expect(await ask("GET", C, { token: narrow })).toMatchObject(denied);
    // and a token of who is no administrator reads nothing, whatever it names
    const theirs = await tokenFor(writer, { name: "theirs", permissions: ["changes.read"] });
    expect(await ask("GET", C, { token: theirs })).toMatchObject(denied);
  });

  test("C8 who asks is asked first, then the query: digits and nothing else, the first where one is said twice", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const wrong = ["limit=0", "limit=1001", "limit=x", "limit=", "limit=1.5", "limit=-1", "limit=+1", "limit=1e2", "after=-1", "after=1.5", "after=", "after=x", "after=0x10", "after=9007199254740992", "after=12345678901234567"];
    for (const query of wrong) {
      expect([query, await ask("GET", `${C}?${query}`, { session: admin })]).toMatchObject([query, { status: 400, body: { error: "input.invalid" } }]);
      // a wrong query is told to nobody else
      expect([query, (await ask("GET", `${C}?${query}`)).body.error]).toEqual([query, "permission.denied"]);
    }
    const now = await last();
    // the first of each is taken
    const twice = await ask("GET", `${C}?after=${now - 3}&limit=2&after=x&limit=x`, { session: admin });
    expect([twice.status, twice.body.read, twice.body.missed]).toEqual([200, now - 1, false]);
    // the greatest number a reader can say, and the most it can ask for
    expect((await ask("GET", `${C}?after=9007199254740991&limit=1000`, { session: admin })).body).toEqual({ changes: [], read: now, last: now, missed: true });
    // a hundred where no limit is said, from the first where no number is
    const whole = await ask("GET", C, { session: admin });
    expect([whole.body.read, whole.body.missed]).toEqual([100, false]);
  });

  test("C8 the answer is the changes as the kernel says them, the number that was read up to, the newest, and whether some were missed", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const writer = await signIn("writer@atom.test");
    const before = await last();
    const page = (await ask("POST", "/api/v1/atoms", { session: writer, body: { parent_id: ids.directory, doc: { name: "seen", type: "atom", text: "what it holds" } } })).body.id as Id;
    expect((await ask("PATCH", `/api/v1/atoms/${page}`, { session: writer, body: { doc: { name: "seen again", type: "atom" } } })).status).toBe(200);
    expect((await ask("DELETE", `/api/v1/atoms/${page}`, { session: writer })).status).toBe(200);

    const read = await ask("GET", `${C}?after=${before}`, { session: admin });
    expect(read.status).toBe(200);
    expect(Object.keys(read.body).sort()).toEqual(["changes", "last", "missed", "read"]);
    expect(read.body.changes).toEqual(JSON.parse(JSON.stringify((await since(before)).slice(0, 3))));
    expect(read.body.changes.map((change: Change) => [change.kind, change.name, change.by])).toEqual([
      ["created", "seen", ids["writer@atom.test"]],
      ["updated", "seen again", ids["writer@atom.test"]],
      ["removed", "seen again", ids["writer@atom.test"]],
    ]);
    expect(read.body.changes[1].was).toEqual({ name: "seen", type: "atom" });
    expect(JSON.stringify(read.body)).not.toContain("what it holds");
    expect([read.body.read, read.body.last, read.body.missed]).toEqual([before + 3, before + 3, false]);

    // from the number it read up to there is nothing, and it stays where it is
    expect((await ask("GET", `${C}?after=${before + 3}`, { session: admin })).body).toEqual({ changes: [], read: before + 3, last: before + 3, missed: false });
    // a number the record did not give: missed, no changes, and `last` is where to go on
    expect((await ask("GET", `${C}?after=${before + 9}`, { session: admin })).body).toEqual({ changes: [], read: before + 3, last: before + 3, missed: true });
  });

  test("C8 a change of what lies, or lay, in a secret folder is left out, and counts against the limit: read says where to go on", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const writer = await signIn("writer@atom.test");
    const before = await last();
    const one = (await ask("POST", "/api/v1/atoms", { session: writer, body: { parent_id: ids.directory, doc: { name: "one", type: "atom" } } })).body.id as Id;
    // three sign-ins: each writes in `sessions`, which no request about atoms reaches (W14)
    for (let n = 0; n < 3; n++) await signIn("other@atom.test");
    const two = (await ask("POST", "/api/v1/atoms", { session: writer, body: { parent_id: ids.directory, doc: { name: "two", type: "atom" } } })).body.id as Id;
    const written = await since(before);
    const secretFolders = await secret();
    const hidden = written.filter(change => inSecret(change, secretFolders));
    expect(hidden.length).toBeGreaterThanOrEqual(3);
    expect(written.map(change => change.id).filter(id => id === one || id === two)).toEqual([one, two]);

    // all of it at once: the two that are told of, and the numbers between them are seen to be missing
    const whole = await ask("GET", `${C}?after=${before}&limit=1000`, { session: admin });
    expect(whole.body.changes.map((change: Change) => change.id)).toEqual([one, two]);
    expect(whole.body.changes[1].number - whole.body.changes[0].number).toBe(hidden.length + 1);
    expect([whole.body.read, whole.body.last, whole.body.missed]).toEqual([before + written.length, before + written.length, false]);

    // a page that read only what is left out is empty, though the newest is ahead, and says where to go on
    const empty = await ask("GET", `${C}?after=${before + 1}&limit=2`, { session: admin });
    expect(empty.body).toEqual({ changes: [], read: before + 3, last: before + written.length, missed: false });
    // page by page from `read`, a reader comes to everything that is told of, once
    const seen: Id[] = [];
    for (let after = before; ; ) {
      const page = (await ask("GET", `${C}?after=${after}&limit=2`, { session: admin })).body;
      seen.push(...page.changes.map((change: Change) => change.id));
      if (page.read === page.last) break;
      expect(page.read).toBe(after + 2);
      after = page.read;
    }
    expect(seen).toEqual([one, two]);

    // C8: between which other changes the hidden writes lie can be told: a user switched off is one change that is answered, and the numbers after it are missing
    const who = ids["other@atom.test"]!;
    const theirs = await signIn("other@atom.test");
    const doc = (await kernel.get(who))!.doc;
    const off = await last();
    expect((await ask("PATCH", `/api/v1/atoms/${who}`, { session: admin, body: { doc: { ...doc, off: true } } })).status).toBe(200);
    const after = await last();
    expect(after - off).toBeGreaterThanOrEqual(2);
    const seenOff = (await ask("GET", `${C}?after=${off}&limit=1000`, { session: admin })).body;
    expect(seenOff.changes.map((change: Change) => [change.number, change.id])).toEqual([[off + 1, who]]);
    expect(seenOff.read).toBe(after);
    expect((await ask("GET", "/api/v1/me", { session: theirs })).status).toBe(401);
    expect((await ask("PATCH", `/api/v1/atoms/${who}`, { session: admin, body: { doc } })).status).toBe(200);

    // each of the secret folders, and what moved into one or out of one: by the path, or by where it lay
    const from = await last();
    const folders = await secret();
    expect(folders).toHaveLength(SECRET_FOLDERS.length);
    const made = [];
    for (let n = 0; n < folders.length; n++) {
      made.push(await kernel.create({ parent_id: folders[n]!, doc: { name: `left-out-${n}`, type: "atom" } }));
    }
    const moving = await kernel.create({ parent_id: ids.directory!, doc: { name: "moving", type: "atom" } });
    // SC12: nothing moves into or out of a secret folder, kept out of the index of names: no change of it to leave out
    await expect(kernel.move(moving.id, folders[0]!)).rejects.toThrow("input.invalid");
    for (const atom of made) await kernel.remove(atom.id);
    await kernel.remove(moving.id);
    const told = (await ask("GET", `${C}?after=${from}&limit=1000`, { session: admin })).body;
    // made outside, and removed outside
    expect(told.changes.map((change: Change) => [change.kind, change.id])).toEqual([
      ["created", moving.id],
      ["removed", moving.id],
    ]);
    expect(told.read).toBe(from + folders.length * 2 + 2);
  });

  test("C8 the permission is the seed's: a token names it; on a store started before the seed had it, none can, and a session reads", async () => {
    expect(await kernel.byUrn("permission/changes.read")).toMatchObject({ type: "atom.permission", name: "changes.read", system: true });

    // A store whose seed has no such permission: an Atom started on it does not load the seed again (A52).
    const older = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_FRONT: "127.0.0.1" }), log);
    try {
      await older.kernel.remove((await older.kernel.byUrn("permission/changes.read"))!.id);
      await setUp(older);
      const admin = await signIn("admin@atom.test", ADMIN_PASSWORD, older);
      expect(await ask("POST", "/api/v1/me/tokens", { session: admin, body: { current: ADMIN_PASSWORD, name: "reads", permissions: ["changes.read"] }, on: older })).toMatchObject({ status: 400, body: { error: "permission.unknown" } });
      const read = await ask("GET", `${C}?after=${await last(older.kernel)}`, { session: admin, on: older });
      expect([read.status, read.body.missed]).toEqual([200, false]);
    } finally {
      await older.stop();
    }
  });
});
