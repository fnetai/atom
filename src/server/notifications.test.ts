// AG15, DI14: macOS local notification controller, profile metadata, recipient boundary,
// fixed payload (count + profile slug only), 10 s rate cap & coalescing, immediate lower & clear,
// You › Notifications switch, count+outcome-only logs, and HTTP security boundaries.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import { keepHeldCall } from "./agents/held";
import { AGENT, ownerFolderOf } from "./agents/kept";
import { writingAs, type Asker } from "./asker";
import { hashOf, keepPassword } from "./store/passwords";
import type { HelperRequest, HelperResult, NotificationPermission } from "./notifications/macos";
import {
  notificationStatePath,
  readNotificationProfileState,
  writeNotificationProfileState,
} from "./notifications/profile";
import { chance, SOURCE } from "./runs/places";
import { writeRunRoles } from "./runs/roles";
import { docOf, type Run } from "./runs/said";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { KEPT_OF_ADMINISTRATORS } from "./store/users";

const tmpRoot = mkdtempSync(join(tmpdir(), "avioos-notif-test-"));
const startedAtoms: Started[] = [];

afterAll(async () => {
  for (const a of startedAtoms) {
    try {
      await a.stop();
    } catch {
      // Already stopped.
    }
  }
  rmSync(tmpRoot, { recursive: true, force: true });
});

function createLocalProfileDir(name: string, extraSettings: Record<string, unknown> = {}): {
  profileDir: string;
  settingsPath: string;
  storePath: string;
} {
  const profileDir = join(tmpRoot, `${name}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const storePath = join(profileDir, "store.sqlite");
  const filesPath = join(profileDir, "files");
  const keyFile = join(profileDir, "store.key");
  const settingsPath = join(profileDir, "settings.json");
  writeFileSync(
    settingsPath,
    JSON.stringify({
      store: storePath,
      files: filesPath,
      key_file: keyFile,
      port: 0,
      profile_name: name,
      updates: false,
      ...extraSettings,
    }),
    { mode: 0o600 },
  );
  return { profileDir, settingsPath, storePath };
}

async function apiJson(
  origin: string,
  method: string,
  path: string,
  opts: {
    cookie?: string;
    guard?: string;
    bearer?: string;
    originHeader?: string | null;
    hostHeader?: string;
    body?: unknown;
  } = {},
): Promise<{ status: number; headers: Headers; data: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    host: opts.hostHeader ?? new URL(origin).host,
  };
  if (opts.originHeader !== null) {
    headers.origin = opts.originHeader ?? origin;
  }
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.guard) headers["x-atom-guard"] = opts.guard;
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";

  const res = await fetch(`${origin}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, headers: res.headers, data };
}

async function completeSetup(
  atom: Started,
  name: string,
  password: string,
): Promise<{ origin: string; cookie: string; guard: string; userId: Id }> {
  const origin = `http://localhost:${atom.port}`;
  const code = atom.gate.setup!.code;
  const res = await fetch(`${origin}/api/v1/setup`, {
    method: "POST",
    headers: { host: `localhost:${atom.port}`, origin, "content-type": "application/json" },
    body: JSON.stringify({ code, name, password }),
  });
  expect(res.status).toBe(201);
  const cookie = res.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
  const json = (await res.json()) as { guard: string };
  const me = await apiJson(origin, "GET", "/api/v1/me", { cookie });
  return { origin, cookie, guard: json.guard, userId: String((me.data.user as { id: string }).id) };
}

async function seedWaitingHeldCall(
  atom: Started,
  ownerId: Id,
  agentName: string,
  targetAtomId: Id,
  reason = "secret-reason-never-in-notification",
  nowMs = Date.now(),
): Promise<Id> {
  return await atom.kernel.transaction(async tx => {
    const ownerFolder = await ownerFolderOf(tx, ownerId, true);
    const existingList = (await tx.children(ownerFolder.id, { limit: 100 })).atoms;
    let agent = existingList.find(a => a.type === AGENT && a.doc.label === agentName);
    if (agent === undefined) {
      const created = await tx.create({
        parent_id: ownerFolder.id,
        doc: {
          name: "pending",
          type: AGENT,
          label: agentName,
          permissions: ["atom.get", "atom.delete"],
          holds: [{ action: "delete" }],
          made: new Date(nowMs).toISOString(),
          until: new Date(nowMs + 30 * 86_400_000).toISOString(),
        },
      });
      agent = await tx.update(created.id, { doc: { ...created.doc, name: created.id } });
    }
    const agentAsker: Asker = {
      user: ownerId,
      how: "token",
      agent: { id: agent.id, owner: ownerId },
      scope: { token: "tok", permissions: ["atom.get", "atom.delete"], atoms: null },
    };
    const notice = await keepHeldCall(
      tx,
      agentAsker,
      {
        door: "api",
        action: "delete",
        args: { id: targetAtomId },
        snapshot: { target: { id: targetAtomId, name: "SecretProjectDoc", type: "atom.note" } },
        meta: { reason, untilMs: nowMs + 86_400_000 },
      },
      nowMs,
    );
    return notice.held_call.id;
  });
}

