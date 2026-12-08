// W2 to W4, W7, W8, W14, W15: the requests about atoms that read, asked by a user the test chooses.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Atom, Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import type { Log } from "./serve";
import { readSettings } from "./settings";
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
function role(name: string, permissions: string[]): Id {
  const roles = kernel.byUrn("roles")!;
  const made = kernel.create({ parent_id: roles.id, doc: { name, type: "atom.role" } });
  for (const permission of permissions) {
    kernel.create({ parent_id: made.id, doc: { name: kernel.byUrn(`permission/${permission}`)!.id, type: "atom.role.permission" } });
  }
  return made.id;
}

/** A grant list for `atom`, with a grant to `user` of `role_id`. */
function grant(atom_id: Id, user: Id, role_id: Id): void {
  const lists = kernel.byUrn("rbac")!;
  const list = kernel.child(lists.id, atom_id) ?? kernel.create({ parent_id: lists.id, doc: { name: atom_id, type: "atom.rbac" } });
  kernel.create({ parent_id: list.id, doc: { name: user, type: "atom.rbac.user", role_id } });
}

beforeAll(async () => {
  let guestId: Id;
  atom = await start(readSettings({ ATOM_STORE: ":memory:", ATOM_PORT: "0" }), log, {
    askedBy: req => {
      const as = req.headers.get("x-test-as");
      return as === null ? { user: guestId, how: "guest" } : { user: as, how: "session" };
    },
  });
  kernel = atom.kernel;
  guestId = kernel.byUrn("user/guest")!.id;
  users.root = kernel.byUrn("user/root")!.id;
  const people = kernel.byUrn("users")!;
  users.reader = kernel.create({ parent_id: people.id, doc: { name: "reader@atom.test", type: "atom.user" } }).id;
  users.lister = kernel.create({ parent_id: people.id, doc: { name: "lister@atom.test", type: "atom.user" } }).id;

  const reading = role("reading", ["atom.get", "atom.list"]);
  const looking = role("looking", ["atom.get"]);
  const listing = role("listing", ["atom.list"]);

  docs = kernel.create({ parent_id: null, doc: { name: "docs", type: "atom.folder" } });
  open = kernel.create({ parent_id: docs.id, doc: { name: "open", type: "atom.folder" } });
  listOnly = kernel.create({ parent_id: docs.id, doc: { name: "list-only", type: "atom.folder" } });
  closed = kernel.create({ parent_id: docs.id, doc: { name: "closed", type: "atom.folder" } });
  kernel.create({ parent_id: open.id, doc: { name: "inside", type: "atom.folder" } });

  grant(docs.id, users.reader, reading);
  grant(listOnly.id, users.reader, listing);
  grant(closed.id, users.reader, reading);
  kernel.remove(kernel.child(kernel.byUrn("rbac")!.id, closed.id)!.id);
  // `closed` has a list of its own that does not name the reader.
  grant(closed.id, users.root, reading);
  // The lister may look at docs and not list it.
  grant(docs.id, users.lister, looking);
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
  });

  test("W3 what the user may not see is answered like what is not there", async () => {
    const hidden = await json(`/api/v1/atoms/${closed.id}`, "reader");
    const missing = await json(`/api/v1/atoms/no-such-atom`, "reader");
    expect(hidden).toEqual(missing);
    expect(hidden.status).toBe(404);
    expect(hidden.body).toEqual({ error: "atom.not_found" });
    expect((await json(`/api/v1/atoms/${docs.id}/child/closed`, "reader")).status).toBe(404);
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
    // In the order of the subtree, each after the one it is in; `closed` and what is in it are not shown.
    expect(body.atoms[0].name).toBe("docs");
    expect(body.atoms.map((a: Atom) => a.name).sort()).toEqual(["docs", "inside", "list-only", "open"]);
    expect(body.atoms.find((a: Atom) => a.id === listOnly.id)).toEqual({ id: listOnly.id, name: "list-only", type: "atom.folder" });
  });

  test("W7 the roots as the user", async () => {
    const { body } = await json(`/api/v1/roots`, "reader");
    expect(body.atoms.map((a: Atom) => a.name)).toEqual(["docs"]);
  });

  test("W14 nothing at or below the folders of signing in is reached by a request about atoms, whoever asks", async () => {
    const signIn = kernel.byUrn("sign-in")!;
    const way = kernel.create({ parent_id: signIn.id, doc: { name: "a-way", type: "atom.user.password" } });
    // root holds everything, and still:
    expect(kernel.can(users.root!, "atom.get", way.id)).toBe(true);
    const lists = kernel.byUrn("rbac")!;
    const listOfSignIn = kernel.create({ parent_id: lists.id, doc: { name: signIn.id, type: "atom.rbac" } });
    kernel.create({ parent_id: listOfSignIn.id, doc: { name: users.root!, type: "atom.rbac.user", role_id: kernel.byUrn("role/owner")!.id } });
    try {
      for (const path of [
        `/api/v1/atoms/${signIn.id}`,
        `/api/v1/atoms/${way.id}`,
        `/api/v1/urn/sign-in`,
        `/api/v1/atoms/${signIn.id}/child/a-way`,
        `/api/v1/atoms/${signIn.id}/children`,
        `/api/v1/atoms/${signIn.id}/subtree`,
        `/api/v1/atoms/${way.id}/can/atom.get`,
        `/api/v1/atoms/${listOfSignIn.id}`,
      ]) {
        const { status, body } = await json(path, "root");
        expect(status).toBe(404);
        expect(body).toEqual({ error: "atom.not_found" });
      }
      // The folder itself is listed where it lies; what is in it is in no list and no subtree.
      const system = kernel.byUrn("system")!;
      const children = await json(`/api/v1/atoms/${system.id}/children?limit=1000`, "root");
      expect(children.body.atoms.map((a: Atom) => a.id)).toContain(signIn.id);
      const ids: Id[] = [];
      let after: string | null = null;
      do {
        const page: { body: { atoms: Atom[]; next: string | null } } = await json(`/api/v1/atoms/${system.id}/subtree?limit=1000${after ? `&after=${encodeURIComponent(after)}` : ""}`, "root");
        ids.push(...page.body.atoms.map(a => a.id));
        after = page.body.next;
      } while (after !== null);
      expect(ids).toContain(signIn.id);
      expect(ids).not.toContain(way.id);
      const rbac = await json(`/api/v1/atoms/${lists.id}/children?limit=1000`, "root");
      expect(rbac.body.atoms.map((a: Atom) => a.id)).not.toContain(listOfSignIn.id);
    } finally {
      kernel.remove(way.id);
      kernel.remove(listOfSignIn.id);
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
    expect((await json(`/api/v1/me`)).body).toEqual({ user: { id: kernel.byUrn("user/guest")!.id, name: "guest" }, guest: true });
    expect((await json(`/api/v1/me`, "reader")).body).toEqual({ user: { id: users.reader, name: "reader@atom.test" }, guest: false });
  });

  test("W5 a method a request does not take is answered by its name, also where the path names an atom", async () => {
    const answer = await ask(`/api/v1/atoms/${docs.id}`, "reader", { method: "PUT" });
    expect(answer.status).toBe(405);
    expect(answer.headers.get("allow")).toBe("GET, HEAD");
  });
});
