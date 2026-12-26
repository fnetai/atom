// FL15, FL18 (Threat 10), ST2, SH10, SH14, W11, W13: comprehensive server & security tests for
// per-user drafts (`GET/PUT/DELETE /api/v1/atoms/:id/draft`, `GET /api/v1/me/drafts`),
// `POST /api/v1/apps/:id/open` `draft` indicator, and `PATCH /api/v1/atoms/:id` draft removal.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { packDeterministicTgz } from "./apps/builtin-pack";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { digestOf, guardOf } from "./secrets";
import { makeSession } from "./store/sessions";
import { start, type Started } from "./start";
import { hashOf, keepPassword } from "./store/passwords";

const ADMIN_PASS = "drafts-admin-pass-1234";
const USER_PASS = "drafts-user-pass-1234";

const silentLog: Log = { info() {}, error() {} };

interface Session {
  cookie: string;
  guard: string;
  userId: Id;
}

async function req(
  atom: Started,
  method: string,
  path: string,
  opts: { session?: Session; bearer?: string; body?: unknown; rawBody?: Uint8Array | string; headers?: Record<string, string>; noGuard?: boolean } = {},
): Promise<{ status: number; body: any; headers: Headers }> {
  const headers: Record<string, string> = { host: `localhost:${atom.port}`, ...(opts.headers ?? {}) };
  if (opts.session) {
    headers.cookie = opts.session.cookie;
    if (!opts.noGuard && method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      headers["x-atom-guard"] = opts.session.guard;
    }
    if (!headers.origin) headers.origin = atom.origin;
  }
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  let payload: Uint8Array | string | undefined;
  if (opts.rawBody !== undefined) {
    payload = opts.rawBody;
    if (!headers["content-type"]) headers["content-type"] = "application/json";
  } else if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(opts.body);
  }
  const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, { method, headers, body: payload });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed, headers: res.headers };
}

async function makeUserSession(atom: Started, userId: Id): Promise<Session> {
  const s = await atom.kernel.transaction(tx => makeSession(tx, userId, "password"));
  return { cookie: `${atom.gate.cookie}=${s.token}`, guard: guardOf(atom.gate.key, digestOf(s.token)), userId };
}

async function createUser(atom: Started, admin: Session, name: string): Promise<{ session: Session; dirId: Id }> {
  const users = (await atom.kernel.byUrn("users"))!;
  const res = await req(atom, "POST", "/api/v1/atoms", {
    session: admin,
    body: { parent_id: users.id, doc: { name, type: "atom.user" } },
  });
  expect(res.status).toBe(201);
  const userId = res.body.id as Id;
  const hashed = await hashOf(atom.gate.key, USER_PASS);
  await atom.kernel.transaction(tx => keepPassword(tx, userId, hashed));
  const session = await makeUserSession(atom, userId);
  const me = await req(atom, "GET", "/api/v1/me", { session });
  return { session, dirId: me.body.directory as Id };
}

async function publishOutsideApp(atom: Started, admin: Session, scope: string, name: string, opens: string[], grants: string[]): Promise<Id> {
  const packed = packDeterministicTgz([
    { path: "package/index.js", content: new TextEncoder().encode("export function createApp(){return{run(){return{dispose(){}};}};}\n") },
  ]);
  expect((await req(atom, "PUT", `/api/v1/registry/${scope}/${name}/files/${packed.digest}`, { session: admin, rawBody: packed.bytes, headers: { "content-type": "application/gzip" } })).status).toBe(201);
  expect(
    (
      await req(atom, "PUT", `/api/v1/registry/${scope}/${name}/1.0.0`, {
        session: admin,
        body: { kind: "fnet.flow", doc: { app: { entry: "index.js", opens, asks: grants } }, files: { build: packed.digest } },
      })
    ).status,
  ).toBe(201);
  const letRes = await req(atom, "PUT", `/api/v1/registry/${scope}/${name}/1.0.0/app`, {
    session: admin,
    body: { app: true, opens, grants, current: ADMIN_PASS },
  });
  expect(letRes.status).toBe(200);
  const apps = (await req(atom, "GET", "/api/v1/apps", { session: admin })).body.apps as Array<{ id: Id; scope: string; name: string }>;
  return apps.find(a => a.scope === scope && a.name === name)!.id;
}

