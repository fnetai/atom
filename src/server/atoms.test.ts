// W2 to W4, W7, W8, W14, W15: the requests about atoms that read, asked by a user the test chooses.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Atom, Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import type { Log } from "./serve";
import { SECRET_FOLDERS } from "./atoms";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";

const log: Log = { info: () => {}, error: () => {} };

let atom: Started;
let kernel: Kernel;
/** The users of the tests, by what they are let do. */
const users: Record<string, Id> = {};
let docs: Atom;
let open: Atom;
let listOnly: Atom;
let closed: Atom;
let below: Atom;
let secret: Atom;

/** A request asked by `as` (a key of `users`, or nobody: the guest). */
async function ask(path: string, as?: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { host: `localhost:${atom.port}` };
  if (as !== undefined) headers["x-test-as"] = users[as]!;
  return fetch(`http://127.0.0.1:${atom.port}${path}`, { ...init, headers });
}

async function json(path: string, as?: string): Promise<{ status: number; body: any; etag: string | null }> {
  const answer = await ask(path, as);
  return { status: answer.status, body: await answer.json(), etag: answer.headers.get("etag") };
}

/** A role that holds the permissions named, as the seed's roles do: a child for each permission. */
async function role(name: string, permissions: string[]): Promise<Id> {
  const roles = (await kernel.byUrn("roles"))!;
  const made = await kernel.create({ parent_id: roles.id, doc: { name, type: "atom.role" } });
  for (const permission of permissions) {
    await kernel.create({ parent_id: made.id, doc: { name: (await kernel.byUrn(`permission/${permission}`))!.id, type: "atom.role.permission" } });
  }
  return made.id;
}

/** A grant list for `atom`, with a grant to `user` of `role_id`. */
async function grant(atom_id: Id, user: Id, role_id: Id): Promise<void> {
  const lists = (await kernel.byUrn("rbac"))!;
  const list = (await kernel.child(lists.id, atom_id)) ?? (await kernel.create({ parent_id: lists.id, doc: { name: atom_id, type: "atom.rbac" } }));
  await kernel.create({ parent_id: list.id, doc: { name: user, type: "atom.rbac.user", role_id } });
}

beforeAll(async () => {
  let guestId: Id;
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, {
    askedBy: req => {
      const as = req.headers.get("x-test-as");
      return as === null ? { user: guestId, how: "guest" } : { user: as, how: "token" };
    },
  });
  kernel = atom.kernel;
  guestId = (await kernel.byUrn("user/guest"))!.id;
  users.root = (await kernel.byUrn("user/root"))!.id;
  const people = (await kernel.byUrn("users"))!;
  users.reader = (await kernel.create({ parent_id: people.id, doc: { name: "reader@atom.test", type: "atom.user" } })).id;
  users.lister = (await kernel.create({ parent_id: people.id, doc: { name: "lister@atom.test", type: "atom.user" } })).id;

  const reading = await role("reading", ["atom.get", "atom.list"]);
  const looking = await role("looking", ["atom.get"]);
  const listing = await role("listing", ["atom.list"]);

  docs = await kernel.create({ parent_id: null, doc: { name: "docs", type: "atom.folder" } });
  open = await kernel.create({ parent_id: docs.id, doc: { name: "open", type: "atom.folder" } });
  listOnly = await kernel.create({ parent_id: docs.id, doc: { name: "list-only", type: "atom.folder" } });
  closed = await kernel.create({ parent_id: docs.id, doc: { name: "closed", type: "atom.folder" }, urn: "test/closed" });
  await kernel.create({ parent_id: open.id, doc: { name: "inside", type: "atom.folder" } });
  // Below what the reader may not see, something the reader may read: it is hidden all the same.
  below = await kernel.create({ parent_id: closed.id, doc: { name: "below", type: "atom.folder" } });
  // A root of its own that the reader may not read.
  secret = await kernel.create({ parent_id: null, doc: { name: "secret", type: "atom.folder" } });

  await grant(docs.id, users.reader, reading);
  await grant(listOnly.id, users.reader, listing);
  await grant(closed.id, users.reader, reading);
  await kernel.remove((await kernel.child((await kernel.byUrn("rbac"))!.id, closed.id))!.id);
  // `closed` has a list of its own that does not name the reader.
  await grant(closed.id, users.root, reading);
  await grant(below.id, users.reader, reading);
  await grant(secret.id, users.root, reading);
  // The lister may look at docs and not list it.
  await grant(docs.id, users.lister, looking);
});

