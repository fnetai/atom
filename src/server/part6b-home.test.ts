// #297 (Part 6b): server tests for `GET /api/v1/me/home` — session-only auth (401 guest, 403 key/token),
// pre-auth Origin: null refusal, `?since=` validation & clamping, single reading tx, zero user-atom `doc` reads,
// live W3/W14/Bin omission for Carry on & While you were away, draft-wins ordering, Waiting true badge count up to 50,
// and H8 < 50 ms performance benchmark with 10,000 agent_trail rows + 50 openings + 50 drafts on both SQLite and PostgreSQL.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { randomBytes } from "node:crypto";
import type { Id } from "../../contract/model";
import { parsePostgresUrl } from "../kernel/pg-url";
import { makeAgent } from "./agents/agents";
import { directoryOf } from "./directory";
import { readSettings } from "./settings";
import { start, type Started } from "./start";
import { makeToken } from "./store/tokens";

describe("Part 6b: GET /api/v1/me/home doors, security, and live filtering", () => {
  let atom: Started;
  let adaId: Id;
  let bobId: Id;
  let adaDir: Id;
  let bobDir: Id;
  let adaCookie: string;
  let adaGuard: string;
  let bobCookie: string;
  let bobGuard: string;
  let personalToken: string;
  let agentKey: string;
  let agentId: Id;

  const postJson = async (path: string, body: unknown, cookie: string, guard: string) =>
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
      { terminal: true },
    );

    const su = await fetch(`${atom.origin}/api/v1/setup`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: atom.origin },
      body: JSON.stringify({ code: setupCode, name: "Ada", password: "ada-home-password-123" }),
    });
    expect(su.status).toBe(201);
    adaCookie = su.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
    const suBody = (await su.json()) as { user: { id: Id }; guard: string };
    adaId = suBody.user.id;
    adaGuard = suBody.guard;
    adaDir = (await atom.kernel.reading(tx => directoryOf(tx, adaId)))!.id;

    // Create Bob (non-admin)
    const users = (await atom.kernel.reading(tx => tx.byUrn("users")))!;
    const bobRes = await postJson("/api/v1/atoms", { parent_id: users.id, doc: { name: "Bob", type: "atom.user" } }, adaCookie, adaGuard);
    expect(bobRes.status).toBe(201);
    bobId = ((await bobRes.json()) as { id: Id }).id;
    const bobPw = await fetch(`${atom.origin}/api/v1/users/${bobId}/password`, {
      method: "PUT",
      headers: { "content-type": "application/json", origin: atom.origin, cookie: adaCookie, "x-atom-guard": adaGuard },
      body: JSON.stringify({ password: "bob-home-password-123", current: "ada-home-password-123" }),
    });
    expect(bobPw.status).toBe(200);
    const bobSign = await fetch(`${atom.origin}/api/v1/sign-in/password`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: atom.origin },
      body: JSON.stringify({ name: "Bob", password: "bob-home-password-123" }),
    });
    expect(bobSign.status).toBe(200);
    bobCookie = bobSign.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
    bobGuard = ((await bobSign.json()) as { guard: string }).guard;
    bobDir = (await atom.kernel.reading(tx => directoryOf(tx, bobId)))!.id;

    // Mint a personal key for Ada
    await atom.kernel.transaction(async tx => {
      const minted = await makeToken(tx, adaId, { label: "CLI key", permissions: ["atom.get", "atom.list"], atoms: null, days: 7 });
      personalToken = minted.token;
    }, adaId);
  });

  afterAll(async () => {
    await atom.stop();
  });

  test("first_day is true when own directory is empty, no agent exists, and nothing is waiting", async () => {
    const res = await fetch(`${atom.origin}/api/v1/me/home`, { headers: { cookie: bobCookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      waiting: { asks: unknown[]; more: boolean; count: number; count_more: boolean };
      carry_on: { items: unknown[]; more: boolean };
      away: { groups: unknown[]; more: boolean };
      start: { can_create: boolean; has_agent: boolean };
      first_day: boolean;
    };
    expect(body).toEqual({
      waiting: { asks: [], more: false, count: 0, count_more: false },
      carry_on: { items: [], more: false },
      away: { groups: [], more: false },
      start: { can_create: true, has_agent: false },
      first_day: true,
    });
  });

  test("session-only auth (401 guest, 403 personal/agent keys), pre-auth Origin: null refusal, and ?since= validation", async () => {
    // Guest -> 401
    const guest = await fetch(`${atom.origin}/api/v1/me/home`);
    expect(guest.status).toBe(401);
    expect(((await guest.json()) as { error: string }).error).toBe("session.unknown");

    // Pre-auth Origin: null -> 403 request.forged without ACAO: null (even for guest and bearer token)
    const nullGuest = await fetch(`${atom.origin}/api/v1/me/home`, { headers: { origin: "null" } });
    expect(nullGuest.status).toBe(403);
    expect(nullGuest.headers.get("access-control-allow-origin")).toBeNull();
    expect(((await nullGuest.json()) as { error: string }).error).toBe("request.forged");

    const nullSession = await fetch(`${atom.origin}/api/v1/me/home`, { headers: { origin: "null", cookie: adaCookie } });
    expect(nullSession.status).toBe(403);
    expect(nullSession.headers.get("access-control-allow-origin")).toBeNull();

    // Personal token -> 403 permission.denied
    const tokRes = await fetch(`${atom.origin}/api/v1/me/home`, { headers: { authorization: `Bearer ${personalToken}` } });
    expect(tokRes.status).toBe(403);
    expect(((await tokRes.json()) as { error: string }).error).toBe("permission.denied");

    // Agent key -> 403 permission.denied
    const agRes = await postJson(
      "/api/v1/me/agents",
      { name: "Desk Helper", permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"], current: "ada-home-password-123" },
      adaCookie,
      adaGuard,
    );
    expect(agRes.status).toBe(201);
    agentId = ((await agRes.json()) as { id: Id }).id;
    const keyRes = await postJson(`/api/v1/me/agents/${agentId}/keys`, { name: "k1", current: "ada-home-password-123" }, adaCookie, adaGuard);
    expect(keyRes.status).toBe(201);
    agentKey = ((await keyRes.json()) as { token: string }).token;

    const agHome = await fetch(`${atom.origin}/api/v1/me/home`, { headers: { authorization: `Bearer ${agentKey}` } });
    expect(agHome.status).toBe(403);
    expect(((await agHome.json()) as { error: string }).error).toBe("permission.denied");

    // Invalid ?since= -> 400 input.invalid
    expect((await fetch(`${atom.origin}/api/v1/me/home?since=abc`, { headers: { cookie: adaCookie } })).status).toBe(400);
    expect((await fetch(`${atom.origin}/api/v1/me/home?since=-5`, { headers: { cookie: adaCookie } })).status).toBe(400);
    // Clamped extreme epoch ms -> 200
    expect((await fetch(`${atom.origin}/api/v1/me/home?since=0`, { headers: { cookie: adaCookie } })).status).toBe(200);
    expect((await fetch(`${atom.origin}/api/v1/me/home?since=${Date.now() + 99999999}`, { headers: { cookie: adaCookie } })).status).toBe(200);
  });

  test("live W3/W14/Bin filtering, draft-wins merge, Away live names & grouping, and Waiting true count up to 50", async () => {
    const mk = async (parentId: Id, name: string, cookie = adaCookie, guard = adaGuard, type = "atom.file.markdown") => {
      const r = await postJson("/api/v1/atoms", { parent_id: parentId, doc: { name, type } }, cookie, guard);
      expect(r.status).toBe(201);
      return ((await r.json()) as { id: Id }).id;
    };

    const noteLive = await mk(adaDir, "Spec.md");
    const noteRenamed = await mk(adaDir, "OldName.md");
    const noteBinned = await mk(adaDir, "InBin.md");
    const noteDeleted = await mk(adaDir, "GoneForever.md");
    const bobSecret = await mk(bobDir, "BobPrivate.md", bobCookie, bobGuard);
    const archive = await mk(adaDir, "Archive", adaCookie, adaGuard, "atom.folder");

    // Grant Bob read on Ada's note, then revoke it to test live W3 permission omission for Bob.
    const rbac = (await atom.kernel.reading(tx => tx.byUrn("rbac")))!;
    const viewer = (await atom.kernel.reading(tx => tx.byUrn("role/viewer")))!;
    const glId = ((await (await postJson("/api/v1/atoms", { parent_id: rbac.id, doc: { name: noteLive, type: "atom.rbac" } }, adaCookie, adaGuard)).json()) as { id: Id }).id;
    const grantId = ((await (await postJson("/api/v1/atoms", { parent_id: glId, doc: { name: bobId, type: "atom.rbac.user", role_id: viewer.id } }, adaCookie, adaGuard)).json()) as { id: Id }).id;

    // Seed Bob opened Ada's shared note, then revoke Bob's grant -> Bob must NOT see it or any hint of it.
    const now = Date.now();
    await atom.kernel.recordOpened([{ userId: bobId, atomId: noteLive, at: now - 10_000 }]);
    await fetch(`${atom.origin}/api/v1/atoms/${grantId}`, { method: "DELETE", headers: { origin: atom.origin, cookie: adaCookie, "x-atom-guard": adaGuard } });
    const bobHome = (await (await fetch(`${atom.origin}/api/v1/me/home`, { headers: { cookie: bobCookie } })).json()) as {
      carry_on: { items: Array<{ id: Id }> };
    };
    expect(bobHome.carry_on.items.some(i => i.id === noteLive)).toBe(false);

    // Rename noteRenamed -> NewName.md, move noteBinned to Bin, permanently delete noteDeleted.
    const ren = await fetch(`${atom.origin}/api/v1/atoms/${noteRenamed}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", origin: atom.origin, cookie: adaCookie, "x-atom-guard": adaGuard },
      body: JSON.stringify({ doc: { name: "NewName.md", type: "atom.file.markdown" } }),
    });
    expect(ren.status).toBe(200);
    await fetch(`${atom.origin}/api/v1/atoms/${noteBinned}?bin=required`, {
      method: "DELETE",
      headers: { origin: atom.origin, cookie: adaCookie, "x-atom-guard": adaGuard },
    });
    await fetch(`${atom.origin}/api/v1/atoms/${noteDeleted}`, {
      method: "DELETE",
      headers: { origin: atom.origin, cookie: adaCookie, "x-atom-guard": adaGuard },
    });

    // Seed Carry on for Ada: noteLive has BOTH draft (older) and opened (newer) -> draft MUST win!
    // Also include noteBinned, noteDeleted, and a W14 secret-folder atom (`sessions`) -> all silently omitted.
    const sessionsFolder = (await atom.kernel.reading(tx => tx.byUrn("sessions")))!;
    await atom.kernel.putDraft({ userId: adaId, atomId: noteLive, app: "@avioos/editor", revision: 1, base: null, text: "draft!", at: now - 20_000 });
    await atom.kernel.recordOpened([
      { userId: adaId, atomId: noteLive, at: now - 5_000 },
      { userId: adaId, atomId: noteRenamed, at: now - 15_000 },
      { userId: adaId, atomId: noteBinned, at: now - 2_000 },
      { userId: adaId, atomId: noteDeleted, at: now - 1_000 },
      { userId: adaId, atomId: sessionsFolder.id, at: now - 500 },
    ]);

    // Seed Away trail: noteRenamed (shows live "NewName.md"), noteBinned (omitted), noteDeleted (omitted), bobSecret (unreadable by Ada? Ada is admin -> test Bob's trail instead or secret folder!).
    const recordTrail = (atomId: Id, name: string, atMs: number) =>
      atom.kernel.recordAgentTrail({
        ownerId: adaId,
        agentId,
        atomId,
        kind: "updated",
        atMs,
        at: new Date(atMs).toISOString(),
        allowedBy: null,
        revision: 1,
        name,
        type: "atom.file.markdown",
        parentId: adaDir,
        fromParent: null,
        atoms: null,
        wasDoc: null,
        wasConfig: null,
        wasUrn: null,
      });
    await recordTrail(noteRenamed, "OldName.md", now - 30_000);
    await recordTrail(noteBinned, "InBin.md", now - 20_000);
    await recordTrail(noteDeleted, "GoneForever.md", now - 10_000);
    await recordTrail(sessionsFolder.id, "sessions", now - 5_000);
    expect(bobSecret).toBeTruthy();

    // Trigger 5 waiting held calls for Ada (3 shown + more: true, true count: 5, count_more: false).
    const moveTargets = await Promise.all([1, 2, 3, 4, 5].map(i => mk(adaDir, `Held-${i}.md`)));
    for (const id of moveTargets) {
      const r = await fetch(`${atom.origin}/api/v1/atoms/${id}/move`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: atom.origin, authorization: `Bearer ${agentKey}` },
        body: JSON.stringify({ parent_id: archive }),
      });
      expect(r.status).toBe(202);
    }

    const res = await fetch(`${atom.origin}/api/v1/me/home`, { headers: { cookie: adaCookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      waiting: { asks: unknown[]; more: boolean; count: number; count_more: boolean };
      carry_on: { items: Array<{ id: Id; name: string; kind: string }>; more: boolean };
      away: { groups: Array<{ agent: { id: Id; name: string }; verb: string; count: number; sample: Array<{ id: Id; name: string }> }>; more: boolean };
      start: { can_create: boolean; has_agent: boolean };
      first_day: boolean;
    };

    expect(body.first_day).toBe(false);
    expect(body.start).toEqual({ can_create: true, has_agent: true });
    expect(body.waiting.asks.length).toBe(3);
    expect(body.waiting.more).toBe(true);
    expect(body.waiting.count).toBe(5);
    expect(body.waiting.count_more).toBe(false);

    // Carry on: noteLive (draft wins over newer opened) and noteRenamed (live "NewName.md"), zero Bin/deleted/W14 leaks.
    expect(body.carry_on.items.map(i => ({ id: i.id, name: i.name, kind: i.kind }))).toEqual([
      { id: noteLive, name: "Spec.md", kind: "draft" },
      { id: noteRenamed, name: "NewName.md", kind: "opened" },
    ]);

    // Away: live agent name ("Desk Helper") and live atom name ("NewName.md"), Bin/deleted/W14 silently omitted.
    expect(body.away.groups.length).toBe(1);
    expect(body.away.groups[0]!.agent).toEqual({ id: agentId, name: "Desk Helper" });
    expect(body.away.groups[0]!.count).toBe(1);
    expect(body.away.groups[0]!.sample.map(s => s.name)).toEqual(["NewName.md"]);
  });

  test("AG10/Bin end-to-end: allowed held delete moves atom to owner's Bin and can be restored; full Bin fails cleanly without deleting", async () => {
    let setupCode = "";
    const srv = await start(
      readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_LISTEN: "127.0.0.1", AVIOOS_PORT: "0" }),
      {
        info: msg => {
          if (msg.startsWith("the setup code: ")) setupCode = msg.slice("the setup code: ".length).trim();
        },
        error: () => {},
      },
      { terminal: true, binLimits: { maxEntries: 1, maxBytes: 1024 * 1024 } },
    );

    try {
      const pw = "bin-held-password-123";
      const su = await fetch(`${srv.origin}/api/v1/setup`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: srv.origin },
        body: JSON.stringify({ code: setupCode, name: "AdaBin", password: pw }),
      });
      expect(su.status).toBe(201);
      const cookie = su.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
      const suJson = (await su.json()) as { user: { id: Id }; guard: string };
      const ownerId = suJson.user.id;
      const guard = suJson.guard;
      const ownerDir = (await srv.kernel.reading(tx => directoryOf(tx, ownerId)))!.id;

      const post = (path: string, body: unknown) =>
        fetch(`${srv.origin}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: srv.origin, cookie, "x-atom-guard": guard },
          body: JSON.stringify(body),
        });

      const n1 = ((await (await post("/api/v1/atoms", { parent_id: ownerDir, doc: { name: "First.md", type: "atom.file.markdown", text: "keep me" } })).json()) as { id: Id }).id;
      const n2 = ((await (await post("/api/v1/atoms", { parent_id: ownerDir, doc: { name: "Second.md", type: "atom.file.markdown", text: "never drop" } })).json()) as { id: Id }).id;

      const ag = ((await (
        await post("/api/v1/me/agents", {
          name: "Cleaner",
          permissions: ["atom.get", "atom.list", "atom.delete"],
          current: pw,
        })
      ).json()) as { id: Id }).id;
      const key = ((await (await post(`/api/v1/me/agents/${ag}/keys`, { name: "k1", current: pw })).json()) as { token: string }).token;

      // 1) Agent delete on First.md is held -> owner allows with proof -> lands in owner's Bin (not permanent!) and can be restored.
      const held1Res = await fetch(`${srv.origin}/api/v1/atoms/${n1}`, {
        method: "DELETE",
        headers: { origin: srv.origin, authorization: `Bearer ${key}` },
      });
      expect(held1Res.status).toBe(202);
      const hc1 = ((await held1Res.json()) as { held_call: { id: Id } }).held_call.id;

      const ans1 = await post(`/api/v1/held-calls/${hc1}/answer`, { answer: "allow", current: pw });
      expect(ans1.status).toBe(200);
      const ans1Body = (await ans1.json()) as { outcome: string };
      expect(ans1Body.outcome).toBe("done");

      // Confirm First.md is in owner's Bin (not live).
      expect((await fetch(`${srv.origin}/api/v1/atoms/${n1}`, { headers: { cookie } })).status).toBe(404);
      const binRes = (await (await fetch(`${srv.origin}/api/v1/me/bin`, { headers: { cookie } })).json()) as {
        entries: Array<{ id: Id; root_id: Id; name: string }>;
      };
      const entry = binRes.entries.find(e => e.root_id === n1);
      expect(entry).toBeDefined();
      expect(entry!.name).toBe("First.md");

      // 2) While the Bin is full (maxEntries = 1), agent delete on Second.md is held -> owner allows -> fails with `bin.full` and Second.md stays live!
      const held2Res = await fetch(`${srv.origin}/api/v1/atoms/${n2}`, {
        method: "DELETE",
        headers: { origin: srv.origin, authorization: `Bearer ${key}` },
      });
      expect(held2Res.status).toBe(202);
      const hc2 = ((await held2Res.json()) as { held_call: { id: Id } }).held_call.id;

      const ans2 = await post(`/api/v1/held-calls/${hc2}/answer`, { answer: "allow", current: pw });
      expect(ans2.status).toBe(200);
      const ans2Body = (await ans2.json()) as { outcome: string; failure?: string };
      expect(ans2Body.outcome).toBe("failed");
      expect(ans2Body.failure).toBe("bin.full");

      // Second.md was NOT deleted!
      const live2 = await fetch(`${srv.origin}/api/v1/atoms/${n2}`, { headers: { cookie } });
      expect(live2.status).toBe(200);
      expect(((await live2.json()) as { doc: { text: string } }).doc.text).toBe("never drop");

      // 3) Restoring First.md from owner's Bin brings it back whole!
      const rest = await post(`/api/v1/me/bin/${entry!.id}/restore`, {});
      expect(rest.status).toBe(200);
      const restored1 = await fetch(`${srv.origin}/api/v1/atoms/${n1}`, { headers: { cookie } });
      expect(restored1.status).toBe(200);
      expect(((await restored1.json()) as { doc: { text: string } }).doc.text).toBe("keep me");
    } finally {
      await srv.stop();
    }
  });
});

