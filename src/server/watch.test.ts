// LV1 to LV5, LV9, LV10 (the-live-updates.md): live updates over `GET /api/v1/watch`.
// Proves upgrade check order, CSWSH Origin + first-frame guard, passive `used` preservation,
// immediate local revocation & quiet-store lapse, opaque fixed-length cursors, catch-up &
// reset semantics, secret-folder exclusion, post-revocation path drop, P4/P20/P21 RBAC rules,
// registry marks (app:*, yanked:*, withdrawn:*, runs:*), multi-Atom shared SQLite, zero reads
// at idle, 1001 shutdown, and connection/rate/frame/batch/group-grant cost bounds.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import { KEEPALIVE_MS } from "./mcp/server";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { AGENT, ownerFolderOf } from "./agents/kept";
import { makeSession } from "./store/sessions";
import { makeAgentKey, makeToken } from "./store/tokens";
import { guardOf } from "./secrets";
import { HEARTBEAT_MS } from "./watch/hub";

const log: Log = { info: () => {}, error: () => {} };

interface WatchMessage {
  kind: "ready" | "changed" | "reset";
  atoms?: string[];
  subtrees?: string[];
  roots?: boolean;
  apps?: boolean;
  cursor: string;
}

class Client {
  readonly ws: WebSocket;
  readonly queue: WatchMessage[] = [];
  readonly waiters: Array<(msg: WatchMessage) => void> = [];
  closed: { code: number; reason: string } | null = null;
  private closeWaiters: Array<(c: { code: number; reason: string }) => void> = [];
  readonly opened: Promise<void>;

  constructor(url: string, headers: Record<string, string>) {
    this.ws = new WebSocket(url, { headers } as unknown as string[]);
    this.opened = new Promise((resolve, reject) => {
      this.ws.onopen = () => resolve();
      this.ws.onerror = () => reject(new Error("ws error before open"));
    });
    this.ws.onmessage = event => {
      const msg = JSON.parse(String(event.data)) as WatchMessage;
      const waiter = this.waiters.shift();
      if (waiter) waiter(msg);
      else this.queue.push(msg);
    };
    this.ws.onclose = event => {
      this.closed = { code: event.code, reason: event.reason };
      for (const w of this.closeWaiters.splice(0)) w(this.closed);
    };
  }

  send(data: unknown): void {
    this.ws.send(typeof data === "string" ? data : JSON.stringify(data));
  }

  sendBytes(bytes: Uint8Array): void {
    this.ws.send(bytes);
  }

