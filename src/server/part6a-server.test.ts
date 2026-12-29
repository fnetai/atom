// #297 (Part 6a): server tests for session labels, /api/v1/me admin flag,
// GET /api/v1/me/shares (10,000-atom bound & W3/W14/W16 filtering),
// GET /api/v1/me/agents readable places, and GET /api/v1/me/tokens excluding app frame tokens.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import { parsePostgresUrl } from "../kernel/pg-url";
import { makeAgent } from "./agents/agents";
import { directoryOf } from "./directory";
import { archive } from "./registry/files/testing";
import { testSettings } from "./testing/settings";
import { sessionLabelFromUserAgent } from "./signin/session-label";
import { start, type Started } from "./start";
import { makeSession } from "./store/sessions";
import { makeToken } from "./store/tokens";

describe("Part 6a: sessionLabelFromUserAgent", () => {
  test("extracts browser family and system only (no versions, no raw UA)", () => {
    expect(
      sessionLabelFromUserAgent(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.86 Safari/537.36",
      ),
    ).toBe("Chrome on macOS");
    expect(
      sessionLabelFromUserAgent(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
      ),
    ).toBe("Safari on a Mac or iPad");
    expect(
      sessionLabelFromUserAgent(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
      ),
    ).toBe("Safari on iPhone");
    expect(
      sessionLabelFromUserAgent(
        "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
      ),
    ).toBe("Safari on iPad");
    expect(
      sessionLabelFromUserAgent("Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0"),
    ).toBe("Firefox on Linux");
    expect(
      sessionLabelFromUserAgent(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
      ),
    ).toBe("Edge on Windows");
    expect(
      sessionLabelFromUserAgent(
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
      ),
    ).toBe("Chrome on Android");
    expect(sessionLabelFromUserAgent("")).toBeUndefined();
    expect(sessionLabelFromUserAgent("curl/8.7.1")).toBeUndefined();
    expect(sessionLabelFromUserAgent(null)).toBeUndefined();
  });
});

