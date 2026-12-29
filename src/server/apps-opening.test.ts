// #297 Part 3 server tests (SH7–SH16, FL14, DI14, P18): mode ("read" | "edit"), can_edit,
// exact single-atom scope, separate walking read pool, multi-tab isolation, system atoms,
// POST /api/v1/apps/leave 10 s expiry (clock-driven, zero timers), omitted-mode vs outside-app
// consent, spare frames (verified built-in only, 8 cap, atomic bind, fallback), modulepreload,
// Origin: null pre-auth blocks, narrowed built-in grants, and per-app choices.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { Kernel } from "../kernel/kernel";
import { openFiles } from "./registry/files/folder";
import { archive } from "./registry/files/testing";
import { BUILTIN_APPS, registerBuiltinManifest, syncBuiltinApps, type BuiltinAppSpec } from "./apps/builtin";
import { APP_READ_TOKENS_AT_MOST, LEAVE_MS, SPARE_FRAMES_AT_MOST } from "./apps/tokens";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { makeSession } from "./store/sessions";
import { digestOf, guardOf } from "./secrets";

const ENTRY = "dist/app.js";
const MODULE = "export default () => ({ run() {} });\n";
const ADMIN_PASS = "admin-opening-test-password-2026";
const silentLog = { info() {}, error() {} };

interface SessionCred {
  cookie: string;
  guard: string;
  userId: Id;
}

async function createSession(atom: Started, userId: Id): Promise<SessionCred> {
  const made = await atom.kernel.transaction(tx => makeSession(tx, userId, "password"));
  return {
    cookie: `${atom.gate.cookie}=${made.token}`,
    guard: guardOf(atom.gate.key, digestOf(made.token)),
    userId,
  };
}

async function req(
  atom: Started,
  method: string,
  path: string,
  opts: { session?: SessionCred; bearer?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: Headers; body: any }> {
  const headers: Record<string, string> = {
    host: `localhost:${atom.port}`,
    ...(opts.headers ?? {}),
  };
  if (opts.session) {
    headers.cookie = opts.session.cookie;
    if (method !== "GET" && method !== "HEAD") {
      headers["x-atom-guard"] = opts.session.guard;
      headers.origin ??= atom.origin;
    }
  }
  if (opts.bearer) {
    headers.authorization = `Bearer ${opts.bearer}`;
  }
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, body };
}

async function publishOutsideApp(
  atom: Started,
  session: SessionCred,
  scope: string,
  name: string,
  version: string,
  opens: string[],
  asks: string[],
  grants: string[] = asks,
  defaults: string[] = [],
): Promise<{ markId: Id; entryId: Id }> {
  const sent = archive([{ path: `package/${ENTRY}`, content: MODULE }]);
  const up = await fetch(`http://127.0.0.1:${atom.port}/api/v1/registry/${scope}/${name}/files/${sent.digest}`, {
    method: "PUT",
    headers: {
      host: `localhost:${atom.port}`,
      cookie: session.cookie,
      "x-atom-guard": session.guard,
      origin: atom.origin,
      "content-type": "application/octet-stream",
    },
    body: sent.bytes as never,
  });
  expect(up.status).toBeLessThan(202);
  const pub = await req(atom, "PUT", `/api/v1/registry/${scope}/${name}/${version}`, {
    session,
    body: {
      kind: "fnet.flow",
      doc: { app: { entry: ENTRY, opens, asks } },
      files: { build: sent.digest },
    },
  });
  expect([200, 201]).toContain(pub.status);
  const markRes = await req(atom, "PUT", `/api/v1/registry/${scope}/${name}/${version}/app`, {
    session,
    body: { app: true, opens, grants, defaults, current: ADMIN_PASS },
  });
  expect(markRes.status).toBe(200);
  const listed = await req(atom, "GET", "/api/v1/apps", { session });
  const found = (listed.body.apps as Array<{ id: Id; entry: Id; scope: string; name: string; version: string }>).find(
    a => a.scope === scope && a.name === name && a.version === version,
  );
  if (!found) throw new Error(`Published app ${scope}/${name}@${version} not listed`);
  return { markId: found.id, entryId: found.entry };
}

