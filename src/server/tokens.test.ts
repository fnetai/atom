// A1, A4, A27 to A34, A54, W15: tokens for programs.

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import { makeToken, TOKENS_AT_MOST } from "./store/tokens";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";

const PASSWORD = "a long enough password";
const ADMIN_PASSWORD = "the administrator's own password";
const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };

let atom: Started;
let kernel: Kernel;
let from = "127.0.20.1";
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

async function ask(method: string, path: string, options: { body?: unknown; session?: Session; token?: string; headers?: Record<string, string> } = {}): Promise<Answer> {
  const headers: Record<string, string> = { host: `localhost:${atom.port}`, "x-forwarded-for": from, ...options.headers };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.session) {
    headers.origin = atom.origin;
    headers.cookie = options.session.cookie;
    if (method !== "GET" && headers["x-atom-guard"] === undefined) headers["x-atom-guard"] = options.session.guard;
  }
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
  const answer = await fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  const text = await answer.text();
  return { status: answer.status, body: text === "" ? null : JSON.parse(text), cookie: answer.headers.getSetCookie().filter(set => !/^(__Host-)?avioos-known/.test(set)).join(", ") || null };
}

async function signIn(name: string, password = PASSWORD): Promise<Session> {
  const answer = await ask("POST", "/api/v1/sign-in/password", { body: { name, password } });
  expect([name, answer.status]).toEqual([name, 200]);
  return { cookie: answer.cookie!.split(";")[0]!, guard: answer.body.guard };
}

/** A token for a user, made as a program's owner makes one. */
async function tokenFor(session: Session, spec: Record<string, unknown>, current = PASSWORD): Promise<{ token: string; id: Id; body: any }> {
  const made = await ask("POST", "/api/v1/me/tokens", { session, body: { current, ...spec } });
  expect(made.status).toBe(201);
  return { token: made.body.token, id: made.body.id, body: made.body };
}

beforeAll(async () => {
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_FRONT: "127.0.0.1" }), log);
  kernel = atom.kernel;
  const code = lines.findLast(line => line.startsWith("the setup code: "))!.slice("the setup code: ".length);
  const setup = await ask("POST", "/api/v1/setup", { body: { code, name: "admin@atom.test", password: ADMIN_PASSWORD } });
  ids.admin = setup.body.user.id;
  const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
  const people = (await kernel.byUrn("users"))!.id;
  for (const name of ["maker@atom.test", "other@atom.test", "many@atom.test", "off@atom.test", "gone@atom.test"]) {
    const made = await ask("POST", "/api/v1/atoms", { session: admin, body: { parent_id: people, doc: { name, type: "atom.user" } } });
    ids[name] = made.body.id;
    expect((await ask("PUT", `/api/v1/users/${made.body.id}/password`, { session: admin, body: { password: PASSWORD, current: ADMIN_PASSWORD } })).status).toBe(200);
  }
  // In the maker's directory: a project with a page in it, and another project beside it.
  const maker = await signIn("maker@atom.test");
  const directory = (await kernel.child((await kernel.byUrn("userdirs"))!.id, ids["maker@atom.test"]!))!.id;
  ids.directory = directory;
  for (const [name, parent] of [["project", directory], ["page", "project"], ["elsewhere", directory]] as const) {
    const made = await ask("POST", "/api/v1/atoms", { session: maker, body: { parent_id: ids[parent] ?? parent, doc: { name, type: "atom.folder" } } });
    expect([name, made.status]).toEqual([name, 201]);
    ids[name] = made.body.id;
  }
});

afterAll(async () => {
  await atom.stop();
});

beforeEach(() => {
  from = `127.0.20.${++tests}`;
});