  next(timeoutMs = 2000): Promise<WatchMessage> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onMsg);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`timed out waiting for watch message after ${timeoutMs}ms`));
      }, timeoutMs);
      const onMsg = (msg: WatchMessage) => {
        clearTimeout(timer);
        resolve(msg);
      };
      this.waiters.push(onMsg);
    });
  }

  async expectNone(waitMs = 250): Promise<void> {
    if (this.queue.length > 0) throw new Error(`unexpected watch message: ${JSON.stringify(this.queue[0])}`);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onMsg);
        if (idx >= 0) this.waiters.splice(idx, 1);
        resolve();
      }, waitMs);
      const onMsg = (msg: WatchMessage) => {
        clearTimeout(timer);
        reject(new Error(`unexpected watch message: ${JSON.stringify(msg)}`));
      };
      this.waiters.push(onMsg);
    });
  }

  waitClose(timeoutMs = 2000): Promise<{ code: number; reason: string }> {
    if (this.closed) return Promise.resolve(this.closed);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ws close after ${timeoutMs}ms`)), timeoutMs);
      this.closeWaiters.push(c => {
        clearTimeout(timer);
        resolve(c);
      });
    });
  }

  close(): void {
    try {
      this.ws.close(1000);
    } catch {}
  }
}

async function createUser(atom: Started, name: string): Promise<{ id: Id; dir: Id }> {
  return atom.kernel.transaction(async k => {
    const users = (await k.byUrn("users"))!;
    const auth = (await k.child((await k.byUrn("group/authenticated"))!.id, "members"))!;
    const userdirs = (await k.byUrn("userdirs"))!;
    const rbac = (await k.byUrn("rbac"))!;
    const ownerRole = (await k.byUrn("role/owner"))!;
    const admins = (await k.byUrn("group/administrators"))!;
    const user = await k.create({ parent_id: users.id, doc: { name, type: "atom.user" } });
    await k.create({ parent_id: auth.id, doc: { name: user.id, type: "atom.group.member" } });
    const dir = await k.create({ parent_id: userdirs.id, doc: { name: user.id, type: "atom.user.directory" } });
    const list = await k.create({ parent_id: rbac.id, doc: { name: dir.id, type: "atom.rbac" } });
    await k.create({ parent_id: list.id, doc: { name: user.id, type: "atom.rbac.user", role_id: ownerRole.id } });
    await k.create({ parent_id: list.id, doc: { name: admins.id, type: "atom.rbac.group", role_id: ownerRole.id } });
    return { id: user.id, dir: dir.id };
  });
}

async function makeReaderRole(atom: Started): Promise<Id> {
  return atom.kernel.transaction(async k => {
    const roles = (await k.byUrn("roles"))!;
    const existing = await k.child(roles.id, "watch-reader");
    if (existing) return existing.id;
    const perms = (await k.byUrn("permissions"))!.id;
    const getPerm = (await k.child(perms, "atom.get"))!;
    const listPerm = (await k.child(perms, "atom.list"))!;
    const role = await k.create({ parent_id: roles.id, doc: { name: "watch-reader", type: "atom.role" } });
    await k.create({ parent_id: role.id, doc: { name: getPerm.id, type: "atom.role.permission" } });
    await k.create({ parent_id: role.id, doc: { name: listPerm.id, type: "atom.role.permission" } });
    return role.id;
  });
}

async function grant(atom: Started, targetId: Id, subjectId: Id, roleIdOrUrn: string, isGroup = false): Promise<{ listId: Id; grantId: Id }> {
  return atom.kernel.transaction(async k => {
    const rbac = (await k.byUrn("rbac"))!;
    const roleId = roleIdOrUrn.includes("/") ? (await k.byUrn(roleIdOrUrn))!.id : roleIdOrUrn;
    const admins = (await k.byUrn("group/administrators"))!;
    const ownerRole = (await k.byUrn("role/owner"))!;
    let list = await k.child(rbac.id, targetId);
    if (!list) {
      list = await k.create({ parent_id: rbac.id, doc: { name: targetId, type: "atom.rbac" } });
      await k.create({ parent_id: list.id, doc: { name: admins.id, type: "atom.rbac.group", role_id: ownerRole.id } });
    }
    const g = await k.create({
      parent_id: list.id,
      doc: { name: subjectId, type: isGroup ? "atom.rbac.group" : "atom.rbac.user", role_id: roleId },
    });
    return { listId: list.id, grantId: g.id };
  });
}

async function makeSessionFor(atom: Started, userId: Id): Promise<{ cookie: string; guard: string; sessionId: Id; digest: string }> {
  const made = await atom.kernel.transaction(tx => makeSession(tx, userId, "password"));
  const digest = made.session.urn!.slice("session/".length);
  return {
    cookie: `${atom.gate.cookie}=${made.token}`,
    guard: guardOf(atom.key, digest),
    sessionId: made.session.id,
    digest,
  };
}

async function makeTokenFor(atom: Started, userId: Id, permissions: string[], atoms: Id[] | null = null): Promise<{ token: string; id: Id }> {
  const made = await atom.kernel.transaction(tx => makeToken(tx, userId, { label: "t", permissions, atoms, days: 7 }));
  return { token: made.token, id: made.atom.id };
}

describe("live updates over GET /api/v1/watch (LV1 to LV5, LV9, LV10)", () => {
  let atom: Started;
  let now = Date.now();
  let rootId: Id;
  let alice: { id: Id; dir: Id };
  let eve: { id: Id; dir: Id };
  let bob: { id: Id; dir: Id };

  const wsUrl = () => `ws://127.0.0.1:${atom.port}/api/v1/watch`;
  const httpUrl = (path: string) => `http://127.0.0.1:${atom.port}${path}`;
  const errOf = async (res: Response) => ((await res.json()) as { error?: string }).error;

  beforeAll(async () => {
    const settings = testSettings({
      AVIOOS_STORE: ":memory:",
      AVIOOS_PORT: "0",
      AVIOOS_ORIGINS: "https://other.example",
      AVIOOS_GATEWAY_HOSTS: "site.localhost",
    });
    atom = await start(settings, log, {
      flows: { now: () => now },
      watch: { batchMs: 25, lookMs: 120, guardMs: 250 },
    });
    rootId = (await atom.kernel.byUrn("user/root"))!.id;
    alice = await createUser(atom, "alice@atom.test");
    eve = await createUser(atom, "eve@atom.test");
    bob = await createUser(atom, "bob@atom.test");
  });

  afterAll(async () => {
    await atom.stop();
  });

  test("LV1 LV2 upgrade check order, CSWSH origin & guard, token scope, and passive used preservation", async () => {
    const host = `localhost:${atom.port}`;
    const aliceSess = await makeSessionFor(atom, alice.id);
    const fullTok = await makeTokenFor(atom, alice.id, ["atom.get", "atom.list"]);
    const getOnlyTok = await makeTokenFor(atom, alice.id, ["atom.get"]);
    const listOnlyTok = await makeTokenFor(atom, alice.id, ["atom.list"]);
    const boundTok = await makeTokenFor(atom, alice.id, ["atom.get", "atom.list"], [alice.dir]);

    // Wrong Host -> 421; gateway host does not upgrade (GW3).
    const badHost = await fetch(httpUrl("/api/v1/watch"), { headers: { host: "evil.example" } });
    expect([badHost.status, await errOf(badHost)]).toEqual([421, "request.misdirected"]);
    const gwReq = await fetch(httpUrl("/api/v1/watch"), { headers: { host: `site.localhost:${atom.port}` } });
    expect(gwReq.status).toBe(404);

    // Bad forwarded -> 400 request.forwarded.
    const badFwd = await fetch(httpUrl("/api/v1/watch"), { headers: { host, "x-forwarded-for": "1.2.3.4" } });
    expect([badFwd.status, await errOf(badFwd)]).toEqual([400, "request.forwarded"]);

    // POST -> 405 with Allow: GET, HEAD; OPTIONS from AVIOOS_ORIGINS -> 204.
    const post = await fetch(httpUrl("/api/v1/watch"), { method: "POST", headers: { host } });
    expect([post.status, await errOf(post), post.headers.get("allow")]).toEqual([405, "method.unknown", "GET, HEAD"]);
    const opt = await fetch(httpUrl("/api/v1/watch"), { method: "OPTIONS", headers: { host, origin: "https://other.example" } });
    expect(opt.status).toBe(204);

    // Origin: null refused 403 request.forged even with valid token or session.
    const nullOrigin = await fetch(httpUrl("/api/v1/watch"), { headers: { host, origin: "null", authorization: `Bearer ${fullTok.token}` } });
    expect([nullOrigin.status, await errOf(nullOrigin)]).toEqual([403, "request.forged"]);

    // Unknown session -> 401 clearing cookie; unknown token -> 401.
    const unkSess = await fetch(httpUrl("/api/v1/watch"), { headers: { host, origin: atom.origin, cookie: `${atom.gate.cookie}=not-a-valid-session-token` } });
    expect([unkSess.status, await errOf(unkSess)]).toEqual([401, "session.unknown"]);
    expect(unkSess.headers.get("set-cookie")).toContain("Max-Age=0");
    const unkTok = await fetch(httpUrl("/api/v1/watch"), { headers: { host, authorization: "Bearer atom_bad" } });
    expect([unkTok.status, await errOf(unkTok)]).toEqual([401, "token.unknown"]);

    // Session Origin checks: missing Origin or AVIOOS_ORIGINS origin refused 403 request.forged.
    const noOrigin = await fetch(httpUrl("/api/v1/watch"), { headers: { host, cookie: aliceSess.cookie } });
    expect([noOrigin.status, await errOf(noOrigin)]).toEqual([403, "request.forged"]);
    const otherOrigin = await fetch(httpUrl("/api/v1/watch"), { headers: { host, origin: "https://other.example", cookie: aliceSess.cookie } });
    expect([otherOrigin.status, await errOf(otherOrigin)]).toEqual([403, "request.forged"]);

    // Bearer token with unallowed Origin -> 403 request.forged.
    const badTokOrigin = await fetch(httpUrl("/api/v1/watch"), { headers: { host, origin: "https://evil.example", authorization: `Bearer ${fullTok.token}` } });
    expect([badTokOrigin.status, await errOf(badTokOrigin)]).toEqual([403, "request.forged"]);

    // Permissions: guest, bound token, missing atom.get -> atom.get; missing atom.list -> atom.list.
    const guestReq = await fetch(httpUrl("/api/v1/watch"), { headers: { host } });
    expect([guestReq.status, await guestReq.json()]).toEqual([403, { error: "permission.denied", permission: "atom.get" }]);
    const boundReq = await fetch(httpUrl("/api/v1/watch"), { headers: { host, authorization: `Bearer ${boundTok.token}` } });
    expect([boundReq.status, await boundReq.json()]).toEqual([403, { error: "permission.denied", permission: "atom.get" }]);
    const listOnlyReq = await fetch(httpUrl("/api/v1/watch"), { headers: { host, authorization: `Bearer ${listOnlyTok.token}` } });
    expect([listOnlyReq.status, await listOnlyReq.json()]).toEqual([403, { error: "permission.denied", permission: "atom.get" }]);
    const getOnlyReq = await fetch(httpUrl("/api/v1/watch"), { headers: { host, authorization: `Bearer ${getOnlyTok.token}` } });
    expect([getOnlyReq.status, await getOnlyReq.json()]).toEqual([403, { error: "permission.denied", permission: "atom.list" }]);

    // Plain GET and HEAD without Upgrade -> 400 input.invalid.
    const plainGet = await fetch(httpUrl("/api/v1/watch"), { headers: { host, origin: atom.origin, cookie: aliceSess.cookie } });
    expect([plainGet.status, await errOf(plainGet)]).toEqual([400, "input.invalid"]);
    const headReq = await fetch(httpUrl("/api/v1/watch"), { method: "HEAD", headers: { host, origin: atom.origin, cookie: aliceSess.cookie } });
    expect(headReq.status).toBe(400);

    // Session guard checks: wrong guard, binary first frame, malformed JSON, timeout -> 4403.
    const wrongGuard = new Client(wsUrl(), { host, origin: atom.origin, cookie: aliceSess.cookie });
    await wrongGuard.opened;
    wrongGuard.send({ guard: "wrong", watch: {} });
    expect((await wrongGuard.waitClose()).code).toBe(4403);

    const binFirst = new Client(wsUrl(), { host, origin: atom.origin, cookie: aliceSess.cookie });
    await binFirst.opened;
    binFirst.sendBytes(new Uint8Array([1, 2, 3]));
    expect((await binFirst.waitClose()).code).toBe(4403);

    const badJsonFirst = new Client(wsUrl(), { host, origin: atom.origin, cookie: aliceSess.cookie });
    await badJsonFirst.opened;
    badJsonFirst.send("{not json");
    expect((await badJsonFirst.waitClose()).code).toBe(4403);

    const timeoutGuard = new Client(wsUrl(), { host, origin: atom.origin, cookie: aliceSess.cookie });
    await timeoutGuard.opened;
    expect((await timeoutGuard.waitClose(1000)).code).toBe(4403);

    // LV2 + A30: watching and X-Atom-Passive: 1 GET never advance `session.doc.used`.
    const oldUsed = new Date(Date.now() - 5 * 60_000).toISOString();
    await atom.kernel.transaction(async tx => {
      const s = (await tx.get(aliceSess.sessionId))!;
      await tx.update(s.id, { doc: { ...s.doc, used: oldUsed } });
    });
    const passiveWatch = new Client(wsUrl(), { host, origin: atom.origin, cookie: aliceSess.cookie });
    await passiveWatch.opened;
    passiveWatch.send({ guard: aliceSess.guard, watch: { atoms: [alice.dir] } });
    expect((await passiveWatch.next()).kind).toBe("ready");
    const passiveGet = await fetch(httpUrl(`/api/v1/atoms/${alice.dir}`), { headers: { host, cookie: aliceSess.cookie, "x-atom-passive": "1" } });
    expect(passiveGet.status).toBe(200);
    expect((await atom.kernel.get(aliceSess.sessionId))!.doc.used).toBe(oldUsed);
    // Normal GET without X-Atom-Passive DOES advance `used`.
    const activeGet = await fetch(httpUrl(`/api/v1/atoms/${alice.dir}`), { headers: { host, cookie: aliceSess.cookie } });
    expect(activeGet.status).toBe(200);
    expect((await atom.kernel.get(aliceSess.sessionId))!.doc.used).not.toBe(oldUsed);
    passiveWatch.close();
    await passiveWatch.waitClose();
  });

  test("LV2 local revocation drops queued notices and closes 4401 immediately; wall-clock lapse closes 4401 on quiet store", async () => {
    const host = `localhost:${atom.port}`;
    const s1 = await makeSessionFor(atom, alice.id);
    const c1 = new Client(wsUrl(), { host, origin: atom.origin, cookie: s1.cookie });
    await c1.opened;
    c1.send({ guard: s1.guard, watch: { atoms: [alice.dir] } });
    await c1.next();

    // Queue a write, then immediately sign out before the 25 ms batch flushes: must get 4401 and no notice.
    await atom.kernel.create({ parent_id: alice.dir, doc: { name: "note-before-signout", type: "note" } });
    const out = await fetch(httpUrl("/api/v1/sign-out"), {
      method: "POST",
      headers: { host, origin: atom.origin, cookie: s1.cookie, "x-atom-guard": s1.guard },
    });
    expect(out.status).toBe(200);
    expect((await c1.waitClose()).code).toBe(4401);
    expect(c1.queue).toHaveLength(0);

    // Token ended closes 4401 immediately.
    const tok = await makeTokenFor(atom, alice.id, ["atom.get", "atom.list"]);
    const c2 = new Client(wsUrl(), { host, authorization: `Bearer ${tok.token}` });
    await c2.opened;
    c2.send({ watch: { atoms: [alice.dir] } });
    await c2.next();
    const s2 = await makeSessionFor(atom, alice.id);
    const delTok = await fetch(httpUrl(`/api/v1/me/tokens/${tok.id}`), {
      method: "DELETE",
      headers: { host, origin: atom.origin, cookie: s2.cookie, "x-atom-guard": s2.guard },
    });
    expect(delTok.status).toBe(200);
    expect((await c2.waitClose()).code).toBe(4401);

    // Wall-clock idle lapse closes 4401 on quiet store (zero writes).
    const c3 = new Client(wsUrl(), { host, origin: atom.origin, cookie: s2.cookie });
    await c3.opened;
    c3.send({ guard: s2.guard, watch: { atoms: [alice.dir] } });
    await c3.next();
    // Advance test clock past default 14-day idle_days.
    now += 15 * 24 * 60 * 60 * 1000;
    try {
      expect((await c3.waitClose(1000)).code).toBe(4401);
    } finally {
      now = Date.now();
    }
  });

  test("LV3 LV4 watch replacement, validation 4400, fixed-length opaque cursor, and after catch-up/reset", async () => {
    const host = `localhost:${atom.port}`;
    const tok = await makeTokenFor(atom, alice.id, ["atom.get", "atom.list"]);
    const c = new Client(wsUrl(), { host, authorization: `Bearer ${tok.token}` });
    await c.opened;

    const f1 = await atom.kernel.create({ parent_id: alice.dir, doc: { name: "folder-1", type: "atom.folder" } });
    const f2 = await atom.kernel.create({ parent_id: alice.dir, doc: { name: "folder-2", type: "atom.folder" } });

    // Watching nonexistent, forbidden (eve.dir), and secret folder returns normal ready and reveals nothing (W3).
    const sessionsFolder = (await atom.kernel.byUrn("sessions"))!;
    c.send({ watch: { atoms: [f1.id, "nonexistent-id", eve.dir, sessionsFolder.id] } });
    const r1 = await c.next();
    expect(r1.kind).toBe("ready");
    expect(r1.cursor).toHaveLength(51);

    // Writing to eve.dir emits nothing to alice.
    await atom.kernel.create({ parent_id: eve.dir, doc: { name: "eve-secret", type: "note" } });
    await c.expectNone(120);

    // Writing to f1 notifies f1 with no raw Change fields.
    await atom.kernel.create({ parent_id: f1.id, doc: { name: "doc-a", type: "note" } });
    const n1 = await c.next();
    expect(n1.kind).toBe("changed");
    expect(n1.atoms).toEqual([f1.id]);
    expect(Object.keys(n1).sort()).toEqual(["atoms", "cursor", "kind"]);
    expect(n1.cursor).toHaveLength(51);

    // Replacing watched set in place on the same socket stops f1 and watches f2.
    c.send({ watch: { atoms: [f2.id] } });
    const r2 = await c.next();
    expect(r2.kind).toBe("ready");
    await atom.kernel.create({ parent_id: f1.id, doc: { name: "doc-b", type: "note" } });
    await c.expectNone(120);
    const docC = await atom.kernel.create({ parent_id: f2.id, doc: { name: "doc-c", type: "note" } });
    const n2 = await c.next();
    expect(n2.kind).toBe("changed");
    expect(n2.atoms).toEqual([f2.id]);
    const savedCursor = n2.cursor;

    // Validation errors close 4400: guard on bearer token, after on second watch, >32 atoms (counted as sent), binary frame.
    c.send({ watch: { atoms: [f2.id] }, after: savedCursor });
    expect((await c.waitClose()).code).toBe(4400);

    const cBad1 = new Client(wsUrl(), { host, authorization: `Bearer ${tok.token}` });
    await cBad1.opened;
    cBad1.send({ guard: "nope", watch: {} });
    expect((await cBad1.waitClose()).code).toBe(4400);

    const cBad2 = new Client(wsUrl(), { host, authorization: `Bearer ${tok.token}` });
    await cBad2.opened;
    // 33 duplicates exceed 32 counted as sent.
    cBad2.send({ watch: { atoms: Array.from({ length: 33 }, () => f2.id) } });
    expect((await cBad2.waitClose()).code).toBe(4400);

    const cBad3 = new Client(wsUrl(), { host, authorization: `Bearer ${tok.token}` });
    await cBad3.opened;
    cBad3.sendBytes(new Uint8Array([9, 9]));
    expect((await cBad3.waitClose()).code).toBe(4400);

    // Reconnect with `after` catches up to changes made while disconnected.
    await atom.kernel.update(docC.id, { doc: { name: "doc-c-edited", type: "note" } });
    const cCatch = new Client(wsUrl(), { host, authorization: `Bearer ${tok.token}` });
    await cCatch.opened;
    cCatch.send({ watch: { atoms: [f2.id, docC.id] }, after: savedCursor });
    const caught = await cCatch.next();
    expect(caught.kind).toBe("changed");
    expect(caught.atoms?.sort()).toEqual([docC.id, f2.id].sort());
    const afterCaught = caught.cursor;
    cCatch.close();
    await cCatch.waitClose();

    // Reconnect with `after` when watched atom was removed while disconnected -> `reset`.
    await atom.kernel.remove(docC.id);
    const cRemoved = new Client(wsUrl(), { host, authorization: `Bearer ${tok.token}` });
    await cRemoved.opened;
    cRemoved.send({ watch: { atoms: [docC.id] }, after: afterCaught });
    expect((await cRemoved.next()).kind).toBe("reset");
    cRemoved.close();
    await cRemoved.waitClose();

    // Reconnect with tampered cursor or another user's cursor -> `reset` (never an error).
    const cTamper = new Client(wsUrl(), { host, authorization: `Bearer ${tok.token}` });
    await cTamper.opened;
    cTamper.send({ watch: { atoms: [f2.id] }, after: "tampered-cursor" });
    expect((await cTamper.next()).kind).toBe("reset");
    cTamper.close();
    await cTamper.waitClose();

    const eveTok = await makeTokenFor(atom, eve.id, ["atom.get", "atom.list"]);
    const cCrossUser = new Client(wsUrl(), { host, authorization: `Bearer ${eveTok.token}` });
    await cCrossUser.opened;
    cCrossUser.send({ watch: { atoms: [eve.dir] }, after: afterCaught });
    expect((await cCrossUser.next()).kind).toBe("reset");
    cCrossUser.close();
    await cCrossUser.waitClose();
  });

  test("LV5 secret folders, hidden children, post-revocation wiretap drop, P4 ancestor RBAC isolation, groups, roles, and registry marks", async () => {
    const host = `localhost:${atom.port}`;
    const rootSess = await makeSessionFor(atom, rootId);
    const eveTok = await makeTokenFor(atom, eve.id, ["atom.get", "atom.list"]);
    const bobTok = await makeTokenFor(atom, bob.id, ["atom.get", "atom.list"]);

    // Secret folder writes emit nothing even to root administrator.
    const adminC = new Client(wsUrl(), { host, origin: atom.origin, cookie: rootSess.cookie });
    await adminC.opened;
    const sessionsFolder = (await atom.kernel.byUrn("sessions"))!;
    adminC.send({ guard: rootSess.guard, watch: { atoms: [sessionsFolder.id], subtrees: [(await atom.kernel.byUrn("system"))!.id], roots: true } });
    await adminC.next();
    await makeSessionFor(atom, bob.id);
    await adminC.expectNone(120);
    adminC.close();
    await adminC.waitClose();

    // Shared folder `shared` inside alice.dir with a hidden subfolder `secretSub` (own closing grant list).
    const readerRole = await makeReaderRole(atom);
    const shared = await atom.kernel.create({ parent_id: alice.dir, doc: { name: "shared-proj", type: "atom.folder" } });
    const { grantId: eveGrant } = await grant(atom, shared.id, eve.id, readerRole);
    const secretSub = await atom.kernel.create({ parent_id: shared.id, doc: { name: "hr-secret", type: "atom.folder" } });
    await grant(atom, secretSub.id, alice.id, "role/owner"); // Closing list excludes Eve (P4).

    const eveC = new Client(wsUrl(), { host, authorization: `Bearer ${eveTok.token}` });
    await eveC.opened;
    eveC.send({ watch: { atoms: [shared.id], subtrees: [shared.id] } });
    await eveC.next();

    // Create, update, deep-remove inside hidden `secretSub`, and move `secretSub` out (own closing list) -> ZERO notices to Eve!
    const deep = await atom.kernel.create({ parent_id: secretSub.id, doc: { name: "layoffs", type: "note" } });
    await atom.kernel.update(deep.id, { doc: { name: "layoffs-2", type: "note" } });
    await atom.kernel.remove(deep.id);
    // Granting Bob inside already-closed secretSub -> ZERO notices to Eve!
    await grant(atom, secretSub.id, bob.id, readerRole);
    // Moving already-closed secretSub out of shared -> ZERO notices to Eve!
    await atom.kernel.move(secretSub.id, alice.dir);
    await eveC.expectNone(150);

    // Visible child moved out of `shared` to alice's private folder notifies `shared` (never destination).
    const vis = await atom.kernel.create({ parent_id: shared.id, doc: { name: "public-doc", type: "note" } });
    expect((await eveC.next()).atoms).toEqual([shared.id]);
    await atom.kernel.move(vis.id, alice.dir);
    const moveNotice = await eveC.next();
    expect(moveNotice.atoms).toEqual([shared.id]);
    expect(JSON.stringify(moveNotice)).not.toContain(alice.dir);

    // Ancestor RBAC isolation across P4 closing grant list: Alice edits rbac/<alice.dir> for Bob -> ZERO notices to Eve!
    await grant(atom, alice.dir, bob.id, readerRole);
    await eveC.expectNone(150);

    // Post-revocation wiretap prevention: revoke Eve's grant on `shared` -> Eve gets 1 final notice and her path is dropped.
    await atom.kernel.remove(eveGrant);
    const revNotice = await eveC.next();
    expect(revNotice.atoms).toContain(shared.id);
    // Eve stays connected without re-watching. Further RBAC edits, moves, and removal of `shared` emit NOTHING to Eve!
    await grant(atom, shared.id, bob.id, "role/owner");
    const otherParent = await atom.kernel.create({ parent_id: alice.dir, doc: { name: "moved-dest", type: "atom.folder" } });
    await atom.kernel.move(shared.id, otherParent.id);
    await atom.kernel.remove(shared.id);
    await eveC.expectNone(150);
    eveC.close();
    await eveC.waitClose();

    // Groups: adding/removing Eve resets Eve alone, not Bob!
    const groups = (await atom.kernel.byUrn("groups"))!;
    const team = await atom.kernel.create({ parent_id: groups.id, doc: { name: "team-x", type: "atom.group" } });
    const members = await atom.kernel.create({ parent_id: team.id, doc: { name: "members", type: "atom.group.member.folder" } });
    const eveG = new Client(wsUrl(), { host, authorization: `Bearer ${eveTok.token}` });
    const bobG = new Client(wsUrl(), { host, authorization: `Bearer ${bobTok.token}` });
    await Promise.all([eveG.opened, bobG.opened]);
    eveG.send({ watch: { atoms: [eve.dir] } });
    bobG.send({ watch: { atoms: [bob.dir] } });
    await Promise.all([eveG.next(), bobG.next()]);
    await atom.kernel.create({ parent_id: members.id, doc: { name: eve.id, type: "atom.group.member" } });
    expect((await eveG.next()).kind).toBe("reset");
    await bobG.expectNone(150);
    eveG.close();
    bobG.close();
    await Promise.all([eveG.waitClose(), bobG.waitClose()]);

    // Registry marks (`app:*`, `yanked:*`, `withdrawn:*`, `runs:*`) for Apps and Sites (GW14).
    const reg = (await atom.kernel.byUrn("registry"))!;
    const gw = (await atom.kernel.byUrn("gateway"))!;
    const scope = await atom.kernel.create({ parent_id: reg.id, doc: { name: "@acme", type: "registry.scope" } });
    const entry = await atom.kernel.create({ parent_id: scope.id, doc: { name: "shop", type: "registry.entry" } });
    await grant(atom, entry.id, bob.id, readerRole); // Bob can get entry; Eve cannot!
    const hostAtom = await atom.kernel.create({ parent_id: gw.id, doc: { name: "site.localhost", type: "gateway.host" } });
    await atom.kernel.create({
      parent_id: hostAtom.id,
      doc: { name: "app", type: "gateway.address", serves: { files: { of: "@acme/shop", version: "^1.0.0" } } },
    });
    await grant(atom, hostAtom.id, bob.id, readerRole);
    await grant(atom, hostAtom.id, eve.id, readerRole); // Eve can get host, NOT entry (GW14)!

    const bobReg = new Client(wsUrl(), { host, authorization: `Bearer ${bobTok.token}` });
    const eveReg = new Client(wsUrl(), { host, authorization: `Bearer ${eveTok.token}` });
    await Promise.all([bobReg.opened, eveReg.opened]);
    bobReg.send({ watch: { apps: true, subtrees: [hostAtom.id] } });
    eveReg.send({ watch: { apps: true, subtrees: [hostAtom.id] } });
    await Promise.all([bobReg.next(), eveReg.next()]);

    // Publishing `yanked:1.0.0` notifies Bob (apps + host subtree) and emits NOTHING to Eve!
    await atom.kernel.create({ parent_id: entry.id, doc: { name: "yanked:1.0.0", type: "registry.mark" } });
    const bobNotice = await bobReg.next();
    expect(bobNotice.kind).toBe("changed");
    expect(bobNotice.apps).toBe(true);
    expect(bobNotice.subtrees).toEqual([hostAtom.id]);
    await eveReg.expectNone(150);

    // `app:1.0.0` notifies Bob (`apps: true`) and not Eve.
    await atom.kernel.create({ parent_id: entry.id, doc: { name: "app:1.0.0", type: "registry.mark" } });
    const bobApp = await bobReg.next();
    expect(bobApp.apps).toBe(true);
    await eveReg.expectNone(150);

    // LV5, FL14, SH16: entry-level `builtin:disabled` mark alone (without touching `app:*`) notifies Bob (`apps: true`) and not Eve.
    const disabledMark = await atom.kernel.create({ parent_id: entry.id, doc: { name: "builtin:disabled", type: "registry.mark", disabled: true } });
    const bobDisabled = await bobReg.next();
    expect(bobDisabled.apps).toBe(true);
    await eveReg.expectNone(150);
    await atom.kernel.remove(disabledMark.id);
    const bobReenabled = await bobReg.next();
    expect(bobReenabled.apps).toBe(true);
    await eveReg.expectNone(150);

    bobReg.close();
    eveReg.close();
    await Promise.all([bobReg.waitClose(), eveReg.waitClose()]);

    // Additional LV5 edge cases: private root grant-list creation emits nothing to roots:true;
    // renamed grant (`was.name`) notifies revoked user; `roles` change resets non-empty watcher only;
    // `doc.system: false -> true` drops non-admin path; `My Atoms` rename notifies owner's `roots: true`.
    const emptyWatcher = new Client(wsUrl(), { host, authorization: `Bearer ${eveTok.token}` });
    const rootsWatcher = new Client(wsUrl(), { host, authorization: `Bearer ${eveTok.token}` });
    await Promise.all([emptyWatcher.opened, rootsWatcher.opened]);
    emptyWatcher.send({ watch: {} });
    rootsWatcher.send({ watch: { roots: true } });
    await Promise.all([emptyWatcher.next(), rootsWatcher.next()]);

    // Unshared root created + private grant list created -> Eve (roots: true) gets NOTHING!
    const privRoot = await atom.kernel.create({ parent_id: null, doc: { name: "priv-root", type: "atom.folder" } });
    await grant(atom, privRoot.id, bob.id, readerRole);
    await rootsWatcher.expectNone(150);

    // Granting Eve on privRoot notifies Eve's roots:true; renaming that grant to Alice notifies Eve's roots:true (was.name).
    const { grantId: eveRootGrant } = await grant(atom, privRoot.id, eve.id, readerRole);
    expect((await rootsWatcher.next()).roots).toBe(true);
    const oldGrantAtom = (await atom.kernel.get(eveRootGrant))!;
    await atom.kernel.update(eveRootGrant, { doc: { ...oldGrantAtom.doc, name: alice.id } });
    expect((await rootsWatcher.next()).roots).toBe(true);

    // Roles change resets rootsWatcher (non-empty) and skips emptyWatcher (`watch: {}`).
    const extraRole = await atom.kernel.create({ parent_id: (await atom.kernel.byUrn("roles"))!.id, doc: { name: "temp-role", type: "atom.role" } });
    expect((await rootsWatcher.next()).kind).toBe("reset");
    await emptyWatcher.expectNone(120);
    await atom.kernel.remove(extraRole.id);
    expect((await rootsWatcher.next()).kind).toBe("reset");

    // Flipping `system: false -> true` on an atom watched by non-admin notifies once and drops path (P18).
    const flipAtom = await atom.kernel.create({ parent_id: eve.dir, doc: { name: "flip-me", type: "note" } });
    const flipC = new Client(wsUrl(), { host, authorization: `Bearer ${eveTok.token}` });
    await flipC.opened;
    flipC.send({ watch: { atoms: [flipAtom.id] } });
    await flipC.next();
    await atom.kernel.update(flipAtom.id, { doc: { name: "flip-me", type: "note", system: true } });
    expect((await flipC.next()).atoms).toEqual([flipAtom.id]);
    // Further edits on the now-system atom emit NOTHING to Eve's non-system token.
    await atom.kernel.update(flipAtom.id, { doc: { name: "flip-me-2", type: "note", system: true } });
    await flipC.expectNone(150);

    emptyWatcher.close();
    rootsWatcher.close();
    flipC.close();
    await Promise.all([emptyWatcher.waitClose(), rootsWatcher.waitClose(), flipC.waitClose()]);
  });

  test("LV9 zero store reads at idle, two Atoms sharing one SQLite store, cross-Atom cursor, and 1001 stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atom-watch-two-"));
    const storePath = join(dir, "atom.db");
    const keyPath = join(dir, "atom.key");
    let a: Started | undefined;
    let b: Started | undefined;
    try {
      a = await start(testSettings({ AVIOOS_STORE: storePath, AVIOOS_KEY_FILE: keyPath, AVIOOS_PORT: "0" }), log, {
        watch: { batchMs: 25, lookMs: 120 },
      });
      b = await start(testSettings({ AVIOOS_STORE: storePath, AVIOOS_KEY_FILE: keyPath, AVIOOS_PORT: "0" }), log, {
        watch: { batchMs: 25, lookMs: 120 },
      });
      const u = await createUser(a, "multi@atom.test");
      const tok = await makeTokenFor(a, u.id, ["atom.get", "atom.list"]);

      // Zero live-update store reads while no watcher is open on Atom B.
      const beforeReads = b.watch.readCount;
      for (let i = 0; i < 10; i++) await a.kernel.create({ parent_id: u.dir, doc: { name: `idle-${i}`, type: "note" } });
      await new Promise(r => setTimeout(r, 200));
      expect(b.watch.readCount).toBe(beforeReads);

      // Watch on Atom B, write on Atom A -> Atom B delivers notice within lookMs!
      const cB = new Client(`ws://127.0.0.1:${b.port}/api/v1/watch`, {
        host: `localhost:${b.port}`,
        authorization: `Bearer ${tok.token}`,
      });
      await cB.opened;
      cB.send({ watch: { atoms: [u.dir] } });
      const readyB = await cB.next();
      expect(readyB.kind).toBe("ready");

      await a.kernel.create({ parent_id: u.dir, doc: { name: "from-atom-a", type: "note" } });
      const noticeB = await cB.next(2000);
      expect(noticeB.kind).toBe("changed");
      expect(noticeB.atoms).toEqual([u.dir]);

      // Cursor sealed by Atom B catches up on Atom A (same installation key A45).
      await a.kernel.create({ parent_id: u.dir, doc: { name: "after-b-cursor", type: "note" } });
      const cA = new Client(`ws://127.0.0.1:${a.port}/api/v1/watch`, {
        host: `localhost:${a.port}`,
        authorization: `Bearer ${tok.token}`,
      });
      await cA.opened;
      cA.send({ watch: { atoms: [u.dir] }, after: noticeB.cursor });
      const caughtA = await cA.next();
      expect(caughtA.kind).toBe("changed");
      expect(caughtA.atoms).toEqual([u.dir]);

      // Stopping Atom B closes open WebSocket with 1001 promptly.
      const closedPromise = cB.waitClose(2000);
      await b.stop();
      b = undefined;
      expect((await closedPromise).code).toBe(1001);

      cA.close();
      await cA.waitClose();
    } finally {
      await b?.stop();
      await a?.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("LV10 connection caps (including pre-guard), frame > 4 KiB 1009, watch rate 4429, 100 ms batching, and 1000-group-grant budget reset", async () => {
    const capped = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, {
      watch: { batchMs: 40, lookMs: 200, guardMs: 5000, maxConnsPerUser: 2, maxConnsTotal: 3 },
    });
    try {
      const host = `localhost:${capped.port}`;
      const u1 = await createUser(capped, "u1@atom.test");
      const u2 = await createUser(capped, "u2@atom.test");
      const s1 = await makeSessionFor(capped, u1.id);
      const t1 = await makeTokenFor(capped, u1.id, ["atom.get", "atom.list"]);
      const t2 = await makeTokenFor(capped, u2.id, ["atom.get", "atom.list"]);

      // Pre-guard socket counts toward per-user cap (max 2): 1 pre-guard + 1 token = 2, 3rd -> 429 watch.too_many!
      const preGuard = new Client(`ws://127.0.0.1:${capped.port}/api/v1/watch`, { host, origin: capped.origin, cookie: s1.cookie });
      const tokConn = new Client(`ws://127.0.0.1:${capped.port}/api/v1/watch`, { host, authorization: `Bearer ${t1.token}` });
      await Promise.all([preGuard.opened, tokConn.opened]);
      const third = await fetch(`http://127.0.0.1:${capped.port}/api/v1/watch`, {
        headers: { host, authorization: `Bearer ${t1.token}`, upgrade: "websocket", connection: "Upgrade", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" },
      });
      expect(third.status).toBe(429);
      expect(third.headers.get("retry-after")).toBe("5");
      expect(await third.json()).toEqual({ error: "watch.too_many", wait: 5 });

      // Global cap (max 3): u2 opens 1 -> total 3, u2's 2nd -> 429 watch.too_many!
      const u2Conn = new Client(`ws://127.0.0.1:${capped.port}/api/v1/watch`, { host, authorization: `Bearer ${t2.token}` });
      await u2Conn.opened;
      const fourth = await fetch(`http://127.0.0.1:${capped.port}/api/v1/watch`, {
        headers: { host, authorization: `Bearer ${t2.token}`, upgrade: "websocket", connection: "Upgrade", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" },
      });
      expect(fourth.status).toBe(429);

      // Frame > 4 KiB closes 1009.
      u2Conn.send(JSON.stringify({ watch: { atoms: ["a".repeat(5000)] } }));
      expect((await u2Conn.waitClose()).code).toBe(1009);

      // Batching: 50 writes in one burst coalesce into one notice.
      tokConn.send({ watch: { atoms: [u1.dir] } });
      await tokConn.next();
      for (let i = 0; i < 50; i++) await capped.kernel.create({ parent_id: u1.dir, doc: { name: `burst-${i}`, type: "note" } });
      const batched = await tokConn.next();
      expect(batched.kind).toBe("changed");
      expect(batched.atoms).toEqual([u1.dir]);
      await tokConn.expectNone(120);

      // 1,000-group grant list budget (LV10, P13, P14): 2 folders with 600 group grants each -> > 1,000 group checks -> reset!
      const groupIds: Id[] = [];
      const heavyFolders: Id[] = [];
      await capped.kernel.transaction(async k => {
        const rbac = (await k.byUrn("rbac"))!;
        const viewer = (await k.byUrn("role/viewer"))!;
        const admins = (await k.byUrn("group/administrators"))!;
        const owner = (await k.byUrn("role/owner"))!;
        const gFolder = await k.create({ parent_id: u1.dir, doc: { name: "fake-groups", type: "atom.folder" } });
        for (let i = 0; i < 600; i++) {
          groupIds.push((await k.create({ parent_id: gFolder.id, doc: { name: `g-${i}`, type: "atom.group" } })).id);
        }
        for (let f = 0; f < 3; f++) {
          const folder = await k.create({ parent_id: u1.dir, doc: { name: `heavy-${f}`, type: "atom.folder" } });
          heavyFolders.push(folder.id);
          const list = await k.create({ parent_id: rbac.id, doc: { name: folder.id, type: "atom.rbac" } });
          await k.create({ parent_id: list.id, doc: { name: admins.id, type: "atom.rbac.group", role_id: owner.id } });
          for (const gid of groupIds) {
            await k.create({ parent_id: list.id, doc: { name: gid, type: "atom.rbac.group", role_id: viewer.id } });
          }
        }
      });
      tokConn.send({ watch: { subtrees: [u1.dir] } });
      await tokConn.next();
      // Write a child in each of the 3 heavy folders (3 x 600 = 1,800 > 1,000 group-grant budget per conn -> reset!).
      await capped.kernel.transaction(async k => {
        for (let f = 0; f < 3; f++) await k.create({ parent_id: heavyFolders[f]!, doc: { name: `item-${f}`, type: "note" } });
      });
      const resetMsg = await tokConn.next(2000);
      expect(resetMsg.kind).toBe("reset");

      // Watch rate limit (> 20 per 10 s per connection -> 4429 with rounded wait hint 9 or 10 s).
      for (let i = 0; i < 20; i++) tokConn.send({ watch: { atoms: [u1.dir] } });
      const rateClose = await tokConn.waitClose(2000);
      expect(rateClose.code).toBe(4429);
      expect(rateClose.reason).toMatch(/^watch rate limit; wait=(9|10)$/);

      preGuard.close();
      await preGuard.waitClose();
    } finally {
      await capped.stop();
    }
  });

  test("LV10 per-user watch rate limit: sessions get wait hint, plain access tokens and agent keys hitting per-user cap get plain close reason", async () => {
    const host = `localhost:${atom.port}`;
    const wsUrl = `ws://127.0.0.1:${atom.port}/api/v1/watch`;
    const uRate = await createUser(atom, "user-rate");
    const uRateSessA = await makeSessionFor(atom, uRate.id);
    const uRateSessB = await makeSessionFor(atom, uRate.id);
    const uRatePlainTok = await makeTokenFor(atom, uRate.id, ["atom.get", "atom.list"]);
    const uRateAgentTok = await atom.kernel.transaction(async tx => {
      const agentsFolder = await ownerFolderOf(tx, uRate.id, true);
      const created = await tx.create({
        parent_id: agentsFolder.id,
        doc: {
          name: "tmp-watch-agent",
          label: "watch-agent",
          type: AGENT,
          permissions: ["atom.get", "atom.list"],
          atoms: null,
          made: new Date().toISOString(),
          until: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        },
      });
      const agent = await tx.update(created.id, { doc: { ...created.doc, name: created.id } });
      return (await makeAgentKey(tx, uRate.id, agent, {
        label: "k-watch",
        permissions: ["atom.get", "atom.list"],
        atoms: null,
        days: 7,
      })).token;
    });
    const sessA = new Client(wsUrl, { host, cookie: uRateSessA.cookie, origin: atom.origin });
    const sessB = new Client(wsUrl, { host, cookie: uRateSessB.cookie, origin: atom.origin });
    const plainTokConn = new Client(wsUrl, { host, authorization: `Bearer ${uRatePlainTok.token}` });
    const agentConn = new Client(wsUrl, { host, authorization: `Bearer ${uRateAgentTok}` });
    try {
      await sessA.opened;
      sessA.send({ guard: uRateSessA.guard, watch: { atoms: [uRate.dir] } });
      await sessA.next();
      for (let i = 0; i < 15; i++) {
        sessA.send({ watch: { atoms: [uRate.dir] } });
        await sessA.next();
      }
      // 16 watches spent by sessA; send 14 from sessB (= 30 total for uRate).
      await sessB.opened;
      sessB.send({ guard: uRateSessB.guard, watch: { atoms: [uRate.dir] } });
      await sessB.next();
      for (let i = 0; i < 13; i++) {
        sessB.send({ watch: { atoms: [uRate.dir] } });
        await sessB.next();
      }
      // Plain personal access token hitting per-user-only cap gets NO `wait=` hint.
      await plainTokConn.opened;
      plainTokConn.send({ watch: { atoms: [uRate.dir] } });
      const plainClose = await plainTokConn.waitClose(2000);
      expect(plainClose.code).toBe(4429);
      expect(plainClose.reason).toBe("watch rate limit");
      // Unscoped agent key hitting per-user-only cap gets NO `wait=` hint.
      await agentConn.opened;
      agentConn.send({ watch: { atoms: [uRate.dir] } });
      const agentClose = await agentConn.waitClose(2000);
      expect(agentClose.code).toBe(4429);
      expect(agentClose.reason).toBe("watch rate limit");
      // Session hitting per-user cap right after filling it DOES get `wait=(9|10)`.
      sessB.send({ watch: { atoms: [uRate.dir] } });
      const humanUserClose = await sessB.waitClose(2000);
      expect(humanUserClose.code).toBe(4429);
      expect(humanUserClose.reason).toMatch(/^watch rate limit; wait=(9|10)$/);
    } finally {
      sessA.close();
      await sessA.waitClose().catch(() => {});
      sessB.close();
      await sessB.waitClose().catch(() => {});
      plainTokConn.close();
      await plainTokConn.waitClose().catch(() => {});
      agentConn.close();
      await agentConn.waitClose().catch(() => {});
    }
  });

  test("LV1-LV5 LV9 LV10 regression proofs: savepoint rollback, app-token Origin:null, A43, system:true & registry RBAC isolation, My Atoms, direct rbac/groups, >200 versions marker loss, F4 flow writer, 1->0 idle, and upgrade rate limit", async () => {
    const host = `localhost:${atom.port}`;
    const readerRole = await makeReaderRole(atom);
    const aliceSess = await makeSessionFor(atom, alice.id);
    const eveTok = await makeTokenFor(atom, eve.id, ["atom.get", "atom.list"]);
    const bobTok = await makeTokenFor(atom, bob.id, ["atom.get", "atom.list"]);
    const rootSess = await makeSessionFor(atom, rootId);

    // 1. Nested savepoint rollback must NOT fire kernel.onCommit.
    let commits = 0;
    const unsub = atom.kernel.onCommit(() => {
      commits++;
    });
    try {
      await atom.kernel.transaction(async tx => {
        try {
          await tx.transaction(async inner => {
            await inner.create({ parent_id: alice.dir, doc: { name: "rolled-back", type: "note" } });
            throw new Error("rollback inner");
          });
        } catch {
          // Outer commits with zero changes.
        }
      });
      expect(commits).toBe(0);
    } finally {
      unsub();
    }

    // 2. Origin: null with a real app token is refused 403 request.forged BEFORE auth and sets NO ACAO: null.
    const appTok = await atom.kernel.transaction(async tx => {
      const made = await makeToken(tx, alice.id, { label: "app", permissions: ["atom.get", "atom.list"], atoms: [alice.dir], days: 1 });
      await tx.update(made.atom.id, { doc: { ...made.atom.doc, app: "fake-app-mark", place: alice.dir, session: aliceSess.digest } });
      return made.token;
    });
    const appNull = await fetch(httpUrl("/api/v1/watch"), {
      headers: { host, origin: "null", authorization: `Bearer ${appTok}` },
    });
    expect([appNull.status, await errOf(appNull), appNull.headers.get("access-control-allow-origin")]).toEqual([403, "request.forged", null]);

    // 3. Ended session clears cookie (401); ended token returns 401; non-GET with X-Atom-Passive: 1 still advances `used`.
    const endedSess = await makeSessionFor(atom, alice.id);
    await fetch(httpUrl("/api/v1/sign-out"), {
      method: "POST",
      headers: { host, origin: atom.origin, cookie: endedSess.cookie, "x-atom-guard": endedSess.guard },
    });
    const endedResp = await fetch(httpUrl("/api/v1/watch"), { headers: { host, origin: atom.origin, cookie: endedSess.cookie } });
    expect([endedResp.status, await errOf(endedResp)]).toEqual([401, "session.ended"]);
    expect(endedResp.headers.get("set-cookie")).toContain("Max-Age=0");

    const endedTok = await makeTokenFor(atom, alice.id, ["atom.get", "atom.list"]);
    await fetch(httpUrl(`/api/v1/me/tokens/${endedTok.id}`), {
      method: "DELETE",
      headers: { host, origin: atom.origin, cookie: aliceSess.cookie, "x-atom-guard": aliceSess.guard },
    });
    const endedTokResp = await fetch(httpUrl("/api/v1/watch"), { headers: { host, authorization: `Bearer ${endedTok.token}` } });
    expect([endedTokResp.status, await errOf(endedTokResp)]).toEqual([401, "token.ended"]);

    const oldUsed = new Date(Date.now() - 5 * 60_000).toISOString();
    await atom.kernel.transaction(async tx => {
      const s = (await tx.get(aliceSess.sessionId))!;
      await tx.update(s.id, { doc: { ...s.doc, used: oldUsed } });
    });
    const postPassive = await fetch(httpUrl("/api/v1/atoms"), {
      method: "POST",
      headers: { host, origin: atom.origin, cookie: aliceSess.cookie, "x-atom-guard": aliceSess.guard, "x-atom-passive": "1", "content-type": "application/json" },
      body: JSON.stringify({ parent_id: alice.dir, doc: { name: "non-get-passive", type: "atom.folder" } }),
    });
    expect(postPassive.status).toBe(201);
    expect((await atom.kernel.get(aliceSess.sessionId))!.doc.used).not.toBe(oldUsed);

    // 4. Multi-change transaction switching a user off + creating another atom STILL reaps 4401 immediately.
    const doomed = await createUser(atom, "doomed@atom.test");
    const doomedTok = await makeTokenFor(atom, doomed.id, ["atom.get", "atom.list"]);
    const doomedC = new Client(wsUrl(), { host, authorization: `Bearer ${doomedTok.token}` });
    await doomedC.opened;
    doomedC.send({ watch: { atoms: [doomed.dir] } });
    await doomedC.next();
    await atom.kernel.transaction(async tx => {
      const u = (await tx.get(doomed.id))!;
      await tx.update(u.id, { doc: { ...u.doc, off: true } });
      await tx.create({ parent_id: alice.dir, doc: { name: "after-off-in-same-tx", type: "note" } });
    });
    expect((await doomedC.waitClose(500)).code).toBe(4401);

    // 5. > 4 subtrees (4400) and `guard` on later session frame (4400).
    const cSub = new Client(wsUrl(), { host, origin: atom.origin, cookie: aliceSess.cookie });
    await cSub.opened;
    cSub.send({ guard: aliceSess.guard, watch: { subtrees: ["a", "b", "c", "d", "e"] } });
    expect((await cSub.waitClose()).code).toBe(4400);

    const cGuardLater = new Client(wsUrl(), { host, origin: atom.origin, cookie: aliceSess.cookie });
    await cGuardLater.opened;
    cGuardLater.send({ guard: aliceSess.guard, watch: {} });
    await cGuardLater.next();
    cGuardLater.send({ guard: aliceSess.guard, watch: {} });
    expect((await cGuardLater.waitClose()).code).toBe(4400);

    // 6. Security isolation proofs:
    //    - Updating already-`system: true` root or hidden system child leaks NOTHING to non-admin parent/subtree/roots.
    //    - Creating a private grant list under `registry` leaks NOTHING to unauthorized `apps: true` watcher.
    //    - Moving a hidden `system: true` child (no own list) or unshared root leaks NOTHING.
    //    - Simultaneous rename + `system: false -> true` flip on watched `subtrees` self notifies once & drops path.
    const shared = await atom.kernel.create({ parent_id: alice.dir, doc: { name: "iso-shared", type: "atom.folder" } });
    await grant(atom, shared.id, eve.id, readerRole);
    const sysChildNoList = await atom.kernel.create({ parent_id: shared.id, doc: { name: "sys-no-list", type: "note", system: true } });
    const unsharedRoot = await atom.kernel.create({ parent_id: null, doc: { name: "unshared-root-move", type: "atom.folder" } });
    const flipSub = await atom.kernel.create({ parent_id: shared.id, doc: { name: "flip-sub", type: "atom.folder" } });

    const eveIso = new Client(wsUrl(), { host, authorization: `Bearer ${eveTok.token}` });
    await eveIso.opened;
    eveIso.send({ watch: { atoms: [shared.id], subtrees: [shared.id, flipSub.id], roots: true, apps: true } });
    await eveIso.next();

    // Update system root & hidden system child, create private registry entry + grant list, move hidden system child & unshared root -> ZERO notices!
    const sysRoot = (await atom.kernel.byUrn("system"))!;
    await atom.kernel.update(sysRoot.id, { doc: { ...sysRoot.doc, note: "ping" } });
    await atom.kernel.update(sysChildNoList.id, { doc: { name: "sys-no-list", type: "note", system: true, v: 2 } });
    await atom.kernel.move(sysChildNoList.id, alice.dir);
    await atom.kernel.move(unsharedRoot.id, alice.dir);
    const privScope = await atom.kernel.create({ parent_id: (await atom.kernel.byUrn("registry"))!.id, doc: { name: "@priv", type: "registry.scope" } });
    const privEntry = await atom.kernel.create({ parent_id: privScope.id, doc: { name: "internal", type: "registry.entry" } });
    await grant(atom, privEntry.id, bob.id, readerRole);
    await eveIso.expectNone(150);

    // Simultaneous rename + system: true on watched `subtrees` root notifies once & drops path (no further wiretap on move).
    await atom.kernel.update(flipSub.id, { doc: { name: "flip-sub-renamed", type: "atom.folder", system: true } });
    expect((await eveIso.next()).subtrees).toContain(flipSub.id);
    await atom.kernel.move(flipSub.id, alice.dir);
    await eveIso.expectNone(150);
    eveIso.close();
    await eveIso.waitClose();

    // 7. `My Atoms` directory rename/move/remove notifies owner's `roots: true`; direct watchers of `rbac` & `groups` get notices.
    const adminDirect = new Client(wsUrl(), { host, origin: atom.origin, cookie: rootSess.cookie });
    const bobRoots = new Client(wsUrl(), { host, authorization: `Bearer ${bobTok.token}` });
    await Promise.all([adminDirect.opened, bobRoots.opened]);
    const rbacFolder = (await atom.kernel.byUrn("rbac"))!;
    const groupsFolder = (await atom.kernel.byUrn("groups"))!;
    adminDirect.send({ guard: rootSess.guard, watch: { atoms: [rbacFolder.id, groupsFolder.id] } });
    bobRoots.send({ watch: { roots: true } });
    await Promise.all([adminDirect.next(), bobRoots.next()]);
    await atom.kernel.create({ parent_id: groupsFolder.id, doc: { name: "direct-group", type: "atom.group" } });
    expect((await adminDirect.next()).atoms).toContain(groupsFolder.id);
    const tmpTarget = await atom.kernel.create({ parent_id: alice.dir, doc: { name: "rbac-direct-t", type: "note" } });
    await grant(atom, tmpTarget.id, bob.id, readerRole);
    expect((await adminDirect.next()).atoms).toContain(rbacFolder.id);
    // Rename Bob's directory away and back -> Bob's roots: true is notified.
    await atom.kernel.update(bob.dir, { doc: { name: `${bob.id}-moved`, type: "atom.user.directory" } });
    expect((await bobRoots.next()).roots).toBe(true);
    await atom.kernel.update(bob.dir, { doc: { name: bob.id, type: "atom.user.directory" } });
    expect((await bobRoots.next()).roots).toBe(true);
    adminDirect.close();
    bobRoots.close();
    await Promise.all([adminDirect.waitClose(), bobRoots.waitClose()]);

    // 8. Marker loss (`group/administrators` removal) on an entry with > 200 versions AND on a served flow address writer (F4).
    const admin2 = await createUser(atom, "admin2@atom.test");
    const adminMembers = (await atom.kernel.child((await atom.kernel.byUrn("group/administrators"))!.id, "members"))!;
    const admin2Mem = await atom.kernel.create({ parent_id: adminMembers.id, doc: { name: admin2.id, type: "atom.group.member" } });
    const reg = (await atom.kernel.byUrn("registry"))!;
    const gw = (await atom.kernel.byUrn("gateway"))!;
    const bigScope = await atom.kernel.create({ parent_id: reg.id, doc: { name: "@many", type: "registry.scope" } });
    const bigEntry = await atom.kernel.create({ parent_id: bigScope.id, doc: { name: "vers", type: "registry.entry" } });
    await grant(atom, bigEntry.id, bob.id, readerRole);
    await atom.kernel.transaction(async tx => {
      for (let i = 0; i < 205; i++) {
        await tx.create({ parent_id: bigEntry.id, doc: { name: `0.0.${String(i).padStart(3, "0")}`, type: "registry.version" } });
      }
      await tx.create({ parent_id: bigEntry.id, doc: { name: "app:0.0.001", type: "registry.mark" } });
    }, admin2.id);
    const flowHost = await atom.kernel.create({ parent_id: gw.id, doc: { name: "flow.localhost", type: "gateway.host" } });
    await atom.kernel.transaction(async tx => {
      await tx.create({
        parent_id: flowHost.id,
        doc: { name: "fn", type: "gateway.address", serves: { flow: { of: "@many/vers", version: "^0.0.1", flow: "go" } } },
      });
    }, admin2.id);
    await grant(atom, flowHost.id, bob.id, readerRole);

    const bobMarker = new Client(wsUrl(), { host, authorization: `Bearer ${bobTok.token}` });
    await bobMarker.opened;
    bobMarker.send({ watch: { apps: true, subtrees: [flowHost.id] } });
    await bobMarker.next();
    // Remove admin2 from administrators -> Bob gets BOTH `apps: true` (past 205 versions!) and `subtrees: [flowHost.id]` (F4 flow writer!).
    await atom.kernel.remove(admin2Mem.id);
    const markerNotice = await bobMarker.next();
    expect(markerNotice.kind).toBe("changed");
    expect(markerNotice.apps).toBe(true);
    expect(markerNotice.subtrees).toEqual([flowHost.id]);
    bobMarker.close();
    await bobMarker.waitClose();

    // 9. Separate Atom: A43 plain HTTP, `1 -> 0` zero store reads, `> 1000` behind & `missed` `after`, and 31st upgrade -> 429.
    const small = await start(
      testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_HOSTS: "remote.example", AVIOOS_ORIGIN: "http://remote.example", AVIOOS_FRONT: "127.0.0.1" }),
      log,
      { changesKept: 60, watch: { batchMs: 20, lookMs: 80, maxConnsPerUser: 40, maxConnsTotal: 50 } },
    );
    try {
      const u = await createUser(small, "rate@atom.test");
      const uSess = await makeSessionFor(small, u.id);
      const uTok = await makeTokenFor(small, u.id, ["atom.get", "atom.list"]);
      const sHost = `localhost:${small.port}`;

      // A43: plain HTTP session from non-loopback address (forwarded by AVIOOS_FRONT) refused 403 sign_in.way_off.
      const plainRemote = await fetch(`http://127.0.0.1:${small.port}/api/v1/watch`, {
        headers: { host: "remote.example", origin: "http://remote.example", cookie: uSess.cookie, "x-forwarded-for": "203.0.113.5" },
      });
      expect([plainRemote.status, await errOf(plainRemote)]).toEqual([403, "sign_in.way_off"]);

      // `1 -> 0` watcher close returns to zero live-update store reads.
      const cOne = new Client(`ws://127.0.0.1:${small.port}/api/v1/watch`, { host: sHost, authorization: `Bearer ${uTok.token}` });
      await cOne.opened;
      cOne.send({ watch: { atoms: [u.dir] } });
      const rInit = await cOne.next();
      cOne.close();
      await cOne.waitClose();
      const readsAfterClose = small.watch.readCount;
      // Write 70 changes (> changesKept = 60, so rInit.cursor becomes `missed: true`!) while 0 watchers are open.
      for (let i = 0; i < 70; i++) await small.kernel.create({ parent_id: u.dir, doc: { name: `missed-${i}`, type: "note" } });
      await new Promise(r => setTimeout(r, 150));
      expect(small.watch.readCount).toBe(readsAfterClose);

      // Reconnecting with `missed` cursor returns `reset`.
      const cMissed = new Client(`ws://127.0.0.1:${small.port}/api/v1/watch`, { host: sHost, authorization: `Bearer ${uTok.token}` });
      await cMissed.opened;
      cMissed.send({ watch: { atoms: [u.dir] }, after: rInit.cursor });
      expect((await cMissed.next()).kind).toBe("reset");
      cMissed.close();
      await cMissed.waitClose();

      // 31st upgrade in 10 s for one user -> 429 watch.too_many (2 already used above; open+close 28 more = 30 total).
      for (let i = 0; i < 28; i++) {
        const tmp = new Client(`ws://127.0.0.1:${small.port}/api/v1/watch`, { host: sHost, authorization: `Bearer ${uTok.token}` });
        await tmp.opened;
        tmp.close();
        await tmp.waitClose();
      }
      const thirtyFirst = await fetch(`http://127.0.0.1:${small.port}/api/v1/watch`, {
        headers: {
          host: sHost,
          authorization: `Bearer ${uTok.token}`,
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
        },
      });
      expect(thirtyFirst.status).toBe(429);
      expect(await thirtyFirst.json()).toEqual({ error: "watch.too_many", wait: 5 });
    } finally {
      await small.stop();
    }
  });

  test("CL15, DI14: <= 20 s protocol-level WebSocket pings and MCP SSE keepalives with zero timers at idle", async () => {
    expect(HEARTBEAT_MS).toBeLessThanOrEqual(20_000);
    expect(KEEPALIVE_MS).toBeLessThanOrEqual(20_000);

    const hb = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, {
      watch: { heartbeatMs: 40, lookMs: 500 },
      mcp: { keepaliveMs: 40, lookMs: 500 },
    });
    try {
      const u = await createUser(hb, "heartbeat@atom.test");
      const tok = await makeTokenFor(hb, u.id, ["atom.get", "atom.list"]);
      const hbHost = `localhost:${hb.port}`;

      // DI14: zero timers held at idle before any long-lived connection opens.
      expect(hb.watch.openCount).toBe(0);
      expect(hb.watch.timerCount).toBe(0);
      expect(hb.mcp.sseCount).toBe(0);
      expect(hb.mcp.timerCount).toBe(0);

      // 1. Raw RFC 6455 TCP client proves server sends real Ping frames (opcode 0x9) on the wire.
      let pingFrames = 0;
      const sock = createConnection({ host: "127.0.0.1", port: hb.port });
      try {
        await new Promise<void>((resolve, reject) => {
          let buf = Buffer.alloc(0);
          let upgraded = false;
          const timeout = setTimeout(() => reject(new Error(`timed out waiting for WebSocket ping frames (got ${pingFrames})`)), 3_000);
          sock.once("error", err => {
            clearTimeout(timeout);
            reject(err);
          });
          sock.on("data", chunk => {
            buf = Buffer.concat([buf, Buffer.from(chunk)]);
            if (!upgraded) {
              const headerEnd = buf.indexOf("\r\n\r\n");
              if (headerEnd === -1) return;
              const headersText = buf.subarray(0, headerEnd).toString("utf8");
              if (!headersText.startsWith("HTTP/1.1 101 ")) {
                clearTimeout(timeout);
                reject(new Error(`expected 101 upgrade, got: ${headersText.split("\r\n")[0]}`));
                return;
              }
              upgraded = true;
              buf = buf.subarray(headerEnd + 4);
            }
            // Parse unmasked server-to-client RFC 6455 frames.
            while (buf.length >= 2) {
              const b0 = buf[0]!;
              const b1 = buf[1]!;
              const opcode = b0 & 0x0f;
              let payloadLen = b1 & 0x7f;
              let offset = 2;
              if (payloadLen === 126) {
                if (buf.length < 4) break;
                payloadLen = buf.readUInt16BE(2);
                offset = 4;
              } else if (payloadLen === 127) {
                if (buf.length < 10) break;
                payloadLen = Number(buf.readBigUInt64BE(2));
                offset = 10;
              }
              if (buf.length < offset + payloadLen) break;
              const payload = buf.subarray(offset, offset + payloadLen);
              buf = buf.subarray(offset + payloadLen);
              if (opcode === 0x9) {
                pingFrames++;
                // Reply with masked Pong frame (opcode 0xA).
                const mask = Buffer.from([1, 2, 3, 4]);
                const masked = Buffer.alloc(payload.length);
                for (let i = 0; i < payload.length; i++) masked[i] = payload[i]! ^ mask[i % 4]!;
                sock.write(Buffer.concat([Buffer.from([0x8a, 0x80 | payload.length]), mask, masked]));
                if (pingFrames >= 2) {
                  clearTimeout(timeout);
                  resolve();
                }
              }
            }
          });
          sock.write(
            [
              "GET /api/v1/watch HTTP/1.1",
              `Host: ${hbHost}`,
              `Authorization: Bearer ${tok.token}`,
              "Upgrade: websocket",
              "Connection: Upgrade",
              "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
              "Sec-WebSocket-Version: 13",
              "",
              "",
            ].join("\r\n"),
          );
        });
        expect(pingFrames).toBeGreaterThanOrEqual(2);
        expect(hb.watch.pingCount).toBeGreaterThanOrEqual(2);
        expect(hb.watch.timerCount).toBeGreaterThan(0);
      } finally {
        sock.destroy();
      }

      // Wait until the server registers socket close; then verify zero timers and zero further pings at idle (DI14, LV9).
      const deadline = Date.now() + 2_000;
      while (hb.watch.openCount > 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 15));
      expect(hb.watch.openCount).toBe(0);
      expect(hb.watch.timerCount).toBe(0);
      const pingsAfterClose = hb.watch.pingCount;
      await new Promise(r => setTimeout(r, 120));
      expect(hb.watch.pingCount).toBe(pingsAfterClose);

      // 2. MCP SSE stream (`GET /mcp`) sends `: keepalive\n\n` heartbeats while open and clears timers at idle.
      const initRes = await fetch(`http://127.0.0.1:${hb.port}/mcp`, {
        method: "POST",
        headers: {
          host: hbHost,
          authorization: `Bearer ${tok.token}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }),
      });
      expect(initRes.status).toBe(200);
      const sid = initRes.headers.get("mcp-session-id")!;
      expect(hb.mcp.timerCount).toBe(0);

      const abort = new AbortController();
      const sseRes = await fetch(`http://127.0.0.1:${hb.port}/mcp`, {
        method: "GET",
        signal: abort.signal,
        headers: {
          host: hbHost,
          authorization: `Bearer ${tok.token}`,
          accept: "text/event-stream",
          "mcp-session-id": sid,
        },
      });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let sseText = "";
      try {
        const sseDeadline = Date.now() + 3_000;
        while ((sseText.match(/: keepalive\n\n/g)?.length ?? 0) < 2) {
          const remaining = sseDeadline - Date.now();
          if (remaining <= 0) break;
          const next = await Promise.race([
            reader.read(),
            new Promise<{ done: true; value: undefined }>(resolve => setTimeout(() => resolve({ done: true, value: undefined }), remaining)),
          ]);
          if (next.done || !next.value) break;
          sseText += decoder.decode(next.value, { stream: true });
        }
        expect(sseText).toContain(": ok\n\n");
        expect(sseText.match(/: keepalive\n\n/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
        expect(hb.mcp.timerCount).toBeGreaterThan(0);
      } finally {
        abort.abort();
        await reader.cancel().catch(() => {});
      }

      const mcpDeadline = Date.now() + 2_000;
      while (hb.mcp.sseCount > 0 && Date.now() < mcpDeadline) await new Promise(r => setTimeout(r, 15));
      expect(hb.mcp.sseCount).toBe(0);
      expect(hb.mcp.timerCount).toBe(0);
    } finally {
      await hb.stop();
    }
  });

  test("LV3, LV6 regression: in-place watch update preserves un-ticked and queued notices on kept targets while dropping removed targets", async () => {
    const host = `localhost:${atom.port}`;
    const tok = await makeTokenFor(atom, alice.id, ["atom.get", "atom.list"]);
    const f1 = await atom.kernel.create({ parent_id: alice.dir, doc: { name: "inplace-f1", type: "atom.folder" } });
    const f2 = await atom.kernel.create({ parent_id: alice.dir, doc: { name: "inplace-f2", type: "atom.folder" } });
    const f3 = await atom.kernel.create({ parent_id: alice.dir, doc: { name: "inplace-f3", type: "atom.folder" } });

    const c = new Client(wsUrl(), { host, authorization: `Bearer ${tok.token}` });
    await c.opened;
    try {
      // 1. Watch [f1]. Create a child in f1 and immediately (before batchMs) expand watch to [f1, f2].
      //    Must acknowledge `ready` AND still deliver `changed` for kept `f1` (never swallowed by conn.since = last).
      c.send({ watch: { atoms: [f1.id] } });
      expect((await c.next()).kind).toBe("ready");

      await atom.kernel.create({ parent_id: f1.id, doc: { name: "un-ticked-child", type: "note" } });
      c.send({ watch: { atoms: [f1.id, f2.id] } });
      const ack1 = await c.next();
      expect(ack1.kind).toBe("ready");
      const ev1 = await c.next(2000);
      expect(ev1.kind).toBe("changed");
      expect(ev1.atoms).toEqual([f1.id]);

      // 2. Write to f1, force follower tick so `f1` sits queued in `conn.pending`, then update watch to [f1, f2, f3]
      //    before flushTimer fires -> kept `f1` notice must still be delivered.
      await atom.kernel.create({ parent_id: f1.id, doc: { name: "queued-child", type: "note" } });
      await atom.watch.tickNow();
      c.send({ watch: { atoms: [f1.id, f2.id, f3.id] } });
      const ack2 = await c.next();
      expect(ack2.kind).toBe("ready");
      const ev2 = await c.next(2000);
      expect(ev2.kind).toBe("changed");
      expect(ev2.atoms).toEqual([f1.id]);

      // 3. Write to f1 and immediately replace watch with disjoint [f3] -> removed `f1` must NOT notify.
      await atom.kernel.create({ parent_id: f1.id, doc: { name: "removed-target-child", type: "note" } });
      await atom.watch.tickNow();
      c.send({ watch: { atoms: [f3.id] } });
      const ack3 = await c.next();
      expect(ack3.kind).toBe("ready");
      await c.expectNone(150);
    } finally {
      c.close();
      await c.waitClose();
    }
  });
});