async function seedWaitingFlowAsk(
  atom: Started,
  adminId: Id,
  targetUserId: Id,
  question = "Sensitive approval question never in notification",
  nowMs = Date.now(),
): Promise<Id> {
  return await writingAs(atom.kernel, { user: adminId, how: "session" }, async tx => {
    const adminAsker: Asker = { user: adminId, how: "session" };
    const registry = (await tx.byUrn("registry"))!;
    const scope =
      (await tx.child(registry.id, "acme")) ??
      (await tx.create({ parent_id: registry.id, doc: { name: "acme", type: "atom.folder" } }));
    const entry =
      (await tx.child(scope.id, "deploy")) ??
      (await tx.create({ parent_id: scope.id, doc: { name: "deploy", type: "atom.folder" } }));
    const digest = "a".repeat(64);
    const ver =
      (await tx.child(entry.id, "1.0.0")) ??
      (await tx.create({
        parent_id: entry.id,
        doc: { name: "1.0.0", type: "atom.version", files: { build: { digest } } },
      }));
    if ((await tx.child(entry.id, "runs:1.0.0")) === null) {
      await tx.create({
        parent_id: entry.id,
        doc: {
          name: "runs:1.0.0",
          type: "atom.mark",
          file: "index.js",
          flows: ["approve"],
        },
      });
    }
    await writeRunRoles(tx, adminAsker, entry.id, "1.0.0", { direct: true });
    const source = await tx.create({ parent_id: scope.id, doc: { name: `src-${Math.random().toString(36).slice(2, 8)}`, type: "atom.note" } });
    const runsFolder = (await tx.byUrn("runs"))!;
    const sourceFolder = await tx.create({
      parent_id: runsFolder.id,
      doc: { name: source.id, type: SOURCE },
    });
    const runId = chance();
    const run: Run = {
      id: runId,
      leg: 1,
      entry: entry.id,
      version: ver.name,
      digest,
      file: "index.js",
      flow: "approve",
      source: source.id,
      how: "trigger",
      scope: scope.id,
      params: {},
      by: adminId,
      state: "waiting",
      began: nowMs,
      ends: nowMs + 86_400_000,
      again: 0,
      for: ["approve", "reject"],
      asked_at: nowMs,
      ask: {
        of: [`user:${targetUserId}`],
        say: question,
      },
    };
    const runAtom = await tx.create({
      parent_id: sourceFolder.id,
      urn: `run/${runId}`,
      doc: { name: runId, ...docOf(run) },
    });
    return runAtom.id;
  });
}

