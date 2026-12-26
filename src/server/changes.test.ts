// W2 to W9, W14, W16 to W18, W21, A3, A5, A48 to A50, P21, P22: the requests about atoms
// that change something, asked by a user the test chooses.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect } from "node:net";
import type { Atom, Id } from "../../contract/model";
import type { Kernel } from "../kernel/kernel";
import type { Log } from "./serve";
import { SECRET_FOLDERS } from "./atoms";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";

const log: Log = { info: () => {}, error: () => {} };

let atom: Started;
let kernel: Kernel;
const users: Record<string, Id> = {};
const roles: Record<string, Id> = {};
let docs: Atom;
let closed: Atom;

async function ask(method: string, path: string, as: string | undefined, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any; etag: string | null }> {
  const sent: Record<string, string> = { host: `localhost:${atom.port}`, ...headers };
  if (as !== undefined) sent["x-test-as"] = users[as]!;
  if (body !== undefined && sent["content-type"] === undefined) sent["content-type"] = "application/json";
  const answer = await fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers: sent, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const text = await answer.text();
  return { status: answer.status, body: text === "" ? null : JSON.parse(text), etag: answer.headers.get("etag") };
}

async function role(name: string, permissions: string[]): Promise<Id> {
  const made = await kernel.create({ parent_id: (await kernel.byUrn("roles"))!.id, doc: { name, type: "atom.role" } });
  for (const permission of permissions) {
    await kernel.create({ parent_id: made.id, doc: { name: (await kernel.byUrn(`permission/${permission}`))!.id, type: "atom.role.permission" } });
  }
  return made.id;
}

async function grant(atom_id: Id, user: Id, role_id: Id): Promise<Atom> {
  const lists = (await kernel.byUrn("rbac"))!;
  const list = (await kernel.child(lists.id, atom_id)) ?? (await kernel.create({ parent_id: lists.id, doc: { name: atom_id, type: "atom.rbac" } }));
  return kernel.create({ parent_id: list.id, doc: { name: user, type: "atom.rbac.user", role_id } });
}

/** A request sent as it is written, all of it (node:net keeps what the socket did not take yet), and what came back. */
function raw(request: string): Promise<string> {
  return new Promise(resolve => {
    let said = "";
    const socket = connect(atom.port, "127.0.0.1", () => socket.write(request));
    const done = () => {
      socket.destroy();
      resolve(said);
    };
    socket.on("data", data => {
      said += data;
      if (said.includes("}")) done();
    });
    socket.on("error", done);
    // Bun's own answers have no body and close the connection.
    socket.on("close", done);
    setTimeout(done, 4000);
  });
}