describe("Part 6a: server doors (sessions, /me admin, /me/shares, /me/agents places, /me/tokens)", () => {
  let atom: Started;
  let adaId: Id;
  let bobId: Id;
  let adaCookie: string;
  let adaGuard: string;
  let bobCookie: string;
  let bobGuard: string;
  let adaDir: Id;

  const postJson = async (path: string, body: unknown, cookie: string, guard: string, extra: Record<string, string> = {}) =>
    fetch(`${atom.origin}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: atom.origin, cookie, "x-atom-guard": guard, ...extra },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    let setupCode = "";
    atom = await start(
      testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_LISTEN: "127.0.0.1", AVIOOS_PORT: "0" }),
      {
        info: msg => {
          if (msg.startsWith("the setup code: ")) setupCode = msg.slice("the setup code: ".length).trim();
        },
        error: () => {},
      },
      { terminal: true },
    );

    const su = await fetch(`${atom.origin}/api/v1/setup`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: atom.origin,
        "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      },
      body: JSON.stringify({ code: setupCode, name: "Ada", password: "ada-secret-password-1" }),
    });
    expect(su.status).toBe(201);
    adaCookie = su.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
    const suJson = (await su.json()) as { user: { id: Id }; guard: string };
    adaId = suJson.user.id;
    adaGuard = suJson.guard;
    adaDir = (await atom.kernel.reading(tx => directoryOf(tx, adaId)))!.id;

    // Create Bob (non-admin)
    const users = (await (await fetch(`${atom.origin}/api/v1/urn/users`, { headers: { cookie: adaCookie } })).json()) as { id: Id };
    const bobRes = await postJson("/api/v1/atoms", { parent_id: users.id, doc: { name: "Bob", type: "atom.user" } }, adaCookie, adaGuard);
    expect(bobRes.status).toBe(201);
    bobId = ((await bobRes.json()) as { id: Id }).id;
    expect(
      (
        await fetch(`${atom.origin}/api/v1/users/${bobId}/password`, {
          method: "PUT",
          headers: { "content-type": "application/json", origin: atom.origin, cookie: adaCookie, "x-atom-guard": adaGuard },
          body: JSON.stringify({ password: "bob-secret-password-1", current: "ada-secret-password-1" }),
        })
      ).status,
    ).toBe(200);

    const bobIn = await fetch(`${atom.origin}/api/v1/sign-in/password`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: atom.origin,
        "user-agent": "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0",
      },
      body: JSON.stringify({ name: "Bob", password: "bob-secret-password-1" }),
    });
    expect(bobIn.status).toBe(200);
    bobCookie = bobIn.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
    bobGuard = ((await bobIn.json()) as { guard: string }).guard;
  });

  afterAll(async () => {
    await atom.stop();
  });

  test("GET /api/v1/me returns live admin boolean for sessions only (never guests or tokens)", async () => {
    const adaMe = (await (await fetch(`${atom.origin}/api/v1/me`, { headers: { cookie: adaCookie } })).json()) as Record<string, unknown>;
    expect(adaMe.admin).toBe(true);

    const bobMe = (await (await fetch(`${atom.origin}/api/v1/me`, { headers: { cookie: bobCookie } })).json()) as Record<string, unknown>;
    expect(bobMe.admin).toBe(false);

    const guestMe = (await (await fetch(`${atom.origin}/api/v1/me`)).json()) as Record<string, unknown>;
    expect("admin" in guestMe).toBe(false);

    const tok = await atom.kernel.transaction(tx => makeToken(tx, adaId, { label: "tok", permissions: ["atom.get"], atoms: null, days: 7 }), adaId);
    const tokMe = (await (await fetch(`${atom.origin}/api/v1/me`, { headers: { authorization: `Bearer ${tok.token}` } })).json()) as Record<string, unknown>;
    expect("admin" in tokMe).toBe(false);

    // Role change updates /me.admin immediately on the next request (never cached).
    const adminMembers = (await atom.kernel.reading(tx => tx.byUrn("group/administrators/members")))!;
    const added = await atom.kernel.transaction(
      tx => tx.create({ parent_id: adminMembers.id, doc: { name: bobId, type: "atom.group.member" } }),
      adaId,
    );
    const bobAdminMe = (await (await fetch(`${atom.origin}/api/v1/me`, { headers: { cookie: bobCookie } })).json()) as Record<string, unknown>;
    expect(bobAdminMe.admin).toBe(true);
    await atom.kernel.transaction(tx => tx.remove(added.id), adaId);
    const bobPlainAgain = (await (await fetch(`${atom.origin}/api/v1/me`, { headers: { cookie: bobCookie } })).json()) as Record<string, unknown>;
    expect(bobPlainAgain.admin).toBe(false);
  });

  test("Sessions store short browser/OS label, default older sessions to 'A browser', and guard single-session sign-out", async () => {
    // Seed an older session without label and a second labeled session for Ada
    const legacy = await atom.kernel.transaction(tx => makeSession(tx, adaId, "password"), adaId);
    const iphone = await atom.kernel.transaction(tx => makeSession(tx, adaId, "passkey", undefined, "Safari on iPhone"), adaId);

    const res = await fetch(`${atom.origin}/api/v1/me/sessions`, { headers: { cookie: adaCookie } });
    expect(res.status).toBe(200);
    const { sessions } = (await res.json()) as { sessions: Array<{ id: Id; label: string; this: boolean; how: string }> };
    const current = sessions.find(s => s.this)!;
    expect(current.label).toBe("Chrome on macOS");
    expect(sessions.find(s => s.id === legacy.session.id)?.label).toBe("A browser");
    expect(sessions.find(s => s.id === iphone.session.id)?.label).toBe("Safari on iPhone");

    // A30, W11: Bob cannot end Ada's session (404), and Ada cannot end without guard (403).
    const bobDel = await fetch(`${atom.origin}/api/v1/me/sessions/${iphone.session.id}`, {
      method: "DELETE",
      headers: { origin: atom.origin, cookie: bobCookie, "x-atom-guard": bobGuard },
    });
    expect(bobDel.status).toBe(404);

    const noGuard = await fetch(`${atom.origin}/api/v1/me/sessions/${iphone.session.id}`, {
      method: "DELETE",
      headers: { origin: atom.origin, cookie: adaCookie },
    });
    expect(noGuard.status).toBe(403);

    // Ada ends her iPhone session cleanly with guard
    const okDel = await fetch(`${atom.origin}/api/v1/me/sessions/${iphone.session.id}`, {
      method: "DELETE",
      headers: { origin: atom.origin, cookie: adaCookie, "x-atom-guard": adaGuard },
    });
    expect(okDel.status).toBe(200);
    expect(await okDel.json()).toEqual({ ended: 1 });

    // Clean up legacy session
    await fetch(`${atom.origin}/api/v1/me/sessions/${legacy.session.id}`, {
      method: "DELETE",
      headers: { origin: atom.origin, cookie: adaCookie, "x-atom-guard": adaGuard },
    });
  });

  test("GET /api/v1/me/shares is session-only, refuses Origin: null pre-auth, lists shared atoms with readable recipients, and hides unreadable ones", async () => {
    // Guest, token, and Origin: null (GET + OPTIONS, never emitting ACAO: null) refused.
    expect((await fetch(`${atom.origin}/api/v1/me/shares`)).status).toBe(401);
    const tok = await atom.kernel.transaction(tx => makeToken(tx, adaId, { label: "t", permissions: ["atom.get", "atom.list"], atoms: null, days: 7 }), adaId);
    expect((await fetch(`${atom.origin}/api/v1/me/shares`, { headers: { authorization: `Bearer ${tok.token}` } })).status).toBe(401);
    for (const method of ["OPTIONS", "GET"] as const) {
      const nullRes = await fetch(`${atom.origin}/api/v1/me/shares`, {
        method,
        headers: { origin: "null", cookie: adaCookie },
      });
      expect(nullRes.status).toBe(403);
      expect(nullRes.headers.get("access-control-allow-origin")).toBeNull();
    }

    // Initially nothing shared
    const empty = (await (await fetch(`${atom.origin}/api/v1/me/shares`, { headers: { cookie: adaCookie } })).json()) as {
      shares: unknown[];
      total: number;
      truncated: boolean;
      limit: number;
    };
    expect(empty).toEqual({ shares: [], total: 0, truncated: false, limit: 10_000 });

    // Create shared folder + shared file in Ada's directory
    const folder = (await (await postJson("/api/v1/atoms", { parent_id: adaDir, doc: { name: "SharedFolder", type: "atom.folder" } }, adaCookie, adaGuard)).json()) as { id: Id };
    const note = (await (await postJson("/api/v1/atoms", { parent_id: folder.id, doc: { name: "Spec.md", type: "atom.file.markdown", text: "hi" } }, adaCookie, adaGuard)).json()) as { id: Id };
    const rbac = (await atom.kernel.reading(tx => tx.byUrn("rbac")))!;
    const editor = (await atom.kernel.reading(tx => tx.byUrn("role/editor")))!;
    const viewer = (await atom.kernel.reading(tx => tx.byUrn("role/viewer")))!;
    const authGroup = (await atom.kernel.reading(tx => tx.byUrn("group/authenticated")))!;

    const fl = (await (await postJson("/api/v1/atoms", { parent_id: rbac.id, doc: { name: folder.id, type: "atom.rbac" } }, adaCookie, adaGuard)).json()) as { id: Id };
    await postJson("/api/v1/atoms", { parent_id: fl.id, doc: { name: bobId, type: "atom.rbac.user", role_id: editor.id } }, adaCookie, adaGuard);
    const nl = (await (await postJson("/api/v1/atoms", { parent_id: rbac.id, doc: { name: note.id, type: "atom.rbac" } }, adaCookie, adaGuard)).json()) as { id: Id };
    await postJson("/api/v1/atoms", { parent_id: nl.id, doc: { name: authGroup.id, type: "atom.rbac.group", role_id: viewer.id } }, adaCookie, adaGuard);

    const listed = (await (await fetch(`${atom.origin}/api/v1/me/shares`, { headers: { cookie: adaCookie } })).json()) as {
      shares: Array<{ id: Id; name: string; with: Array<{ kind: string; name: string | null; builtin?: string; role: string }> }>;
      total: number;
      truncated: boolean;
      limit: number;
    };
    expect(listed.truncated).toBe(false);
    expect(listed.limit).toBe(10_000);
    expect(listed.total).toBe(2);
    expect(listed.shares.length).toBe(2);
    expect(listed.shares.find(s => s.id === folder.id)?.with).toEqual([{ kind: "user", name: "Bob", role: "editor" }]);
    expect(listed.shares.find(s => s.id === note.id)?.with).toEqual([{ kind: "group", name: null, builtin: "authenticated", role: "viewer" }]);

    // Bob sharing an atom in Bob's directory with Ada: non-admin Bob cannot read users/Ada so Ada's user atom name is null (no W3 leak).
    const bobDir = (await atom.kernel.reading(tx => directoryOf(tx, bobId)))!.id;
    const ownerRole = (await atom.kernel.reading(tx => tx.byUrn("role/owner")))!;
    const bobFolder = (await (await postJson("/api/v1/atoms", { parent_id: bobDir, doc: { name: "BobShare", type: "atom.folder" } }, bobCookie, bobGuard)).json()) as { id: Id };
    const bflRes = await postJson("/api/v1/atoms", { parent_id: rbac.id, doc: { name: bobFolder.id, type: "atom.rbac" } }, bobCookie, bobGuard);
    expect(bflRes.status).toBe(201);
    const bfl = (await bflRes.json()) as { id: Id };
    expect((await postJson("/api/v1/atoms", { parent_id: bfl.id, doc: { name: bobId, type: "atom.rbac.user", role_id: ownerRole.id } }, adaCookie, adaGuard)).status).toBe(201);
    expect((await postJson("/api/v1/atoms", { parent_id: bfl.id, doc: { name: adaId, type: "atom.rbac.user", role_id: viewer.id } }, bobCookie, bobGuard)).status).toBe(201);
    const bobShares = (await (await fetch(`${atom.origin}/api/v1/me/shares`, { headers: { cookie: bobCookie } })).json()) as {
      shares: Array<{ id: Id; name: string; with: Array<{ kind: string; name: string | null; role: string }> }>;
    };
    expect(bobShares.shares.length).toBe(1);

    // H14: GET /api/v1/me/shares orders shared atoms naturally after the user's directory.
    const mixedNames = ["Work", "drafts", "file 10", "file 2", "élan", "alpha"];
    for (const name of mixedNames) {
      const f = (await (await postJson("/api/v1/atoms", { parent_id: bobDir, doc: { name, type: "atom.folder" } }, bobCookie, bobGuard)).json()) as { id: Id };
      const fl2 = (await (await postJson("/api/v1/atoms", { parent_id: rbac.id, doc: { name: f.id, type: "atom.rbac" } }, bobCookie, bobGuard)).json()) as { id: Id };
      expect((await postJson("/api/v1/atoms", { parent_id: fl2.id, doc: { name: bobId, type: "atom.rbac.user", role_id: ownerRole.id } }, adaCookie, adaGuard)).status).toBe(201);
      expect((await postJson("/api/v1/atoms", { parent_id: fl2.id, doc: { name: adaId, type: "atom.rbac.user", role_id: viewer.id } }, bobCookie, bobGuard)).status).toBe(201);
    }
    const mixedShares = (await (await fetch(`${atom.origin}/api/v1/me/shares`, { headers: { cookie: bobCookie } })).json()) as {
      shares: Array<{ name: string }>;
    };
    expect(mixedShares.shares.map(s => s.name)).toEqual(["alpha", "BobShare", "drafts", "élan", "file 2", "file 10", "Work"]);
    expect(bobShares.shares[0]!.name).toBe("BobShare");
    expect(bobShares.shares[0]!.with).toEqual([{ kind: "user", name: null, role: "viewer" }]);
  });

  test("GET /api/v1/me/agents names readable places and hides unreadable ones, and /me/tokens omits app frame tokens", async () => {
    const folder = (await (await postJson("/api/v1/atoms", { parent_id: adaDir, doc: { name: "AgentHome", type: "atom.folder" } }, adaCookie, adaGuard)).json()) as { id: Id };
    const note = (await (await postJson("/api/v1/atoms", { parent_id: folder.id, doc: { name: "Doc.md", type: "atom.file.markdown", text: "ok" } }, adaCookie, adaGuard)).json()) as { id: Id };

    await atom.kernel.transaction(async tx => {
      await makeAgent(tx, adaId, {
        label: "helper",
        description: "Test",
        permissions: ["atom.get"],
        atoms: [folder.id, "missing12345"],
        until: Date.now() + 30 * 86400_000,
      });
    }, adaId);

    const agentsRes = (await (await fetch(`${atom.origin}/api/v1/me/agents`, { headers: { cookie: adaCookie } })).json()) as {
      agents: Array<{ name: string; places: { shown: Array<{ id: Id; name: string; type: string }>; hidden: number } | null }>;
    };
    const helper = agentsRes.agents.find(a => a.name === "helper")!;
    expect(helper.places).toEqual({
      shown: [{ id: folder.id, name: "AgentHome", type: "atom.folder" }],
      hidden: 1,
    });

    // Open an app (which creates an internal doc.app frame token) and verify /me/tokens does not list it.
    const pkg = archive([{ path: "package/dist/app/esm/index.js", content: "export default function(){}" }]);
    await fetch(`${atom.origin}/api/v1/registry/@t6a/viewer/files/${pkg.digest}`, {
      method: "PUT",
      headers: { origin: atom.origin, cookie: adaCookie, "x-atom-guard": adaGuard },
      body: pkg.bytes as never,
    });
    await fetch(`${atom.origin}/api/v1/registry/@t6a/viewer/1.0.0`, {
      method: "PUT",
      headers: { "content-type": "application/json", origin: atom.origin, cookie: adaCookie, "x-atom-guard": adaGuard },
      body: JSON.stringify({ kind: "fnet.flow", doc: { app: { entry: "dist/app/esm/index.js", opens: ["atom.file.markdown"], asks: ["atom.get"] } }, files: { build: pkg.digest } }),
    });
    await fetch(`${atom.origin}/api/v1/registry/@t6a/viewer/1.0.0/app`, {
      method: "PUT",
      headers: { "content-type": "application/json", origin: atom.origin, cookie: adaCookie, "x-atom-guard": adaGuard },
      body: JSON.stringify({ app: true, opens: ["atom.file.markdown"], grants: ["atom.get"], current: "ada-secret-password-1" }),
    });
    const apps = ((await (await fetch(`${atom.origin}/api/v1/apps`, { headers: { cookie: adaCookie } })).json()) as { apps: Array<{ id: Id; name: string }> }).apps;
    const viewerApp = apps.find(a => a.name === "viewer")!;
    const opened = await postJson(`/api/v1/apps/${viewerApp.id}/open`, { atom: note.id }, adaCookie, adaGuard);
    expect(opened.status).toBe(200);
    const openedBody = (await opened.json()) as { token: string };

    // GET /api/v1/me/tokens omits internal app opening tokens (Settings -> Advanced -> Keys for programs),
    // while admin inspection (`GET /api/v1/users/:id/sign-in`) still lists them and revoking all keys still ends them.
    const tokens = ((await (await fetch(`${atom.origin}/api/v1/me/tokens`, { headers: { cookie: adaCookie } })).json()) as { tokens: Array<{ name: string }> }).tokens;
    expect(tokens.some(t => t.name === "app")).toBe(false);

    const adminSignInView = (await (
      await fetch(`${atom.origin}/api/v1/users/${adaId}/sign-in`, { headers: { cookie: adaCookie } })
    ).json()) as { tokens: Array<{ name: string }> };
    expect(adminSignInView.tokens.some(t => t.name === "app")).toBe(true);

    // The app token also fails pre-auth on GET /api/v1/me/shares with Origin: null (403, no ACAO: null).
    const nullAppShares = await fetch(`${atom.origin}/api/v1/me/shares`, {
      headers: { origin: "null", authorization: `Bearer ${openedBody.token}` },
    });
    expect(nullAppShares.status).toBe(403);
    expect(nullAppShares.headers.get("access-control-allow-origin")).toBeNull();

    // The app token works before ending all keys and fails with 401 after `DELETE /api/v1/me/tokens`.
    expect(
      (await fetch(`${atom.origin}/api/v1/atoms/${note.id}`, { headers: { authorization: `Bearer ${openedBody.token}` } })).status,
    ).toBe(200);
    const endAllRes = await fetch(`${atom.origin}/api/v1/me/tokens`, {
      method: "DELETE",
      headers: { origin: atom.origin, cookie: adaCookie, "x-atom-guard": adaGuard },
    });
    expect(endAllRes.status).toBe(200);
    expect(
      (await fetch(`${atom.origin}/api/v1/atoms/${note.id}`, { headers: { authorization: `Bearer ${openedBody.token}` } })).status,
    ).toBe(401);
  });
});

function defineLargeSharesSuite(
  backend: string,
  makeStore: () => Promise<{ storePath: string; cleanup: () => Promise<void> }>,
): void {
  describe(`Part 6a (${backend}): GET /api/v1/me/shares > 1,000 shared atoms`, () => {
    test("returns 200 sorted shares + total=1001 without hitting PAGE_LIMIT", async () => {
      const { storePath, cleanup } = await makeStore();
      let setupCode = "";
      const srv = await start(
        testSettings({ AVIOOS_STORE: storePath, AVIOOS_KEY: "44".repeat(32), AVIOOS_LISTEN: "127.0.0.1", AVIOOS_PORT: "0", AVIOOS_UPDATES: "no" }),
        {
          info: msg => {
            if (msg.startsWith("the setup code: ")) setupCode = msg.slice("the setup code: ".length).trim();
          },
          error: () => {},
        },
        { terminal: true },
      );
      try {
        const su = await fetch(`${srv.origin}/api/v1/setup`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: srv.origin },
          body: JSON.stringify({ code: setupCode, name: "Ada", password: "ada-secret-password-1" }),
        });
        expect(su.status).toBe(201);
        const cookie = su.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
        const { user } = (await su.json()) as { user: { id: Id } };
        const dir = (await srv.kernel.reading(tx => directoryOf(tx, user.id)))!;
        const rbac = (await srv.kernel.reading(tx => tx.byUrn("rbac")))!;
        const adminsGroup = (await srv.kernel.reading(tx => tx.byUrn("group/administrators")))!;
        const authGroup = (await srv.kernel.reading(tx => tx.byUrn("group/authenticated")))!;
        const ownerRole = (await srv.kernel.reading(tx => tx.byUrn("role/owner")))!;
        const viewer = (await srv.kernel.reading(tx => tx.byUrn("role/viewer")))!;

        // Create 1,001 shared atoms in reverse alphabetical order so sorting before cutting is verified.
        await srv.kernel.transaction(async tx => {
          for (let i = 1001; i >= 1; i--) {
            const name = `Item-${String(i).padStart(4, "0")}`;
            const atom = await tx.create({ parent_id: dir.id, doc: { name, type: "atom" } });
            const list = await tx.create({ parent_id: rbac.id, doc: { name: atom.id, type: "atom.rbac" } });
            await tx.create({ parent_id: list.id, doc: { name: adminsGroup.id, type: "atom.rbac.group", role_id: ownerRole.id } });
            await tx.create({ parent_id: list.id, doc: { name: authGroup.id, type: "atom.rbac.group", role_id: viewer.id } });
          }
        }, user.id);

        const res = await fetch(`${srv.origin}/api/v1/me/shares`, { headers: { cookie } });
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          shares: Array<{ id: Id; name: string }>;
          total: number;
          truncated: boolean;
          limit: number;
        };
        expect(body.total).toBe(1001);
        expect(body.truncated).toBe(false);
        expect(body.limit).toBe(10_000);
        expect(body.shares.length).toBe(200);
        expect(body.shares[0]!.name).toBe("Item-0001");
        expect(body.shares[199]!.name).toBe("Item-0200");
      } finally {
        await srv.stop();
        await cleanup();
      }
    }, 60_000);
  });
}

test("FL12: GET /api/v1/me/shares reports a shared atom inside a folder of 10,100 own atoms with truncated=true", async () => {
  const dir = mkdtempSync(join(tmpdir(), "part6a-10100-"));
  const storePath = join(dir, "atom.sqlite");
  let setupCode = "";
  const srv = await start(
    testSettings({ AVIOOS_STORE: storePath, AVIOOS_KEY: "44".repeat(32), AVIOOS_LISTEN: "127.0.0.1", AVIOOS_PORT: "0", AVIOOS_UPDATES: "no" }),
    { info: msg => { if (msg.startsWith("the setup code: ")) setupCode = msg.slice("the setup code: ".length).trim(); }, error: () => {} },
    { terminal: true },
  );
  try {
    const su = await fetch(`${srv.origin}/api/v1/setup`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: srv.origin },
      body: JSON.stringify({ code: setupCode, name: "Ada", password: "ada-secret-password-1" }),
    });
    expect(su.status).toBe(201);
    const cookie = su.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
    const { user } = (await su.json()) as { user: { id: Id } };
    const ownDir = (await srv.kernel.reading(tx => directoryOf(tx, user.id)))!;
    const rbac = (await srv.kernel.reading(tx => tx.byUrn("rbac")))!;
    const authGroup = (await srv.kernel.reading(tx => tx.byUrn("group/authenticated")))!;
    const viewer = (await srv.kernel.reading(tx => tx.byUrn("role/viewer")))!;
    const owner = (await srv.kernel.reading(tx => tx.byUrn("role/owner")))!;
    const big = await srv.kernel.create({ parent_id: ownDir.id, doc: { name: "Big10100", type: "atom.folder" } }, user.id);
    let minId: Id | null = null;
    for (let s = 0; s < 10_100; s += 1000) {
      const end = Math.min(10_100, s + 1000);
      await srv.kernel.transaction(async tx => {
        for (let i = s; i < end; i++) {
          const a = await tx.create({ parent_id: big.id, doc: { name: `n-${String(i).padStart(5, "0")}`, type: "atom" } });
          if (minId === null || a.id < minId) minId = a.id;
        }
      }, user.id);
    }
    const list = await srv.kernel.create({ parent_id: rbac.id, doc: { name: minId!, type: "atom.rbac" } }, user.id);
    await srv.kernel.create({ parent_id: list.id, doc: { name: user.id, type: "atom.rbac.user", role_id: owner.id } }, user.id);
    await srv.kernel.create({ parent_id: list.id, doc: { name: authGroup.id, type: "atom.rbac.group", role_id: viewer.id } }, user.id);
    const res = await fetch(`${srv.origin}/api/v1/me/shares`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { total: number; truncated: boolean; shares: Array<{ id: Id }> };
    expect(body.total).toBe(1);
    expect(body.truncated).toBe(true);
    expect(body.shares.map(s => s.id)).toEqual([minId!]);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

defineLargeSharesSuite("SQLite", async () => ({
  storePath: ":memory:",
  cleanup: async () => {},
}));

const PG_URL = process.env.AVIOOS_TEST_POSTGRES?.trim() ?? "";

describe.skipIf(!PG_URL)("Part 6a: PostgreSQL large-shares parity", () => {
  defineLargeSharesSuite("PostgreSQL", async () => {
    const dbName = `atom_p6a_${randomBytes(6).toString("hex")}`;
    const admin = new SQL(parsePostgresUrl(PG_URL));
    try {
      await admin.unsafe(`CREATE DATABASE "${dbName}" ENCODING 'UTF8'`);
    } finally {
      await admin.close();
    }
    const u = new URL(PG_URL);
    u.pathname = `/${dbName}`;
    return {
      storePath: u.toString(),
      cleanup: async () => {
        const cleanup = new SQL(parsePostgresUrl(PG_URL));
        try {
          await cleanup.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}' AND pid <> pg_backend_pid()`);
          await cleanup.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`);
        } finally {
          await cleanup.close();
        }
      },
    };
  });
});