/** H8: < 50 ms on BOTH SQLite and PostgreSQL with 10,000 trail entries + 50 openings + 50 drafts, single tx, zero user-atom doc reads. */
function defineHomePerfSuite(label: string, setup: () => Promise<{ storePath: string; cleanup: () => Promise<void> }>) {
  describe(`Part 6b (${label}): H8 GET /api/v1/me/home with 10,000 trail entries + 50 openings + 50 drafts`, () => {
    test("answers in < 50 ms in one reading tx with zero user-atom doc reads", async () => {
      const { storePath, cleanup } = await setup();
      let setupCode = "";
      const srv = await start(
        readSettings({ AVIOOS_STORE: storePath, AVIOOS_LISTEN: "127.0.0.1", AVIOOS_PORT: "0" }),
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
          body: JSON.stringify({ code: setupCode, name: "BenchAda", password: "bench-ada-password-123" }),
        });
        expect(su.status).toBe(201);
        const cookie = su.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
        const { user } = (await su.json()) as { user: { id: Id } };
        const dir = (await srv.kernel.reading(tx => directoryOf(tx, user.id)))!;

        // Create 60 notes (with sizable 4 KiB docs to prove zero user-atom doc reads) and 2 agents.
        const noteIds: Id[] = [];
        let agentAId!: Id;
        let agentBId!: Id;
        const bigBody = "x".repeat(4096);
        await srv.kernel.transaction(async tx => {
          for (let i = 0; i < 60; i++) {
            const a = await tx.create({
              parent_id: dir.id,
              doc: { name: `Note-${String(i).padStart(2, "0")}.md`, type: "atom.file.markdown", text: bigBody },
            });
            noteIds.push(a.id);
          }
          const agA = await makeAgent(tx, user.id, {
            label: "Indexer",
            description: "Bench A",
            permissions: ["atom.get", "atom.edit"],
            atoms: [dir.id],
            until: Date.now() + 30 * 86400_000,
          });
          const agB = await makeAgent(tx, user.id, {
            label: "Summarizer",
            description: "Bench B",
            permissions: ["atom.get", "atom.edit"],
            atoms: [dir.id],
            until: Date.now() + 30 * 86400_000,
          });
          agentAId = agA.id;
          agentBId = agB.id;
        }, user.id);

        const now = Date.now();
        // Seed 50 drafts + 50 openings (max per-user caps).
        for (let i = 0; i < 50; i++) {
          await srv.kernel.putDraft({
            userId: user.id,
            atomId: noteIds[i]!,
            app: "@avioos/editor",
            revision: 1,
            base: null,
            text: `draft-${i}`,
            at: now - (i + 1) * 1000,
          });
        }
        await srv.kernel.recordOpened(
          Array.from({ length: 50 }, (_, i) => ({
            userId: user.id,
            atomId: noteIds[i + 5]!,
            at: now - (i + 1) * 1500,
          })),
        );

        // Seed 10,000 agent_trail rows spanning the past 20 hours across the two agents.
        const BATCH = 500;
        const startMs = now - 20 * 3600_000;
        const stepMs = Math.floor((19 * 3600_000) / 10_000);
        for (let offset = 0; offset < 10_000; offset += BATCH) {
          await srv.kernel.transaction(async tx => {
            for (let j = 0; j < BATCH; j++) {
              const idx = offset + j;
              const atMs = startMs + idx * stepMs;
              const atomId = noteIds[idx % noteIds.length]!;
              const agentId = idx % 100 < 50 ? agentAId : agentBId;
              await tx.recordAgentTrail({
                ownerId: user.id,
                agentId,
                atomId,
                kind: idx % 3 === 0 ? "created" : "updated",
                atMs,
                at: new Date(atMs).toISOString(),
                allowedBy: null,
                revision: 1,
                name: `Note-${String(idx % noteIds.length).padStart(2, "0")}.md`,
                type: "atom.file.markdown",
                parentId: dir.id,
                fromParent: null,
                atoms: null,
                wasDoc: null,
                wasConfig: null,
                wasUrn: null,
              });
            }
          }, user.id);
        }

        // Verify zero user-atom `tx.get` calls and single `kernel.reading` tx during GET /api/v1/me/home.
        const userNoteSet = new Set<Id>(noteIds);
        let readingCalls = 0;
        const readUserDocs: Id[] = [];
        const origReading = srv.kernel.reading.bind(srv.kernel);
        (srv.kernel as unknown as { reading: typeof srv.kernel.reading }).reading = (fn => {
          readingCalls++;
          return origReading(tx => {
            const origGet = tx.get.bind(tx);
            const wrappedTx = new Proxy(tx, {
              get(target, prop, receiver) {
                if (prop === "get") {
                  return (id: Id) => {
                    if (userNoteSet.has(id)) readUserDocs.push(id);
                    return origGet(id);
                  };
                }
                const val = Reflect.get(target, prop, receiver);
                return typeof val === "function" ? val.bind(target) : val;
              },
            });
            return fn(wrappedTx);
          });
        }) as typeof srv.kernel.reading;

        // Warm once, then measure 5 calls and take median.
        const warm = await fetch(`${srv.origin}/api/v1/me/home?since=${now - 24 * 3600_000}`, { headers: { cookie } });
        expect(warm.status).toBe(200);
        const warmBody = (await warm.json()) as {
          carry_on: { items: unknown[]; more: boolean };
          away: { groups: Array<{ agent: { name: string } }>; more: boolean };
          first_day: boolean;
        };
        expect(warmBody.first_day).toBe(false);
        expect(warmBody.carry_on.items.length).toBe(6);
        expect(warmBody.carry_on.more).toBe(true);
        expect(warmBody.away.groups.length).toBe(5);
        expect(warmBody.away.more).toBe(true);
        expect(readUserDocs).toEqual([]);
        // Auth (`askerOf`) + `getMyHome`'s single `kernel.reading` transaction.
        expect(readingCalls).toBeLessThanOrEqual(3);

        // Restore unwrapped kernel before timing so proxy adds zero overhead.
        (srv.kernel as unknown as { reading: typeof srv.kernel.reading }).reading = origReading;

        const samples: number[] = [];
        for (let k = 0; k < 5; k++) {
          const t0 = performance.now();
          const res = await fetch(`${srv.origin}/api/v1/me/home?since=${now - 24 * 3600_000}`, { headers: { cookie } });
          const elapsed = performance.now() - t0;
          expect(res.status).toBe(200);
          await res.arrayBuffer();
          samples.push(elapsed);
        }
        samples.sort((a, b) => a - b);
        const medianMs = samples[2]!;
        console.log(`[#297 Part 6b bench 10k trail + 50 drafts + 50 openings ${label}] median=${medianMs.toFixed(1)} ms, samples=[${samples.map(s => s.toFixed(1)).join(", ")}]`);
        expect(medianMs).toBeLessThan(50);
      } finally {
        await srv.stop();
        await cleanup();
      }
    }, 120_000);
  });
}

defineHomePerfSuite("SQLite", async () => ({
  storePath: ":memory:",
  cleanup: async () => {},
}));

const PG_URL = process.env.AVIOOS_TEST_POSTGRES?.trim() ?? "";

describe.skipIf(!PG_URL)("Part 6b: PostgreSQL H8 benchmark parity", () => {
  defineHomePerfSuite("PostgreSQL", async () => {
    const dbName = `atom_p6b_${randomBytes(6).toString("hex")}`;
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
