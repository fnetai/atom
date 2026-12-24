// #297 (SH22, W15, UX12, DI14, A50): server & storage tests for automatic `opened` recording
// (read dwell, edit immediate, 60 s coalesce, bounded memory, zero idle timers, pending Home read,
// clean stop flush, session-only boundary, SQLite + PostgreSQL A50 existence guard) and SH22/W15
// signed-in-only opaque shell build tag on `GET /api/v1/me`.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { randomBytes } from "node:crypto";
import { AtomError, type Id } from "../../contract/model";
import type { Kernel, OpenedEntry } from "../kernel/kernel";
import { parsePostgresUrl } from "../kernel/pg-url";
import { openOpenedTracker } from "./apps/opened";
import { directoryOf } from "./directory";
import { readSettings } from "./settings";
import { start, type Started } from "./start";
import { makeToken } from "./store/tokens";

describe("SH22: openOpenedTracker unit invariants (dwell, edit, coalesce, bound, errors, DI14, A50)", () => {
  function makeStubKernel(opts?: { fail?: () => Error | null }) {
    const writes: OpenedEntry[][] = [];
    const kernel = {
      recordOpened: async (entries: readonly OpenedEntry[]) => {
        const err = opts?.fail?.() ?? null;
        if (err !== null) throw err;
        writes.push(entries.map(e => ({ ...e })));
      },
    } as unknown as Kernel;
    return { kernel, writes };
  }

  test("read dwells 3 s and walking replaces pending read; pendingFor exposes undue read immediately; edit bypasses dwell", async () => {
    let clock = 10_000;
    const { kernel, writes } = makeStubKernel();
    const tracker = openOpenedTracker({
      kernel,
      log: { info: () => {}, error: () => {} },
      now: () => clock,
      dwellMs: 3_000,
      coalesceMs: 60_000,
    });

    expect(tracker.timerCount).toBe(0);

    // Walking A -> B -> C within 3 s replaces A and B; only C survives.
    tracker.record("user-a", "atom-1", "read");
    expect(tracker.timerCount).toBe(1);
    expect(tracker.pendingFor("user-a")).toEqual([{ userId: "user-a", atomId: "atom-1", at: 10_000 }]);

    clock = 10_500;
    tracker.record("user-a", "atom-2", "read");
    clock = 11_000;
    tracker.record("user-a", "atom-3", "read");
    expect(tracker.pendingFor("user-a")).toEqual([{ userId: "user-a", atomId: "atom-3", at: 11_000 }]);

    // Before 3 s dwell on atom-3 (at t = 13_999), flush() writes nothing.
    clock = 13_999;
    await tracker.flush();
    expect(writes.length).toBe(0);

    // At t = 14_000 (3 s after atom-3), flush() writes ONLY atom-3 (never atom-1 or atom-2).
    clock = 14_000;
    await tracker.flush();
    expect(writes).toEqual([[{ userId: "user-a", atomId: "atom-3", at: 11_000 }]]);
    expect(tracker.pendingFor("user-a")).toEqual([]);
    expect(tracker.timerCount).toBe(0);

    // Edit commits immediately without waiting 3 s.
    clock = 15_000;
    tracker.record("user-a", "atom-4", "edit");
    await tracker.flush();
    expect(writes).toEqual([
      [{ userId: "user-a", atomId: "atom-3", at: 11_000 }],
      [{ userId: "user-a", atomId: "atom-4", at: 15_000 }],
    ]);
    expect(tracker.timerCount).toBe(0);

    await tracker.stop();
  });

  test("60 s write coalescing per (user, atom), bounded capacity, failed-write isolation, dropUser/dropAtom, and stop() flush", async () => {
    let clock = 100_000;
    let shouldFail = false;
    const errors: string[] = [];
    const { kernel, writes } = makeStubKernel({
      fail: () => (shouldFail ? new Error("transient db failure") : null),
    });
    const tracker = openOpenedTracker({
      kernel,
      log: { info: () => {}, error: msg => errors.push(msg) },
      now: () => clock,
      dwellMs: 3_000,
      coalesceMs: 60_000,
      maxTracked: 3,
    });

    // First edit writes immediately at t = 100_000.
    tracker.record("u1", "a1", "edit");
    await tracker.flush();
    expect(writes.length).toBe(1);

    // Second edit of the same (u1, a1) 5 s later is coalesced (does NOT write yet, still visible via pendingFor).
    clock = 105_000;
    tracker.record("u1", "a1", "edit");
    await tracker.flush();
    expect(writes.length).toBe(1);
    expect(tracker.pendingFor("u1")).toEqual([{ userId: "u1", atomId: "a1", at: 105_000 }]);

    // After 60 s coalesce window elapses (t = 160_000), flush writes it once.
    clock = 160_000;
    await tracker.flush();
    expect(writes.length).toBe(2);
    expect(writes[1]).toEqual([{ userId: "u1", atomId: "a1", at: 105_000 }]);
    expect(tracker.timerCount).toBe(0);

    // Bounded capacity (maxTracked = 3): 5 pending reads across 5 users keeps at most 3 (oldest evicted).
    clock = 200_000;
    for (let i = 1; i <= 5; i++) {
      tracker.record(`user-${i}`, `atom-${i}`, "read");
    }
    expect(tracker.pendingFor("user-1")).toEqual([]);
    expect(tracker.pendingFor("user-2")).toEqual([]);
    expect(tracker.pendingFor("user-3").length).toBe(1);
    expect(tracker.pendingFor("user-4").length).toBe(1);
    expect(tracker.pendingFor("user-5").length).toBe(1);

    // A50: dropUser and dropAtom drop pending entries before flush.
    tracker.dropUser("user-3");
    tracker.dropAtom("atom-4");
    expect(tracker.pendingFor("user-3")).toEqual([]);
    expect(tracker.pendingFor("user-4")).toEqual([]);
    expect(tracker.pendingFor("user-5").length).toBe(1);

    // Failed write logs once and never throws; subsequent write succeeds.
    shouldFail = true;
    clock = 205_000;
    await tracker.flush();
    expect(errors.length).toBe(1);
    shouldFail = false;

    // stop() flushes undue pending reads cleanly and leaves timerCount === 0.
    clock = 210_000;
    tracker.record("u-stop", "a-stop", "read");
    expect(tracker.timerCount).toBe(1);
    await tracker.stop();
    expect(tracker.timerCount).toBe(0);
    expect(writes.at(-1)).toEqual([{ userId: "u-stop", atomId: "a-stop", at: 210_000 }]);
  });
});