async function folder(parent: Atom | null, name: string): Promise<Atom> {
  return kernel.create({ parent_id: parent?.id ?? null, doc: { name, type: "atom.folder" } });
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
  for (const name of ["editor", "viewer", "sharer"]) {
    users[name] = (await kernel.create({ parent_id: people.id, doc: { name: `${name}@atom.test`, type: "atom.user" } })).id;
  }
  roles.viewing = await role("viewing", ["atom.get", "atom.list"]);
  roles.editing = await role("editing", ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"]);
  roles.sharing = await role("sharing", ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete", "atom.share"]);

  docs = await folder(null, "docs");
  closed = await folder(docs, "closed");
  await grant(docs.id, users.editor!, roles.editing!);
  await grant(docs.id, users.viewer!, roles.viewing!);
  await grant(docs.id, users.sharer!, roles.sharing!);
  await grant(closed.id, users.root!, roles.sharing!);
  await grant(docs.id, users.root!, roles.sharing!);
});

afterAll(async () => {
  await atom.stop();
});

describe("server: the requests about atoms that change something", () => {
  test("W2 W8 an atom is made under a parent the user may create in, and answered with its revision as its ETag", async () => {
    const made = await ask("POST", "/api/v1/atoms", "editor", { parent_id: docs.id, doc: { name: "made", type: "atom.folder" } });
    expect(made.status).toBe(201);
    expect(made.body.parent_id).toBe(docs.id);
    expect(made.body.created_by).toBe(users.editor);
    expect(made.etag).toBe(`"${made.body.revision}"`);
    expect((await kernel.get(made.body.id))!.name).toBe("made");
  });

  test("W3 W4 a parent the user may not read is not there; one they may read and not create in is refused by name", async () => {
    expect(await ask("POST", "/api/v1/atoms", "editor", { parent_id: closed.id, doc: { name: "x", type: "atom.folder" } })).toMatchObject({ status: 404, body: { error: "atom.not_found" } });
    expect(await ask("POST", "/api/v1/atoms", "editor", { parent_id: "no-such-atom", doc: { name: "x", type: "atom.folder" } })).toMatchObject({ status: 404, body: { error: "atom.not_found" } });
    expect(await ask("POST", "/api/v1/atoms", "viewer", { parent_id: docs.id, doc: { name: "x", type: "atom.folder" } })).toMatchObject({ status: 403, body: { error: "permission.denied", permission: "atom.create" } });
    // A root asks system.create on system; a system atom asks it on its parent.
    expect(await ask("POST", "/api/v1/atoms", "editor", { parent_id: null, doc: { name: "mine", type: "atom.folder" } })).toMatchObject({ status: 403, body: { permission: "system.create" } });
    expect(await ask("POST", "/api/v1/atoms", "editor", { parent_id: docs.id, doc: { name: "sys", type: "atom.folder", system: true } })).toMatchObject({ status: 403, body: { permission: "system.create" } });
    expect((await ask("POST", "/api/v1/atoms", "root", { parent_id: null, doc: { name: "a-root", type: "atom.folder" } })).status).toBe(201);
    expect(await kernel.child(docs.id, "x")).toBeNull();
  });

  test("W6 a taken name or urn is said without what it was about", async () => {
    await ask("POST", "/api/v1/atoms", "editor", { parent_id: docs.id, doc: { name: "taken", type: "atom.folder" }, urn: "test/taken" });
    const name = await ask("POST", "/api/v1/atoms", "editor", { parent_id: docs.id, doc: { name: "taken", type: "atom.folder" } });
    expect(name).toMatchObject({ status: 409, body: { error: "atom.name_taken" } });
    expect(Object.keys(name.body)).toEqual(["error"]);
    const urn = await ask("POST", "/api/v1/atoms", "editor", { parent_id: docs.id, doc: { name: "other", type: "atom.folder" }, urn: "test/taken" });
    expect(urn.body).toEqual({ error: "atom.urn_taken" });
  });

  test("W18 a urn without a slash, or one that begins as the urns of the seed, is Atom's, before whether it is taken", async () => {
    for (const urn of ["plain", "user/someone", "type/thing", "rbac/x", "settings/sign-in", "group/administrators"]) {
      expect(await ask("POST", "/api/v1/atoms", "editor", { parent_id: docs.id, doc: { name: `urn-${urn.replace("/", "-")}`, type: "atom.folder" }, urn })).toMatchObject({ status: 400, body: { error: "atom.urn_invalid" } });
    }
    const mine = await ask("POST", "/api/v1/atoms", "editor", { parent_id: docs.id, doc: { name: "with-urn", type: "atom.folder" }, urn: "notes/one" });
    expect(mine.body.urn).toBe("notes/one");
    expect(await ask("PATCH", `/api/v1/atoms/${mine.body.id}`, "editor", { urn: "user/root" })).toMatchObject({ status: 400, body: { error: "atom.urn_invalid" } });
  });

  test("W18 a urn that is Atom's is not taken off or changed either", async () => {
    for (const urn of ["type/atom.folder", "permission/atom.get", "role/editor"]) {
      const seeded = (await kernel.byUrn(urn))!;
      expect([urn, (await ask("PATCH", `/api/v1/atoms/${seeded.id}`, "root", { urn: null })).body]).toEqual([urn, { error: "atom.kept" }]);
      expect([urn, (await ask("PATCH", `/api/v1/atoms/${seeded.id}`, "root", { urn: "mine/now" })).body]).toEqual([urn, { error: "atom.kept" }]);
    }
  });

  test("W2 what a request is is asked first, then what it names, then what Atom keeps, then the permissions; the kernel's own asking of an atom comes last", async () => {
    // Its shape before what it names.
    expect(await ask("PATCH", "/api/v1/atoms/no-such-atom", "viewer", { urn: "plain" })).toMatchObject({ status: 400, body: { error: "atom.urn_invalid" } });
    expect(await ask("PATCH", "/api/v1/atoms/no-such-atom", "viewer", { doc: "a doc" })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    expect(await ask("POST", "/api/v1/atoms/no-such-atom/move", "viewer", { parent_id: 5 })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    expect(await ask("POST", "/api/v1/atoms", "viewer", { parent_id: closed.id, doc: { name: "x", type: "atom" }, urn: "plain" })).toMatchObject({ status: 400, body: { error: "atom.urn_invalid" } });
    // What it names before what Atom keeps: who may not see the members of authenticated is not told they are kept.
    expect(await ask("DELETE", `/api/v1/atoms/${(await kernel.byUrn("group/authenticated/members"))!.id}`, "editor", undefined)).toMatchObject({ status: 404 });
    // What Atom keeps before the permissions.
    const apps = (await kernel.byUrn("apps"))!;
    const reading = await role("system-reading", ["system.get", "system.list"]);
    await grant(apps.id, users.viewer!, reading);
    await grant(apps.id, users.root!, (await kernel.byUrn("role/owner"))!.id);
    expect(await ask("DELETE", `/api/v1/atoms/${apps.id}`, "viewer", undefined)).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    expect(await ask("PATCH", `/api/v1/atoms/${apps.id}`, "viewer", { doc: { ...apps.doc, name: "renamed" } })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    expect(await ask("POST", `/api/v1/atoms/${apps.id}/move`, "viewer", { parent_id: docs.id })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    expect(await ask("POST", "/api/v1/atoms", "viewer", { parent_id: docs.id, doc: { name: "u@atom.test", type: "atom.user" } })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    expect(await ask("POST", "/api/v1/atoms", "viewer", { parent_id: (await kernel.byUrn("rbac"))!.id, doc: { name: docs.id, type: "atom.folder" } })).toMatchObject({ status: 409, body: { error: "grant.fixed" } });
    // The grant to the administrators, to a viewer of its atom who may not share it.
    const ordered = await folder(docs, "ordered");
    const list = (await ask("POST", "/api/v1/atoms", "root", { parent_id: (await kernel.byUrn("rbac"))!.id, doc: { name: ordered.id, type: "atom.rbac" } })).body;
    await kernel.create({ parent_id: list.id, doc: { name: users.viewer!, type: "atom.rbac.user", role_id: roles.viewing! } });
    const fixed = (await kernel.child(list.id, (await kernel.byUrn("group/administrators"))!.id))!;
    expect(await ask("PATCH", `/api/v1/atoms/${fixed.id}`, "viewer", { doc: fixed.doc })).toMatchObject({ status: 409, body: { error: "grant.fixed" } });
    // The kernel asks for a name and a type when it makes the atom, after the permissions.
    expect(await ask("POST", "/api/v1/atoms", "viewer", { parent_id: docs.id, doc: { type: "atom" } })).toMatchObject({ status: 403 });
    expect(await ask("POST", "/api/v1/atoms", "editor", { parent_id: docs.id, doc: { type: "atom" } })).toMatchObject({ status: 400, body: { error: "atom.name_required" } });
  });

  test("W2 a change of the system mark asks system.create on the parent", async () => {
    const plain = (await ask("POST", "/api/v1/atoms", "editor", { parent_id: docs.id, doc: { name: "to-mark", type: "atom.folder" } })).body;
    expect(await ask("PATCH", `/api/v1/atoms/${plain.id}`, "editor", { doc: { name: "to-mark", type: "atom.folder", system: true } })).toMatchObject({ status: 403, body: { permission: "system.create" } });
    expect((await kernel.get(plain.id))!.system).toBe(false);
  });

  test("W9 a body is JSON, an object, and not longer than its request takes", async () => {
    const at = "/api/v1/atoms";
    expect(await ask("POST", at, "editor", { parent_id: docs.id, doc: { name: "t", type: "atom" } }, { "content-type": "text/plain" })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    expect(await ask("POST", at, "editor", "parent_id=x")).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    expect(await ask("POST", at, "editor", [1, 2])).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    expect(await ask("POST", at, "editor", { parent_id: docs.id, doc: "a doc" })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    const long = JSON.stringify({ parent_id: docs.id, doc: { name: "long", type: "atom", text: "x".repeat(2.5 * 1024 * 1024) } });
    expect(await ask("POST", at, "editor", long)).toMatchObject({ status: 413, body: { error: "atom.too_large" } });
    // Said too long, it is refused before it is sent; not said, it is cut off where it is too long.
    expect(await raw(`POST ${at} HTTP/1.1\r\nHost: localhost:${atom.port}\r\nx-test-as: ${users.editor}\r\nContent-Type: application/json\r\nContent-Length: 3000000\r\n\r\n{`)).toStartWith("HTTP/1.1 413");
    const chunk = "x".repeat(1024 * 1024);
    const chunked = `POST ${at} HTTP/1.1\r\nHost: localhost:${atom.port}\r\nx-test-as: ${users.editor}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n` + `${chunk.length.toString(16)}\r\n${chunk}\r\n`.repeat(3);
    const cut = await raw(chunked);
    expect(cut).toStartWith("HTTP/1.1 413");
    expect(cut).toContain('{"error":"atom.too_large"}');
    const target = (await ask("POST", at, "editor", { parent_id: docs.id, doc: { name: "to-move", type: "atom" } })).body.id;
    expect(await ask("POST", `/api/v1/atoms/${target}/move`, "editor", JSON.stringify({ parent_id: docs.id, pad: "x".repeat(65 * 1024) }))).toMatchObject({ status: 413, body: { error: "request.too_large" } });
    expect(await kernel.child(docs.id, "long")).toBeNull();
    // Longer than Bun takes at all (four times the longest archive, G19: 40 MiB): Bun's own 413, empty, before Atom sees it.
    const named = await raw(`POST ${at} HTTP/1.1\r\nHost: localhost:${atom.port}\r\nContent-Type: application/json\r\nContent-Length: ${11 * 1024 * 1024}\r\n\r\n`);
    expect(named).toContain('{"error":"atom.too_large"}');
    const huge = await raw(`POST ${at} HTTP/1.1\r\nHost: localhost:${atom.port}\r\nContent-Type: application/json\r\nContent-Length: ${41 * 1024 * 1024}\r\n\r\n`);
    expect(huge).toStartWith("HTTP/1.1 413");
    expect(huge).not.toContain("{");
  });

  test("W8 an update with If-Match expects that revision", async () => {
    const made = (await ask("POST", "/api/v1/atoms", "editor", { parent_id: docs.id, doc: { name: "revised", type: "atom" } })).body;
    const first = await ask("PATCH", `/api/v1/atoms/${made.id}`, "editor", { doc: { name: "revised", type: "atom", note: 1 } }, { "if-match": `"${made.revision}"` });
    expect(first.status).toBe(200);
    expect(first.etag).toBe(`"${made.revision + 1}"`);
    const stale = await ask("PATCH", `/api/v1/atoms/${made.id}`, "editor", { doc: { name: "revised", type: "atom", note: 2 } }, { "if-match": `"${made.revision}"` });
    expect(stale).toMatchObject({ status: 412, body: { error: "atom.changed" } });
    expect(await ask("PATCH", `/api/v1/atoms/${made.id}`, "editor", { doc: { name: "revised", type: "atom" } }, { "if-match": "*" })).toMatchObject({ status: 400, body: { error: "input.invalid" } });
    expect((await kernel.get(made.id))!.doc.note).toBe(1);
  });

  test("W2 W3 W4 an update asks atom.edit on the atom", async () => {
    const made = (await ask("POST", "/api/v1/atoms", "editor", { parent_id: docs.id, doc: { name: "edited", type: "atom" } })).body;
    expect(await ask("PATCH", `/api/v1/atoms/${made.id}`, "viewer", { doc: { name: "edited", type: "atom", x: 1 } })).toMatchObject({ status: 403, body: { permission: "atom.edit" } });
    expect(await ask("PATCH", `/api/v1/atoms/${closed.id}`, "editor", { doc: { name: "closed", type: "atom.folder", x: 1 } })).toMatchObject({ status: 404 });
    expect((await ask("PATCH", `/api/v1/atoms/${made.id}`, "editor", { doc: { name: "edited", type: "atom", x: 1 } })).body.doc).toEqual({ name: "edited", type: "atom", x: 1 });
  });

  test("W2 W4 P21 a move asks atom.delete where the atom is, atom.create where it goes, and atom.share when what governs it changes", async () => {
    const a = await folder(docs, "move-a");
    const b = await folder(docs, "move-b");
    const item = await kernel.create({ parent_id: a.id, doc: { name: "item", type: "atom" } });
    expect(await ask("POST", `/api/v1/atoms/${item.id}/move`, "viewer", { parent_id: b.id })).toMatchObject({ status: 403, body: { permission: "atom.delete" } });
    expect(await ask("POST", `/api/v1/atoms/${item.id}/move`, "editor", { parent_id: closed.id })).toMatchObject({ status: 404 });
    const moved = await ask("POST", `/api/v1/atoms/${item.id}/move`, "editor", { parent_id: b.id });
    expect(moved.status).toBe(200);
    expect(moved.body.parent_id).toBe(b.id);
    // A place governed by another list: the editor may create there and may not share the atom.
    const other = await folder(docs, "governed-otherwise");
    await grant(other.id, users.editor!, roles.editing!);
    expect(await ask("POST", `/api/v1/atoms/${item.id}/move`, "editor", { parent_id: other.id })).toMatchObject({ status: 403, body: { permission: "atom.share" } });
    await grant(other.id, users.sharer!, roles.sharing!);
    expect((await ask("POST", `/api/v1/atoms/${item.id}/move`, "sharer", { parent_id: other.id })).status).toBe(200);
    // An atom with a list of its own carries what governs it: no share is asked.
    const own = await folder(a, "own");
    await grant(own.id, users.editor!, roles.editing!);
    expect((await ask("POST", `/api/v1/atoms/${own.id}/move`, "editor", { parent_id: other.id })).status).toBe(200);
    // To the roots: system.create on system.
    expect(await ask("POST", `/api/v1/atoms/${own.id}/move`, "editor", { parent_id: null })).toMatchObject({ status: 403, body: { permission: "system.create" } });
  });

  test("W2 P22 a remove asks atom.delete on the atom and on every atom below it with a list of its own; the answer says no more", async () => {
    const top = await folder(docs, "remove-top");
    const inner = await folder(top, "inner");
    await grant(inner.id, users.viewer!, roles.viewing!);
    await grant(inner.id, users.editor!, roles.viewing!);
    expect(await ask("DELETE", `/api/v1/atoms/${top.id}`, "editor", undefined)).toMatchObject({ status: 403, body: { permission: "atom.delete" } });
    expect(await kernel.get(inner.id)).not.toBeNull();
    // The same where the atom below is one the editor may not see: refused alike, whether or not they see it.
    const hiddenTop = await folder(docs, "remove-top-hidden");
    const hidden = await folder(hiddenTop, "hidden");
    await grant(hidden.id, users.viewer!, roles.viewing!);
    expect((await ask("GET", `/api/v1/atoms/${hidden.id}`, "editor", undefined)).status).toBe(404);
    expect(await ask("DELETE", `/api/v1/atoms/${hiddenTop.id}`, "editor", undefined)).toMatchObject({ status: 403, body: { permission: "atom.delete" } });
    expect(await kernel.get(hidden.id)).not.toBeNull();
    await grant(inner.id, users.sharer!, roles.sharing!);
    const removed = await ask("DELETE", `/api/v1/atoms/${top.id}`, "sharer", undefined);
    expect(removed).toMatchObject({ status: 200, body: { removed: top.id } });
    expect(await kernel.get(inner.id)).toBeNull();
    expect(await ask("DELETE", `/api/v1/atoms/${closed.id}`, "editor", undefined)).toMatchObject({ status: 404 });
    const plain = await folder(docs, "plain");
    expect(await ask("DELETE", `/api/v1/atoms/${plain.id}`, "viewer", undefined)).toMatchObject({ status: 403, body: { permission: "atom.delete" } });
    expect(await kernel.get(plain.id)).not.toBeNull();
  });

  test("W4 P18 on a system atom the permission refused is named as the kernel asks it", async () => {
    const marked = await kernel.create({ parent_id: docs.id, doc: { name: "marked", type: "atom.folder", system: true } });
    // The editor may read it as a system atom, and do nothing more.
    await grant(marked.id, users.editor!, await role("system-viewing", ["system.get", "system.list"]));
    expect(await ask("PATCH", `/api/v1/atoms/${marked.id}`, "editor", { doc: { name: "marked", type: "atom.folder", system: true, x: 1 } })).toMatchObject({ status: 403, body: { permission: "system.edit" } });
    expect(await ask("DELETE", `/api/v1/atoms/${marked.id}`, "editor", undefined)).toMatchObject({ status: 403, body: { permission: "system.delete" } });
  });

  test("W3 W16 a grant list and its grants are reached through the atom of the list", async () => {
    const lists = (await kernel.byUrn("rbac"))!;
    const listOfClosed = (await kernel.child(lists.id, closed.id))!;
    const grantInIt = (await kernel.child(listOfClosed.id, users.root!))!;
    for (const [method, path, body] of [
      ["PATCH", `/api/v1/atoms/${grantInIt.id}`, { doc: grantInIt.doc }],
      ["DELETE", `/api/v1/atoms/${grantInIt.id}`, undefined],
      ["POST", `/api/v1/atoms/${grantInIt.id}/move`, { parent_id: listOfClosed.id }],
      ["POST", `/api/v1/atoms/${grantInIt.id}/move`, { parent_id: docs.id }],
      ["DELETE", `/api/v1/atoms/${listOfClosed.id}`, undefined],
      ["POST", "/api/v1/atoms", { parent_id: listOfClosed.id, doc: { name: users.editor, type: "atom.rbac.user", role_id: roles.viewing } }],
    ] as const) {
      expect([method, path, (await ask(method, path, "editor", body)).status]).toEqual([method, path, 404]);
    }
    expect(await kernel.get(grantInIt.id)).not.toBeNull();
  });

  test("W16 W21 a grant list is made by who may share its atom, and holds the administrators from the start", async () => {
    const shared = await folder(docs, "shared");
    const lists = (await kernel.byUrn("rbac"))!;
    expect(await ask("POST", "/api/v1/atoms", "editor", { parent_id: lists.id, doc: { name: shared.id, type: "atom.rbac" } })).toMatchObject({ status: 403, body: { permission: "atom.share" } });
    const list = await ask("POST", "/api/v1/atoms", "sharer", { parent_id: lists.id, doc: { name: shared.id, type: "atom.rbac" } });
    expect(list.status).toBe(201);
    const administrators = (await kernel.byUrn("group/administrators"))!;
    const fixed = (await kernel.child(list.body.id, administrators.id))!;
    expect(fixed.type).toBe("atom.rbac.group");
    expect(fixed.doc.role_id).toBe((await kernel.byUrn("role/owner"))!.id);
    // A list for an atom the user may not read is for nothing there.
    expect(await ask("POST", "/api/v1/atoms", "sharer", { parent_id: lists.id, doc: { name: closed.id, type: "atom.rbac" } })).toMatchObject({ status: 404 });

    // A grant in it: atom.share on its atom; the sharer is now governed by the new list, which names only the administrators.
    const grantTo = { parent_id: list.body.id, doc: { name: users.editor, type: "atom.rbac.user", role_id: roles.viewing } };
    // The editor no longer sees the atom: the new list does not name them.
    expect(await ask("POST", "/api/v1/atoms", "editor", grantTo)).toMatchObject({ status: 404 });
    expect((await ask("POST", "/api/v1/atoms", "root", grantTo)).status).toBe(201);
    expect(await kernel.can(users.editor!, "atom.get", shared.id)).toBe(true);

    // The grant to the administrators is changed or removed by nobody; it goes with its list.
    expect(await ask("PATCH", `/api/v1/atoms/${fixed.id}`, "root", { doc: { ...fixed.doc, role_id: roles.viewing } })).toMatchObject({ status: 409, body: { error: "grant.fixed" } });
    expect(await ask("DELETE", `/api/v1/atoms/${fixed.id}`, "root", undefined)).toMatchObject({ status: 409, body: { error: "grant.fixed" } });
    expect(await ask("POST", `/api/v1/atoms/${fixed.id}/move`, "root", { parent_id: list.body.id })).toMatchObject({ status: 409, body: { error: "grant.fixed" } });
    expect((await ask("DELETE", `/api/v1/atoms/${list.body.id}`, "root", undefined)).status).toBe(200);
    expect(await kernel.get(fixed.id)).toBeNull();
  });

  test("W16 a grant list and its grants are made, changed and removed by who may share the atom of the list, not by who may edit it", async () => {
    const team = await folder(docs, "team");
    const lists = (await kernel.byUrn("rbac"))!;
    const list = await kernel.create({ parent_id: lists.id, doc: { name: team.id, type: "atom.rbac" } });
    const editing = await kernel.create({ parent_id: list.id, doc: { name: users.editor!, type: "atom.rbac.user", role_id: roles.editing! } });
    await kernel.create({ parent_id: list.id, doc: { name: users.root!, type: "atom.rbac.user", role_id: roles.sharing! } });
    // The editor reads the team, creates in it and edits it, and may not share it.
    expect(await kernel.can(users.editor!, "atom.edit", team.id)).toBe(true);
    for (const [method, path, body] of [
      ["POST", "/api/v1/atoms", { parent_id: list.id, doc: { name: users.viewer, type: "atom.rbac.user", role_id: roles.viewing } }],
      ["PATCH", `/api/v1/atoms/${editing.id}`, { doc: { ...editing.doc, role_id: roles.sharing } }],
      ["DELETE", `/api/v1/atoms/${editing.id}`, undefined],
      ["DELETE", `/api/v1/atoms/${list.id}`, undefined],
      ["PATCH", `/api/v1/atoms/${list.id}`, { doc: { ...list.doc, note: "x" } }],
    ] as const) {
      expect([method, path, await ask(method, path, "editor", body)]).toMatchObject([method, path, { status: 403, body: { permission: "atom.share" } }]);
    }
    expect((await kernel.get(editing.id))!.doc.role_id).toBe(roles.editing);
  });

  test("W16 a grant gives no more than its maker holds on the atom of its list; under rbac there are grant lists only", async () => {
    const project = await folder(docs, "project");
    const lists = (await kernel.byUrn("rbac"))!;
    const list = await kernel.create({ parent_id: lists.id, doc: { name: project.id, type: "atom.rbac" } });
    const shareOnly = await role("share-only", ["atom.get", "atom.list", "atom.share"]);
    const own = await kernel.create({ parent_id: list.id, doc: { name: users.viewer!, type: "atom.rbac.user", role_id: shareOnly } });
    await kernel.create({ parent_id: list.id, doc: { name: users.root!, type: "atom.rbac.user", role_id: roles.sharing! } });
    const ownerRoleId = (await kernel.byUrn("role/owner"))!.id;
    // The viewer may share the project, and not delete it: not by making itself its owner.
    expect(await ask("PATCH", `/api/v1/atoms/${own.id}`, "viewer", { doc: { ...own.doc, role_id: ownerRoleId } })).toMatchObject({ status: 403, body: { error: "permission.denied" } });
    expect((await kernel.get(own.id))!.doc.role_id).toBe(shareOnly);
    // Nor by pointing another's grant at itself.
    const roots = (await kernel.child(list.id, users.root!))!;
    expect(await ask("PATCH", `/api/v1/atoms/${roots.id}`, "viewer", { doc: { ...roots.doc, name: users.viewer } })).toMatchObject({ status: 403, body: { error: "permission.denied" } });
    const editors = await kernel.create({ parent_id: list.id, doc: { name: users.editor!, type: "atom.rbac.user", role_id: roles.sharing! } });
    expect(await ask("PATCH", `/api/v1/atoms/${editors.id}`, "viewer", { doc: { ...editors.doc, name: users.sharer } })).toMatchObject({ status: 403, body: { error: "permission.denied" } });
    expect((await kernel.get(editors.id))!.name).toBe(users.editor!);
    await kernel.remove(editors.id);
    expect(await ask("POST", "/api/v1/atoms", "viewer", { parent_id: list.id, doc: { name: users.editor, type: "atom.rbac.user", role_id: roles.editing } })).toMatchObject({ status: 403, body: { error: "permission.denied" } });
    // A change that neither gives another role nor points the grant elsewhere asks no role.
    const ownerGrant = await kernel.create({ parent_id: list.id, doc: { name: users.sharer!, type: "atom.rbac.user", role_id: ownerRoleId } });
    expect((await ask("PATCH", `/api/v1/atoms/${ownerGrant.id}`, "viewer", { doc: { ...ownerGrant.doc, note: "seen" } })).status).toBe(200);
    // What it holds itself it may give.
    expect((await ask("POST", "/api/v1/atoms", "viewer", { parent_id: list.id, doc: { name: users.editor, type: "atom.rbac.user", role_id: roles.viewing } })).status).toBe(201);
    // Under rbac, a grant list and nothing else.
    const thing = await folder(project, "thing");
    expect(await ask("POST", "/api/v1/atoms", "root", { parent_id: lists.id, doc: { name: thing.id, type: "atom.folder" } })).toMatchObject({ status: 409, body: { error: "grant.fixed" } });
    expect(await kernel.child(lists.id, thing.id)).toBeNull();
  });

  test("W17 the folders of the seed stay as the seed makes them, whoever asks", async () => {
    for (const urn of ["system", "users", "groups", "roles", "permissions", "rbac", "types", "services", "apps", "userdirs", "settings", "group/administrators", "group/administrators/members", "role/owner"]) {
      const kept = (await kernel.byUrn(urn))!;
      expect([urn, (await ask("DELETE", `/api/v1/atoms/${kept.id}`, "root", undefined)).body]).toEqual([urn, { error: "atom.kept" }]);
      expect([urn, (await ask("PATCH", `/api/v1/atoms/${kept.id}`, "root", { doc: { ...kept.doc, name: `${kept.name}-renamed` } })).body]).toEqual([urn, { error: "atom.kept" }]);
      expect([urn, (await ask("POST", `/api/v1/atoms/${kept.id}/move`, "root", { parent_id: docs.id })).body]).toEqual([urn, { error: "atom.kept" }]);
      expect([urn, (await ask("PATCH", `/api/v1/atoms/${kept.id}`, "root", { urn: null })).body]).toEqual([urn, { error: "atom.kept" }]);
    }
    const apps = (await kernel.byUrn("apps"))!;
    expect(await ask("PATCH", `/api/v1/atoms/${apps.id}`, "root", { doc: { ...apps.doc, type: "atom.folder" } })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    expect(await ask("PATCH", `/api/v1/atoms/${apps.id}`, "root", { doc: { ...apps.doc, system: false } })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    // A1 to A3 rest on the guest, root and the two groups of who is signed in.
    for (const urn of ["user/guest", "user/root", "group/authenticated", "group/authenticated/members", "group/unauthenticated", "group/unauthenticated/members"]) {
      const kept = (await kernel.byUrn(urn))!;
      expect([urn, (await ask("DELETE", `/api/v1/atoms/${kept.id}`, "root", undefined)).body]).toEqual([urn, { error: "atom.kept" }]);
      expect([urn, (await ask("PATCH", `/api/v1/atoms/${kept.id}`, "root", { urn: null })).body]).toEqual([urn, { error: "atom.kept" }]);
    }
    // Nor are the grant lists the seed gave them removed: the administrators would lose what is below them.
    const rbacId = (await kernel.byUrn("rbac"))!.id;
    for (const urn of ["system", "userdirs"]) {
      const list = (await kernel.child(rbacId, (await kernel.byUrn(urn))!.id))!;
      expect([urn, (await ask("DELETE", `/api/v1/atoms/${list.id}`, "root", undefined)).body]).toEqual([urn, { error: "atom.kept" }]);
    }
    // A list the administrators made for one later is theirs to remove.
    const settings = (await kernel.byUrn("settings"))!;
    const added = await ask("POST", "/api/v1/atoms", "root", { parent_id: rbacId, doc: { name: settings.id, type: "atom.rbac" } });
    expect(added.status).toBe(201);
    expect((await ask("DELETE", `/api/v1/atoms/${added.body.id}`, "root", undefined)).status).toBe(200);
    // What is not its name, type, urn, system mark or place can change.
    expect((await ask("PATCH", `/api/v1/atoms/${apps.id}`, "root", { doc: { ...apps.doc, note: "ours" } })).status).toBe(200);
  });

  test("W14 nothing at or below the folders of signing in is changed by a request about atoms", async () => {
    const rbacId = (await kernel.byUrn("rbac"))!.id;
    for (const urn of SECRET_FOLDERS) {
      const secret = (await kernel.byUrn(urn))!;
      expect(await ask("POST", "/api/v1/atoms", "root", { parent_id: secret.id, doc: { name: "x", type: "atom" } })).toMatchObject({ status: 404 });
      expect(await ask("POST", "/api/v1/atoms", "root", { parent_id: rbacId, doc: { name: secret.id, type: "atom.rbac" } })).toMatchObject({ status: 404 });
      expect(await ask("DELETE", `/api/v1/atoms/${secret.id}`, "root", undefined)).toMatchObject({ status: 404 });
    }
  });

  test("A3 A48 a user made by a request is in authenticated and has a directory of its own, which it and the administrators own", async () => {
    const people = (await kernel.byUrn("users"))!;
    // `users` is not the editor's to read.
    expect(await ask("POST", "/api/v1/atoms", "editor", { parent_id: people.id, doc: { name: "new@atom.test", type: "atom.user" } })).toMatchObject({ status: 404 });
    const made = await ask("POST", "/api/v1/atoms", "root", { parent_id: people.id, doc: { name: "new@atom.test", type: "atom.user" } });
    expect(made.status).toBe(201);
    const user = made.body.id as Id;
    users.made = user;
    const authMembersId = (await kernel.byUrn("group/authenticated/members"))!.id;
    const userdirsId = (await kernel.byUrn("userdirs"))!.id;
    const rbacId = (await kernel.byUrn("rbac"))!.id;
    const ownerRoleId = (await kernel.byUrn("role/owner"))!.id;
    const adminsId = (await kernel.byUrn("group/administrators"))!.id;
    const guestId = (await kernel.byUrn("user/guest"))!.id;
    expect((await kernel.child(authMembersId, user))!.type).toBe("atom.group.member");
    const directory = (await kernel.child(userdirsId, user))!;
    expect(directory.type).toBe("atom.user.directory");
    expect(directory.urn).toBeNull();
    const list = (await kernel.child(rbacId, directory.id))!;
    expect((await kernel.child(list.id, user))!.doc.role_id).toBe(ownerRoleId);
    expect((await kernel.child(list.id, adminsId))!.doc.role_id).toBe(ownerRoleId);
    expect(await kernel.can(user, "atom.create", directory.id)).toBe(true);

    // A request does not take a user out of authenticated, nor put the guest in.
    const member = (await kernel.child(authMembersId, user))!;
    expect(await ask("DELETE", `/api/v1/atoms/${member.id}`, "root", undefined)).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    expect(await ask("POST", "/api/v1/atoms", "root", { parent_id: authMembersId, doc: { name: guestId, type: "atom.group.member" } })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    // Who may not see the members of authenticated is not told that they are kept (W3 before what Atom keeps).
    expect(await ask("POST", "/api/v1/atoms", "editor", { parent_id: authMembersId, doc: { name: guestId, type: "atom.group.member" } })).toMatchObject({ status: 404 });
    // Nor moved in from elsewhere, nor changed where it is.
    const elsewhere = await kernel.create({ parent_id: adminsId, doc: { name: "elsewhere", type: "atom.group.member.folder" } });
    const guestThere = await kernel.create({ parent_id: elsewhere.id, doc: { name: guestId, type: "atom.group.member" } });
    expect(await ask("POST", `/api/v1/atoms/${guestThere.id}/move`, "root", { parent_id: authMembersId })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    expect(await ask("PATCH", `/api/v1/atoms/${member.id}`, "root", { doc: { ...member.doc, name: guestId } })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    expect(await ask("POST", `/api/v1/atoms/${member.id}/move`, "root", { parent_id: elsewhere.id })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    expect(await kernel.child(authMembersId, guestId)).toBeNull();
  });

  test("A48 a user is made in users by a create, and in no other way", async () => {
    const elsewhere = await ask("POST", "/api/v1/atoms", "editor", { parent_id: docs.id, doc: { name: "not-a-user@atom.test", type: "atom.user" } });
    expect(elsewhere).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    const someone = (await kernel.byUrn("users"))!;
    const plain = await kernel.create({ parent_id: someone.id, doc: { name: "a-folder", type: "atom.folder" } });
    expect(await ask("PATCH", `/api/v1/atoms/${plain.id}`, "root", { doc: { name: "a-folder", type: "atom.user" } })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    const user = (await kernel.child(someone.id, "editor@atom.test"))!;
    expect(await ask("POST", `/api/v1/atoms/${user.id}/move`, "root", { parent_id: docs.id })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    expect(await ask("PATCH", `/api/v1/atoms/${user.id}`, "root", { doc: { ...user.doc, type: "atom.folder" } })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    // Nor does anything come under rbac by a move.
    expect(await ask("POST", `/api/v1/atoms/${plain.id}/move`, "root", { parent_id: (await kernel.byUrn("rbac"))!.id })).toMatchObject({ status: 409, body: { error: "grant.fixed" } });
  });

  test("A51 what a user has in its directory, the administrators read, change and remove", async () => {
    const directory = (await kernel.child((await kernel.byUrn("userdirs"))!.id, users.made!))!;
    const made = await ask("POST", "/api/v1/atoms", "made", { parent_id: directory.id, doc: { name: "notes", type: "atom" } });
    expect(made.status).toBe(201);
    expect(await kernel.can(users.root!, "atom.get", made.body.id)).toBe(true);
    const changed = await ask("PATCH", `/api/v1/atoms/${made.body.id}`, "root", { doc: { ...made.body.doc, text: "seen" } });
    expect([changed.status, changed.body.doc.text]).toEqual([200, "seen"]);
    expect((await ask("DELETE", `/api/v1/atoms/${made.body.id}`, "root", undefined)).status).toBe(200);
    expect(await kernel.get(made.body.id)).toBeNull();
  });

  test("A49 the administrators may move, rename and put away a user's directory", async () => {
    const user = users.made!;
    const userdirsId = (await kernel.byUrn("userdirs"))!.id;
    const directory = (await kernel.child(userdirsId, user))!;
    expect((await ask("PATCH", `/api/v1/atoms/${directory.id}`, "root", { doc: { ...directory.doc, name: `${user}-away` } })).status).toBe(200);
    expect((await ask("PATCH", `/api/v1/atoms/${directory.id}`, "root", { doc: { ...directory.doc, name: user } })).status).toBe(200);
    expect((await ask("POST", `/api/v1/atoms/${directory.id}/move`, "root", { parent_id: docs.id })).status).toBe(200);
    expect((await ask("POST", `/api/v1/atoms/${directory.id}/move`, "root", { parent_id: userdirsId })).status).toBe(200);
  });

  test("A49 a user's directory stays where it was made, for anyone but the administrators; what is in it is the user's", async () => {
    const user = users.made!;
    const directory = (await kernel.child((await kernel.byUrn("userdirs"))!.id, user))!;
    const list = (await kernel.child((await kernel.byUrn("rbac"))!.id, directory.id))!;
    expect(await ask("PATCH", `/api/v1/atoms/${directory.id}`, "made", { doc: { ...directory.doc, name: "renamed" } })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    expect(await ask("DELETE", `/api/v1/atoms/${directory.id}`, "made", undefined)).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    expect(await ask("DELETE", `/api/v1/atoms/${list.id}`, "made", undefined)).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    const inside = await ask("POST", "/api/v1/atoms", "made", { parent_id: directory.id, doc: { name: "my-notes", type: "atom.folder" } });
    expect(inside.status).toBe(201);
    expect((await ask("PATCH", `/api/v1/atoms/${inside.body.id}`, "made", { doc: { name: "notes", type: "atom.folder" } })).status).toBe(200);
    // The administrators may, but the directory of user/root keeps the urn the seed gives it.
    const rootDirectory = (await kernel.byUrn("userdir/root"))!;
    expect(await ask("PATCH", `/api/v1/atoms/${rootDirectory.id}`, "root", { urn: null })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    expect(await ask("PATCH", `/api/v1/atoms/${rootDirectory.id}`, "root", { urn: "notes/root" })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    expect((await ask("PATCH", `/api/v1/atoms/${rootDirectory.id}`, "root", { doc: { ...rootDirectory.doc, note: "the administrators may" } })).status).toBe(200);
    expect((await ask("PATCH", `/api/v1/atoms/${directory.id}`, "root", { doc: { ...directory.doc, put_away: true } })).status).toBe(200);
  });

  test("A49 a user's own grant to their directory is changed, moved or removed by the administrators alone", async () => {
    const people = (await kernel.byUrn("users"))!;
    const owner = (await ask("POST", "/api/v1/atoms", "root", { parent_id: people.id, doc: { name: "carol@atom.test", type: "atom.user" } })).body.id as Id;
    users.carol = owner;
    const userdirsId = (await kernel.byUrn("userdirs"))!.id;
    const ownerRoleId = (await kernel.byUrn("role/owner"))!.id;
    const directory = (await kernel.child(userdirsId, owner))!;
    const list = (await kernel.child((await kernel.byUrn("rbac"))!.id, directory.id))!;
    const own = (await kernel.child(list.id, owner))!;
    // Carol shares her directory with the editor as its owner too.
    const shared = await kernel.create({ parent_id: list.id, doc: { name: users.editor!, type: "atom.rbac.user", role_id: ownerRoleId } });
    // The editor may not lower, move or take away Carol's own grant; nor may Carol.
    for (const who of ["editor", "carol"]) {
      expect(await ask("PATCH", `/api/v1/atoms/${own.id}`, who, { doc: { ...own.doc, role_id: roles.viewing! } })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
      expect(await ask("DELETE", `/api/v1/atoms/${own.id}`, who, undefined)).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    }
    expect((await kernel.child(list.id, owner))!.doc.role_id).toBe(ownerRoleId);
    expect(await kernel.can(owner, "atom.edit", directory.id)).toBe(true);
    // Another's grant in it stays hers to arrange.
    expect((await ask("DELETE", `/api/v1/atoms/${shared.id}`, "carol", undefined)).status).toBe(200);
    // The administrators may.
    expect((await ask("PATCH", `/api/v1/atoms/${own.id}`, "root", { doc: { ...own.doc, note: "the administrators may" } })).status).toBe(200);
    // Put away, every grant in its list is the administrators' alone: the editor may not take hers meanwhile.
    expect((await ask("PATCH", `/api/v1/atoms/${directory.id}`, "root", { doc: { ...directory.doc, name: `${owner}-away` } })).status).toBe(200);
    const again = await kernel.create({ parent_id: list.id, doc: { name: users.editor!, type: "atom.rbac.user", role_id: ownerRoleId } });
    expect(await ask("DELETE", `/api/v1/atoms/${(await kernel.child(list.id, owner))!.id}`, "editor", undefined)).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    expect(await ask("DELETE", `/api/v1/atoms/${again.id}`, "editor", undefined)).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    // Nor make one there, nor take a group's.
    const group = await kernel.create({ parent_id: list.id, doc: { name: (await kernel.byUrn("group/authenticated"))!.id, type: "atom.rbac.group", role_id: roles.viewing! } });
    expect(await ask("DELETE", `/api/v1/atoms/${group.id}`, "editor", undefined)).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    expect(await ask("POST", "/api/v1/atoms", "editor", { parent_id: list.id, doc: { name: users.viewer!, type: "atom.rbac.user", role_id: ownerRoleId } })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    // No one puts it away by a change of type: its list would no longer be known as a directory's.
    const away = (await kernel.get(directory.id))!;
    expect(await ask("PATCH", `/api/v1/atoms/${directory.id}`, "root", { doc: { ...away.doc, type: "atom.folder" } })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    // The administrators may make a grant there.
    const byAdmin = await ask("POST", "/api/v1/atoms", "root", { parent_id: list.id, doc: { name: users.viewer!, type: "atom.rbac.user", role_id: roles.viewing! } });
    expect(byAdmin.status).toBe(201);
    expect((await ask("DELETE", `/api/v1/atoms/${byAdmin.body.id}`, "root", undefined)).status).toBe(200);
    expect((await ask("PATCH", `/api/v1/atoms/${directory.id}`, "root", { doc: { ...(await kernel.get(directory.id))!.doc, name: owner } })).status).toBe(200);
    // In place again: her own grant not moved either.
    // (into a folder the editor may make in: refused for being her own grant, not for the place)
    expect(await ask("POST", `/api/v1/atoms/${(await kernel.child(list.id, owner))!.id}/move`, "editor", { parent_id: docs.id })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    // Put away by a move: frozen alike.
    expect((await ask("POST", `/api/v1/atoms/${directory.id}/move`, "root", { parent_id: docs.id })).status).toBe(200);
    expect(await ask("DELETE", `/api/v1/atoms/${(await kernel.child(list.id, owner))!.id}`, "editor", undefined)).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    expect(await ask("POST", "/api/v1/atoms", "editor", { parent_id: list.id, doc: { name: users.viewer!, type: "atom.rbac.user", role_id: ownerRoleId } })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    expect((await ask("POST", `/api/v1/atoms/${directory.id}/move`, "root", { parent_id: userdirsId })).status).toBe(200);
  });

  test("A49 a directory is named for a user only where its grant list holds that user's grant: never made another's", async () => {
    const people = (await kernel.byUrn("users"))!;
    const userdirs = (await kernel.byUrn("userdirs"))!;
    const dan = (await ask("POST", "/api/v1/atoms", "root", { parent_id: people.id, doc: { name: "dan@atom.test", type: "atom.user" } })).body.id as Id;
    const eve = (await ask("POST", "/api/v1/atoms", "root", { parent_id: people.id, doc: { name: "eve@atom.test", type: "atom.user" } })).body.id as Id;
    const dans = (await kernel.child(userdirs.id, dan))!;
    const eves = (await kernel.child(userdirs.id, eve))!;
    // Dan's directory put away.
    expect((await ask("PATCH", `/api/v1/atoms/${dans.id}`, "root", { doc: { ...dans.doc, name: `${dan}-away` } })).status).toBe(200);
    // Eve's directory renamed for Dan: refused, even to the administrators.
    expect(await ask("PATCH", `/api/v1/atoms/${eves.id}`, "root", { doc: { ...eves.doc, name: dan } })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    // Nor made his by a move: Eve's put away, renamed in another place, and moved back.
    expect((await ask("POST", `/api/v1/atoms/${eves.id}/move`, "root", { parent_id: docs.id })).status).toBe(200);
    expect((await ask("PATCH", `/api/v1/atoms/${eves.id}`, "root", { doc: { ...eves.doc, name: dan } })).status).toBe(200);
    expect(await ask("POST", `/api/v1/atoms/${eves.id}/move`, "root", { parent_id: userdirs.id })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    // Nor made by a request, even an administrator's: a user's directory is made with the user.
    expect(await ask("POST", "/api/v1/atoms", "root", { parent_id: userdirs.id, doc: { name: dan, type: "atom.user.directory" } })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    // Nor by a grant named for Dan that does not make him its owner.
    const evesList = (await kernel.child((await kernel.byUrn("rbac"))!.id, eves.id))!;
    await kernel.create({ parent_id: evesList.id, doc: { name: dan, type: "atom.rbac.user", role_id: roles.viewing! } });
    expect(await ask("POST", `/api/v1/atoms/${eves.id}/move`, "root", { parent_id: userdirs.id })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    // The type is Atom's: no request makes a directory anywhere, nor changes a type to it.
    expect(await ask("POST", "/api/v1/atoms", "sharer", { parent_id: docs.id, doc: { name: users.sharer!, type: "atom.user.directory" } })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    const plainFolder = (await ask("POST", "/api/v1/atoms", "root", { parent_id: userdirs.id, doc: { name: dan, type: "atom.folder" } })).body;
    expect(plainFolder.type).toBe("atom.folder");
    expect(await ask("PATCH", `/api/v1/atoms/${plainFolder.id}`, "root", { doc: { ...plainFolder.doc, type: "atom.user.directory" } })).toMatchObject({ status: 409, body: { error: "atom.kept" } });
    // A folder of another type there is left alone, renamed or moved in under a user's id.
    expect((await ask("PATCH", `/api/v1/atoms/${plainFolder.id}`, "root", { doc: { ...plainFolder.doc, name: eve } })).status).toBe(200);
    expect((await ask("POST", `/api/v1/atoms/${plainFolder.id}/move`, "root", { parent_id: docs.id })).status).toBe(200);
    expect((await ask("POST", `/api/v1/atoms/${plainFolder.id}/move`, "root", { parent_id: userdirs.id })).status).toBe(200);
    expect((await ask("DELETE", `/api/v1/atoms/${plainFolder.id}`, "root", undefined)).status).toBe(200);
    // Dan's own, put back for him: his grant, as owner, is in its list.
    expect((await ask("PATCH", `/api/v1/atoms/${dans.id}`, "root", { doc: { ...dans.doc, name: dan } })).status).toBe(200);
    expect((await kernel.child(userdirs.id, dan))!.id).toBe(dans.id);
  });

  test("A5 a user's name, and whether it is off, change only with system.edit on users", async () => {
    const people = (await kernel.byUrn("users"))!;
    const someone = await kernel.create({ parent_id: people.id, doc: { name: "someone@atom.test", type: "atom.user" } });
    await grant(someone.id, users.editor!, roles.editing!);
    await grant(someone.id, users.root!, roles.sharing!);
    expect(await ask("PATCH", `/api/v1/atoms/${someone.id}`, "editor", { doc: { name: "other@atom.test", type: "atom.user" } })).toMatchObject({ status: 403, body: { permission: "system.edit" } });
    expect(await ask("PATCH", `/api/v1/atoms/${someone.id}`, "editor", { doc: { name: "someone@atom.test", type: "atom.user", off: true } })).toMatchObject({ status: 403, body: { permission: "system.edit" } });
    expect((await ask("PATCH", `/api/v1/atoms/${someone.id}`, "editor", { doc: { name: "someone@atom.test", type: "atom.user", note: "x" } })).status).toBe(200);
    expect((await ask("PATCH", `/api/v1/atoms/${someone.id}`, "root", { doc: { name: "other@atom.test", type: "atom.user" } })).status).toBe(200);
  });

  test("A50 removing a user takes its grant from the list of its directory; the directory stays with the administrators", async () => {
    const user = users.made!;
    const directory = (await kernel.child((await kernel.byUrn("userdirs"))!.id, user))!;
    const list = (await kernel.child((await kernel.byUrn("rbac"))!.id, directory.id))!;
    expect((await ask("DELETE", `/api/v1/atoms/${user}`, "root", undefined)).status).toBe(200);
    expect(await kernel.get(user)).toBeNull();
    expect(await kernel.child(list.id, user)).toBeNull();
    expect(await kernel.get(directory.id)).not.toBeNull();
    expect(await kernel.child(list.id, (await kernel.byUrn("group/administrators"))!.id)).not.toBeNull();
  });

  test("W23 a remove with ten thousand lists or more at or below it is refused with atom.too_many", async () => {
    const big = await folder(docs, "big");
    const lists = (await kernel.byUrn("rbac"))!;
    await kernel.transaction(async tx => {
      for (let i = 0; i < 10_000; i++) {
        const child = await tx.create({ parent_id: big.id, doc: { name: `c${i}`, type: "atom" } });
        await tx.create({ parent_id: lists.id, doc: { name: child.id, type: "atom.rbac" } });
      }
    });
    expect(await ask("DELETE", `/api/v1/atoms/${big.id}`, "root", undefined)).toMatchObject({ status: 409, body: { error: "atom.too_many" } });
    // Asked with the permissions, after the one on the atom itself.
    expect(await ask("DELETE", `/api/v1/atoms/${big.id}`, "viewer", undefined)).toMatchObject({ status: 403, body: { permission: "atom.delete" } });
    expect(await kernel.get(big.id)).not.toBeNull();
  }, 60_000);
});