describe("server: tokens for programs", () => {
  test("A31 A35 a token is atom_ and 48 characters, shown once, kept as its digest, and told by its shape and its check", async () => {
    const maker = await signIn("maker@atom.test");
    const { token, id, body } = await tokenFor(maker, { name: "the build", permissions: ["atom.get"] });
    expect(token).toMatch(/^atom_[A-Za-z0-9_-]{48}$/);
    expect(Object.keys(body).sort()).toEqual(["atoms", "ends", "id", "made", "name", "permissions", "token", "used"]);
    const kept = (await kernel.get(id))!;
    expect(kept.urn).toBe(`token/${new Bun.CryptoHasher("sha256").update(token).digest("hex")}`);
    expect(JSON.stringify(kept)).not.toContain(token.slice(5));
    // Shown once: the list says its name, never the token.
    const listed = await ask("GET", "/api/v1/me/tokens", { session: maker });
    expect(JSON.stringify(listed.body)).not.toContain(token.slice(5));
    expect(JSON.stringify(listed.body)).not.toContain("token/");
    // A request about atoms does not reach it (W14).
    expect((await ask("GET", `/api/v1/atoms/${id}`, { session: maker })).status).toBe(404);
    expect((await ask("GET", `/api/v1/urn/${encodeURIComponent(kept.urn!)}`, { session: maker })).status).toBe(404);
    // One character changed fails its check; one of another shape is not a token; neither is looked up.
    const changed = token.slice(0, 10) + (token[10] === "A" ? "B" : "A") + token.slice(11);
    const looked = spyOn(kernel, "byUrn");
    try {
      for (const wrong of [changed, "atom_short", token.slice(5), `${token}x`, `atom_${"A".repeat(47)}=`, "not a token at all"]) {
        looked.mockClear();
        expect(await ask("GET", "/api/v1/me", { token: wrong })).toMatchObject({ status: 401, body: { error: "token.unknown" } });
        expect([wrong, looked.mock.calls.filter(([urn]) => String(urn).startsWith("token/"))]).toEqual([wrong, []]);
      }
    } finally {
      looked.mockRestore();
    }
  });

  test("A31 a token is only what lies in a user's folder under tokens", async () => {
    const text = `atom_${Buffer.concat([Buffer.alloc(32, 7), new Bun.CryptoHasher("sha256").update(Buffer.alloc(32, 7)).digest().subarray(0, 4)]).toString("base64url")}`;
    const urn = `token/${new Bun.CryptoHasher("sha256").update(text).digest("hex")}`;
    const doc = { name: "planted", type: "atom.user.token", label: "planted", permissions: ["atom.get"], atoms: null, made: new Date().toISOString(), used: null, ends: new Date(Date.now() + 86_400_000).toISOString() };
    // Under a folder elsewhere named for a user; under tokens, in a folder named for what is no user.
    const elsewhere = await kernel.create({ parent_id: null, doc: { name: ids["maker@atom.test"]!, type: "atom.folder" } });
    const notAUser = await kernel.create({ parent_id: (await kernel.byUrn("tokens"))!.id, doc: { name: ids.project!, type: "atom.folder" } });
    for (const parent of [elsewhere.id, notAUser.id]) {
      const planted = await kernel.create({ parent_id: parent, doc, urn });
      expect(await ask("GET", "/api/v1/me", { token: text })).toMatchObject({ status: 401, body: { error: "token.unknown" } });
      await kernel.remove(planted.id);
    }
    await kernel.remove(elsewhere.id);
    await kernel.remove(notAUser.id);
  });

  test("A1 W15 a bearer token asks as its user, and then the cookie is not read; it can ask who it is", async () => {
    const maker = await signIn("maker@atom.test");
    const other = await signIn("other@atom.test");
    const { token, id } = await tokenFor(maker, { name: "publish", permissions: ["atom.get", "atom.list"], atoms: [ids.project] });
    const me = await ask("GET", "/api/v1/me", { token, session: other });
    expect(me.status).toBe(200);
    expect(me.body.user).toEqual({ id: ids["maker@atom.test"], name: "maker@atom.test" });
    // W15, SH18: a token is told nothing of its user's own directory.
    expect("directory" in me.body).toBe(false);
    expect(me.body.guest).toBe(false);
    expect(me.body.token).toMatchObject({ id, name: "publish", permissions: ["atom.get", "atom.list"], atoms: [{ id: ids.project, name: "project" }] });
    expect(me.body.guard).toBeUndefined();
    expect(Date.parse(me.body.token.ends)).toBeGreaterThan(Date.now());
    // An atom the user may no longer read is named by its id only.
    const closed = await ask("POST", "/api/v1/atoms", { session: maker, body: { parent_id: ids.project, doc: { name: "closed", type: "atom.folder" } } });
    const bound = await tokenFor(maker, { name: "closed later", permissions: ["atom.get"], atoms: [closed.body.id] });
    const list = await kernel.create({ parent_id: (await kernel.byUrn("rbac"))!.id, doc: { name: closed.body.id, type: "atom.rbac" } });
    await kernel.create({ parent_id: list.id, doc: { name: (await kernel.byUrn("group/administrators"))!.id, type: "atom.rbac.group", role_id: (await kernel.byUrn("role/owner"))!.id } });
    expect((await ask("GET", "/api/v1/me", { token: bound.token })).body.token.atoms).toEqual([{ id: closed.body.id }]);
    await kernel.transaction(async tx => {
      await tx.remove(list.id);
      await tx.remove(closed.body.id);
    });
    // A token that is unknown is answered so, whatever cookie comes with it.
    expect(await ask("GET", "/api/v1/me", { token: "atom_" + "A".repeat(48), session: other })).toMatchObject({ status: 401, body: { error: "token.unknown" } });
  });

  test("A27 a token is made with proof of the one who asks, with a session and its guard", async () => {
    const maker = await signIn("maker@atom.test");
    const spec = { name: "proof", permissions: ["atom.get"] };
    expect(await ask("POST", "/api/v1/me/tokens", { session: maker, body: spec })).toMatchObject({ status: 401, body: { error: "sign_in.again" } });
    expect(await ask("POST", "/api/v1/me/tokens", { session: maker, body: { ...spec, current: "not the password" } })).toMatchObject({ status: 401, body: { error: "sign_in.again" } });
    expect(await ask("POST", "/api/v1/me/tokens", { session: maker, body: { ...spec, current: PASSWORD }, headers: { "x-atom-guard": "nope" } })).toMatchObject({ status: 403, body: { error: "request.forged" } });
    expect(await ask("POST", "/api/v1/me/tokens", { body: { ...spec, current: PASSWORD } })).toMatchObject({ status: 401, body: { error: "session.unknown" } });
  });

  test("A31 A33 what a token may do is checked before the proof is", async () => {
    const maker = await signIn("maker@atom.test");
    const made = (body: unknown) => ask("POST", "/api/v1/me/tokens", { session: maker, body });
    expect(await made({ name: "", permissions: ["atom.get"] })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    expect(await made({ name: "x".repeat(101), permissions: ["atom.get"] })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    expect(await made({ name: "no permissions", permissions: [] })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    expect(await made({ name: "unknown", permissions: ["atom.fly"] })).toMatchObject({ status: 400, body: { error: "permission.unknown" } });
    expect(await made({ name: "not there", permissions: ["atom.get"], atoms: ["nothing-here"] })).toMatchObject({ status: 404, body: { error: "atom.not_found" } });
    // An atom the maker may not read is not there either (W3).
    expect(await made({ name: "not theirs", permissions: ["atom.get"], atoms: [(await kernel.child((await kernel.byUrn("userdirs"))!.id, ids["other@atom.test"]!))!.id] })).toMatchObject({ status: 404 });
    expect(await made({ name: "too long", permissions: ["atom.get"], days: 366 })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    expect(await made({ name: "too short", permissions: ["atom.get"], days: 0 })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    expect(await made({ name: "half", permissions: ["atom.get"], days: 1.5 })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    expect(await made({ name: "many permissions", permissions: Array(101).fill("atom.get") })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    expect(await made({ name: "many atoms", permissions: ["atom.get"], atoms: Array(101).fill(ids.project) })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
  });

  test("A32 a token ends when it was made to, ninety days unless said, a year at most", async () => {
    const maker = await signIn("maker@atom.test");
    const now = Date.now();
    const plain = await tokenFor(maker, { name: "plain", permissions: ["atom.get"] });
    expect(Math.abs(Date.parse(plain.body.ends) - (now + 90 * 86_400_000))).toBeLessThan(60_000);
    const year = await tokenFor(maker, { name: "a year", permissions: ["atom.get"], days: 365 });
    expect(Math.abs(Date.parse(year.body.ends) - (now + 365 * 86_400_000))).toBeLessThan(60_000);
    // Past its end: ended.
    const atomOf = (await kernel.get(plain.id))!;
    await kernel.update(atomOf.id, { doc: { ...atomOf.doc, ends: new Date(Date.now() - 1000).toISOString() } });
    expect(await ask("GET", "/api/v1/me", { token: plain.token })).toMatchObject({ status: 401, body: { error: "token.ended" } });
    expect((await ask("GET", "/api/v1/me/tokens", { session: maker })).body.tokens.map((t: { id: Id }) => t.id)).not.toContain(plain.id);
    // An ended token is remembered ninety days, and then goes when its user next makes one.
    const folder = (await kernel.child((await kernel.byUrn("tokens"))!.id, ids["maker@atom.test"]!))!;
    const day = 86_400_000;
    const forgotten = await kernel.create({ parent_id: folder.id, doc: { name: "forgotten", type: "atom.user.token", label: "forgotten", permissions: ["atom.get"], atoms: null, made: new Date(Date.now() - 200 * day).toISOString(), used: null, ends: new Date(Date.now() - 91 * day).toISOString() } });
    const remembered = await kernel.create({ parent_id: folder.id, doc: { name: "remembered", type: "atom.user.token", label: "remembered", permissions: ["atom.get"], atoms: null, made: new Date(Date.now() - 200 * day).toISOString(), used: null, ends: new Date(Date.now() + day).toISOString(), ended: new Date(Date.now() - 89 * day).toISOString() } });
    await tokenFor(maker, { name: "sweeps", permissions: ["atom.get"] });
    expect(await kernel.get(forgotten.id)).toBeNull();
    expect(await kernel.get(remembered.id)).not.toBeNull();
  });

  test("A30 A32 a user sees its tokens and ends one; ending one again ends none; another's is not there", async () => {
    const maker = await signIn("maker@atom.test");
    const { token, id } = await tokenFor(maker, { name: "to end", permissions: ["atom.get"] });
    await ask("GET", "/api/v1/me", { token });
    const seen = (await ask("GET", "/api/v1/me/tokens", { session: maker })).body.tokens.find((t: { id: Id }) => t.id === id);
    expect(seen).toMatchObject({ id, name: "to end", permissions: ["atom.get"], atoms: null });
    expect(typeof seen.used).toBe("string");
    // Written at most once a minute.
    await Bun.sleep(5);
    await ask("GET", "/api/v1/me", { token });
    expect((await kernel.get(id))!.doc.used).toBe(seen.used);
    const other = await signIn("other@atom.test");
    expect((await ask("DELETE", `/api/v1/me/tokens/${id}`, { session: other })).status).toBe(404);
    expect((await ask("DELETE", `/api/v1/me/tokens/${id}`, { session: maker, headers: { "x-atom-guard": "nope" } })).status).toBe(403);
    expect((await ask("DELETE", `/api/v1/me/tokens/${id}`, { session: maker })).body).toEqual({ ended: 1 });
    expect(await ask("GET", "/api/v1/me", { token })).toMatchObject({ status: 401, body: { error: "token.ended" } });
    expect((await ask("DELETE", `/api/v1/me/tokens/${id}`, { session: maker })).body).toEqual({ ended: 0 });
  });

  test("A33 a token uses only the permissions it names", async () => {
    const maker = await signIn("maker@atom.test");
    const { token } = await tokenFor(maker, { name: "reads", permissions: ["atom.get"] });
    expect((await ask("GET", `/api/v1/atoms/${ids.page}`, { token })).status).toBe(200);
    expect(await ask("POST", "/api/v1/atoms", { token, body: { parent_id: ids.project, doc: { name: "new", type: "atom.folder" } } })).toMatchObject({ status: 403, body: { error: "permission.denied", permission: "atom.create" } });
    expect(await ask("PATCH", `/api/v1/atoms/${ids.page}`, { token, body: { doc: { name: "page", type: "atom.folder", more: 1 } } })).toMatchObject({ status: 403, body: { permission: "atom.edit" } });
    expect(await ask("GET", `/api/v1/atoms/${ids.project}/children`, { token })).toMatchObject({ status: 403, body: { permission: "atom.list" } });
    // Its user may; the token may not.
    expect((await ask("GET", `/api/v1/atoms/${ids.page}/can/atom.edit`, { session: maker })).body.held).toBe(true);
    expect((await ask("GET", `/api/v1/atoms/${ids.page}/can/atom.edit`, { token })).body.held).toBe(false);
    expect((await ask("GET", `/api/v1/atoms/${ids.page}/can/atom.get`, { token })).body.held).toBe(true);
    // Nothing its user may not: a token of the maker does not read what is the administrators'.
    expect((await ask("GET", `/api/v1/atoms/${ids.admin}`, { token })).status).toBe(404);
  });

  test("A33 a token that names atoms uses its permissions only on them and below them", async () => {
    const maker = await signIn("maker@atom.test");
    const { token } = await tokenFor(maker, { name: "the project", permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"], atoms: [ids.project] });
    expect((await ask("GET", `/api/v1/atoms/${ids.project}`, { token })).status).toBe(200);
    expect((await ask("GET", `/api/v1/atoms/${ids.page}`, { token })).status).toBe(200);
    // Beside it and above it: not there.
    expect((await ask("GET", `/api/v1/atoms/${ids.elsewhere}`, { token })).status).toBe(404);
    expect((await ask("GET", `/api/v1/atoms/${ids.directory}`, { token })).status).toBe(404);
    expect((await ask("GET", `/api/v1/atoms/${ids.directory}/children`, { token })).status).toBe(404);
    // Made below it.
    const made = await ask("POST", "/api/v1/atoms", { token, body: { parent_id: ids.page, doc: { name: "by the build", type: "atom.folder" } } });
    expect(made.status).toBe(201);
    // Moved out of it, or from beside it into it: both places of a move lie there.
    expect((await ask("POST", `/api/v1/atoms/${made.body.id}/move`, { token, body: { parent_id: ids.elsewhere } })).status).toBe(404);
    expect((await ask("POST", `/api/v1/atoms/${ids.elsewhere}/move`, { token, body: { parent_id: ids.page } })).status).toBe(404);
    // Each place of a move asks its own permission of the token.
    const noDelete = await tokenFor(maker, { name: "creates", permissions: ["atom.get", "atom.create"] });
    expect(await ask("POST", `/api/v1/atoms/${made.body.id}/move`, { token: noDelete.token, body: { parent_id: ids.elsewhere } })).toMatchObject({ status: 403, body: { permission: "atom.delete" } });
    const noCreate = await tokenFor(maker, { name: "deletes", permissions: ["atom.get", "atom.delete"] });
    expect(await ask("POST", `/api/v1/atoms/${made.body.id}/move`, { token: noCreate.token, body: { parent_id: ids.elsewhere } })).toMatchObject({ status: 403, body: { permission: "atom.create" } });
    // A list and a subtree of it show what lies there.
    const children = await ask("GET", `/api/v1/atoms/${ids.project}/children`, { token });
    expect(children.body.atoms.map((a: { name: string }) => a.name)).toEqual(["page"]);
    const subtree = await ask("GET", `/api/v1/atoms/${ids.project}/subtree`, { token });
    expect(subtree.body.atoms.map((a: { name: string }) => a.name).sort()).toEqual(["by the build", "page", "project"]);
    // The roots it may list: its maximal readable place alone, without reading store roots.
    expect((await ask("GET", "/api/v1/roots", { token })).body.atoms).toEqual([
      { id: ids.project, name: "project", type: "atom.folder", path: [ids.project], place: true },
    ]);
    expect((await ask("DELETE", `/api/v1/atoms/${made.body.id}`, { token })).status).toBe(200);
  });

  test("A33 P18 on a system atom a token uses system permissions, and a list shows what it may list", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const users = (await kernel.byUrn("users"))!;
    expect(users.system).toBe(true);
    const plain = await tokenFor(admin, { name: "atom only", permissions: ["atom.get", "atom.list"] }, ADMIN_PASSWORD);
    expect((await ask("GET", `/api/v1/atoms/${users.id}`, { token: plain.token })).status).toBe(404);
    expect((await ask("GET", `/api/v1/atoms/${ids["maker@atom.test"]}`, { token: plain.token })).status).toBe(200);
    // Lists users, reads it, lists what in it is a system atom, and of the rest neither lists nor reads.
    const system = await tokenFor(admin, { name: "system only", permissions: ["system.get", "system.list"] }, ADMIN_PASSWORD);
    expect((await ask("GET", `/api/v1/atoms/${users.id}`, { token: system.token })).status).toBe(200);
    const listed = (await ask("GET", `/api/v1/atoms/${users.id}/children`, { token: system.token })).body.atoms;
    const names = listed.map((a: { name: string }) => a.name);
    expect(names).toContain("guest");
    expect(names).not.toContain("maker@atom.test");
    expect(listed.find((a: { name: string }) => a.name === "guest")).toHaveProperty("revision");
    // And with atom.list too: the users made by a request are listed, by id, name and type only.
    const both = await tokenFor(admin, { name: "system and listing", permissions: ["system.get", "system.list", "atom.list"] }, ADMIN_PASSWORD);
    const all = (await ask("GET", `/api/v1/atoms/${users.id}/children`, { token: both.token })).body.atoms;
    expect(all.find((a: { name: string }) => a.name === "maker@atom.test")).toEqual({ id: ids["maker@atom.test"], name: "maker@atom.test", type: "atom.user" });
    // In a subtree, what a token may not list hides what is below it.
    const subtree = (await ask("GET", `/api/v1/atoms/${(await kernel.byUrn("userdirs"))!.id}/subtree?limit=1000`, { token: system.token })).body.atoms;
    expect(subtree.map((a: { name: string }) => a.name)).not.toContain("project");
  });

  test("A33 in a subtree, what a token may not list hides what lies below it", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const held = await kernel.create({ parent_id: ids.project!, doc: { name: "held", type: "atom.folder", system: true } });
    const inside = await kernel.create({ parent_id: held.id, doc: { name: "inside", type: "atom.folder" } });
    const { token } = await tokenFor(admin, { name: "atoms only", permissions: ["atom.get", "atom.list"] }, ADMIN_PASSWORD);
    const names = (await ask("GET", `/api/v1/atoms/${ids.project}/subtree?limit=1000`, { token })).body.atoms.map((a: { name: string }) => a.name);
    expect(names).toContain("page");
    expect(names).not.toContain("held");
    expect(names).not.toContain("inside");
    // Its user sees both.
    const all = (await ask("GET", `/api/v1/atoms/${ids.project}/subtree?limit=1000`, { session: admin })).body.atoms.map((a: { name: string }) => a.name);
    expect(all).toEqual(expect.arrayContaining(["held", "inside"]));
    await kernel.transaction(async tx => {
      await tx.remove(inside.id);
      await tx.remove(held.id);
    });
  });

  test("A33 W7 in a list, a token that may not read an atom sees its id, its name and its type", async () => {
    const maker = await signIn("maker@atom.test");
    const { token } = await tokenFor(maker, { name: "lists", permissions: ["atom.list"], atoms: [ids.project] });
    const children = await ask("GET", `/api/v1/atoms/${ids.project}/children`, { token });
    // The project itself is not readable with it: a list of what is in it needs the project readable (W3).
    expect(children.status).toBe(404);
    const both = await tokenFor(maker, { name: "lists and reads the project", permissions: ["atom.list", "atom.get"], atoms: [ids.project] });
    const listed = await ask("GET", `/api/v1/atoms/${ids.project}/children`, { token: both.token });
    expect(listed.body.atoms[0]).toHaveProperty("revision");
  });

  test("A34 a token does not change how anyone signs in, nor end sessions or tokens", async () => {
    const maker = await signIn("maker@atom.test");
    const { token, id } = await tokenFor(maker, { name: "everything", permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete", "atom.share", "system.get", "system.list", "system.create", "system.edit", "system.delete", "system.share"] });
    const body = { current: PASSWORD, password: "a password set by a token", name: "x", permissions: ["atom.get"] };
    for (const [method, path] of [
      ["GET", "/api/v1/me/sessions"],
      ["DELETE", "/api/v1/me/sessions"],
      ["GET", "/api/v1/me/tokens"],
      ["POST", "/api/v1/me/tokens"],
      ["DELETE", `/api/v1/me/tokens/${id}`],
      ["GET", "/api/v1/me/ways"],
      ["GET", "/api/v1/me/prefs"],
      ["PUT", "/api/v1/me/prefs"],
      ["GET", `/api/v1/protected/${(await kernel.byUrn("vault"))!.id}/children`],
      ["GET", `/api/v1/protected/${(await kernel.byUrn("agents"))!.id}/children`],
      ["GET", `/api/v1/protected/${(await kernel.byUrn("held"))!.id}/children`],
      ["PUT", "/api/v1/me/password"],
      ["DELETE", `/api/v1/users/${ids["other@atom.test"]}/sessions`],
      ["DELETE", `/api/v1/users/${ids["other@atom.test"]}/tokens`],
      ["PUT", `/api/v1/users/${ids["other@atom.test"]}/password`],
      ["POST", "/api/v1/sign-out"],
    ] as const) {
      expect([method, path, await ask(method, path, { token, body: method === "GET" ? undefined : body })]).toMatchObject([method, path, { status: 401, body: { error: "session.unknown" } }]);
    }
    expect((await ask("GET", "/api/v1/me", { token })).status).toBe(200);
  });

  test("A29 A28 everywhere ends every token; a new password does not, and says those made since the password before", async () => {
    const maker = await signIn("other@atom.test");
    const older = await tokenFor(maker, { name: "older", permissions: ["atom.get"] });
    // The password before: set now, after the older token.
    const one = await ask("PUT", "/api/v1/me/password", { session: maker, body: { password: "other's second password", current: PASSWORD } });
    expect(one.status).toBe(200);
    const newer = await tokenFor(maker, { name: "newer", permissions: ["atom.get"] }, "other's second password");
    const changed = await ask("PUT", "/api/v1/me/password", { session: maker, body: { password: PASSWORD, current: "other's second password" } });
    expect(changed.body.tokens.map((t: { id: Id }) => t.id)).toEqual([newer.id]);
    expect(changed.body.tokens[0]).toEqual({ id: newer.id, name: "newer", made: newer.body.made });
    for (const { token } of [older, newer]) expect((await ask("GET", "/api/v1/me", { token })).status).toBe(200);
    // One past its end is written as ended then, and not counted.
    const lapsed = await tokenFor(maker, { name: "lapsed", permissions: ["atom.get"] });
    const end = new Date(Date.now() - 3_600_000).toISOString();
    await kernel.update(lapsed.id, { doc: { ...(await kernel.get(lapsed.id))!.doc, ends: end } });
    const everywhere = await ask("DELETE", "/api/v1/me/sessions?everywhere=yes", { session: maker });
    expect(everywhere.body).toEqual({ ended: 1, tokens: 2 });
    expect((await kernel.get(lapsed.id))!.doc.ended).toBe(end);
    for (const { token } of [older, newer]) expect((await ask("GET", "/api/v1/me", { token })).body).toEqual({ error: "token.ended" });
  });

  test("A4 switching a user off ends its tokens, and switching it on does not bring them back; removing it forgets them", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const off = await signIn("off@atom.test");
    const { token } = await tokenFor(off, { name: "off", permissions: ["atom.get"] });
    const user = ids["off@atom.test"]!;
    const doc = (await kernel.get(user))!.doc;
    expect((await ask("PATCH", `/api/v1/atoms/${user}`, { session: admin, body: { doc: { ...doc, off: true } } })).status).toBe(200);
    expect((await ask("PATCH", `/api/v1/atoms/${user}`, { session: admin, body: { doc } })).status).toBe(200);
    expect(await ask("GET", "/api/v1/me", { token })).toMatchObject({ status: 401, body: { error: "token.ended" } });
    // Switched off where no request saw it: its token is ended when it is next used, and stays so.
    const second = await tokenFor(await signIn("off@atom.test"), { name: "found off", permissions: ["atom.get"] });
    await kernel.update(user, { doc: { ...(await kernel.get(user))!.doc, off: true } });
    expect(await ask("GET", "/api/v1/me", { token: second.token })).toMatchObject({ status: 401, body: { error: "token.ended" } });
    await kernel.update(user, { doc });
    expect(typeof (await kernel.get(second.id))!.doc.ended).toBe("string");
    expect(await ask("GET", "/api/v1/me", { token: second.token })).toMatchObject({ status: 401, body: { error: "token.ended" } });
    const gone = await signIn("gone@atom.test");
    const theirs = await tokenFor(gone, { name: "gone", permissions: ["atom.get"] });
    expect((await ask("DELETE", `/api/v1/atoms/${ids["gone@atom.test"]}`, { session: admin })).status).toBe(200);
    expect(await ask("GET", "/api/v1/me", { token: theirs.token })).toMatchObject({ status: 401, body: { error: "token.unknown" } });
    expect(await kernel.get(theirs.id)).toBeNull();
  });

  test("the administrators see another's tokens and end them, with system.get and system.edit on tokens", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const maker = await signIn("maker@atom.test");
    const { token, id } = await tokenFor(maker, { name: "seen", permissions: ["atom.get"] });
    const seen = await ask("GET", `/api/v1/users/${ids["maker@atom.test"]}/sign-in`, { session: admin });
    expect(seen.body.tokens.map((t: { id: Id }) => t.id)).toContain(id);
    expect(JSON.stringify(seen.body)).not.toContain(token.slice(5));
    expect((await ask("DELETE", `/api/v1/users/${ids["maker@atom.test"]}/tokens`, { session: admin, headers: { "x-atom-guard": "nope" } })).status).toBe(403);
    const ended = await ask("DELETE", `/api/v1/users/${ids["maker@atom.test"]}/tokens`, { session: admin });
    expect(ended.body.ended).toBeGreaterThanOrEqual(1);
    expect(await ask("GET", "/api/v1/me", { token })).toMatchObject({ status: 401, body: { error: "token.ended" } });
    // The maker may not: not there, and once it may read the other user, refused by name.
    const other = ids["other@atom.test"]!;
    expect((await ask("DELETE", `/api/v1/users/${other}/tokens`, { session: maker })).status).toBe(404);
    const grant = async (on: Id, permissions: string[]) => {
      const role = await kernel.create({ parent_id: (await kernel.byUrn("roles"))!.id, doc: { name: `role-${on}-${permissions.join("-")}`, type: "atom.role" } });
      for (const permission of permissions) await kernel.create({ parent_id: role.id, doc: { name: (await kernel.byUrn(`permission/${permission}`))!.id, type: "atom.role.permission" } });
      const list = await kernel.create({ parent_id: (await kernel.byUrn("rbac"))!.id, doc: { name: on, type: "atom.rbac" } });
      await kernel.create({ parent_id: list.id, doc: { name: ids["maker@atom.test"]!, type: "atom.rbac.user", role_id: role.id } });
      await kernel.create({ parent_id: list.id, doc: { name: (await kernel.byUrn("group/administrators"))!.id, type: "atom.rbac.group", role_id: (await kernel.byUrn("role/owner"))!.id } });
      return list.id;
    };
    const lists = [await grant(other, ["atom.get"]), await grant((await kernel.byUrn("sign-in"))!.id, ["system.get"]), await grant((await kernel.byUrn("sessions"))!.id, ["system.get"])];
    // Seeing the ways and the sessions is not seeing the tokens.
    expect(await ask("GET", `/api/v1/users/${other}/sign-in`, { session: maker })).toMatchObject({ status: 403, body: { permission: "system.get" } });
    lists.push(await grant((await kernel.byUrn("tokens"))!.id, ["system.get"]));
    expect((await ask("GET", `/api/v1/users/${other}/sign-in`, { session: maker })).status).toBe(200);
    // Seeing the tokens is not ending them.
    expect(await ask("DELETE", `/api/v1/users/${other}/tokens`, { session: maker })).toMatchObject({ status: 403, body: { permission: "system.edit" } });
    for (const list of lists) await kernel.remove(list);
  });

  test("A34 nor switch a user off, rename it, remove it, or change the settings of sign-in, through the requests about atoms", async () => {
    const admin = await signIn("admin@atom.test", ADMIN_PASSWORD);
    const all = ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete", "system.get", "system.list", "system.create", "system.edit", "system.delete"];
    const { token } = await tokenFor(admin, { name: "provisioning", permissions: all }, ADMIN_PASSWORD);
    const user = ids["other@atom.test"]!;
    const doc = (await kernel.get(user))!.doc;
    const settings = (await kernel.byUrn("settings/sign-in"))!;
    for (const [method, path, body] of [
      ["PATCH", `/api/v1/atoms/${user}`, { doc: { ...doc, off: true } }],
      ["PATCH", `/api/v1/atoms/${user}`, { doc: { ...doc, name: "taken@atom.test" } }],
      ["DELETE", `/api/v1/atoms/${user}`, undefined],
      ["PATCH", `/api/v1/atoms/${settings.id}`, { doc: { ...settings.doc, ways: { password: false } } }],
      ["DELETE", `/api/v1/atoms/${settings.id}`, undefined],
      ["GET", `/api/v1/users/${user}/sign-in`, undefined],
    ] as const) {
      expect([method, path, await ask(method, path, { token, body })]).toMatchObject([method, path, { status: 401, body: { error: "session.unknown" } }]);
    }
    expect((await kernel.get(user))!.doc).toEqual(doc);
    expect((await kernel.get(settings.id))!.doc).toEqual(settings.doc);
    // Nor by moving it, and removing where it was put: it is kept where the seed puts it, for anyone (W17).
    const box = await ask("POST", "/api/v1/atoms", { token, body: { parent_id: (await kernel.child((await kernel.byUrn("userdirs"))!.id, ids.admin!))!.id, doc: { name: "box", type: "atom.folder" } } });
    expect(box.status).toBe(201);
    for (const asked of [{ token }, { session: admin }]) {
      expect(await ask("POST", `/api/v1/atoms/${settings.id}/move`, { ...asked, body: { parent_id: box.body.id } })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    }
    expect(await ask("DELETE", `/api/v1/atoms/${settings.id}`, { session: admin })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    expect((await kernel.byUrn("settings/sign-in"))!.parent_id).toBe(settings.parent_id);
    expect((await ask("DELETE", `/api/v1/atoms/${box.body.id}`, { session: admin })).status).toBe(200);
    // W17 A44: nor is its doc changed as an atom, with a session: it is changed by its own request, with proof.
    const idle = { ...settings.doc, session: { idle_days: 21 } };
    expect(await ask("PATCH", `/api/v1/atoms/${settings.id}`, { session: admin, body: { doc: idle } })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    expect((await kernel.byUrn("settings/sign-in"))!.doc).toEqual(settings.doc);
    // Nor switch one on that a session switched off.
    expect((await ask("PATCH", `/api/v1/atoms/${user}`, { session: admin, body: { doc: { ...doc, off: true } } })).status).toBe(200);
    expect(await ask("PATCH", `/api/v1/atoms/${user}`, { token, body: { doc } })).toMatchObject({ status: 401, body: { error: "session.unknown" } });
    expect((await kernel.get(user))!.doc.off).toBe(true);
    expect((await ask("PATCH", `/api/v1/atoms/${user}`, { session: admin, body: { doc } })).status).toBe(200);
    // What else it may change of a user, it changes.
    const changed = await ask("PATCH", `/api/v1/atoms/${user}`, { token, body: { doc: { ...doc, note: "by the build" } } });
    expect(changed.status).toBe(200);
    expect((await ask("PATCH", `/api/v1/atoms/${user}`, { session: admin, body: { doc } })).status).toBe(200);
  });

  test("A54 a user has at most a hundred tokens on; the next is refused, and ended ones past a hundred go", async () => {
    const user = ids["many@atom.test"]!;
    await kernel.transaction(async tx => {
      for (let i = 0; i < TOKENS_AT_MOST; i++) await makeToken(tx, user, { label: `t${i}`, permissions: ["atom.get"], atoms: null, days: 1 });
    });
    const many = await signIn("many@atom.test");
    expect(await ask("POST", "/api/v1/me/tokens", { session: many, body: { name: "one more", permissions: ["atom.get"], current: PASSWORD } })).toMatchObject({ status: 409, body: { error: "token.too_many" } });
    // Ended, they make room; and of those ended, a hundred are kept, the one that ended longest ago going first.
    expect((await ask("DELETE", "/api/v1/me/sessions?everywhere=yes", { session: many })).body.tokens).toBe(TOKENS_AT_MOST);
    const again = await signIn("many@atom.test");
    const folder = (await kernel.child((await kernel.byUrn("tokens"))!.id, user))!;
    // One more ended, a day before the others; and one that ended longer ago than it is remembered.
    const day = 86_400_000;
    const oldest = await kernel.create({ parent_id: folder.id, doc: { name: "oldest", type: "atom.user.token", label: "oldest", permissions: ["atom.get"], atoms: null, made: new Date(Date.now() - 3 * day).toISOString(), used: null, ends: new Date(Date.now() + day).toISOString(), ended: new Date(Date.now() - day).toISOString() } });
    const forgotten = await kernel.create({ parent_id: folder.id, doc: { name: "forgotten", type: "atom.user.token", label: "forgotten", permissions: ["atom.get"], atoms: null, made: new Date(Date.now() - 200 * day).toISOString(), used: null, ends: new Date(Date.now() - 91 * day).toISOString() } });
    await tokenFor(again, { name: "room", permissions: ["atom.get"] });
    const kept = (await kernel.children(folder.id, { limit: 1000 })).atoms;
    expect(kept.length).toBe(TOKENS_AT_MOST + 1);
    expect(await kernel.get(oldest.id)).toBeNull();
    expect(await kernel.get(forgotten.id)).toBeNull();
  });
});