describe("SH22 & W15: HTTP session recording, token/spare exclusion, and signed-in-only build tag", () => {
  let atom: Started;
  let adaId: Id;
  let adaDir: Id;
  let adaCookie: string;
  let adaGuard: string;
  let personalToken: string;
  let agentKey: string;
  let editorAppId: Id;
  let noteAId: Id;
  let noteBId: Id;
  let noteCId: Id;

  const postJson = (path: string, body: unknown, cookie: string, guard: string) =>
    fetch(`${atom.origin}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: atom.origin, cookie, "x-atom-guard": guard },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    let setupCode = "";
    atom = await start(
      readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_LISTEN: "127.0.0.1", AVIOOS_PORT: "0" }),
      {
        info: msg => {
          if (msg.startsWith("the setup code: ")) setupCode = msg.slice("the setup code: ".length).trim();
        },
        error: () => {},
      },
      { terminal: true, opened: { dwellMs: 250, coalesceMs: 60_000 } },
    );

    const su = await fetch(`${atom.origin}/api/v1/setup`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: atom.origin },
      body: JSON.stringify({ code: setupCode, name: "Ada", password: "ada-r1p1-password-123" }),
    });
    expect(su.status).toBe(201);
    adaCookie = su.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
    const suBody = (await su.json()) as { user: { id: Id }; guard: string };
    adaId = suBody.user.id;
    adaGuard = suBody.guard;
    adaDir = (await atom.kernel.reading(tx => directoryOf(tx, adaId)))!.id;

    // Locate built-in @avioos/editor app.
    const appsRes = await fetch(`${atom.origin}/api/v1/apps`, { headers: { cookie: adaCookie } });
    expect(appsRes.status).toBe(200);
    const appsBody = (await appsRes.json()) as { apps: Array<{ id: Id; scope: string; name: string; builtin?: boolean }> };
    editorAppId = appsBody.apps.find(a => a.builtin === true && a.name === "editor")!.id;

    // Create three markdown notes.
    for (const [name, assign] of [
      ["NoteA.md", (id: Id) => (noteAId = id)],
      ["NoteB.md", (id: Id) => (noteBId = id)],
      ["NoteC.md", (id: Id) => (noteCId = id)],
    ] as const) {
      const r = await postJson(
        "/api/v1/atoms",
        { parent_id: adaDir, doc: { name, type: "atom.file.markdown", text: `# ${name}\n` } },
        adaCookie,
        adaGuard,
      );
      expect(r.status).toBe(201);
      assign(((await r.json()) as { id: Id }).id);
    }

    // Mint a personal key and an agent key.
    await atom.kernel.transaction(async tx => {
      const minted = await makeToken(tx, adaId, { label: "CLI", permissions: ["atom.get", "atom.list"], atoms: null, days: 7 });
      personalToken = minted.token;
    }, adaId);
    const agRes = await postJson(
      "/api/v1/me/agents",
      { name: "Bot", permissions: ["atom.get", "atom.list"], current: "ada-r1p1-password-123" },
      adaCookie,
      adaGuard,
    );
    expect(agRes.status).toBe(201);
    const agId = ((await agRes.json()) as { id: Id }).id;
    const keyRes = await postJson(`/api/v1/me/agents/${agId}/keys`, { name: "k1", current: "ada-r1p1-password-123" }, adaCookie, adaGuard);
    expect(keyRes.status).toBe(201);
    agentKey = ((await keyRes.json()) as { token: string }).token;
  });

  afterAll(async () => {
    await atom.stop();
  });

  test("SH22/W15: build tag is emitted ONLY on signed-in session GET /api/v1/me (never guest, token, agent, or /health)", async () => {
    const health = (await (await fetch(`${atom.origin}/health`)).json()) as Record<string, unknown>;
    expect("build" in health).toBe(false);

    const guestMe = (await (await fetch(`${atom.origin}/api/v1/me`)).json()) as Record<string, unknown>;
    expect(guestMe.guest).toBe(true);
    expect("build" in guestMe).toBe(false);

    const tokenMe = (await (await fetch(`${atom.origin}/api/v1/me`, { headers: { authorization: `Bearer ${personalToken}` } })).json()) as Record<string, unknown>;
    expect("build" in tokenMe).toBe(false);

    const agentMe = (await (await fetch(`${atom.origin}/api/v1/me`, { headers: { authorization: `Bearer ${agentKey}` } })).json()) as Record<string, unknown>;
    expect("build" in agentMe).toBe(false);

    const sessionMe = (await (await fetch(`${atom.origin}/api/v1/me`, { headers: { cookie: adaCookie } })).json()) as Record<string, unknown>;
    expect(typeof sessionMe.build).toBe("string");
    expect(sessionMe.build as string).toMatch(/^[0-9a-f]{16}$/);
  });

  test("SH22: POST /spare never records; session /open (read + edit) appears immediately on Home and persists after dwell; draft-reconciling save records", async () => {
    // 1. POST /spare never records an opening.
    const spareRes = await postJson(`/api/v1/apps/${editorAppId}/spare`, {}, adaCookie, adaGuard);
    expect(spareRes.status).toBe(200);
    const home0 = (await (await fetch(`${atom.origin}/api/v1/me/home`, { headers: { cookie: adaCookie } })).json()) as {
      carry_on: { items: Array<{ id: string; kind: string }> };
    };
    expect(home0.carry_on.items).toEqual([]);

    // 2. Session read /open on NoteA -> immediately visible in GET /api/v1/me/home (before 250 ms dwell).
    const readRes = await postJson(`/api/v1/apps/${editorAppId}/open`, { atom: noteAId, mode: "read" }, adaCookie, adaGuard);
    expect(readRes.status).toBe(200);
    const homeImmediate = (await (await fetch(`${atom.origin}/api/v1/me/home`, { headers: { cookie: adaCookie } })).json()) as {
      carry_on: { items: Array<{ id: string; kind: string }> };
    };
    expect(homeImmediate.carry_on.items.map(i => [i.id, i.kind])).toEqual([[noteAId, "opened"]]);

    // Wait past 250 ms dwell and verify NoteA persisted in the store's `opened` table.
    const dwellDeadline = Date.now() + 2_000;
    let storedAfterRead = await atom.kernel.reading(tx => tx.listOpened(adaId, 10));
    while (!storedAfterRead.some(r => r.atomId === noteAId) && Date.now() < dwellDeadline) {
      // timer-wait: poll until 250 ms read dwell flushes asynchronously to the store
      await Bun.sleep(25);
      storedAfterRead = await atom.kernel.reading(tx => tx.listOpened(adaId, 10));
    }
    expect(storedAfterRead.map(r => r.atomId)).toEqual([noteAId]);

    // 3. Session edit /open on NoteB commits immediately without dwell.
    const editRes = await postJson(`/api/v1/apps/${editorAppId}/open`, { atom: noteBId, mode: "edit" }, adaCookie, adaGuard);
    expect(editRes.status).toBe(200);
    await atom.opened.flush();
    const storedAfterEdit = await atom.kernel.reading(tx => tx.listOpened(adaId, 10));
    expect(storedAfterEdit.map(r => r.atomId)).toContain(noteBId);

    // 4. Draft-reconciling save via an app_edit frame token on NoteC records NoteC in `opened`.
    const noteC = (await atom.kernel.reading(tx => tx.get(noteCId)))!;
    const openCRes = await postJson(`/api/v1/apps/${editorAppId}/open`, { atom: noteCId, mode: "edit" }, adaCookie, adaGuard);
    expect(openCRes.status).toBe(200);
    const editFrameToken = ((await openCRes.json()) as { token: string }).token;
    await atom.opened.flush();
    expect(atom.opened.pendingFor(adaId)).toEqual([]);
    const putDraft = await fetch(`${atom.origin}/api/v1/atoms/${noteCId}/draft`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${editFrameToken}` },
      body: JSON.stringify({ text: "# NoteC edited\n", revision: noteC.revision, app: "@avioos/editor" }),
    });
    expect(putDraft.status).toBe(200);
    const saveRes = await fetch(`${atom.origin}/api/v1/atoms/${noteCId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${editFrameToken}` },
      body: JSON.stringify({ doc: { name: noteC.name, type: noteC.type, text: "# NoteC edited\n" } }),
    });
    expect(saveRes.status).toBe(200);
    // Draft-reconciling save re-recorded NoteC (queued in tracker under the 60 s coalesce window).
    expect(atom.opened.pendingFor(adaId).map(e => e.atomId)).toContain(noteCId);
    await atom.opened.flush(true);
    const storedAfterSave = await atom.kernel.reading(tx => tx.listOpened(adaId, 10));
    expect(storedAfterSave.map(r => r.atomId)).toContain(noteCId);

    // 5. Personal key and agent key cannot use session-only /open (401 session.unknown) and never pollute `opened`.
    const beforeIds = storedAfterSave.map(r => r.atomId);
    const tokOpen = await fetch(`${atom.origin}/api/v1/apps/${editorAppId}/open`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${personalToken}` },
      body: JSON.stringify({ atom: noteAId, mode: "read" }),
    });
    expect(tokOpen.status).toBe(401);
    const agOpen = await fetch(`${atom.origin}/api/v1/apps/${editorAppId}/open`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${agentKey}` },
      body: JSON.stringify({ atom: noteAId, mode: "read" }),
    });
    expect(agOpen.status).toBe(401);
    const afterIds = (await atom.kernel.reading(tx => tx.listOpened(adaId, 10))).map(r => r.atomId);
    expect(afterIds).toEqual(beforeIds);
  });
});

function defineA50ParitySuite(label: string, createStore: () => Promise<{ storePath: string; cleanup: () => Promise<void> }>) {
  describe(`SH22 A50 existence-guard parity (${label})`, () => {
    test("recordOpened refuses to resurrect deleted atom or deleted user; pending tracker entries drop cleanly", async () => {
      const { storePath, cleanup } = await createStore();
      let setupCode = "";
      const srv = await start(
        readSettings({
          AVIOOS_STORE: storePath,
          AVIOOS_LISTEN: "127.0.0.1",
          AVIOOS_PORT: "0",
          ...(storePath.startsWith("postgres") ? { AVIOOS_KEY: "0123456789abcdef".repeat(4) } : {}),
        }),
        {
          info: msg => {
            if (msg.startsWith("the setup code: ")) setupCode = msg.slice("the setup code: ".length).trim();
          },
          error: () => {},
        },
        { terminal: true, opened: { dwellMs: 3_000 } },
      );
      try {
        const su = await fetch(`${srv.origin}/api/v1/setup`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: srv.origin },
          body: JSON.stringify({ code: setupCode, name: "Ada", password: "ada-a50-password-123" }),
        });
        expect(su.status).toBe(201);
        const cookie = su.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
        const suBody = (await su.json()) as { user: { id: Id }; guard: string };
        const adaId = suBody.user.id;
        const guard = suBody.guard;
        const adaDir = (await srv.kernel.reading(tx => directoryOf(tx, adaId)))!.id;

        // Create a temporary atom and a second user Bob.
        const noteRes = await fetch(`${srv.origin}/api/v1/atoms`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: srv.origin, cookie, "x-atom-guard": guard },
          body: JSON.stringify({ parent_id: adaDir, doc: { name: "Ephemeral.md", type: "atom.file.markdown", text: "hi" } }),
        });
        expect(noteRes.status).toBe(201);
        const noteId = ((await noteRes.json()) as { id: Id }).id;

        const users = (await srv.kernel.reading(tx => tx.byUrn("users")))!;
        const bobRes = await fetch(`${srv.origin}/api/v1/atoms`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: srv.origin, cookie, "x-atom-guard": guard },
          body: JSON.stringify({ parent_id: users.id, doc: { name: "Bob", type: "atom.user" } }),
        });
        expect(bobRes.status).toBe(201);
        const bobId = ((await bobRes.json()) as { id: Id }).id;

        // Record a pending read on noteId, then delete noteId permanently via HTTP.
        srv.opened.record(adaId, noteId, "read");
        expect(srv.opened.pendingFor(adaId).map(e => e.atomId)).toEqual([noteId]);

        const delNote = await fetch(`${srv.origin}/api/v1/atoms/${noteId}`, {
          method: "DELETE",
          headers: { origin: srv.origin, cookie, "x-atom-guard": guard },
        });
        expect(delNote.status).toBe(200);
        expect(srv.opened.pendingFor(adaId)).toEqual([]);

        // Even a direct late `kernel.recordOpened` call (simulating an in-flight replica flush) leaves zero row.
        await srv.kernel.recordOpened([{ userId: adaId, atomId: noteId, at: Date.now() }]);
        expect(await srv.kernel.reading(tx => tx.listOpened(adaId, 10))).toEqual([]);

        // Deleting user Bob refuses any late `recordOpened` for Bob (and never resurrects a row).
        const delBob = await fetch(`${srv.origin}/api/v1/atoms/${bobId}`, {
          method: "DELETE",
          headers: { origin: srv.origin, cookie, "x-atom-guard": guard },
        });
        expect(delBob.status).toBe(200);
        await srv.kernel.recordOpened([{ userId: bobId, atomId: adaDir, at: Date.now() }]);
        expect(await srv.kernel.reading(tx => tx.listOpened(bobId, 10))).toEqual([]);

        // Non-finite timestamp still throws `input.invalid` identically on both backends.
        await expect(srv.kernel.recordOpened([{ userId: adaId, atomId: adaDir, at: Number.NaN }])).rejects.toBeInstanceOf(AtomError);
      } finally {
        await srv.stop();
        await cleanup();
      }
    }, 30_000);
  });
}

defineA50ParitySuite("SQLite", async () => ({
  storePath: ":memory:",
  cleanup: async () => {},
}));

const PG_URL = process.env.AVIOOS_TEST_POSTGRES?.trim() ?? "";

describe.skipIf(!PG_URL)("SH22 A50 PostgreSQL parity", () => {
  defineA50ParitySuite("PostgreSQL", async () => {
    const dbName = `atom_r1_${randomBytes(6).toString("hex")}`;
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
        const drop = new SQL(parsePostgresUrl(PG_URL));
        try {
          await drop.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}' AND pid <> pg_backend_pid()`);
          await drop.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`);
        } finally {
          await drop.close();
        }
      },
    };
  });
});