describe("AG15: macOS local notification controller and routes", () => {
  test("profile metadata rejects symlinks and group/world-writable files and writes 0600 atomically", () => {
    const dir = join(tmpRoot, "meta-check");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    expect(readNotificationProfileState(dir)).toEqual({ owner: null, enabled: true });

    expect(writeNotificationProfileState(dir, { owner: "user123", enabled: true })).toBe(true);
    const p = notificationStatePath(dir);
    expect(lstatSync(p).mode & 0o777).toBe(0o600);
    expect(readNotificationProfileState(dir)).toEqual({ owner: "user123", enabled: true });

    // Group-writable file fails closed with unsafe=true.
    chmodSync(p, 0o660);
    expect(readNotificationProfileState(dir)).toEqual({ owner: null, enabled: false, unsafe: true });
    chmodSync(p, 0o600);

    // Non-boolean enabled fails closed with unsafe=true.
    writeFileSync(p, JSON.stringify({ owner: "user123", enabled: "yes" }), { mode: 0o600 });
    expect(readNotificationProfileState(dir)).toEqual({ owner: null, enabled: false, unsafe: true });

    // Symlink target fails closed and refuses writes.
    rmSync(p);
    const decoy = join(dir, "decoy.json");
    writeFileSync(decoy, JSON.stringify({ owner: "attacker", enabled: true }), { mode: 0o600 });
    symlinkSync(decoy, p);
    expect(readNotificationProfileState(dir)).toEqual({ owner: null, enabled: false, unsafe: true });
    expect(writeNotificationProfileState(dir, { owner: "user123", enabled: false })).toBe(false);
  });

  test("recipient boundary: non-Mac, :memory:, non-loopback origin, and missing helper are silently ineligible", async () => {
    const calls: HelperRequest[] = [];
    const runner = async (req: HelperRequest): Promise<HelperResult> => {
      calls.push(req);
      return { ok: true, status: "allowed", outcome: "ok" };
    };
    const silentLog: Log = { info: () => {}, error: () => {} };

    // 1. Linux platform -> ineligible.
    const linuxProf = createLocalProfileDir("linuxprof");
    const linuxAtom = await start(
      testSettings({ AVIOOS_SETTINGS: linuxProf.settingsPath }),
      silentLog,
      { notifications: { platform: "linux", runner } },
    );
    startedAtoms.push(linuxAtom);
    expect(linuxAtom.notifications.eligible).toBe(false);
    const linuxSetup = await completeSetup(linuxAtom, "linuxowner", "linux-pass-12345");
    const linuxGet = await apiJson(linuxSetup.origin, "GET", "/api/v1/system/notifications", { cookie: linuxSetup.cookie });
    expect(linuxGet.status).toBe(200);
    expect(linuxGet.data).toEqual({ supported: false });
    expect(linuxGet.headers.get("cache-control")).toBe("no-store");
    const linuxPost = await apiJson(linuxSetup.origin, "POST", "/api/v1/system/notifications", {
      cookie: linuxSetup.cookie,
      guard: linuxSetup.guard,
      body: { enabled: true },
    });
    expect(linuxPost.status).toBe(403);
    await linuxAtom.stop();

    // 2. :memory: store -> ineligible even on darwin.
    const memAtom = await start(
      testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_PROFILE_NAME: "memprof" }),
      silentLog,
      { notifications: { platform: "darwin", runner } },
    );
    startedAtoms.push(memAtom);
    expect(memAtom.notifications.eligible).toBe(false);
    await memAtom.stop();

    // 3. Non-loopback origin -> ineligible.
    const remoteProf = createLocalProfileDir("remoteprof", { origin: "https://avioos.example.com" });
    const remoteAtom = await start(
      testSettings({ AVIOOS_SETTINGS: remoteProf.settingsPath }),
      silentLog,
      { notifications: { platform: "darwin", runner } },
    );
    startedAtoms.push(remoteAtom);
    expect(remoteAtom.notifications.eligible).toBe(false);
    await remoteAtom.stop();

    // 4. Bare binary (no nested avioos-notify.app) without test runner -> ineligible.
    const bareProf = createLocalProfileDir("bareprof");
    const bareAtom = await start(
      testSettings({ AVIOOS_SETTINGS: bareProf.settingsPath }),
      silentLog,
      { notifications: { platform: "darwin", execPath: "/usr/local/bin/avioos" } },
    );
    startedAtoms.push(bareAtom);
    expect(bareAtom.notifications.eligible).toBe(false);
    await bareAtom.stop();

    expect(calls).toEqual([]);
  });

  test("unrecorded owner stays silent; >1 ambiguous admins refuse; legacy sole admin can opt in", async () => {
    const calls: HelperRequest[] = [];
    const runner = async (req: HelperRequest): Promise<HelperResult> => {
      calls.push(req);
      if (req.op === "status") return { ok: true, status: "not_asked", outcome: "ok" };
      if (req.op === "request") return { ok: true, status: "allowed", outcome: "ok" };
      return { ok: true, outcome: "ok" };
    };
    const silentLog: Log = { info: () => {}, error: () => {} };

    const prof = createLocalProfileDir("legacyprof");
    const atom = await start(
      testSettings({ AVIOOS_SETTINGS: prof.settingsPath }),
      silentLog,
      { notifications: { platform: "darwin", runner, rateCapMs: 5000 } },
    );
    startedAtoms.push(atom);
    const setup = await completeSetup(atom, "owner1", "owner1-pass-12345");
    // Delete notifications.json to simulate a pre-Part-4a upgraded profile with no recorded owner.
    rmSync(notificationStatePath(prof.profileDir), { force: true });
    await atom.stop();

    // Restart with no notifications.json and strictly 1 active non-root admin.
    const atom2 = await start(
      testSettings({ AVIOOS_SETTINGS: prof.settingsPath }),
      silentLog,
      { notifications: { platform: "darwin", runner, rateCapMs: 5000 } },
    );
    startedAtoms.push(atom2);
    const origin2 = `http://localhost:${atom2.port}`;
    const signIn = await fetch(`${origin2}/api/v1/sign-in/password`, {
      method: "POST",
      headers: { host: `localhost:${atom2.port}`, origin: origin2, "content-type": "application/json" },
      body: JSON.stringify({ name: "owner1", password: "owner1-pass-12345" }),
    });
    const cookie = signIn.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
    const meRes = await apiJson(origin2, "GET", "/api/v1/me", { cookie });
    const guard = String(meRes.data.guard);

    // Waiting item while owner is unrecorded -> ZERO background notifications!
    const targetAtom = await atom2.kernel.transaction(async tx => {
      const users = (await tx.byUrn("users"))!;
      return await tx.create({ parent_id: users.id, doc: { name: "doc-unrecorded", type: "atom.note" } });
    });
    await seedWaitingHeldCall(atom2, setup.userId, "UnrecordedAgent", targetAtom.id);
    await atom2.notifications.syncNow();
    expect(calls).toEqual([]);

    // Add a second active administrator -> now >1 admins with no recorded owner = ambiguous!
    await atom2.kernel.transaction(async tx => {
      const users = (await tx.byUrn("users"))!;
      const admin2 = await tx.create({ parent_id: users.id, doc: { name: "owner2", type: "atom.user" } });
      await tx.create({
        parent_id: (await tx.byUrn(KEPT_OF_ADMINISTRATORS[1]))!.id,
        doc: { name: admin2.id, type: "atom.group.member" },
      });
    });
    const ambigGet = await apiJson(origin2, "GET", "/api/v1/system/notifications", { cookie });
    expect(ambigGet.status).toBe(200);
    expect(ambigGet.data).toEqual({ supported: false });
    const ambigPost = await apiJson(origin2, "POST", "/api/v1/system/notifications", {
      cookie,
      guard,
      body: { enabled: true },
    });
    expect(ambigPost.status).toBe(403);
    expect(calls).toEqual([]);

    // Deactivate second admin -> strictly 1 active admin remains -> legacy owner sees enabled=false and can opt in!
    await atom2.kernel.transaction(async tx => {
      const users = (await tx.byUrn("users"))!;
      const admin2 = (await tx.child(users.id, "owner2"))!;
      await tx.update(admin2.id, { doc: { ...admin2.doc, off: true } });
    });
    const soleGet = await apiJson(origin2, "GET", "/api/v1/system/notifications", { cookie });
    expect(soleGet.status).toBe(200);
    expect(soleGet.data).toEqual({ supported: true, enabled: false, permission: "not_asked" });

    const enableRes = await apiJson(origin2, "POST", "/api/v1/system/notifications", {
      cookie,
      guard,
      body: { enabled: true },
    });
    expect(enableRes.status).toBe(200);
    expect(enableRes.data).toEqual({ supported: true, enabled: true, permission: "allowed" });
    expect(readNotificationProfileState(prof.profileDir)).toEqual({ owner: setup.userId, enabled: true });
    // Turning on immediately delivered the 1 waiting item!
    expect(calls.some(c => c.op === "notify" && c.count === 1 && c.profile === "legacyprof")).toBe(true);
    await atom2.stop();
  });

  test("full lifecycle: fixed payload, agents+asks combined, 10s rate cap + coalesce, immediate lower & clear, off switch, owner-only, logs, and HTTP guards", async () => {
    const calls: HelperRequest[] = [];
    const logs: string[] = [];
    let permission: NotificationPermission = "not_asked";
    let nowMs = 1_760_000_000_000;

    const runner = async (req: HelperRequest): Promise<HelperResult> => {
      calls.push(req);
      if (req.op === "status") return { ok: true, status: permission, outcome: "ok" };
      if (req.op === "request") {
        permission = "allowed";
        return { ok: true, status: "allowed", outcome: "ok" };
      }
      return { ok: true, outcome: "ok" };
    };
    const captureLog: Log = {
      info: msg => logs.push(msg),
      error: msg => logs.push(msg),
    };

    const prof = createLocalProfileDir("macwork");
    const atom = await start(
      testSettings({ AVIOOS_SETTINGS: prof.settingsPath }),
      captureLog,
      {
        notifications: {
          platform: "darwin",
          runner,
          rateCapMs: 80,
          now: () => nowMs,
        },
        flows: { now: () => nowMs },
      },
    );
    startedAtoms.push(atom);

    // DI14: zero helper spawns at startup/idle.
    expect(calls).toEqual([]);

    const owner = await completeSetup(atom, "ada", "ada-pass-12345");
    expect(readNotificationProfileState(prof.profileDir)).toEqual({ owner: owner.userId, enabled: true });

    // Create a second user ("bob") and confirm bob is NOT allowed to read/change notifications.
    const bobHash = await hashOf(atom.key, "bob-pass-12345");
    const bobId = await atom.kernel.transaction(async tx => {
      const users = (await tx.byUrn("users"))!;
      const bob = await tx.create({ parent_id: users.id, doc: { name: "bob", type: "atom.user" } });
      await keepPassword(tx, bob.id, bobHash);
      return bob.id;
    });
    const bobSignIn = await fetch(`${owner.origin}/api/v1/sign-in/password`, {
      method: "POST",
      headers: { host: `localhost:${atom.port}`, origin: owner.origin, "content-type": "application/json" },
      body: JSON.stringify({ name: "bob", password: "bob-pass-12345" }),
    });
    const bobCookie = bobSignIn.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
    const bobMe = await apiJson(owner.origin, "GET", "/api/v1/me", { cookie: bobCookie });
    const bobGuard = String(bobMe.data.guard);

    const bobGet = await apiJson(owner.origin, "GET", "/api/v1/system/notifications", { cookie: bobCookie });
    expect(bobGet.status).toBe(200);
    expect(bobGet.data).toEqual({ supported: false });
    const bobPost = await apiJson(owner.origin, "POST", "/api/v1/system/notifications", {
      cookie: bobCookie,
      guard: bobGuard,
      body: { enabled: false },
    });
    expect(bobPost.status).toBe(403);

    // Security checks: pre-auth Origin: null -> 403 on OPTIONS, GET, and POST (never ACAO: null),
    // bearer -> 401, missing guard -> 403, extra fields -> 400.
    const originNullOptions = await apiJson(owner.origin, "OPTIONS", "/api/v1/system/notifications", {
      originHeader: "null",
    });
    expect(originNullOptions.status).toBe(403);
    expect(originNullOptions.headers.get("access-control-allow-origin")).toBeNull();
    const originNullGet = await apiJson(owner.origin, "GET", "/api/v1/system/notifications", {
      cookie: owner.cookie,
      originHeader: "null",
    });
    expect(originNullGet.status).toBe(403);
    expect(originNullGet.headers.get("access-control-allow-origin")).toBeNull();
    const originNullPost = await apiJson(owner.origin, "POST", "/api/v1/system/notifications", {
      cookie: owner.cookie,
      guard: owner.guard,
      originHeader: "null",
      body: { enabled: true },
    });
    expect(originNullPost.status).toBe(403);
    expect(originNullPost.headers.get("access-control-allow-origin")).toBeNull();
    const bearerGet = await apiJson(owner.origin, "GET", "/api/v1/system/notifications", {
      bearer: "not-a-session",
    });
    expect(bearerGet.status).toBe(401);
    const missingGuardPost = await apiJson(owner.origin, "POST", "/api/v1/system/notifications", {
      cookie: owner.cookie,
      body: { enabled: true },
    });
    expect(missingGuardPost.status).toBe(403);
    const badBodyPost = await apiJson(owner.origin, "POST", "/api/v1/system/notifications", {
      cookie: owner.cookie,
      guard: owner.guard,
      body: { enabled: true, title: "injected" },
    });
    expect(badBodyPost.status).toBe(400);

    // Owner enables notifications (grants permission).
    const enable = await apiJson(owner.origin, "POST", "/api/v1/system/notifications", {
      cookie: owner.cookie,
      guard: owner.guard,
      body: { enabled: true },
    });
    expect(enable.status).toBe(200);
    expect(enable.data).toEqual({ supported: true, enabled: true, permission: "allowed" });
    expect(calls).toEqual([{ op: "request" }]);
    calls.length = 0;

    // A waiting item belonging to BOB must NOT notify owner ADA!
    const noteAtom = await atom.kernel.transaction(async tx => {
      const users = (await tx.byUrn("users"))!;
      return await tx.create({ parent_id: users.id, doc: { name: "SecretProjectDoc", type: "atom.note" } });
    });
    await seedWaitingHeldCall(atom, bobId, "BobSecretAgent", noteAtom.id, "Bob secret reason", nowMs);
    await atom.notifications.syncNow();
    expect(calls).toEqual([]);

    // 1. First waiting item for owner (agent held call) at t=0 -> delivered AUTOMATICALLY via kernel.onCommit (no syncNow!)!
    // First clear relevantPaths cache by running a syncNow at count=0 so we prove path-prefix filtering works from steady state!
    await atom.notifications.syncNow();
    expect(calls).toEqual([]);

    // Unrelated commit under userdirs must NOT trigger a notification.
    await atom.kernel.transaction(async tx => {
      const userdirs = (await tx.byUrn("userdirs"))!;
      await tx.create({ parent_id: userdirs.id, doc: { name: "unrelated-doc", type: "atom.note" } });
    });
    await new Promise(r => setTimeout(r, 20));
    expect(calls).toEqual([]);

    const held1 = await seedWaitingHeldCall(atom, owner.userId, "ConfidentialAgent", noteAtom.id, "Delete SecretProjectDoc", nowMs);
    for (let i = 0; i < 40 && calls.length === 0; i++) await new Promise(r => setTimeout(r, 10));
    expect(calls).toEqual([{ op: "notify", count: 1, profile: "macwork", silent: false }]);
    // Strict payload check: ONLY { op, count, profile, silent }.
    expect(Object.keys(calls[0]!).sort()).toEqual(["count", "op", "profile", "silent"]);
    calls.length = 0;

    // 2. Burst within rate cap: add 1 flow ask (count=2) + 1 more held call (count=3).
    // Agents + flow asks are counted TOGETHER, and rapid increases are coalesced (last count wins)!
    nowMs += 10;
    const ask1 = await seedWaitingFlowAsk(atom, owner.userId, owner.userId, "Approve production deploy?", nowMs);
    await atom.notifications.syncNow();
    expect(calls).toEqual([]); // Rate-limited!

    nowMs += 10;
    const held2 = await seedWaitingHeldCall(atom, owner.userId, "ConfidentialAgent", noteAtom.id, "Second hold", nowMs);
    await atom.notifications.syncNow();
    expect(calls).toEqual([]); // Still coalescing!

    // Advance clock past rateCapMs (80ms) and wait for timer to fire -> single coalesced delivery with count=3!
    nowMs += 100;
    await new Promise(r => setTimeout(r, 120));
    expect(calls).toEqual([{ op: "notify", count: 3, profile: "macwork", silent: false }]);
    calls.length = 0;

    // 3. Lowering update (resolve held1 and ask1 -> count drops 3 -> 1): goes out AT ONCE, silently, even within rate cap!
    nowMs += 5;
    await atom.kernel.transaction(async tx => {
      const h1 = (await tx.get(held1))!;
      await tx.update(h1.id, { doc: { ...h1.doc, state: "ended", outcome: "not_allowed" } });
      await tx.remove(ask1);
    });
    await atom.notifications.syncNow();
    expect(calls).toEqual([{ op: "notify", count: 1, profile: "macwork", silent: true }]);
    calls.length = 0;

    // 4. Last item cleared (count drops 1 -> 0): `clear` goes out AT ONCE!
    nowMs += 5;
    await atom.kernel.transaction(async tx => {
      const h2 = (await tx.get(held2))!;
      await tx.update(h2.id, { doc: { ...h2.doc, state: "ended", outcome: "not_allowed" } });
    });
    await atom.notifications.syncNow();
    expect(calls).toEqual([{ op: "clear" }]);
    calls.length = 0;

    // 5. Turn switch OFF in `You › Notifications` -> `clear-all` once, then ZERO helper spawns on
    // new waiting items, subsequent GET status checks, or repeated POST { enabled: false }!
    const disable = await apiJson(owner.origin, "POST", "/api/v1/system/notifications", {
      cookie: owner.cookie,
      guard: owner.guard,
      body: { enabled: false },
    });
    expect(disable.status).toBe(200);
    expect(disable.data).toEqual({ supported: true, enabled: false, permission: "allowed" });
    expect(calls).toEqual([{ op: "clear-all" }]);
    calls.length = 0;

    // Subsequent GET and repeated POST { enabled: false } must spawn ZERO helpers!
    const getWhileOff = await apiJson(owner.origin, "GET", "/api/v1/system/notifications", { cookie: owner.cookie });
    expect(getWhileOff.status).toBe(200);
    expect(getWhileOff.data).toEqual({ supported: true, enabled: false, permission: "allowed" });
    const disableAgain = await apiJson(owner.origin, "POST", "/api/v1/system/notifications", {
      cookie: owner.cookie,
      guard: owner.guard,
      body: { enabled: false },
    });
    expect(disableAgain.status).toBe(200);
    expect(calls).toEqual([]);

    nowMs += 200;
    await seedWaitingHeldCall(atom, owner.userId, "ConfidentialAgent", noteAtom.id, "While disabled", nowMs);
    await atom.notifications.syncNow();
    expect(calls).toEqual([]); // ZERO helper spawns while switched off!

    // 6. Log hygiene: notification log lines NEVER contain IDs, profile name, agent names, atom names, or reasons.
    const notifLogs = logs.filter(l => l.includes("macOS notification"));
    expect(notifLogs.length).toBeGreaterThanOrEqual(4);
    for (const line of notifLogs) {
      expect(line).not.toContain(owner.userId);
      expect(line).not.toContain(bobId);
      expect(line).not.toContain("macwork");
      expect(line).not.toContain("ConfidentialAgent");
      expect(line).not.toContain("SecretProjectDoc");
      expect(line).not.toContain("Approve production deploy");
      expect(line).not.toContain(held1);
      expect(line).not.toContain(held2);
    }

    await atom.stop();
  });

  test("#188: macOS request_failed / timeout / spawn_failed reverts persisted enabled=false, returns request_failed=true, and retries cleanly", async () => {
    const calls: HelperRequest[] = [];
    let failOutcome: "request_failed" | "timeout" | "spawn_failed" | null = "request_failed";
    let permission: NotificationPermission = "not_asked";

    const runner = async (req: HelperRequest): Promise<HelperResult> => {
      calls.push(req);
      if (req.op === "status") return { ok: true, status: permission, outcome: "ok" };
      if (req.op === "request") {
        if (failOutcome !== null) {
          return { ok: false, outcome: failOutcome };
        }
        permission = "allowed";
        return { ok: true, status: "allowed", outcome: "ok" };
      }
      return { ok: true, outcome: "ok" };
    };
    const silentLog: Log = { info: () => {}, error: () => {} };

    const prof = createLocalProfileDir("macfail");
    const atom = await start(testSettings({ AVIOOS_SETTINGS: prof.settingsPath }), silentLog, {
      notifications: { platform: "darwin", runner, rateCapMs: 80 },
    });
    startedAtoms.push(atom);
    const owner = await completeSetup(atom, "ada", "ada-pass-12345");

    for (const outcome of ["request_failed", "timeout", "spawn_failed"] as const) {
      failOutcome = outcome;
      const res = await apiJson(owner.origin, "POST", "/api/v1/system/notifications", {
        cookie: owner.cookie,
        guard: owner.guard,
        body: { enabled: true },
      });
      expect(res.status).toBe(200);
      expect(res.data).toEqual({
        supported: true,
        enabled: false,
        permission: "not_asked",
        request_failed: true,
      });
      // Persisted state reverted so subsequent GET stays clean and honest.
      expect(readNotificationProfileState(prof.profileDir)).toEqual({ owner: owner.userId, enabled: false });
      const getAfter = await apiJson(owner.origin, "GET", "/api/v1/system/notifications", { cookie: owner.cookie });
      expect(getAfter.status).toBe(200);
      expect(getAfter.data).toEqual({ supported: true, enabled: false, permission: "not_asked" });
    }

    // Retry after LaunchServices/usernoted recovers succeeds cleanly without request_failed!
    failOutcome = null;
    const retry = await apiJson(owner.origin, "POST", "/api/v1/system/notifications", {
      cookie: owner.cookie,
      guard: owner.guard,
      body: { enabled: true },
    });
    expect(retry.status).toBe(200);
    expect(retry.data).toEqual({ supported: true, enabled: true, permission: "allowed" });
    expect(readNotificationProfileState(prof.profileDir)).toEqual({ owner: owner.userId, enabled: true });

    await atom.stop();
  });
});