describe("FL15, FL18 (Threat 10): Drafts HTTP API, strict app token isolation, /me/drafts, /open draft indicator, and PATCH cleanup", () => {
  let atom: Started;
  let admin: Session;
  let adminDirId: Id;
  let alice: Session;
  let aliceDirId: Id;
  let bob: Session;
  let bobDirId: Id;
  let editorAppId: Id;
  let outsideAppId: Id;
  let programToken: string;

  beforeAll(async () => {
    atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), silentLog, { terminal: false });
    const setupRes = await req(atom, "POST", "/api/v1/setup", {
      body: { code: atom.gate.setup!.code, name: "admin@atom.test", password: ADMIN_PASS },
      headers: { origin: atom.origin },
    });
    expect(setupRes.status).toBe(201);
    admin = await makeUserSession(atom, setupRes.body.user.id as Id);
    adminDirId = (await req(atom, "GET", "/api/v1/me", { session: admin })).body.directory as Id;

    const a = await createUser(atom, admin, "alice@atom.test");
    alice = a.session;
    aliceDirId = a.dirId;

    const b = await createUser(atom, admin, "bob@atom.test");
    bob = b.session;
    bobDirId = b.dirId;

    const appsRes = await req(atom, "GET", "/api/v1/apps", { session: admin });
    editorAppId = (appsRes.body.apps as Array<{ id: Id; scope: string; name: string }>).find(
      x => x.scope === "@avioos" && x.name === "editor",
    )!.id;

    outsideAppId = await publishOutsideApp(
      atom,
      admin,
      "@ext",
      "folder-editor",
      ["atom.folder", "atom.file.text"],
      ["atom.get", "atom.list", "atom.edit"],
    );

    // Mint an ordinary personal bearer token for admin to verify program tokens cannot use draft routes.
    const tokRes = await req(atom, "POST", "/api/v1/me/tokens", {
      session: admin,
      body: { name: "cli-tok", permissions: ["atom.get", "atom.edit"], current: ADMIN_PASS },
    });
    expect(tokRes.status).toBe(201);
    programToken = tokRes.body.token as string;
  });

  afterAll(async () => {
    await atom?.stop();
  });

  test("FL15: GET returns 200 { draft: null } when absent, PUT stores text/revision/base (including 2.5 MiB escaped JSON), DELETE in session needs no atom right and is oracle-free", async () => {
    const created = await req(atom, "POST", "/api/v1/atoms", {
      session: alice,
      body: { parent_id: aliceDirId, doc: { name: "note.md", type: "atom.file.markdown", text: "# Hello\n" } },
    });
    expect(created.status).toBe(201);
    const noteId = created.body.id as Id;
    const sha = created.body.doc.sha256 as string;

    // 1. Absent draft -> 200 { draft: null }.
    const empty = await req(atom, "GET", `/api/v1/atoms/${noteId}/draft`, { session: alice });
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ draft: null });

    // 2. Open in read mode -> draft: null.
    const openBefore = await req(atom, "POST", `/api/v1/apps/${editorAppId}/open`, {
      session: alice,
      body: { atom: noteId, mode: "read" },
    });
    expect(openBefore.status).toBe(200);
    expect(openBefore.body.draft).toBeNull();

    // 3. PUT without W11 guard in session -> 403 request.forged.
    const noGuardPut = await req(atom, "PUT", `/api/v1/atoms/${noteId}/draft`, {
      session: alice,
      noGuard: true,
      body: { text: "unsaved", revision: 1, base: sha },
    });
    expect([noGuardPut.status, noGuardPut.body.error]).toEqual([403, "request.forged"]);

    // 4. PUT valid draft in session -> 200 `{ ok: true, at }`, then GET returns full draft with stored base.
    const putOk = await req(atom, "PUT", `/api/v1/atoms/${noteId}/draft`, {
      session: alice,
      body: { text: "# Draft text\n", revision: 1, base: sha },
    });
    expect(putOk.status).toBe(200);
    expect(putOk.body.ok).toBe(true);
    expect(typeof putOk.body.at).toBe("string");
    const gotOk = await req(atom, "GET", `/api/v1/atoms/${noteId}/draft`, { session: alice });
    expect(gotOk.status).toBe(200);
    expect(gotOk.body.draft).toEqual({ atom_id: noteId, app: "@avioos/editor", text: "# Draft text\n", revision: 1, base: sha, at: putOk.body.at });

    // 5. Open in read mode now returns `draft: { at }` in the same transaction; Bob sees `draft: null` on a shared read (cross-user isolation).
    const openAfter = await req(atom, "POST", `/api/v1/apps/${editorAppId}/open`, {
      session: alice,
      body: { atom: noteId, mode: "read" },
    });
    expect(openAfter.status).toBe(200);
    expect(openAfter.body.draft).toEqual({ at: putOk.body.at });

    // 6. Bob cannot read or write Alice's private atom's draft (`404 atom.not_found`).
    expect((await req(atom, "GET", `/api/v1/atoms/${noteId}/draft`, { session: bob })).status).toBe(404);
    expect((await req(atom, "PUT", `/api/v1/atoms/${noteId}/draft`, { session: bob, body: { text: "x", revision: 1 } })).status).toBe(404);

    // 7. JSON-escaped body > 1 MiB for <= 1 MiB UTF-8 text (e.g. 900 KiB of `"` expands to 1.8 MiB JSON) MUST succeed under the 2.5 MiB body cap!
    const heavyQuotes = '"'.repeat(900 * 1024);
    const putEscaped = await req(atom, "PUT", `/api/v1/atoms/${noteId}/draft`, {
      session: alice,
      body: { text: heavyQuotes, revision: 1, base: sha },
    });
    expect(putEscaped.status).toBe(200);
    const gotEscaped = await req(atom, "GET", `/api/v1/atoms/${noteId}/draft`, { session: alice });
    expect(gotEscaped.body.draft.text.length).toBe(900 * 1024);

    // Text exceeding 1 MiB UTF-8 bytes fails 413 file.too_large; body exceeding 2.5 MiB fails 413 request.too_large.
    const overText = await req(atom, "PUT", `/api/v1/atoms/${noteId}/draft`, {
      session: alice,
      body: { text: "a".repeat(1024 * 1024 + 1), revision: 1 },
    });
    expect([overText.status, overText.body.error]).toEqual([413, "file.too_large"]);
    const overBody = await req(atom, "PUT", `/api/v1/atoms/${noteId}/draft`, {
      session: alice,
      rawBody: JSON.stringify({ text: "a".repeat(2600 * 1024), revision: 1 }),
    });
    expect([overBody.status, overBody.body.error]).toEqual([413, "request.too_large"]);

    // 8. DELETE in session needs NO permission on the atom at all and is zero-oracle (always 200 { ok: true })!
    // Bob calling DELETE on Alice's private atom -> 200 { ok: true }, does NOT touch Alice's draft!
    const bobDel = await req(atom, "DELETE", `/api/v1/atoms/${noteId}/draft`, { session: bob });
    expect([bobDel.status, bobDel.body]).toEqual([200, { ok: true }]);
    // Calling DELETE on a non-existent atom ID -> 200 { ok: true }!
    const missingDel = await req(atom, "DELETE", "/api/v1/atoms/non-existent-id-123/draft", { session: alice });
    expect([missingDel.status, missingDel.body]).toEqual([200, { ok: true }]);
    // Alice's draft is STILL there!
    expect((await req(atom, "GET", `/api/v1/atoms/${noteId}/draft`, { session: alice })).body.draft).not.toBeNull();
    // Alice deletes her own draft -> 200 { ok: true }, then GET returns { draft: null } and DELETE again still returns 200 { ok: true }!
    expect((await req(atom, "DELETE", `/api/v1/atoms/${noteId}/draft`, { session: alice })).status).toBe(200);
    expect((await req(atom, "GET", `/api/v1/atoms/${noteId}/draft`, { session: alice })).body).toEqual({ draft: null });
    expect((await req(atom, "DELETE", `/api/v1/atoms/${noteId}/draft`, { session: alice })).status).toBe(200);
  });

  test("FL15, FL18: strict app-token gating — ONLY mode: edit on exact opened :id (NEVER read, legacy, program token, or outside-app descendant)", async () => {
    const folder = (
      await req(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: adminDirId, doc: { name: "DraftFolder", type: "atom.folder" } },
      })
    ).body.id as Id;
    const child = (
      await req(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: folder, doc: { name: "child.txt", type: "atom.file.text", text: "child text" } },
      })
    ).body.id as Id;

    // 1. Built-in editor read token -> refused on /draft (Origin: null and normal).
    const readOpen = await req(atom, "POST", `/api/v1/apps/${editorAppId}/open`, {
      session: admin,
      body: { atom: child, mode: "read" },
    });
    expect(readOpen.status).toBe(200);
    expect((await req(atom, "GET", `/api/v1/atoms/${child}/draft`, { bearer: readOpen.body.token, headers: { origin: "null" } })).status).toBe(403);
    expect((await req(atom, "PUT", `/api/v1/atoms/${child}/draft`, { bearer: readOpen.body.token, headers: { origin: "null" }, body: { text: "x", revision: 1 } })).status).toBe(403);
    expect((await req(atom, "DELETE", `/api/v1/atoms/${child}/draft`, { bearer: readOpen.body.token, headers: { origin: "null" } })).status).toBe(403);

    // 2. Built-in editor legacy omitted-mode token -> refused on /draft!
    const legacyOpen = await req(atom, "POST", `/api/v1/apps/${editorAppId}/open`, {
      session: admin,
      body: { atom: child, consent: child, grants: ["atom.get", "atom.edit"] },
    });
    expect(legacyOpen.status).toBe(200);
    expect((await req(atom, "GET", `/api/v1/atoms/${child}/draft`, { bearer: legacyOpen.body.token, headers: { origin: "null" } })).status).toBe(403);

    // 3. Built-in editor edit token on `child` -> allowed on `child` (with ACAO: null), refused on `folder`!
    const editOpen = await req(atom, "POST", `/api/v1/apps/${editorAppId}/open`, {
      session: admin,
      body: { atom: child, mode: "edit" },
    });
    expect(editOpen.status).toBe(200);
    const putFromApp = await req(atom, "PUT", `/api/v1/atoms/${child}/draft`, {
      bearer: editOpen.body.token,
      headers: { origin: "null" },
      body: { text: "from app", revision: 1 },
    });
    expect(putFromApp.status).toBe(200);
    expect(putFromApp.headers.get("access-control-allow-origin")).toBe("null");
    expect((await req(atom, "GET", `/api/v1/atoms/${folder}/draft`, { bearer: editOpen.body.token, headers: { origin: "null" } })).status).toBe(403);

    // 4. Outside app opened in `mode: "edit"` on `folder` (its subtree token covers `child` for normal `/atoms` routes!):
    //    - `/atoms/:child` succeeds with this token (proving subtree access exists),
    //    - `/atoms/:child/draft` MUST REFUSE 403 (strictly exact opened atom ONLY, NEVER descendants, for outside apps too!),
    //    - `/atoms/:folder/draft` succeeds and is isolated under `@ext/folder-editor` (cannot see `@avioos/editor`'s draft).
    const extOpen = await req(atom, "POST", `/api/v1/apps/${outsideAppId}/open`, {
      session: admin,
      body: { atom: folder, mode: "edit", consent: folder, grants: ["atom.get", "atom.list", "atom.edit"] },
    });
    expect(extOpen.status).toBe(200);
    expect((await req(atom, "GET", `/api/v1/atoms/${child}`, { bearer: extOpen.body.token, headers: { origin: "null" } })).status).toBe(200);
    expect((await req(atom, "GET", `/api/v1/atoms/${child}/draft`, { bearer: extOpen.body.token, headers: { origin: "null" } })).status).toBe(403);
    expect((await req(atom, "PUT", `/api/v1/atoms/${child}/draft`, { bearer: extOpen.body.token, headers: { origin: "null" }, body: { text: "desc", revision: 1 } })).status).toBe(403);
    expect((await req(atom, "DELETE", `/api/v1/atoms/${child}/draft`, { bearer: extOpen.body.token, headers: { origin: "null" } })).status).toBe(403);

    const extFolderPut = await req(atom, "PUT", `/api/v1/atoms/${folder}/draft`, {
      bearer: extOpen.body.token,
      headers: { origin: "null" },
      body: { text: "folder draft", revision: 1 },
    });
    expect(extFolderPut.status).toBe(200);
    const extFolderGet = await req(atom, "GET", `/api/v1/atoms/${folder}/draft`, {
      bearer: extOpen.body.token,
      headers: { origin: "null" },
    });
    expect(extFolderGet.body.draft.app).toBe("@ext/folder-editor");

    // 5. Program bearer token, session from Origin: null, and guest are all refused on `/draft`.
    expect((await req(atom, "GET", `/api/v1/atoms/${child}/draft`, { bearer: programToken })).status).toBe(401);
    expect((await req(atom, "GET", `/api/v1/atoms/${child}/draft`, { bearer: programToken, headers: { origin: "null" } })).status).toBe(403);
    expect((await req(atom, "GET", `/api/v1/atoms/${child}/draft`, { session: admin, headers: { origin: "null" } })).status).toBe(403);
    expect((await req(atom, "GET", `/api/v1/atoms/${child}/draft`)).status).toBe(401);

    // Clean up admin's test drafts.
    expect((await req(atom, "DELETE", `/api/v1/atoms/${child}/draft`, { bearer: editOpen.body.token, headers: { origin: "null" } })).status).toBe(200);
    expect((await req(atom, "DELETE", `/api/v1/atoms/${folder}/draft`, { bearer: extOpen.body.token, headers: { origin: "null" } })).status).toBe(200);
  });

  test("FL15: PATCH removes THAT app's draft ONLY when called by the app's edit token AND doc.text changed (never on session PATCH/rename or external writes)", async () => {
    const fileRes = await req(atom, "POST", "/api/v1/atoms", {
      session: admin,
      body: { parent_id: adminDirId, doc: { name: "patch-rule.txt", type: "atom.file.text", text: "original" } },
    });
    const fileId = fileRes.body.id as Id;

    const edOpen = await req(atom, "POST", `/api/v1/apps/${editorAppId}/open`, {
      session: admin,
      body: { atom: fileId, mode: "edit" },
    });
    const extOpen = await req(atom, "POST", `/api/v1/apps/${outsideAppId}/open`, {
      session: admin,
      body: { atom: fileId, mode: "edit", consent: fileId, grants: ["atom.get", "atom.list", "atom.edit"] },
    });
    expect(edOpen.status).toBe(200);
    expect(extOpen.status).toBe(200);

    // Both apps hold drafts on `fileId`.
    expect((await req(atom, "PUT", `/api/v1/atoms/${fileId}/draft`, { bearer: edOpen.body.token, headers: { origin: "null" }, body: { text: "ed draft", revision: 1 } })).status).toBe(200);
    expect((await req(atom, "PUT", `/api/v1/atoms/${fileId}/draft`, { bearer: extOpen.body.token, headers: { origin: "null" }, body: { text: "ext draft", revision: 1 } })).status).toBe(200);

    // 1. Session PATCH renaming the atom -> MUST NOT remove either draft!
    const renamed = await req(atom, "PATCH", `/api/v1/atoms/${fileId}`, {
      session: admin,
      body: { doc: { name: "patch-rule-renamed.txt", type: "atom.file.text", text: "original" } },
    });
    expect(renamed.status).toBe(200);
    expect((await req(atom, "GET", `/api/v1/atoms/${fileId}/draft`, { bearer: edOpen.body.token, headers: { origin: "null" } })).body.draft?.text).toBe("ed draft");
    expect((await req(atom, "GET", `/api/v1/atoms/${fileId}/draft`, { bearer: extOpen.body.token, headers: { origin: "null" } })).body.draft?.text).toBe("ext draft");

    // 2. Session PATCH changing `doc.text` AND program token PATCH changing `doc.text` -> MUST NOT remove either draft!
    expect(
      (await req(atom, "PATCH", `/api/v1/atoms/${fileId}`, { session: admin, body: { doc: { name: "patch-rule-renamed.txt", type: "atom.file.text", text: "from session" } } })).status,
    ).toBe(200);
    expect(
      (await req(atom, "PATCH", `/api/v1/atoms/${fileId}`, { bearer: programToken, body: { doc: { name: "patch-rule-renamed.txt", type: "atom.file.text", text: "from token" } } })).status,
    ).toBe(200);
    expect((await req(atom, "GET", `/api/v1/atoms/${fileId}/draft`, { bearer: edOpen.body.token, headers: { origin: "null" } })).body.draft?.text).toBe("ed draft");

    // 3. App edit token PATCH that keeps `doc.text` unchanged -> MUST NOT remove the draft!
    expect(
      (
        await req(atom, "PATCH", `/api/v1/atoms/${fileId}`, {
          bearer: edOpen.body.token,
          headers: { origin: "null" },
          body: { doc: { name: "patch-rule-renamed.txt", type: "atom.file.text", text: "from token", extra: 1 } },
        })
      ).status,
    ).toBe(200);
    expect((await req(atom, "GET", `/api/v1/atoms/${fileId}/draft`, { bearer: edOpen.body.token, headers: { origin: "null" } })).body.draft?.text).toBe("ed draft");

    // 4. App edit token PATCH that DOES change `doc.text` to match the draft -> removes `@avioos/editor`'s draft ONLY, leaving `@ext/folder-editor`'s draft intact!
    expect(
      (
        await req(atom, "PATCH", `/api/v1/atoms/${fileId}`, {
          bearer: edOpen.body.token,
          headers: { origin: "null" },
          body: { doc: { name: "patch-rule-renamed.txt", type: "atom.file.text", text: "ed draft" } },
        })
      ).status,
    ).toBe(200);
    expect((await req(atom, "GET", `/api/v1/atoms/${fileId}/draft`, { bearer: edOpen.body.token, headers: { origin: "null" } })).body.draft).toBeNull();
    expect((await req(atom, "GET", `/api/v1/atoms/${fileId}/draft`, { bearer: extOpen.body.token, headers: { origin: "null" } })).body.draft?.text).toBe("ext draft");

    expect((await req(atom, "DELETE", `/api/v1/atoms/${fileId}/draft`, { bearer: extOpen.body.token, headers: { origin: "null" } })).status).toBe(200);
  });

  test("FL15, FL18: GET /api/v1/me/drafts is session-only (never text, never Origin: null) and 409 draft.full reports accurate { in_bin, unreadable } counts", async () => {
    // 1. Auth & Origin: null checks on `/api/v1/me/drafts`.
    expect((await req(atom, "GET", "/api/v1/me/drafts")).status).toBe(401);
    expect((await req(atom, "GET", "/api/v1/me/drafts", { bearer: programToken })).status).toBe(401);
    expect((await req(atom, "GET", "/api/v1/me/drafts", { bearer: "atom_invalid_token_value" })).status).toBe(401);
    const originNullGet = await req(atom, "GET", "/api/v1/me/drafts", { session: bob, headers: { origin: "null" } });
    expect([originNullGet.status, originNullGet.body.error]).toEqual([403, "request.forged"]);
    expect(originNullGet.headers.get("access-control-allow-origin")).toBeNull();
    const originNullOpt = await req(atom, "OPTIONS", "/api/v1/me/drafts", { headers: { origin: "null" } });
    expect(originNullOpt.status).toBe(403);
    expect(originNullOpt.headers.get("access-control-allow-origin")).toBeNull();

    // 2. Fill Bob's 50 draft slots:
    //    - 2 atoms placed in Bob's Bin (`in_bin: true`)
    //    - 1 shared atom owned by Alice where Bob wrote a draft and then lost read access (`in_bin: false`, `name: null` -> `unreadable: 1`)
    //    - 47 live readable atoms in Bob's directory
    const sharedFileId = (
      await req(atom, "POST", "/api/v1/atoms", {
        session: alice,
        body: { parent_id: aliceDirId, doc: { name: "shared-then-revoked.txt", type: "atom.file.text", text: "shared" } },
      })
    ).body.id as Id;
    const rbac = (await atom.kernel.byUrn("rbac"))!;
    const ownerRole = (await atom.kernel.byUrn("role/owner"))!;
    const sharedList = await atom.kernel.create({ parent_id: rbac.id, doc: { name: sharedFileId, type: "atom.rbac" } });
    await atom.kernel.create({ parent_id: sharedList.id, doc: { name: alice.userId, type: "atom.rbac.user", role_id: ownerRole.id } });
    const bobGrant = await atom.kernel.create({ parent_id: sharedList.id, doc: { name: bob.userId, type: "atom.rbac.user", role_id: ownerRole.id } });
    expect(
      (await req(atom, "PUT", `/api/v1/atoms/${sharedFileId}/draft`, { session: bob, body: { text: "SECRET-DRAFT-TEXT-SHARED", revision: 1 } })).status,
    ).toBe(200);
    // Revoke Bob's access to `sharedFileId` -> Bob still holds the draft, but can no longer read `sharedFileId`!
    await atom.kernel.remove(bobGrant.id);

    const bobAtomIds: Id[] = [];
    for (let i = 0; i < 50; i++) {
      const created = await req(atom, "POST", "/api/v1/atoms", {
        session: bob,
        body: { parent_id: bobDirId, doc: { name: `doc-${i}.txt`, type: "atom.file.text", text: `base-${i}` } },
      });
      expect(created.status).toBe(201);
      bobAtomIds.push(created.body.id as Id);
    }
    for (let i = 0; i < 49; i++) {
      const put = await req(atom, "PUT", `/api/v1/atoms/${bobAtomIds[i]}/draft`, {
        session: bob,
        body: { text: `SECRET-DRAFT-TEXT-${i}`, revision: 1 },
      });
      expect(put.status).toBe(200);
    }

    // Move first 2 of Bob's atoms to Bin (Bin preserves drafts for Undo/Restore -> `in_bin: 2`).
    const del0 = await req(atom, "DELETE", `/api/v1/atoms/${bobAtomIds[0]}`, { session: bob });
    const del1 = await req(atom, "DELETE", `/api/v1/atoms/${bobAtomIds[1]}`, { session: bob });
    expect(del0.body.bin).toBeTruthy();
    expect(del1.body.bin).toBeTruthy();

    // 51st draft (`bobAtomIds[49]`) MUST fail `409 draft.full` with exact `{ in_bin: 2, unreadable: 1 }`!
    const full = await req(atom, "PUT", `/api/v1/atoms/${bobAtomIds[49]}/draft`, {
      session: bob,
      body: { text: "fifty-first", revision: 1 },
    });
    expect(full.status).toBe(409);
    expect(full.body).toEqual({ error: "draft.full", in_bin: 2, unreadable: 1 });

    // Updating an existing draft (`bobAtomIds[48]`) MUST still succeed even when at 50!
    const updateExisting = await req(atom, "PUT", `/api/v1/atoms/${bobAtomIds[48]}/draft`, {
      session: bob,
      body: { text: "updated-existing", revision: 1 },
    });
    expect(updateExisting.status).toBe(200);

    // `GET /api/v1/me/drafts` lists all 50 with accurate metadata, `name: null` where unreadable/binned, `in_bin` flags, and NEVER returns draft text!
    const listed = await req(atom, "GET", "/api/v1/me/drafts", { session: bob });
    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.body)).not.toContain("SECRET-DRAFT-TEXT");
    const drafts = listed.body.drafts as Array<{ atom_id: Id; name: string | null; app: string; at: string; size: number; in_bin: boolean; text?: unknown }>;
    expect(drafts.length).toBe(50);
    expect(drafts.every(d => d.text === undefined && typeof d.size === "number" && typeof d.at === "string")).toBe(true);
    expect(drafts.find(d => d.atom_id === bobAtomIds[0])).toMatchObject({ name: null, in_bin: true });
    expect(drafts.find(d => d.atom_id === bobAtomIds[1])).toMatchObject({ name: null, in_bin: true });
    expect(drafts.find(d => d.atom_id === sharedFileId)).toMatchObject({ name: null, in_bin: false });
    expect(drafts.find(d => d.atom_id === bobAtomIds[2])).toMatchObject({ name: "doc-2.txt", in_bin: false });

    // Deleting the unreadable atom's draft in a session (with ZERO rights on Alice's file!) frees a slot so the 51st draft succeeds!
    expect((await req(atom, "DELETE", `/api/v1/atoms/${sharedFileId}/draft`, { session: bob })).status).toBe(200);
    const nowFits = await req(atom, "PUT", `/api/v1/atoms/${bobAtomIds[49]}/draft`, {
      session: bob,
      body: { text: "fifty-first now fits", revision: 1 },
    });
    expect(nowFits.status).toBe(200);
  });

  test("admin hitting 409 draft.full via app edit token reports accurate in_bin count matching /api/v1/me/drafts", async () => {
    const isolated = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), silentLog, { terminal: false });
    try {
      const setupRes = await req(isolated, "POST", "/api/v1/setup", {
        body: { code: isolated.gate.setup!.code, name: "admin2@atom.test", password: ADMIN_PASS },
      });
      expect(setupRes.status).toBe(201);
      const adminId = setupRes.body.user.id as Id;
      const isolatedAdmin = await makeUserSession(isolated, adminId);
      const me = await req(isolated, "GET", "/api/v1/me", { session: isolatedAdmin });
      const dirId = me.body.directory as Id;
      const apps = (await req(isolated, "GET", "/api/v1/apps", { session: isolatedAdmin })).body.apps as Array<{ id: Id; scope: string; name: string }>;
      const isolatedEditorId = apps.find(a => a.scope === "@avioos" && a.name === "editor")!.id;

      const atomIds: Id[] = [];
      // Atom 0 lives at a non-directory root (`parent_id: null`) with an admin grant list so deleting it sends it to the administrators' Bin (`owner_id = null`).
      const rbacRoot = (await isolated.kernel.byUrn("rbac"))!;
      const adminsGroup = (await isolated.kernel.byUrn("group/administrators"))!;
      const ownerRole = (await isolated.kernel.byUrn("role/owner"))!;
      const rootDoc = await req(isolated, "POST", "/api/v1/atoms", {
        session: isolatedAdmin,
        body: { parent_id: null, doc: { name: "admin-root-doc.txt", type: "atom.file.text", text: "v-root" } },
      });
      expect(rootDoc.status).toBe(201);
      const rootDocId = rootDoc.body.id as Id;
      const rootList = await isolated.kernel.create({ parent_id: rbacRoot.id, doc: { name: rootDocId, type: "atom.rbac" } });
      await isolated.kernel.create({ parent_id: rootList.id, doc: { name: adminsGroup.id, type: "atom.rbac.group", role_id: ownerRole.id } });
      atomIds.push(rootDocId);

      for (let i = 1; i < 51; i++) {
        const created = await req(isolated, "POST", "/api/v1/atoms", {
          session: isolatedAdmin,
          body: { parent_id: dirId, doc: { name: `admin-doc-${i}.txt`, type: "atom.file.text", text: `v-${i}` } },
        });
        expect(created.status).toBe(201);
        atomIds.push(created.body.id as Id);
      }

      for (let i = 0; i < 50; i++) {
        const put = await req(isolated, "PUT", `/api/v1/atoms/${atomIds[i]}/draft`, {
          session: isolatedAdmin,
          body: { text: `draft-${i}`, revision: 1 },
        });
        expect(put.status).toBe(200);
      }

      // Move atom 0 to the administrators' Bin (`owner_id = null`) and atom 1 to the admin's personal Bin (`owner_id = adminId`).
      expect((await req(isolated, "DELETE", `/api/v1/atoms/${atomIds[0]}`, { session: isolatedAdmin })).body.bin).toBeTruthy();
      expect((await req(isolated, "DELETE", `/api/v1/atoms/${atomIds[1]}`, { session: isolatedAdmin })).body.bin).toBeTruthy();

      // Open the 51st atom in `@avioos/editor` edit mode to obtain an app edit token.
      const opened = await req(isolated, "POST", `/api/v1/apps/${isolatedEditorId}/open`, {
        session: isolatedAdmin,
        body: { atom: atomIds[50], mode: "edit" },
      });
      expect(opened.status).toBe(200);
      expect(opened.body.builtin).toBe(true);
      const editToken = opened.body.token as string;

      const fullViaApp = await req(isolated, "PUT", `/api/v1/atoms/${atomIds[50]}/draft`, {
        bearer: editToken,
        headers: { origin: "null" },
        body: { text: "fifty-first-via-app", revision: 1 },
      });
      expect(fullViaApp.status).toBe(409);
      expect(fullViaApp.body).toEqual({ error: "draft.full", in_bin: 2, unreadable: 0 });

      const listed = await req(isolated, "GET", "/api/v1/me/drafts", { session: isolatedAdmin });
      expect(listed.status).toBe(200);
      const inBinCount = (listed.body.drafts as Array<{ in_bin: boolean }>).filter(d => d.in_bin).length;
      expect(inBinCount).toBe(2);
    } finally {
      await isolated.stop();
    }
  });

  test("FL15: post-commit deleteDraft failure on PATCH is caught & logged (save still answers 200), and listDraftMetas computes UTF-8 byte size in SQL", async () => {
    const loggedErrors: string[] = [];
    const isolated = await start(
      testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }),
      { info() {}, error(msg) { loggedErrors.push(msg); } },
      { terminal: false },
    );
    try {
      const setupRes = await req(isolated, "POST", "/api/v1/setup", {
        body: { code: isolated.gate.setup!.code, name: "admin3@atom.test", password: ADMIN_PASS },
      });
      expect(setupRes.status).toBe(201);
      const adminId = setupRes.body.user.id as Id;
      const isolatedAdmin = await makeUserSession(isolated, adminId);
      const dirId = (await req(isolated, "GET", "/api/v1/me", { session: isolatedAdmin })).body.directory as Id;
      const apps = (await req(isolated, "GET", "/api/v1/apps", { session: isolatedAdmin })).body.apps as Array<{ id: Id; scope: string; name: string }>;
      const isolatedEditorId = apps.find(a => a.scope === "@avioos" && a.name === "editor")!.id;

      const docId = (
        await req(isolated, "POST", "/api/v1/atoms", {
          session: isolatedAdmin,
          body: { parent_id: dirId, doc: { name: "unicode.txt", type: "atom.file.text", text: "init" } },
        })
      ).body.id as Id;

      // Multi-byte UTF-8 draft (`"Merhaba ğüşiöç 🚀"` = 17 UTF-16 code units, 26 UTF-8 bytes!)
      const unicodeText = "Merhaba ğüşiöç 🚀";
      const expectedBytes = Buffer.byteLength(unicodeText, "utf8");
      expect(expectedBytes).toBeGreaterThan(unicodeText.length);
      expect(
        (
          await req(isolated, "PUT", `/api/v1/atoms/${docId}/draft`, {
            session: isolatedAdmin,
            body: { text: unicodeText, revision: 1 },
          })
        ).status,
      ).toBe(200);

      // Verify store-level `listDraftMetas` returns exact UTF-8 byte `size` without transferring `text`!
      const metas = await isolated.kernel.listDraftMetas(adminId);
      expect(metas.length).toBe(1);
      expect(metas[0]).toMatchObject({ atomId: docId, app: "@avioos/editor", size: expectedBytes });
      expect("text" in (metas[0] as unknown as Record<string, unknown>)).toBe(false);

      // Open edit token, make `kernel.reconcileDraftAfterSave` throw once, then PATCH -> MUST still answer 200 and log error!
      const opened = await req(isolated, "POST", `/api/v1/apps/${isolatedEditorId}/open`, {
        session: isolatedAdmin,
        body: { atom: docId, mode: "edit" },
      });
      const editToken = opened.body.token as string;
      const origReconcile = isolated.kernel.reconcileDraftAfterSave.bind(isolated.kernel);
      (isolated.kernel as unknown as { reconcileDraftAfterSave: typeof isolated.kernel.reconcileDraftAfterSave }).reconcileDraftAfterSave = () =>
        Promise.reject(new Error("simulated post-commit reconcileDraftAfterSave failure"));
      try {
        const patched = await req(isolated, "PATCH", `/api/v1/atoms/${docId}`, {
          bearer: editToken,
          headers: { origin: "null", "if-match": '"1"' },
          body: { doc: { name: "unicode.txt", type: "atom.file.text", text: unicodeText } },
        });
        expect(patched.status).toBe(200);
        expect(patched.body.doc.text).toBe(unicodeText);
        expect(loggedErrors.some(line => line.includes("draft"))).toBe(true);
      } finally {
        (isolated.kernel as unknown as { reconcileDraftAfterSave: typeof isolated.kernel.reconcileDraftAfterSave }).reconcileDraftAfterSave = origReconcile;
      }

      // Direct + HTTP tests for `reconcileDraftAfterSave`:
      // (a) deletes when draft.text === savedText,
      // (b) keeps & rebases (revision, base) when draft.text !== savedText && draft.base === prevBase,
      // (c) leaves untouched when draft.base differs (conflict preserved!).
      const base1 = (await isolated.kernel.get(docId))!.doc.sha256 as string;
      const rev1 = (await isolated.kernel.get(docId))!.revision;
      await isolated.kernel.putDraft({
        userId: adminId,
        atomId: docId,
        app: "@avioos/editor",
        revision: rev1,
        base: base1,
        text: "saved-v2-plus-extra",
        at: Date.now(),
      });
      const saveV2 = await req(isolated, "PATCH", `/api/v1/atoms/${docId}`, {
        bearer: editToken,
        headers: { origin: "null", "if-match": `"${rev1}"` },
        body: { doc: { name: "unicode.txt", type: "atom.file.text", text: "saved-v2" } },
      });
      expect(saveV2.status).toBe(200);
      const base2 = saveV2.body.doc.sha256 as string;
      const rev2 = saveV2.body.revision as number;
      const rebasedDraft = await isolated.kernel.getDraft(adminId, docId, "@avioos/editor");
      expect(rebasedDraft?.text).toBe("saved-v2-plus-extra");
      expect(rebasedDraft?.revision).toBe(rev2);
      expect(rebasedDraft?.base).toBe(base2);

      // Different-base draft is NEVER rebased or deleted on PATCH (conflict stays intact!).
      const staleBase = "a".repeat(64);
      await isolated.kernel.putDraft({
        userId: adminId,
        atomId: docId,
        app: "@avioos/editor",
        revision: 1,
        base: staleBase,
        text: "conflicting-draft",
        at: Date.now(),
      });
      const saveV3 = await req(isolated, "PATCH", `/api/v1/atoms/${docId}`, {
        bearer: editToken,
        headers: { origin: "null", "if-match": `"${rev2}"` },
        body: { doc: { name: "unicode.txt", type: "atom.file.text", text: "saved-v3" } },
      });
      expect(saveV3.status).toBe(200);
      const conflictDraft = await isolated.kernel.getDraft(adminId, docId, "@avioos/editor");
      expect(conflictDraft?.text).toBe("conflicting-draft");
      expect(conflictDraft?.revision).toBe(1);
      expect(conflictDraft?.base).toBe(staleBase);

      // Exact matching draft is deleted on reconcileDraftAfterSave.
      expect(
        await isolated.kernel.reconcileDraftAfterSave(adminId, docId, "@avioos/editor", "conflicting-draft", staleBase, saveV3.body.revision + 1, "c".repeat(64)),
      ).toBe("deleted");
      expect(await isolated.kernel.getDraft(adminId, docId, "@avioos/editor")).toBeNull();
      expect(
        await isolated.kernel.reconcileDraftAfterSave(adminId, docId, "@avioos/editor", "anything", base2, saveV3.body.revision + 1, "c".repeat(64)),
      ).toBe("none");
    } finally {
      await isolated.stop();
    }
  });
});