describe("#297 Part 3: opening, exact scope, pools, leave, spare frames, and per-app choices", () => {
  let now = Date.now();
  let atom: Started;
  let admin: SessionCred;
  let adminTab2: SessionCred;
  let viewer: SessionCred;
  let adminDirId: Id;
  let textAppId: Id;
  let textEntryId: Id;
  let textFileId: Id;
  let textFolderId: Id;
  let textFolderChildId: Id;
  let systemTextId: Id;
  let outsideReadOnlyId: Id;
  let outsideFullId: Id;
  let fakeTextId: Id;

  beforeAll(async () => {
    now = Date.now();
    atom = await start(
      testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }),
      silentLog,
      {
        terminal: false,
        flows: { now: () => now },
      },
    );

    const setupRes = await req(atom, "POST", "/api/v1/setup", {
      body: { code: atom.gate.setup!.code, name: "admin@atom.test", password: ADMIN_PASS },
      headers: { origin: atom.origin },
    });
    expect(setupRes.status).toBe(201);
    const adminUserId = setupRes.body.user.id as Id;
    admin = await createSession(atom, adminUserId);
    adminTab2 = await createSession(atom, adminUserId);

    // Create a read-only user with `reader` role on admin's folder.
    const usersFolder = (await atom.kernel.byUrn("users"))!;
    const viewerRes = await req(atom, "POST", "/api/v1/atoms", {
      session: admin,
      body: { parent_id: usersFolder.id, doc: { name: "viewer-p3", type: "atom.user" } },
    });
    expect(viewerRes.status).toBe(201);
    const viewerUserId = viewerRes.body.id as Id;
    viewer = await createSession(atom, viewerUserId);

    const meRes = await req(atom, "GET", "/api/v1/me", { session: admin });
    adminDirId = meRes.body.directory as Id;

    // Grant viewer read-only access on admin's directory (`atom.rbac`).
    const rbac = (await atom.kernel.byUrn("rbac"))!;
    const readerRole = (await atom.kernel.byUrn("role/builtin-app-reader"))!;
    const existingList = await atom.kernel.child(rbac.id, adminDirId);
    const listId = existingList ? existingList.id : (await atom.kernel.create({ parent_id: rbac.id, doc: { name: adminDirId, type: "atom.rbac" } })).id;
    await atom.kernel.create({ parent_id: listId, doc: { name: viewerUserId, type: "atom.rbac.user", role_id: readerRole.id } });

    // Find shipped built-in @avioos/editor.
    const appsRes = await req(atom, "GET", "/api/v1/apps", { session: admin });
    const textApp = (appsRes.body.apps as Array<{ id: Id; entry: Id; scope: string; name: string; builtin: boolean }>).find(
      a => a.scope === "@avioos" && a.name === "editor",
    )!;
    expect(textApp.builtin).toBe(true);
    expect(typeof textApp.entry).toBe("string");
    textAppId = textApp.id;
    textEntryId = textApp.entry;

    // Create a text leaf, a text-typed atom that holds a child (for exact-scope & folder tests), and a system text atom.
    textFileId = (
      await req(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: adminDirId, doc: { name: "hello.txt", type: "atom.file.text", text: "hello world" } },
      })
    ).body.id;

    textFolderId = (
      await req(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: adminDirId, doc: { name: "note-with-child.txt", type: "atom.file.text", text: "parent text" } },
      })
    ).body.id;

    textFolderChildId = (
      await req(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: textFolderId, doc: { name: "secret-child.txt", type: "atom.file.text", text: "child secret" } },
      })
    ).body.id;

    systemTextId = (
      await atom.kernel.transaction(tx =>
        tx.create({
          parent_id: adminDirId,
          doc: { name: "sys-note.txt", type: "atom.file.text", text: "system text", system: true },
        }),
      )
    ).id;

    // Publish outside apps: read-only, full grants, and a look-alike `@other/text`.
    outsideReadOnlyId = (await publishOutsideApp(atom, admin, "@ext", "reader-app", "1.0.0", ["atom.file.text"], ["atom.get"])).markId;
    outsideFullId = (
      await publishOutsideApp(atom, admin, "@ext", "full-app", "1.0.0", ["atom.file.text"], ["atom.get", "atom.list", "atom.edit", "atom.create"])
    ).markId;
    fakeTextId = (await publishOutsideApp(atom, admin, "@other", "text", "1.0.0", ["atom.file.text"], ["atom.get", "atom.edit"])).markId;
  });

  afterAll(async () => {
    await atom?.stop();
  });

  test("SH10, SH13, P18, FL14: mode read/edit, can_edit, system atoms, consent exemption strictly for verified shipped built-in", async () => {
    // 1. Built-in @avioos/text with mode: "read" needs NO consent (even when atom holds children) and returns can_edit + exact: true.
    const rAdmin = await req(atom, "POST", `/api/v1/apps/${textAppId}/open`, {
      session: admin,
      body: { atom: textFolderId, mode: "read" },
    });
    expect(rAdmin.status).toBe(200);
    expect(rAdmin.body.can_edit).toBe(true);
    const rMe = await req(atom, "GET", "/api/v1/me", { bearer: rAdmin.body.token });
    expect(rMe.status).toBe(200);
    expect(rMe.body.token.permissions).toEqual(["atom.get"]);
    expect(rMe.body.token.exact).toBe(true);
    expect(rMe.body.token.atoms.map((a: { id: Id }) => a.id)).toEqual([textFolderId]);

    // 2. Built-in with mode: "read" for read-only viewer returns can_edit: false; mode: "edit" returns 403.
    const rViewer = await req(atom, "POST", `/api/v1/apps/${textAppId}/open`, {
      session: viewer,
      body: { atom: textFileId, mode: "read" },
    });
    expect(rViewer.status).toBe(200);
    expect(rViewer.body.can_edit).toBe(false);

    const eViewer = await req(atom, "POST", `/api/v1/apps/${textAppId}/open`, {
      session: viewer,
      body: { atom: textFileId, mode: "edit" },
    });
    expect(eViewer.status).toBe(403);
    expect(eViewer.body.error).toBe("permission.denied");

    // 3. Built-in with mode: "edit" for admin needs NO consent, gets only atom.get + atom.edit + exact: true.
    const eAdmin = await req(atom, "POST", `/api/v1/apps/${textAppId}/open`, {
      session: admin,
      body: { atom: textFolderId, mode: "edit" },
    });
    expect(eAdmin.status).toBe(200);
    expect(eAdmin.body.can_edit).toBe(true);
    const eMe = await req(atom, "GET", "/api/v1/me", { bearer: eAdmin.body.token });
    expect(eMe.body.token.permissions).toEqual(["atom.get", "atom.edit"]);
    expect(eMe.body.token.exact).toBe(true);

    // 4. SH10, SH13: omitted mode on built-in keeps legacy behavior (requires consent because built-in has atom.edit).
    const legacyBuiltin = await req(atom, "POST", `/api/v1/apps/${textAppId}/open`, {
      session: admin,
      body: { atom: textFileId },
    });
    expect(legacyBuiltin.status).toBe(403);
    expect(legacyBuiltin.body.error).toBe("app.unconsented");

    // 5. SH10, P18: system: true atom -> mode: "read" and mode: "edit" refused 403; omitted mode reports can_edit: false.
    const sysRead = await req(atom, "POST", `/api/v1/apps/${textAppId}/open`, {
      session: admin,
      body: { atom: systemTextId, mode: "read" },
    });
    expect(sysRead.status).toBe(403);
    expect(sysRead.body.error).toBe("permission.denied");

    const sysEdit = await req(atom, "POST", `/api/v1/apps/${textAppId}/open`, {
      session: admin,
      body: { atom: systemTextId, mode: "edit" },
    });
    expect(sysEdit.status).toBe(403);
    expect(sysEdit.body.error).toBe("permission.denied");

    const sysLegacy = await req(atom, "POST", `/api/v1/apps/${outsideReadOnlyId}/open`, {
      session: admin,
      body: { atom: systemTextId },
    });
    expect(sysLegacy.status).toBe(200);
    expect(sysLegacy.body.can_edit).toBe(false);

    // 6. SH10, SH13: outside app with mode always requires consent, even read-only leaf or same-name `@other/text`.
    const extReadNoConsent = await req(atom, "POST", `/api/v1/apps/${outsideReadOnlyId}/open`, {
      session: admin,
      body: { atom: textFileId, mode: "read" },
    });
    expect(extReadNoConsent.status).toBe(403);
    expect(extReadNoConsent.body.error).toBe("app.unconsented");

    // Same outside read-only app with omitted mode preserves legacy leaf exemption.
    const extLegacyLeaf = await req(atom, "POST", `/api/v1/apps/${outsideReadOnlyId}/open`, {
      session: admin,
      body: { atom: textFileId },
    });
    expect(extLegacyLeaf.status).toBe(200);

    // Look-alike `@other/text` MUST require consent on mode: "read" too.
    const fakeRead = await req(atom, "POST", `/api/v1/apps/${fakeTextId}/open`, {
      session: admin,
      body: { atom: textFileId, mode: "read" },
    });
    expect(fakeRead.status).toBe(403);
    expect(fakeRead.body.error).toBe("app.unconsented");

    // Outside app with full grants once consented: mode: "read" gives only reading grants; mode: "edit" gives all consented grants.
    const extFullRead = await req(atom, "POST", `/api/v1/apps/${outsideFullId}/open`, {
      session: admin,
      body: { atom: textFileId, mode: "read", consent: textFileId, grants: ["atom.get", "atom.list", "atom.edit", "atom.create"] },
    });
    expect(extFullRead.status).toBe(200);
    expect((await req(atom, "POST", "/api/v1/apps/keep", { session: admin, body: { frame: extFullRead.body.frame } })).status).toBe(200);
    expect(extFullRead.body.can_edit).toBe(true);
    const extFullReadMe = await req(atom, "GET", "/api/v1/me", { bearer: extFullRead.body.token });
    expect(extFullReadMe.body.token.permissions).toEqual(["atom.get", "atom.list"]);
    expect(extFullReadMe.body.token.exact).toBeUndefined();

    const extFullEdit = await req(atom, "POST", `/api/v1/apps/${outsideFullId}/open`, {
      session: admin,
      body: { atom: textFileId, mode: "edit" },
    });
    expect(extFullEdit.status).toBe(200);
    const extFullEditMe = await req(atom, "GET", "/api/v1/me", { bearer: extFullEdit.body.token });
    expect(extFullEditMe.body.token.permissions).toEqual(["atom.get", "atom.list", "atom.edit", "atom.create"]);

    // 7. Origin: null pre-auth refusal on /open, /spare, /leave (both POST and OPTIONS, no ACAO: null).
    for (const path of [`/api/v1/apps/${textAppId}/open`, `/api/v1/apps/${textAppId}/spare`, "/api/v1/apps/leave"]) {
      for (const method of ["POST", "OPTIONS"]) {
        const res = await req(atom, method, path, {
          bearer: rAdmin.body.token,
          headers: { origin: "null" },
          body: method === "POST" ? { atom: textFileId } : undefined,
        });
        expect(res.status).toBe(403);
        expect(res.headers.get("access-control-allow-origin")).toBeNull();
      }
    }
  });

  test("SH10 exact: true enforced in within, createAtom, and live watch (never reaches children)", async () => {
    const opened = await req(atom, "POST", `/api/v1/apps/${textAppId}/open`, {
      session: admin,
      body: { atom: textFolderId, mode: "edit" },
    });
    expect(opened.status).toBe(200);
    const token = opened.body.token as string;

    // Can read & edit the exact atom itself.
    expect((await req(atom, "GET", `/api/v1/atoms/${textFolderId}`, { bearer: token })).status).toBe(200);
    expect(
      (
        await req(atom, "PATCH", `/api/v1/atoms/${textFolderId}`, {
          bearer: token,
          body: { doc: { name: "note-with-child.txt", type: "atom.file.text", text: "updated exact" } },
        })
      ).status,
    ).toBe(200);

    // Cannot read, edit, or create children below it.
    expect((await req(atom, "GET", `/api/v1/atoms/${textFolderChildId}`, { bearer: token })).status).toBe(404);
    expect(
      (
        await req(atom, "PATCH", `/api/v1/atoms/${textFolderChildId}`, {
          bearer: token,
          body: { doc: { name: "secret-child.txt", type: "atom.file.text", text: "pwned" } },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req(atom, "POST", "/api/v1/atoms", {
          bearer: token,
          body: { parent_id: textFolderId, doc: { name: "smuggled.txt", type: "atom.file.text", text: "nope" } },
        })
      ).status,
    ).toBe(403);

    // Atom-bound built-in token is refused on /api/v1/watch with 403 permission.denied ("atom.get").
    const watchRefused = await req(atom, "GET", "/api/v1/watch", { bearer: token });
    expect(watchRefused.status).toBe(403);
    expect(watchRefused.body).toEqual({ error: "permission.denied", permission: "atom.get" });

    // Even if a token holds BOTH `atom.get` and `atom.list` with `exact: true` on `textFolderId`,
    // `watch/match.ts` (`scopeAllows`) delivers updates for `textFolderId` alone and NEVER for its child!
    const { scopeAllows } = await import("./watch/match");
    const exactListScope = { token: "t", permissions: ["atom.get", "atom.list"], atoms: [textFolderId], exact: true };
    const parentPlace = (await atom.kernel.place(textFolderId))!;
    const childPlace = (await atom.kernel.place(textFolderChildId))!;
    expect(scopeAllows(exactListScope, parentPlace, "atom.get")).toBe(true);
    expect(scopeAllows(exactListScope, childPlace, "atom.get")).toBe(false);
    // Contrast with non-exact scope on the same folder (which DOES cover the child).
    const subtreeScope = { token: "t", permissions: ["atom.get", "atom.list"], atoms: [textFolderId] };
    expect(scopeAllows(subtreeScope, childPlace, "atom.get")).toBe(true);
  });

  test("SH10 separate read pool & multi-tab isolation: two tabs on one atom in all 4 orders, and walking 150 atoms never evicts an edit token", async () => {
    // All 4 orders on the same (app, atom) across two tabs:
    const pairs: Array<["read" | "edit", "read" | "edit"]> = [
      ["read", "read"],
      ["read", "edit"],
      ["edit", "read"],
      ["edit", "edit"],
    ];
    for (const [m1, m2] of pairs) {
      const t1 = await req(atom, "POST", `/api/v1/apps/${textAppId}/open`, {
        session: admin,
        body: { atom: textFileId, mode: m1 },
      });
      const t2 = await req(atom, "POST", `/api/v1/apps/${textAppId}/open`, {
        session: adminTab2,
        body: { atom: textFileId, mode: m2 },
      });
      expect([t1.status, t2.status]).toEqual([200, 200]);
      // BOTH tokens must stand!
      expect((await req(atom, "GET", `/api/v1/atoms/${textFileId}`, { bearer: t1.body.token })).status).toBe(200);
      expect((await req(atom, "GET", `/api/v1/atoms/${textFileId}`, { bearer: t2.body.token })).status).toBe(200);
    }

    // Separate read pool: keep an edit token open, then walk 120 read tokens (> APP_READ_TOKENS_AT_MOST = 100).
    const editOpen = await req(atom, "POST", `/api/v1/apps/${textAppId}/open`, {
      session: admin,
      body: { atom: textFileId, mode: "edit" },
    });
    expect(editOpen.status).toBe(200);
    const readTokens: string[] = [];
    for (let i = 0; i < APP_READ_TOKENS_AT_MOST + 20; i++) {
      now += 10;
      const r = await req(atom, "POST", `/api/v1/apps/${textAppId}/open`, {
        session: admin,
        body: { atom: textFileId, mode: "read" },
      });
      expect(r.status).toBe(200);
      readTokens.push(r.body.token);
    }
    // Edit token MUST still stand!
    expect((await req(atom, "GET", `/api/v1/atoms/${textFileId}`, { bearer: editOpen.body.token })).status).toBe(200);
    // Oldest read token evicted; newest read token stands.
    expect((await req(atom, "GET", `/api/v1/atoms/${textFileId}`, { bearer: readTokens[0] })).status).toBe(401);
    expect((await req(atom, "GET", `/api/v1/atoms/${textFileId}`, { bearer: readTokens.at(-1) })).status).toBe(200);
  });

  test("SH10, DI14: POST /api/v1/apps/leave ends both read and edit tokens 10 s later (clock-driven, zero timers)", async () => {
    const readOpen = await req(atom, "POST", `/api/v1/apps/${textAppId}/open`, {
      session: admin,
      body: { atom: textFileId, mode: "read" },
    });
    const editOpen = await req(atom, "POST", `/api/v1/apps/${textAppId}/open`, {
      session: admin,
      body: { atom: textFileId, mode: "edit" },
    });
    const bystander = await req(atom, "POST", `/api/v1/apps/${textAppId}/open`, {
      session: adminTab2,
      body: { atom: textFileId, mode: "edit" },
    });
    expect([readOpen.status, editOpen.status, bystander.status]).toEqual([200, 200, 200]);

    // Wrong session attempting to leave admin's frame is a safe no-op.
    expect((await req(atom, "POST", "/api/v1/apps/leave", { session: adminTab2, body: { frame: editOpen.body.frame } })).status).toBe(200);

    // Owner leaves both read and edit frames.
    expect((await req(atom, "POST", "/api/v1/apps/leave", { session: admin, body: { frame: readOpen.body.frame } })).status).toBe(200);
    expect((await req(atom, "POST", "/api/v1/apps/leave", { session: admin, body: { frame: editOpen.body.frame } })).status).toBe(200);

    // At +9_999 ms: both left tokens still work (last write in flight succeeds).
    now += LEAVE_MS - 1;
    expect((await req(atom, "GET", `/api/v1/atoms/${textFileId}`, { bearer: readOpen.body.token })).status).toBe(200);
    expect((await req(atom, "GET", `/api/v1/atoms/${textFileId}`, { bearer: editOpen.body.token })).status).toBe(200);
    // Calling leave again at +9_999 ms must NOT extend the deadline!
    expect((await req(atom, "POST", "/api/v1/apps/leave", { session: admin, body: { frame: editOpen.body.frame } })).status).toBe(200);

    // At +10_000 ms: both left tokens have ended, while bystander still stands!
    now += 1;
    expect((await req(atom, "GET", `/api/v1/atoms/${textFileId}`, { bearer: readOpen.body.token })).status).toBe(401);
    expect((await req(atom, "GET", `/api/v1/atoms/${textFileId}`, { bearer: editOpen.body.token })).status).toBe(401);
    expect((await req(atom, "GET", `/api/v1/atoms/${textFileId}`, { bearer: bystander.body.token })).status).toBe(200);
  });

  test("SH9 spare frames: verified built-in only, modulepreload tag, 8-spare cap, atomic bind in open, graceful fallback, and leave cleanup", async () => {
    // 1. Outside app cannot mint a spare -> 404.
    const extSpare = await req(atom, "POST", `/api/v1/apps/${outsideReadOnlyId}/spare`, { session: admin });
    expect(extSpare.status).toBe(404);

    // 2. Built-in app mints a spare; its HTML includes modulepreload crossorigin="anonymous"; outside app frame HTML does NOT.
    const spare1 = await req(atom, "POST", `/api/v1/apps/${textAppId}/spare`, { session: admin });
    expect(spare1.status).toBe(200);
    expect(typeof spare1.body.frame).toBe("string");
    const spareHtml = await req(atom, "GET", spare1.body.frame);
    expect(spareHtml.status).toBe(200);
    expect(spareHtml.body).toContain('<link rel="modulepreload"');
    expect(spareHtml.body).toContain('crossorigin="anonymous"');

    const extOpen = await req(atom, "POST", `/api/v1/apps/${outsideReadOnlyId}/open`, { session: admin, body: { atom: textFileId } });
    const extHtml = await req(atom, "GET", extOpen.body.frame);
    expect(extHtml.status).toBe(200);
    expect(extHtml.body).not.toContain('rel="modulepreload"');

    // 3. Atomic bind in open: valid spare returns the exact same frame URL.
    const bound = await req(atom, "POST", `/api/v1/apps/${textAppId}/open`, {
      session: admin,
      body: { atom: textFileId, mode: "read", spare: spare1.body.frame },
    });
    expect(bound.status).toBe(200);
    expect(bound.body.frame).toBe(spare1.body.frame);

    // 4. Reusing an already-bound spare, or passing a stale/wrong-session spare, falls back cleanly to a fresh frame (never errors).
    const reused = await req(atom, "POST", `/api/v1/apps/${textAppId}/open`, {
      session: admin,
      body: { atom: textFileId, mode: "read", spare: spare1.body.frame },
    });
    expect(reused.status).toBe(200);
    expect(reused.body.frame).not.toBe(spare1.body.frame);

    const wrongSessionSpare = await req(atom, "POST", `/api/v1/apps/${textAppId}/spare`, { session: adminTab2 });
    expect(wrongSessionSpare.status).toBe(200);
    const wrongSessionOpen = await req(atom, "POST", `/api/v1/apps/${textAppId}/open`, {
      session: admin,
      body: { atom: textFileId, mode: "read", spare: wrongSessionSpare.body.frame },
    });
    expect(wrongSessionOpen.status).toBe(200);
    expect(wrongSessionOpen.body.frame).not.toBe(wrongSessionSpare.body.frame);

    // 5. Leaving an unused spare removes it immediately.
    expect((await req(atom, "POST", "/api/v1/apps/leave", { session: adminTab2, body: { frame: wrongSessionSpare.body.frame } })).status).toBe(200);
    expect((await req(atom, "GET", wrongSessionSpare.body.frame)).status).toBe(404);

    // 6. Cap of 8 unused spares per user (oldest evicted on 9th).
    const spares: string[] = [];
    for (let i = 0; i < SPARE_FRAMES_AT_MOST + 2; i++) {
      now += 10;
      const s = await req(atom, "POST", `/api/v1/apps/${textAppId}/spare`, { session: admin });
      expect(s.status).toBe(200);
      spares.push(s.body.frame);
    }
    expect((await req(atom, "GET", spares[0]!)).status).toBe(404);
    expect((await req(atom, "GET", spares[1]!)).status).toBe(404);
    expect((await req(atom, "GET", spares.at(-1)!)).status).toBe(200);
  });

  test("SH12, SH15 per-app choices: newest version wins (strict weak ordering & semver prereleases), choice survives version replacement, and { default_for: [] } keeps consents", async () => {
    const typesFolder = (await atom.kernel.byUrn("types"))!;
    expect(
      (
        await req(atom, "POST", "/api/v1/atoms", {
          session: admin,
          body: { parent_id: typesFolder.id, doc: { name: "note.p3", type: "atom.type" } },
        })
      ).status,
    ).toBe(201);
    // Publish X@1.0.0-alpha.2 (t=1), Y@1.0.0 (t=2), X@1.0.0-alpha.10 (t=3), X@2.0.0 (t=4) to verify
    // strict weak ordering (no cycle with Y in between) and G3 numeric prerelease ordering.
    const v1 = await publishOutsideApp(atom, admin, "@choice", "notes", "1.0.0-alpha.2", ["note.p3"], ["atom.get", "atom.edit"]);
    const other = await publishOutsideApp(atom, admin, "@choice", "alt", "1.0.0", ["note.p3"], ["atom.get"]);
    const vPre10 = await publishOutsideApp(atom, admin, "@choice", "notes", "1.0.0-alpha.10", ["note.p3"], ["atom.get", "atom.edit"]);
    const v2 = await publishOutsideApp(atom, admin, "@choice", "notes", "2.0.0", ["note.p3"], ["atom.get", "atom.edit"]);

    const noteId = (
      await req(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: adminDirId, doc: { name: "n1", type: "note.p3" } },
      })
    ).body.id as Id;

    // Before any user choice: all versions of `@choice/notes` group at its earliest mark (t=1, before `alt` at t=2),
    // ordered strictly newest-version-first: 2.0.0 > 1.0.0-alpha.10 > 1.0.0-alpha.2, then `alt`.
    const initialForNote = await req(atom, "GET", `/api/v1/apps?for=${noteId}`, { session: admin });
    expect((initialForNote.body.apps as Array<{ id: Id }>).map(a => a.id)).toEqual([v2.markId, vPre10.markId, v1.markId, other.markId]);

    // Grant consent to v2 on noteId.
    const opened = await req(atom, "POST", `/api/v1/apps/${v2.markId}/open`, {
      session: admin,
      body: { atom: noteId, mode: "read", consent: noteId, grants: ["atom.get", "atom.edit"] },
    });
    expect(opened.status).toBe(200);
    expect((await req(atom, "POST", "/api/v1/apps/keep", { session: admin, body: { frame: opened.body.frame } })).status).toBe(200);

    // Choose `@choice/notes` (via v1's mark ID) for `note.p3`: choice is stored by entry ID, and newest version (2.0.0) wins!
    expect((await req(atom, "PUT", `/api/v1/me/apps/${v1.markId}`, { session: admin, body: { default_for: ["note.p3"] } })).status).toBe(200);
    let forNote = await req(atom, "GET", `/api/v1/apps?for=${noteId}`, { session: admin });
    expect((forNote.body.apps as Array<{ id: Id; version: string }>).slice(0, 3).map(a => a.id)).toEqual([v2.markId, vPre10.markId, v1.markId]);

    // Revoke v1 and vPre10 while v2 remains: choice MUST survive!
    expect((await req(atom, "PUT", "/api/v1/registry/@choice/notes/1.0.0-alpha.2/app", { session: admin, body: { app: false } })).status).toBe(200);
    expect((await req(atom, "PUT", "/api/v1/registry/@choice/notes/1.0.0-alpha.10/app", { session: admin, body: { app: false } })).status).toBe(200);
    forNote = await req(atom, "GET", `/api/v1/apps?for=${noteId}`, { session: admin });
    expect((forNote.body.apps as Array<{ id: Id }>)[0]!.id).toBe(v2.markId);

    // Clear choice via PUT { default_for: [] } (works with entry ID too!): choice goes, consent to v2 STAYS!
    expect((await req(atom, "PUT", `/api/v1/me/apps/${v2.entryId}`, { session: admin, body: { default_for: [] } })).status).toBe(200);
    const mine = await req(atom, "GET", "/api/v1/me/apps", { session: admin });
    expect((mine.body.chosen as Array<{ type: string; app: Id }>).filter(c => c.app === v2.entryId || c.app === v2.markId)).toEqual([]);
    expect((mine.body.consents as Array<{ app: Id }>).filter(c => c.app === v2.markId).length).toBe(1);

    // Opening v2 again STILL needs no re-consent because consent was untouched!
    expect((await req(atom, "POST", `/api/v1/apps/${v2.markId}/open`, { session: admin, body: { atom: noteId, mode: "read" } })).status).toBe(200);

    // Choose `other` then re-choose `v2`, then revoke v2 (last version) -> choice is cleaned up.
    expect((await req(atom, "PUT", `/api/v1/me/apps/${other.markId}`, { session: admin, body: { default_for: ["note.p3"] } })).status).toBe(200);
    expect((await req(atom, "PUT", `/api/v1/me/apps/${v2.markId}`, { session: admin, body: { default_for: ["note.p3"] } })).status).toBe(200);
    expect((await req(atom, "PUT", "/api/v1/registry/@choice/notes/2.0.0/app", { session: admin, body: { app: false } })).status).toBe(200);
    const mineAfter = await req(atom, "GET", "/api/v1/me/apps", { session: admin });
    expect((mineAfter.body.chosen as Array<{ type: string; app: Id }>).filter(c => c.app === v2.entryId || c.app === v2.markId)).toEqual([]);
    expect((mineAfter.body.consents as Array<{ app: Id }>).filter(c => c.app === v2.markId)).toEqual([]);
  });

  test("SH12, FL14: user choice of a built-in app survives a built-in version upgrade", async () => {
    const baseEditor = BUILTIN_APPS.find(a => a.name === "editor")!;
    const v1Spec: BuiltinAppSpec = { ...baseEditor, version: "1.0.0" };
    const v2Spec: BuiltinAppSpec = { ...baseEditor, version: "1.1.0" };
    const up = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), silentLog, {
      terminal: false,
      builtinApps: [v1Spec],
    });
    const files = openFiles(null);
    try {
      const root = (await up.kernel.byUrn("user/root"))!;
      const scope = (await up.kernel.byUrn("registry/avioos"))!;
      const entry = (await up.kernel.child(scope.id, "editor"))!;
      const { choose, choices } = await import("./apps/consent");
      await up.kernel.transaction(tx => choose(tx, root.id, entry.id, ["atom.file.text"]));
      expect((await choices(up.kernel, root.id)).get("atom.file.text")).toBe(entry.id);

      // Upgrade built-in editor 1.0.0 -> 1.1.0: old mark retired, new mark synced, user's per-app choice MUST survive!
      registerBuiltinManifest(up.kernel, [v2Spec]);
      await syncBuiltinApps(up.kernel, files, silentLog, [v2Spec]);
      expect((await choices(up.kernel, root.id)).get("atom.file.text")).toBe(entry.id);
    } finally {
      await up.stop();
    }
  });

  test("SH6, SH10, FL14: admin narrowing built-in grants to omit atom.get blocks mode: edit from re-granting atom.get", async () => {
    const narrowAtom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), silentLog, { terminal: false });
    try {
      const setup = await req(narrowAtom, "POST", "/api/v1/setup", {
        body: { code: narrowAtom.gate.setup!.code, name: "admin@atom.test", password: ADMIN_PASS },
        headers: { origin: narrowAtom.origin },
      });
      const sess = await createSession(narrowAtom, setup.body.user.id as Id);
      const dir = (await req(narrowAtom, "GET", "/api/v1/me", { session: sess })).body.directory as Id;
      const doc = (
        await req(narrowAtom, "POST", "/api/v1/atoms", {
          session: sess,
          body: { parent_id: dir, doc: { name: "narrow.txt", type: "atom.file.text", text: "secret" } },
        })
      ).body.id as Id;
      const editorInfo = (
        (await req(narrowAtom, "GET", "/api/v1/apps", { session: sess })).body.apps as Array<{ id: Id; scope: string; name: string; version: string }>
      ).find(a => a.scope === "@avioos" && a.name === "editor")!;

      // Admin narrows @avioos/editor grants to ["atom.edit"] only (stripping "atom.get").
      const narrowRes = await req(narrowAtom, "PUT", `/api/v1/registry/@avioos/editor/${editorInfo.version}/app`, {
        session: sess,
        body: { app: true, opens: ["atom.file", "atom.file.text"], grants: ["atom.edit"], defaults: ["atom.file", "atom.file.text"], current: ADMIN_PASS },
      });
      expect(narrowRes.status).toBe(200);
      const refreshed = (
        (await req(narrowAtom, "GET", "/api/v1/apps", { session: sess })).body.apps as Array<{ id: Id; scope: string; name: string }>
      ).find(a => a.scope === "@avioos" && a.name === "editor")!;

      // Opening with mode: "read" or mode: "edit" MUST refuse 403 (never re-granting stripped atom.get).
      expect((await req(narrowAtom, "POST", `/api/v1/apps/${refreshed.id}/open`, { session: sess, body: { atom: doc, mode: "read" } })).status).toBe(403);
      expect((await req(narrowAtom, "POST", `/api/v1/apps/${refreshed.id}/open`, { session: sess, body: { atom: doc, mode: "edit" } })).status).toBe(403);
    } finally {
      await narrowAtom.stop();
    }
  });

  test("SH10: outside app with get/list/create/delete (no atom.edit) reports can_edit accurately, and mode: edit refuses 403 whenever can_edit is false", async () => {
    const board = await publishOutsideApp(
      atom,
      admin,
      "@ext",
      "board-app",
      "1.0.0",
      ["atom.file.text"],
      ["atom.get", "atom.list", "atom.create", "atom.delete"],
    );

    // 1. Admin holds atom.create/atom.delete on textFileId -> read returns can_edit: true (reading grants only), edit returns 200 with all 4 grants.
    const adminRead = await req(atom, "POST", `/api/v1/apps/${board.markId}/open`, {
      session: admin,
      body: { atom: textFileId, mode: "read", consent: textFileId, grants: ["atom.get", "atom.list", "atom.create", "atom.delete"] },
    });
    expect(adminRead.status).toBe(200);
    expect((await req(atom, "POST", "/api/v1/apps/keep", { session: admin, body: { frame: adminRead.body.frame } })).status).toBe(200);
    expect(adminRead.body.can_edit).toBe(true);
    const adminReadMe = await req(atom, "GET", "/api/v1/me", { bearer: adminRead.body.token });
    expect(adminReadMe.body.token.permissions).toEqual(["atom.get", "atom.list"]);

    const adminEdit = await req(atom, "POST", `/api/v1/apps/${board.markId}/open`, {
      session: admin,
      body: { atom: textFileId, mode: "edit" },
    });
    expect(adminEdit.status).toBe(200);
    expect(adminEdit.body.can_edit).toBe(true);
    const adminEditMe = await req(atom, "GET", "/api/v1/me", { bearer: adminEdit.body.token });
    expect(adminEditMe.body.token.permissions).toEqual(["atom.get", "atom.list", "atom.create", "atom.delete"]);

    // 2. Grant viewer read access on board.entryId so viewer can open it; viewer still lacks create/delete on textFileId -> can_edit: false, edit refuses 403.
    const rbac = (await atom.kernel.byUrn("rbac"))!;
    const readerRole = (await atom.kernel.byUrn("role/builtin-app-reader"))!;
    const boardRbac = await atom.kernel.create({ parent_id: rbac.id, doc: { name: board.entryId, type: "atom.rbac" } });
    const viewerUser = (await req(atom, "GET", "/api/v1/me", { session: viewer })).body.user.id as Id;
    await atom.kernel.create({ parent_id: boardRbac.id, doc: { name: viewerUser, type: "atom.rbac.user", role_id: readerRole.id } });
    const viewerRead = await req(atom, "POST", `/api/v1/apps/${board.markId}/open`, {
      session: viewer,
      body: { atom: textFileId, mode: "read", consent: textFileId, grants: ["atom.get", "atom.list", "atom.create", "atom.delete"] },
    });
    expect(viewerRead.status).toBe(200);
    expect((await req(atom, "POST", "/api/v1/apps/keep", { session: viewer, body: { frame: viewerRead.body.frame } })).status).toBe(200);
    expect(viewerRead.body.can_edit).toBe(false);

    const viewerEdit = await req(atom, "POST", `/api/v1/apps/${board.markId}/open`, {
      session: viewer,
      body: { atom: textFileId, mode: "edit" },
    });
    expect(viewerEdit.status).toBe(403);
    expect(viewerEdit.body.error).toBe("permission.denied");

    // 3. Read-only outside app (`["atom.get"]` only) -> even for admin, can_edit is false and mode: "edit" refuses 403.
    const roRead = await req(atom, "POST", `/api/v1/apps/${outsideReadOnlyId}/open`, {
      session: admin,
      body: { atom: textFileId, mode: "read", consent: textFileId, grants: ["atom.get"] },
    });
    expect(roRead.status).toBe(200);
    expect((await req(atom, "POST", "/api/v1/apps/keep", { session: admin, body: { frame: roRead.body.frame } })).status).toBe(200);
    expect(roRead.body.can_edit).toBe(false);

    const roEdit = await req(atom, "POST", `/api/v1/apps/${outsideReadOnlyId}/open`, {
      session: admin,
      body: { atom: textFileId, mode: "edit" },
    });
    expect(roEdit.status).toBe(403);
    expect(roEdit.body.error).toBe("permission.denied");
  });

  test("SH10: POST /api/v1/apps/:id/open returns 404 atom.not_found when asker lacks atom.get on app entry", async () => {
    const privApp = await publishOutsideApp(atom, admin, "@privopen", "hidden", "1.0.0", ["atom.file.text"], ["atom.get"]);
    expect((await req(atom, "GET", `/api/v1/atoms/${privApp.entryId}`, { session: viewer })).status).toBe(404);
    const res = await req(atom, "POST", `/api/v1/apps/${privApp.markId}/open`, {
      session: viewer,
      body: { atom: textFileId, mode: "read", consent: textFileId, grants: ["atom.get"] },
    });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("atom.not_found");
  });

  test("SH10, SH15, SH16: removing read access on an app entry ends existing tokens, frames, and pending keeps; removing read access on a consent place answers place: null", async () => {
    const revApp = await publishOutsideApp(atom, admin, "@revscope", "entryapp", "1.0.0", ["atom.file.text"], ["atom.get"]);
    const rbac = (await atom.kernel.byUrn("rbac"))!;
    const readerRole = (await atom.kernel.byUrn("role/builtin-app-reader"))!;
    const ownerRole = (await atom.kernel.byUrn("role/owner"))!;
    const adminGroup = (await atom.kernel.byUrn("group/administrators"))!;

    // Grant viewer read access on the app's entry and a temporary folder/file.
    const tmpFolderId = (
      await req(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: adminDirId, doc: { name: "rev-place", type: "atom.folder" } },
      })
    ).body.id as Id;
    const tmpFileId = (
      await req(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: tmpFolderId, doc: { name: "doc.txt", type: "atom.file.text", text: "hi" } },
      })
    ).body.id as Id;

    const grantIds = await atom.kernel.transaction(async tx => {
      const entryList = await tx.create({ parent_id: rbac.id, doc: { name: revApp.entryId, type: "atom.rbac" } });
      await tx.create({ parent_id: entryList.id, doc: { name: adminGroup.id, type: "atom.rbac.group", role_id: ownerRole.id } });
      const entryMember = await tx.create({ parent_id: entryList.id, doc: { name: viewer.userId, type: "atom.rbac.user", role_id: readerRole.id } });
      const folderList = await tx.create({ parent_id: rbac.id, doc: { name: tmpFolderId, type: "atom.rbac" } });
      await tx.create({ parent_id: folderList.id, doc: { name: adminGroup.id, type: "atom.rbac.group", role_id: ownerRole.id } });
      const folderMember = await tx.create({ parent_id: folderList.id, doc: { name: viewer.userId, type: "atom.rbac.user", role_id: readerRole.id } });
      return { entryMemberId: entryMember.id, folderMemberId: folderMember.id };
    });

    // Open app with pending consent on tmpFolderId, then open a second frame and confirm consent on tmpFolderId.
    const opened = await req(atom, "POST", `/api/v1/apps/${revApp.markId}/open`, {
      session: viewer,
      body: { atom: tmpFileId, mode: "read", consent: tmpFolderId, grants: ["atom.get"] },
    });
    expect(opened.status).toBe(200);
    const frameUrl = String(opened.body.frame);
    const tokenStr = String(opened.body.token);

    // Sanity before revocation: token and frame work.
    expect((await req(atom, "GET", `/api/v1/atoms/${tmpFileId}`, { bearer: tokenStr })).status).toBe(200);
    expect((await req(atom, "GET", frameUrl)).status).toBe(200);

    // 3a: Remove viewer's atom.get on revApp.entryId -> token ends, frame ends, pending keep writes no consent.
    await atom.kernel.remove(grantIds.entryMemberId);
    const afterTok = await req(atom, "GET", `/api/v1/atoms/${tmpFileId}`, { bearer: tokenStr });
    expect(afterTok.status).toBe(401);
    expect(afterTok.body.error).toBe("token.ended");
    expect((await req(atom, "GET", frameUrl)).status).toBe(404);
    expect((await req(atom, "POST", "/api/v1/apps/keep", { session: viewer, body: { frame: frameUrl } })).status).toBe(200);
    const appsAfterKeep = await req(atom, "GET", "/api/v1/me/apps", { session: viewer });
    expect(appsAfterKeep.body.consents.some((c: { app: Id }) => c.app === revApp.markId)).toBe(false);

    // 3b: Re-grant entry, open and keep consent on tmpFolderId, then revoke viewer's atom.get on tmpFolderId -> place: null.
    await atom.kernel.transaction(async tx => {
      const entryList = (await tx.child(rbac.id, revApp.entryId))!;
      await tx.create({ parent_id: entryList.id, doc: { name: viewer.userId, type: "atom.rbac.user", role_id: readerRole.id } });
    });
    const opened2 = await req(atom, "POST", `/api/v1/apps/${revApp.markId}/open`, {
      session: viewer,
      body: { atom: tmpFileId, mode: "read", consent: tmpFolderId, grants: ["atom.get"] },
    });
    expect(opened2.status).toBe(200);
    expect((await req(atom, "POST", "/api/v1/apps/keep", { session: viewer, body: { frame: opened2.body.frame } })).status).toBe(200);
    const beforePlaceRevoke = await req(atom, "GET", "/api/v1/me/apps", { session: viewer });
    expect(beforePlaceRevoke.body.consents.find((c: { app: Id }) => c.app === revApp.markId)?.place).toBe(tmpFolderId);

    await atom.kernel.remove(grantIds.folderMemberId);
    const afterPlaceRevoke = await req(atom, "GET", "/api/v1/me/apps", { session: viewer });
    expect(afterPlaceRevoke.body.consents.find((c: { app: Id }) => c.app === revApp.markId)?.place).toBeNull();

    // 3c (SH16): removing atom.get on a built-in app's entry also stops an unused spare frame immediately.
    const spare = await req(atom, "POST", `/api/v1/apps/${textAppId}/spare`, { session: viewer });
    expect(spare.status).toBe(200);
    const spareUrl = String(spare.body.frame);
    expect((await req(atom, "GET", spareUrl)).status).toBe(200);
    const existingEntryList = await atom.kernel.child(rbac.id, textEntryId);
    expect(existingEntryList).toBeNull();
    const blockList = await atom.kernel.transaction(async tx => {
      const l = await tx.create({ parent_id: rbac.id, doc: { name: textEntryId, type: "atom.rbac" } });
      await tx.create({ parent_id: l.id, doc: { name: adminGroup.id, type: "atom.rbac.group", role_id: ownerRole.id } });
      return l.id;
    });
    try {
      expect((await req(atom, "GET", spareUrl)).status).toBe(404);
    } finally {
      await atom.kernel.remove(blockList);
    }
    expect((await req(atom, "GET", spareUrl)).status).toBe(200);
  });
});