afterAll(async () => {
  await atom.stop();
});

describe("server: the requests about atoms that read", () => {
  test("W2 W8 an atom the user may read is answered, with its revision as its ETag", async () => {
    const { status, body, etag } = await json(`/api/v1/atoms/${docs.id}`, "reader");
    expect(status).toBe(200);
    expect(body.id).toBe(docs.id);
    expect(body.name).toBe("docs");
    expect(etag).toBe(`"${body.revision}"`);
    expect((await json(`/api/v1/roots/docs`, "reader")).body.id).toBe(docs.id);
    expect((await json(`/api/v1/atoms/${docs.id}/child/open`, "reader")).body.id).toBe(open.id);
    expect((await json(`/api/v1/urn/${encodeURIComponent("user/root")}`, "root")).body.id).toBe(users.root);
    // Every request that answers an atom gives its ETag, and answers as W22 says.
    for (const path of [`/api/v1/roots/docs`, `/api/v1/atoms/${docs.id}/child/open`, `/api/v1/urn/${encodeURIComponent("test/closed")}`]) {
      const answer = await ask(path, path.includes("urn") ? "root" : "reader");
      const body = (await answer.json()) as Atom;
      expect(answer.headers.get("etag")).toBe(`"${body.revision}"`);
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
      expect(answer.headers.get("content-type")).toStartWith("application/json");
    }
  });

  test("W3 what the user may not see is answered like what is not there", async () => {
    const hidden = await json(`/api/v1/atoms/${closed.id}`, "reader");
    const missing = await json(`/api/v1/atoms/no-such-atom`, "reader");
    expect(hidden).toEqual(missing);
    expect(hidden.status).toBe(404);
    expect(hidden.body).toEqual({ error: "atom.not_found" });
    expect((await json(`/api/v1/atoms/${docs.id}/child/closed`, "reader")).status).toBe(404);
    // By its urn and as a root, as by its id.
    expect((await json(`/api/v1/urn/${encodeURIComponent("test/closed")}`, "reader")).body).toEqual({ error: "atom.not_found" });
    expect((await json(`/api/v1/roots/secret`, "reader")).body).toEqual({ error: "atom.not_found" });
    // An atom the user may list and not read is not there for its children or its subtree either.
    expect((await json(`/api/v1/atoms/${listOnly.id}/children`, "reader")).body).toEqual({ error: "atom.not_found" });
    expect((await json(`/api/v1/atoms/${listOnly.id}/subtree`, "reader")).body).toEqual({ error: "atom.not_found" });
    expect((await json(`/api/v1/atoms/${closed.id}/children`, "reader")).body).toEqual({ error: "atom.not_found" });
    expect((await json(`/api/v1/atoms/${closed.id}/subtree`, "reader")).body).toEqual({ error: "atom.not_found" });
    expect((await json(`/api/v1/atoms/${closed.id}/can/atom.get`, "reader")).body).toEqual({ error: "atom.not_found" });
    // The guest holds nothing.
    expect((await json(`/api/v1/atoms/${docs.id}`)).status).toBe(404);
    expect((await json(`/api/v1/roots`)).body).toEqual({ atoms: [], next: null });
  });

  test("W4 what the user may see and may not do is refused by name, with the permission", async () => {
    const refused = await json(`/api/v1/atoms/${docs.id}/children`, "lister");
    expect(refused.status).toBe(403);
    expect(refused.body).toEqual({ error: "permission.denied", permission: "atom.list" });
    expect((await json(`/api/v1/atoms/${docs.id}/subtree`, "lister")).body).toEqual({ error: "permission.denied", permission: "atom.list" });
  });

  test("W7 a list shows only what may be shown: an atom listed and not readable is its id, its name and its type", async () => {
    const { status, body } = await json(`/api/v1/atoms/${docs.id}/children`, "reader");
    expect(status).toBe(200);
    expect(body.next).toBeNull();
    expect(body.atoms.map((a: Atom) => a.name)).toEqual(["list-only", "open"]);
    const [limited, full] = body.atoms;
    expect(limited).toEqual({ id: listOnly.id, name: "list-only", type: "atom.folder" });
    expect(full.doc).toEqual({ name: "open", type: "atom.folder" });
  });

  test("W7 a list comes in pages, the roots too, and a page is asked in digits", async () => {
    const roots = await json(`/api/v1/roots?limit=1`, "root");
    expect(roots.body.atoms.length).toBe(1);
    const more = await json(`/api/v1/roots?limit=1000&after=${encodeURIComponent(roots.body.next)}`, "root");
    expect(more.body.atoms.map((a: Atom) => a.id)).not.toContain(roots.body.atoms[0].id);
    expect(more.body.atoms.length).toBeGreaterThan(0);
    // The first of each is taken.
    expect((await json(`/api/v1/roots?limit=1&limit=x`, "root")).body.atoms.length).toBe(1);
    expect((await json(`/api/v1/roots?limit=x&limit=1`, "root")).body).toEqual({ error: "page.invalid" });
    expect((await json(`/api/v1/roots?limit=1000&after=${encodeURIComponent(roots.body.next)}&after=not-a-mark`, "root")).body.atoms).toEqual(more.body.atoms);
    for (const query of ["limit=%2B1", "limit=1e2", "limit=%201", "limit=0x10"]) {
      expect((await json(`/api/v1/roots?${query}`, "root")).body).toEqual({ error: "page.invalid" });
    }
  });

  test("W7 a list comes in pages", async () => {
    const first = await json(`/api/v1/atoms/${docs.id}/children?limit=1`, "reader");
    expect(first.body.atoms.length).toBe(1);
    expect(typeof first.body.next).toBe("string");
    const second = await json(`/api/v1/atoms/${docs.id}/children?limit=1&after=${encodeURIComponent(first.body.next)}`, "reader");
    expect(second.body.atoms.map((a: Atom) => a.name)).toEqual(["open"]);
    for (const query of ["limit=0", "limit=1001", "limit=x", "limit=1.5", "after=not-a-mark"]) {
      const bad = await json(`/api/v1/atoms/${docs.id}/children?${query}`, "reader");
      expect(bad.status).toBe(400);
      expect(bad.body).toEqual({ error: "page.invalid" });
    }
  });

  test("W7 a subtree shows the atom and what may be listed below it; what is not shown hides what is below it", async () => {
    const { body } = await json(`/api/v1/atoms/${docs.id}/subtree`, "reader");
    // In the order of the subtree as the user (P20); `closed` is not shown, and hides `below`, which the reader may read.
    expect(body.atoms.map((a: Atom) => a.id)).toEqual((await kernel.subtreeAs(users.reader!, "atom.list", docs.id, {}, "atom.get")).atoms.map(a => a.id));
    expect(body.atoms.map((a: Atom) => a.name).sort()).toEqual(["docs", "inside", "list-only", "open"]);
    expect(await kernel.can(users.reader!, "atom.get", below.id)).toBe(true);
    expect(body.atoms.find((a: Atom) => a.id === listOnly.id)).toEqual({ id: listOnly.id, name: "list-only", type: "atom.folder" });
  });

  test("W7 the roots as the user", async () => {
    const { body } = await json(`/api/v1/roots`, "reader");
    expect(body.atoms.map((a: Atom) => a.name)).toEqual(["docs"]);
  });

  test("W14 nothing at or below the folders of signing in is reached by a request about atoms, whoever asks", async () => {
    for (const urn of SECRET_FOLDERS) {
      const folder = (await kernel.byUrn(urn))!;
      const inside = await kernel.create({ parent_id: folder.id, doc: { name: "something", type: "atom.folder" } });
      // root holds everything, and still:
      expect(await kernel.can(users.root!, "atom.get", inside.id)).toBe(true);
      const lists = (await kernel.byUrn("rbac"))!;
      const ownerRoleId = (await kernel.byUrn("role/owner"))!.id;
      const listOfFolder = await kernel.create({ parent_id: lists.id, doc: { name: folder.id, type: "atom.rbac" } });
      const grantInList = await kernel.create({ parent_id: listOfFolder.id, doc: { name: users.root!, type: "atom.rbac.user", role_id: ownerRoleId } });
      const listOfInside = await kernel.create({ parent_id: lists.id, doc: { name: inside.id, type: "atom.rbac" } });
      await kernel.create({ parent_id: listOfInside.id, doc: { name: users.root!, type: "atom.rbac.user", role_id: ownerRoleId } });
      try {
        for (const path of [
          `/api/v1/atoms/${folder.id}`,
          `/api/v1/atoms/${inside.id}`,
          `/api/v1/urn/${urn}`,
          `/api/v1/atoms/${folder.id}/child/something`,
          `/api/v1/atoms/${folder.id}/children`,
          `/api/v1/atoms/${folder.id}/subtree`,
          `/api/v1/atoms/${inside.id}/can/atom.get`,
          `/api/v1/atoms/${listOfFolder.id}`,
          `/api/v1/atoms/${grantInList.id}`,
          `/api/v1/atoms/${listOfInside.id}`,
          `/api/v1/atoms/${listOfFolder.id}/children`,
        ]) {
          const { status, body } = await json(path, "root");
          expect([path, status]).toEqual([path, 404]);
          expect(body).toEqual({ error: "atom.not_found" });
        }
        // The folder itself is listed where it lies; what is in it is in no list and no subtree,
        // nor is a grant list named for it or for what is in it.
        const system = (await kernel.byUrn("system"))!;
        const children = await json(`/api/v1/atoms/${system.id}/children?limit=1000`, "root");
        expect(children.body.atoms.map((a: Atom) => a.id)).toContain(folder.id);
        const ids: Id[] = [];
        let after: string | null = null;
        do {
          const page: { body: { atoms: Atom[]; next: string | null } } = await json(`/api/v1/atoms/${system.id}/subtree?limit=1000${after ? `&after=${encodeURIComponent(after)}` : ""}`, "root");
          ids.push(...page.body.atoms.map(a => a.id));
          after = page.body.next;
        } while (after !== null);
        expect(ids).toContain(folder.id);
        expect(ids).not.toContain(inside.id);
        expect(ids).not.toContain(listOfFolder.id);
        expect(ids).not.toContain(grantInList.id);
        expect(ids).not.toContain(listOfInside.id);
        const rbac = await json(`/api/v1/atoms/${lists.id}/children?limit=1000`, "root");
        expect(rbac.body.atoms.map((a: Atom) => a.id)).not.toContain(listOfFolder.id);
        expect(rbac.body.atoms.map((a: Atom) => a.id)).not.toContain(listOfInside.id);
      } finally {
        await kernel.remove(inside.id);
        if ((await kernel.get(listOfFolder.id)) !== null) await kernel.remove(listOfFolder.id);
      }
    }
  });

  test("W7 P23 what is in the folders of signing in makes no page short: a subtree does not look below them", async () => {
    const made: Atom[] = [];
    for (const urn of SECRET_FOLDERS) {
      const parent_id = (await kernel.byUrn(urn))!.id;
      for (let i = 0; i < 5; i++) {
        made.push(await kernel.create({ parent_id, doc: { name: `s${i}`, type: "atom" } }));
      }
    }
    try {
      const system = (await kernel.byUrn("system"))!;
      for (let after: string | null | undefined = undefined; ; ) {
        const page: { body: { atoms: Atom[]; next: string | null } } = await json(`/api/v1/atoms/${system.id}/subtree?limit=1${after ? `&after=${encodeURIComponent(after)}` : ""}`, "root");
        if (page.body.next === null) break;
        expect(page.body.atoms.length).toBe(1);
        after = page.body.next;
      }
    } finally {
      for (const atom of made) await kernel.remove(atom.id);
    }
  });

  test("W1 a path made plain names no atom by an empty part", async () => {
    for (const path of [`/api/v1/x/../atoms//children`, `/api/v1/x/../roots/`]) {
      const socket = await Bun.connect({ hostname: "127.0.0.1", port: atom.port, socket: { data(_, data) { said += new TextDecoder().decode(data); } } });
      let said = "";
      socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost:${atom.port}\r\nx-test-as: ${users.root}\r\nConnection: close\r\n\r\n`);
      for (let i = 0; i < 100 && !said.includes("}"); i++) await Bun.sleep(10);
      socket.end();
      expect(said).toStartWith("HTTP/1.1 404");
      expect(said).toContain('{"error":"path.unknown"}');
    }
  });

  test("W1 a path made plain names the same atom, as Bun gives what it names", async () => {
    for (const [path, as, id] of [
      [`/api/v1/x/../atoms/${docs.id}`, "reader", docs.id],
      [`/api/v1/x/../urn/user%2Froot`, "root", users.root],
      [`/api/v1/x/../atoms/${docs.id}/child/open`, "reader", open.id],
    ] as const) {
      const socket = await Bun.connect({ hostname: "127.0.0.1", port: atom.port, socket: { data(_, data) { said += new TextDecoder().decode(data); } } });
      let said = "";
      socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost:${atom.port}\r\nx-test-as: ${users[as]}\r\nConnection: close\r\n\r\n`);
      for (let i = 0; i < 100 && !said.includes("}"); i++) await Bun.sleep(10);
      socket.end();
      expect(said).toStartWith("HTTP/1.1 200");
      expect(JSON.parse(said.slice(said.indexOf("\r\n\r\n") + 4)).id).toBe(id);
    }
  });

  test("W2 can answers for the one who asks, on an atom they may read", async () => {
    expect((await json(`/api/v1/atoms/${docs.id}/can/atom.list`, "reader")).body).toEqual({ permission: "atom.list", held: true });
    expect((await json(`/api/v1/atoms/${docs.id}/can/atom.delete`, "reader")).body).toEqual({ permission: "atom.delete", held: false });
    const unknown = await json(`/api/v1/atoms/${docs.id}/can/atom.fly`, "reader");
    expect(unknown.status).toBe(400);
    expect(unknown.body).toEqual({ error: "permission.unknown" });
  });

  test("W15 a request can ask who it is; for the guest it says so", async () => {
    expect((await json(`/api/v1/me`)).body).toEqual({
      user: { id: (await kernel.byUrn("user/guest"))!.id, name: "guest" },
      guest: true,
      directory: null,
      setup: "none",
      platform: process.platform,
      local: true,
    });
    expect((await json(`/api/v1/me`, "reader")).body).toEqual({ user: { id: users.reader, name: "reader@atom.test" }, guest: false });
  });

  test("W5 a method a request does not take is answered by its name, also where the path names an atom", async () => {
    const answer = await ask(`/api/v1/atoms/${docs.id}`, "reader", { method: "PUT" });
    expect(answer.status).toBe(405);
    expect(answer.headers.get("allow")).toBe("GET, PATCH, DELETE, HEAD");
  });

  test("A2 what the guest may do is data: a grant to unauthenticated makes an atom public, one to authenticated gives the guest nothing", async () => {
    const shared = await kernel.create({ parent_id: null, doc: { name: "shared", type: "atom.folder" } });
    const reading = (await kernel.child((await kernel.byUrn("roles"))!.id, "reading"))!.id;
    const list = await kernel.create({ parent_id: (await kernel.byUrn("rbac"))!.id, doc: { name: shared.id, type: "atom.rbac" } });
    try {
      expect((await json(`/api/v1/atoms/${shared.id}`)).status).toBe(404);
      const toSignedIn = await kernel.create({ parent_id: list.id, doc: { name: (await kernel.byUrn("group/authenticated"))!.id, type: "atom.rbac.group", role_id: reading } });
      expect((await json(`/api/v1/atoms/${shared.id}`)).status).toBe(404);
      await kernel.remove(toSignedIn.id);
      const toUnauthenticated = await kernel.create({ parent_id: list.id, doc: { name: (await kernel.byUrn("group/unauthenticated"))!.id, type: "atom.rbac.group", role_id: reading } });
      expect(await json(`/api/v1/atoms/${shared.id}`)).toMatchObject({ status: 200, body: { id: shared.id } });
      // A grant to the guest itself makes it public too.
      await kernel.remove(toUnauthenticated.id);
      expect((await json(`/api/v1/atoms/${shared.id}`)).status).toBe(404);
      await kernel.create({ parent_id: list.id, doc: { name: (await kernel.byUrn("user/guest"))!.id, type: "atom.rbac.user", role_id: reading } });
      expect(await json(`/api/v1/atoms/${shared.id}`)).toMatchObject({ status: 200, body: { id: shared.id } });
    } finally {
      await kernel.remove(list.id);
      await kernel.remove(shared.id);
    }
  });
});
