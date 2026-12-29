// SH13, SH14, SH15, LV7, MK11 (#309): pending consent + POST /api/v1/apps/keep, paired
// (consent, grants) validation, always-open refusal, 500 ms Allow guard, in-place live updates,
// Sheet Close-Watcher guard while busy, and phone stationary consent buttons.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { appGone, VIEW_GONE } from "../shell/words";
import { writingAs } from "./asker";
import { archive } from "./registry/files/testing";
import { choose } from "./apps/consent";
import { keepFrameConsent, OPEN_MS, parseFrameUrl } from "./apps/tokens";
import { digestOf } from "./secrets";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { shellOf } from "./shell/files";
import { chromeOf, clickWhen, expectFocus, holdTimers, nextFrames, openChrome, requireChromeInCi, resize, showPasswordSignIn, type Page, withoutLiveNews } from "./testing/chrome";

const chrome = chromeOf();
requireChromeInCi(chrome, "SH13: CI has no Chrome to check consent sheet rules with");

const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };
const ADMIN = { name: "admin@atom.test", password: "the administrator's consent password" };
const ALICE = { name: "alice@atom.test", password: "alice's own consent password" };
const ENTRY = "dist/app/esm/index.js";
const MODULE = `export function createApp({ container }) {
  return {
    run(props) {
      container.textContent = "opened:" + props.atom.id;
      return { dispose() {} };
    },
  };
}\n`;

let atom: Started | undefined;
let page: Page | undefined;
let origin: string;
let adminCookie = "";
let adminGuard = "";
let aliceCookie = "";
let aliceGuard = "";
let adminDir: Id;
let aliceDir: Id;
let aliceId: Id;

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 6000, label = "condition"): Promise<T> {
  const deadline = Date.now() + ms;
  let last: T;
  for (;;) {
    last = await fn();
    if (pred(last)) return last;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}; last=${JSON.stringify(last)}`);
    await Bun.sleep(30);
  }
}

async function apiReq(
  method: string,
  path: string,
  opts: { cookie?: string; guard?: string; bearer?: string; origin?: string; body?: unknown; raw?: Uint8Array } = {},
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { host: `localhost:${atom!.port}` };
  if (opts.origin !== undefined) headers.origin = opts.origin;
  else if (!opts.bearer) headers.origin = origin;
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.guard) headers["x-atom-guard"] = opts.guard;
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (opts.raw !== undefined) headers["content-type"] = "application/gzip";
  const res = await fetch(`http://127.0.0.1:${atom!.port}${path}`, {
    method,
    headers,
    body: opts.raw !== undefined ? (opts.raw as never) : opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text) };
}

const adminAsk = (method: string, path: string, body?: unknown, raw?: Uint8Array) =>
  apiReq(method, path, { cookie: adminCookie, guard: method === "GET" ? undefined : adminGuard, body, raw });

async function publishOutsideApp(scope: string, name: string, version: string, grants: string[], asks: string[] = grants, opens: string[] = ["atom"]): Promise<Id> {
  const sent = archive([{ path: `package/${ENTRY}`, content: MODULE }]);
  expect((await adminAsk("PUT", `/api/v1/registry/${scope}/${name}/files/${sent.digest}`, undefined, sent.bytes)).status).toBeLessThan(202);
  expect(
    (
      await adminAsk("PUT", `/api/v1/registry/${scope}/${name}/${version}`, {
        kind: "fnet.flow",
        doc: { app: { entry: ENTRY, opens, asks } },
        files: { build: sent.digest },
      })
    ).status,
  ).toBe(201);
  expect(
    (
      await adminAsk("PUT", `/api/v1/registry/${scope}/${name}/${version}/app`, {
        app: true,
        opens,
        grants,
        current: ADMIN.password,
      })
    ).status,
  ).toBe(200);
  const listed = (await adminAsk("GET", "/api/v1/apps")).body.apps as Array<{ id: Id; scope: string; name: string; version: string }>;
  return listed.find(a => a.scope === scope && a.name === name && a.version === version)!.id;
}

async function signInSession(creds: { name: string; password: string }): Promise<{ cookie: string; guard: string; userId: Id; directory: Id }> {
  const res = await fetch(`${origin}/api/v1/sign-in/password`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify(creds),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { guard: string };
  const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  const me = await apiReq("GET", "/api/v1/me", { cookie });
  return { cookie, guard: body.guard, userId: me.body.user.id, directory: me.body.directory };
}

async function browserSignIn(p: Page, creds: { name: string; password: string }): Promise<void> {
  await p.send("Network.clearBrowserCookies");
  await p.go(`${origin}/`);
  await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector(".sign-in"))`), Boolean, 5000, "sign-in screen");
  await showPasswordSignIn(p);
  await p.evaluate(`(() => {
    document.querySelector('input[name="name"]').value = ${JSON.stringify(creds.name)};
    document.querySelector('input[name="password"]').value = ${JSON.stringify(creds.password)};
    document.querySelector("form").requestSubmit();
  })()`);
  await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector(".shell"))`), Boolean, 5000, "signed-in shell");
}

async function consentsOf(cookie: string, appId: Id): Promise<Array<{ app: Id; place: Id | null; grants: string[] }>> {
  const me = await apiReq("GET", "/api/v1/me/apps", { cookie });
  expect(me.status).toBe(200);
  return (me.body.consents as Array<{ app: Id; place: Id | null; grants: string[] }>).filter(c => c.app === appId);
}

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, {
    watch: { batchMs: 30, lookMs: 200 },
  });
  origin = `http://localhost:${atom.port}`;
  const code = lines.findLast(line => line.startsWith("the setup code: "))!.slice("the setup code: ".length);
  expect((await fetch(`${origin}/api/v1/setup`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ code, ...ADMIN }) })).status).toBe(201);
  const a = await signInSession(ADMIN);
  adminCookie = a.cookie;
  adminGuard = a.guard;
  adminDir = a.directory;

  const usersRoot = (await atom.kernel.byUrn("users"))!.id;
  const aliceCreated = await adminAsk("POST", "/api/v1/atoms", { parent_id: usersRoot, doc: { name: ALICE.name, type: "atom.user" } });
  expect(aliceCreated.status).toBe(201);
  aliceId = aliceCreated.body.id;
  expect((await adminAsk("PUT", `/api/v1/users/${aliceId}/password`, { password: ALICE.password, current: ADMIN.password })).status).toBe(200);
  const b = await signInSession(ALICE);
  aliceCookie = b.cookie;
  aliceGuard = b.guard;
  aliceDir = b.directory;

  page = await openChrome(chrome!);
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
}, 60_000);

afterAll(async () => {
  await page?.close();
  await atom?.stop();
});

describe.skipIf(chrome === null)("pending consent and keep flow (SH13, SH14, SH15, LV7, MK11)", () => {
  test("server: paired (consent, grants) validation, pending consent, keep/leave/revocation/session/user/two-tab rules", async () => {
    const folderA = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "cs-a", type: "atom.folder" } })).body.id as Id;
    const folderB = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "cs-b", type: "atom.folder" } })).body.id as Id;
    const doc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folderA, doc: { name: "doc-a", type: "atom" } })).body.id as Id;
    const appId = await publishOutsideApp("@cs", "srv-app", "1.0.0", ["atom.get", "atom.edit"], ["atom.get", "atom.edit", "atom.delete"]);

    // 1. Validation: consent without grants, grants without consent, duplicate, unknown, non-array -> 400 input.invalid.
    for (const bad of [
      { atom: doc, consent: doc },
      { atom: doc, grants: ["atom.get"] },
      { atom: doc, consent: doc, grants: ["atom.get", "atom.get"] },
      { atom: doc, consent: doc, grants: ["atom.bogus"] },
      { atom: doc, consent: doc, grants: "atom.get" },
    ]) {
      const r = await adminAsk("POST", `/api/v1/apps/${appId}/open`, bad);
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("input.invalid");
    }

    // 2. Origin: null refused pre-auth on POST/OPTIONS /api/v1/apps/keep; no session/app token/missing guard refused.
    for (const method of ["POST", "OPTIONS"] as const) {
      const r = await apiReq(method, "/api/v1/apps/keep", { origin: "null", cookie: adminCookie, guard: adminGuard, body: { frame: "/api/v1/apps/x/frames/0123456789012345678901/" } });
      expect(r.status).toBe(403);
    }
    expect((await apiReq("POST", "/api/v1/apps/keep", { cookie: adminCookie, body: { frame: "/api/v1/apps/x/frames/0123456789012345678901/" } })).status).toBe(403);
    expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: "bad" })).status).toBe(400);

    // 3. Grants widened between list and POST /open -> 403 app.unconsented, no consent, no token.
    const narrowApp = await publishOutsideApp("@cs", "widen-open", "1.0.0", ["atom.get"], ["atom.get", "atom.edit"]);
    expect((await adminAsk("PUT", "/api/v1/registry/@cs/widen-open/1.0.0/app", { app: true, opens: ["atom"], grants: ["atom.get", "atom.edit"], current: ADMIN.password })).status).toBe(200);
    const widenedRefuse = await adminAsk("POST", `/api/v1/apps/${narrowApp}/open`, { atom: doc, mode: "read", consent: doc, grants: ["atom.get"] });
    expect([widenedRefuse.status, widenedRefuse.body.error]).toEqual([403, "app.unconsented"]);
    expect(await consentsOf(adminCookie, narrowApp)).toEqual([]);

    // 4. Atom moved before POST /open -> 403 app.unconsented for old parent, no consent, no token.
    expect((await adminAsk("POST", `/api/v1/atoms/${doc}/move`, { parent_id: folderB })).status).toBe(200);
    const movedRefuse = await adminAsk("POST", `/api/v1/apps/${appId}/open`, { atom: doc, mode: "read", consent: folderA, grants: ["atom.get", "atom.edit"] });
    expect([movedRefuse.status, movedRefuse.body.error]).toEqual([403, "app.unconsented"]);
    expect(await consentsOf(adminCookie, appId)).toEqual([]);

    // 5. Open stores pending consent ONLY (not app.consent); app token still works on its own.
    const open1 = await adminAsk("POST", `/api/v1/apps/${appId}/open`, { atom: doc, mode: "read", consent: doc, grants: ["atom.get", "atom.edit"] });
    expect(open1.status).toBe(200);
    expect(await consentsOf(adminCookie, appId)).toEqual([]);
    expect((await apiReq("GET", `/api/v1/atoms/${doc}`, { bearer: open1.body.token, origin: "null" })).status).toBe(200);
    // App token cannot call keep.
    expect((await apiReq("POST", "/api/v1/apps/keep", { bearer: open1.body.token, origin: "null", body: { frame: open1.body.frame } })).status).toBe(403);

    // 6. keep from another session of same user or another user writes NO consent.
    const tab2 = await signInSession(ADMIN);
    expect((await apiReq("POST", "/api/v1/apps/keep", { cookie: tab2.cookie, guard: tab2.guard, body: { frame: open1.body.frame } })).status).toBe(200);
    expect((await apiReq("POST", "/api/v1/apps/keep", { cookie: aliceCookie, guard: aliceGuard, body: { frame: open1.body.frame } })).status).toBe(200);
    expect(await consentsOf(adminCookie, appId)).toEqual([]);

    // 7. leave clears pending consent -> subsequent keep writes nothing.
    expect((await adminAsk("POST", "/api/v1/apps/leave", { frame: open1.body.frame })).status).toBe(200);
    expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: open1.body.frame })).status).toBe(200);
    expect(await consentsOf(adminCookie, appId)).toEqual([]);

    // 8. Grants widened between open and keep -> keep clears pending, writes NO consent.
    const open2 = await adminAsk("POST", `/api/v1/apps/${appId}/open`, { atom: doc, mode: "read", consent: doc, grants: ["atom.get", "atom.edit"] });
    expect(open2.status).toBe(200);
    expect((await adminAsk("PUT", "/api/v1/registry/@cs/srv-app/1.0.0/app", { app: true, opens: ["atom"], grants: ["atom.get", "atom.edit", "atom.delete"], current: ADMIN.password })).status).toBe(200);
    expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: open2.body.frame })).status).toBe(200);
    expect(await consentsOf(adminCookie, appId)).toEqual([]);

    // 9. App taken back between open and keep -> keep writes NO consent.
    const open3 = await adminAsk("POST", `/api/v1/apps/${appId}/open`, { atom: doc, mode: "read", consent: doc, grants: ["atom.get", "atom.edit", "atom.delete"] });
    expect(open3.status).toBe(200);
    expect((await adminAsk("PUT", "/api/v1/registry/@cs/srv-app/1.0.0/app", { app: false })).status).toBe(200);
    expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: open3.body.frame })).status).toBe(200);
    expect(await consentsOf(adminCookie, appId)).toEqual([]);

    // 10. Two tabs: tab1 keeps consent, tab2 leaves/refuses -> tab1's consent stays! keep twice is idempotent.
    const appTwo = await publishOutsideApp("@cs", "two-tab", "1.0.0", ["atom.get", "atom.edit"]);
    const t1 = await adminAsk("POST", `/api/v1/apps/${appTwo}/open`, { atom: doc, mode: "read", consent: doc, grants: ["atom.get", "atom.edit"] });
    const t2 = await apiReq("POST", `/api/v1/apps/${appTwo}/open`, { cookie: tab2.cookie, guard: tab2.guard, body: { atom: doc, mode: "read", consent: doc, grants: ["atom.get", "atom.edit"] } });
    expect(t1.status).toBe(200);
    expect(t2.status).toBe(200);
    expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: t1.body.frame })).status).toBe(200);
    expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: t1.body.frame })).status).toBe(200);
    expect((await apiReq("POST", "/api/v1/apps/leave", { cookie: tab2.cookie, guard: tab2.guard, body: { frame: t2.body.frame } })).status).toBe(200);
    expect((await consentsOf(adminCookie, appTwo)).length).toBe(1);
    expect((await adminAsk("POST", `/api/v1/apps/${appTwo}/open`, { atom: doc, mode: "read" })).status).toBe(200);

    // 11. Place removed / unreadable between open and keep -> keep clears pending, writes NO consent.
    const goneDoc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folderA, doc: { name: "doc-gone", type: "atom" } })).body.id as Id;
    const appGone = await publishOutsideApp("@cs", "gone-place", "1.0.0", ["atom.get", "atom.edit"]);
    const tg = await adminAsk("POST", `/api/v1/apps/${appGone}/open`, { atom: goneDoc, mode: "read", consent: goneDoc, grants: ["atom.get", "atom.edit"] });
    expect(tg.status).toBe(200);
    expect((await adminAsk("DELETE", `/api/v1/atoms/${goneDoc}`)).status).toBe(200);
    expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: tg.body.frame })).status).toBe(200);
    expect(await consentsOf(adminCookie, appGone)).toEqual([]);

    // 12. SH15: DELETE /api/v1/me/apps/<id> ends outside-app tokens and frame keys across user's sessions,
    // prevents keep from writing consent, leaves other users'/apps' openings standing,
    // drops built-in pending_consent while keeping built-in openings,
    // and PUT { default_for: [] } ends nothing.
    const revokeApp = await publishOutsideApp("@cs", "revoke-open", "1.0.0", ["atom.get", "atom.edit"]);
    const otherApp = await publishOutsideApp("@cs", "other-keep", "1.0.0", ["atom.get"]);
    const adminOpen = await adminAsk("POST", `/api/v1/apps/${revokeApp}/open`, { atom: doc, mode: "read", consent: doc, grants: ["atom.get", "atom.edit"] });
    const tab2Open = await apiReq("POST", `/api/v1/apps/${revokeApp}/open`, { cookie: tab2.cookie, guard: tab2.guard, body: { atom: doc, mode: "read", consent: doc, grants: ["atom.get", "atom.edit"] } });
    const otherAppOpen = await adminAsk("POST", `/api/v1/apps/${otherApp}/open`, { atom: doc, mode: "read", consent: doc, grants: ["atom.get"] });
    const aliceDoc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: aliceDir, doc: { name: "alice-doc", type: "atom" } })).body.id as Id;
    // SH10: grant Alice atom.get on revokeApp's entry so she is allowed to open it.
    const revokeEntry = ((await adminAsk("GET", "/api/v1/apps")).body.apps as Array<{ id: Id; entry: Id }>).find(a => a.id === revokeApp)!.entry;
    const rbacRoot = (await atom!.kernel.byUrn("rbac"))!.id;
    const readerRole = (await atom!.kernel.byUrn("role/builtin-app-reader"))!.id;
    const revokeRbac = await atom!.kernel.create({ parent_id: rbacRoot, doc: { name: revokeEntry, type: "atom.rbac" } });
    await atom!.kernel.create({ parent_id: revokeRbac.id, doc: { name: aliceId, type: "atom.rbac.user", role_id: readerRole } });
    const adminUserId = (await adminAsk("GET", "/api/v1/me")).body.user.id as Id;
    await atom!.kernel.create({ parent_id: revokeRbac.id, doc: { name: adminUserId, type: "atom.rbac.user", role_id: readerRole } });
    const aliceOpen = await apiReq("POST", `/api/v1/apps/${revokeApp}/open`, { cookie: aliceCookie, guard: aliceGuard, body: { atom: aliceDoc, mode: "read", consent: aliceDoc, grants: ["atom.get", "atom.edit"] } });
    expect([adminOpen.status, tab2Open.status, otherAppOpen.status, aliceOpen.status]).toEqual([200, 200, 200, 200]);

    // PUT { default_for: [] } ends nothing.
    expect((await adminAsk("PUT", `/api/v1/me/apps/${revokeApp}`, { default_for: [] })).status).toBe(200);
    expect((await apiReq("GET", `/api/v1/atoms/${doc}`, { bearer: adminOpen.body.token, origin: "null" })).status).toBe(200);

    // SH15 + C3 + A4: built-in app opening stays 200 on DELETE /api/v1/me/apps/<builtin-id>, while pending_consent is dropped.
    const builtinList = (await adminAsk("GET", "/api/v1/apps")).body.apps as Array<{ id: Id; builtin?: boolean; opens: string[]; grants: string[] }>;
    const builtinMd = builtinList.find(a => a.builtin === true && a.opens.includes("atom.file.markdown"));
    expect(builtinMd).toBeDefined();
    const mdDoc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folderB, doc: { name: "bi-note.md", type: "atom.file.markdown", text: "hi" } })).body.id as Id;
    const biOpen = await adminAsk("POST", `/api/v1/apps/${builtinMd!.id}/open`, { atom: mdDoc, consent: mdDoc, grants: builtinMd!.grants });
    expect(biOpen.status).toBe(200);
    expect((await adminAsk("DELETE", `/api/v1/me/apps/${builtinMd!.id}`)).status).toBe(200);
    expect((await apiReq("GET", `/api/v1/atoms/${mdDoc}`, { bearer: biOpen.body.token, origin: "null" })).status).toBe(200);
    expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: biOpen.body.frame })).status).toBe(200);
    expect(await consentsOf(adminCookie, builtinMd!.id)).toEqual([]);

    // DELETE outside app ends both of admin's openings (tokens get 401 without Origin: null, 403 with Origin: null) and keep writes NO consent.
    expect((await adminAsk("DELETE", `/api/v1/me/apps/${revokeApp}`)).status).toBe(200);
    expect((await apiReq("GET", `/api/v1/atoms/${doc}`, { bearer: adminOpen.body.token })).status).toBe(401);
    expect((await apiReq("GET", `/api/v1/atoms/${doc}`, { bearer: tab2Open.body.token })).status).toBe(401);
    expect((await apiReq("GET", `/api/v1/atoms/${doc}`, { bearer: adminOpen.body.token, origin: "null" })).status).toBe(403);
    expect((await apiReq("GET", `/api/v1/atoms/${doc}`, { bearer: tab2Open.body.token, origin: "null" })).status).toBe(403);
    expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: adminOpen.body.frame })).status).toBe(200);
    expect(await consentsOf(adminCookie, revokeApp)).toEqual([]);
    // Another app's opening and another user's opening still stand!
    expect((await apiReq("GET", `/api/v1/atoms/${doc}`, { bearer: otherAppOpen.body.token, origin: "null" })).status).toBe(200);
    expect((await apiReq("GET", `/api/v1/atoms/${aliceDoc}`, { bearer: aliceOpen.body.token, origin: "null" })).status).toBe(200);

    // 12b. SH15 + A4 + C1: DELETE /api/v1/me/apps/<entryId> with two versions (one let by a switched-off admin)
    // takes back EVERY app: mark's consent and ends every standing version's tokens and frame keys.
    const ADMIN2 = { name: "admin2@atom.test", password: "the second admin consent password" };
    const usersRoot = (await atom!.kernel.byUrn("users"))!.id;
    const admin2Created = await adminAsk("POST", "/api/v1/atoms", { parent_id: usersRoot, doc: { name: ADMIN2.name, type: "atom.user" } });
    expect(admin2Created.status).toBe(201);
    const admin2Id = admin2Created.body.id as Id;
    expect((await adminAsk("PUT", `/api/v1/users/${admin2Id}/password`, { password: ADMIN2.password, current: ADMIN.password })).status).toBe(200);
    const adminMembers = (await atom!.kernel.byUrn("group/administrators/members"))!;
    await atom!.kernel.create({ parent_id: adminMembers.id, doc: { name: admin2Id, type: "atom.group.member" } });
    const admin2Sess = await signInSession(ADMIN2);
    const admin2Ask = (method: string, path: string, body?: unknown, raw?: Uint8Array) =>
      apiReq(method, path, { cookie: admin2Sess.cookie, guard: method === "GET" ? undefined : admin2Sess.guard, body, raw });

    const sentTwo = archive([{ path: `package/${ENTRY}`, content: MODULE }]);
    expect((await adminAsk("PUT", `/api/v1/registry/@cs/two-ver/files/${sentTwo.digest}`, undefined, sentTwo.bytes)).status).toBeLessThan(202);
    for (const ver of ["1.0.0", "2.0.0"]) {
      expect((await adminAsk("PUT", `/api/v1/registry/@cs/two-ver/${ver}`, { kind: "fnet.flow", doc: { app: { entry: ENTRY, opens: ["atom"], asks: ["atom.get"] } }, files: { build: sentTwo.digest } })).status).toBe(201);
    }
    expect((await admin2Ask("PUT", "/api/v1/registry/@cs/two-ver/1.0.0/app", { app: true, opens: ["atom"], grants: ["atom.get"], current: ADMIN2.password })).status).toBe(200);
    expect((await adminAsk("PUT", "/api/v1/registry/@cs/two-ver/2.0.0/app", { app: true, opens: ["atom"], grants: ["atom.get"], current: ADMIN.password })).status).toBe(200);
    const allNow = (await adminAsk("GET", "/api/v1/apps")).body.apps as Array<{ id: Id; entry: Id; scope: string; name: string; version: string }>;
    const tv1 = allNow.find(a => a.scope === "@cs" && a.name === "two-ver" && a.version === "1.0.0")!;
    const tv2 = allNow.find(a => a.scope === "@cs" && a.name === "two-ver" && a.version === "2.0.0")!;
    expect(tv1.entry).toBe(tv2.entry);

    const o1 = await adminAsk("POST", `/api/v1/apps/${tv1.id}/open`, { atom: doc, mode: "read", consent: doc, grants: ["atom.get"] });
    const o2 = await adminAsk("POST", `/api/v1/apps/${tv2.id}/open`, { atom: doc, mode: "read", consent: doc, grants: ["atom.get"] });
    expect([o1.status, o2.status]).toEqual([200, 200]);
    expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: o1.body.frame })).status).toBe(200);
    expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: o2.body.frame })).status).toBe(200);
    expect((await consentsOf(adminCookie, tv1.id)).length).toBe(1);
    expect((await consentsOf(adminCookie, tv2.id)).length).toBe(1);

    // Switch admin2 off so 1.0.0's mark no longer stands (appsOfEntry omits it).
    const admin2Atom = (await adminAsk("GET", `/api/v1/atoms/${admin2Id}`)).body;
    expect((await adminAsk("PATCH", `/api/v1/atoms/${admin2Id}`, { doc: { name: ADMIN2.name, type: "atom.user", off: true }, version: admin2Atom.version })).status).toBe(200);

    // DELETE by entry id (as Settings Stop allowing sends) takes back BOTH consents and ends 2.0.0's token & frame key!
    expect((await adminAsk("DELETE", `/api/v1/me/apps/${tv2.entry}`)).status).toBe(200);
    expect(await consentsOf(adminCookie, tv1.id)).toEqual([]);
    expect(await consentsOf(adminCookie, tv2.id)).toEqual([]);
    expect((await apiReq("GET", `/api/v1/atoms/${doc}`, { bearer: o2.body.token })).status).toBe(401);
    expect((await apiReq("GET", `/api/v1/atoms/${doc}`, { bearer: o2.body.token, origin: "null" })).status).toBe(403);
    expect((await apiReq("GET", o2.body.frame, { cookie: adminCookie })).status).toBe(404);

    // 12c. DELETE /api/v1/me/apps/<entryId> returns 404 when caller cannot read the entry and has no choice, consent, or token of it.
    const sentPriv = archive([{ path: `package/${ENTRY}`, content: MODULE }]);
    expect((await adminAsk("PUT", `/api/v1/registry/@cs/priv-entry/files/${sentPriv.digest}`, undefined, sentPriv.bytes)).status).toBeLessThan(202);
    expect((await adminAsk("PUT", "/api/v1/registry/@cs/priv-entry/1.0.0", { kind: "fnet.flow", doc: { app: { entry: ENTRY, opens: ["atom"], asks: ["atom.get"] } }, files: { build: sentPriv.digest } })).status).toBe(201);
    expect((await adminAsk("PUT", "/api/v1/registry/@cs/priv-entry/1.0.0/app", { app: true, opens: ["atom"], grants: ["atom.get"], current: ADMIN.password })).status).toBe(200);
    const privApp = ((await adminAsk("GET", "/api/v1/apps")).body.apps as Array<{ id: Id; entry: Id; scope: string; name: string }>).find(a => a.scope === "@cs" && a.name === "priv-entry")!;
    const bobUser = { name: "bob-404@atom.test", password: "bob's own 404 test password" };
    const bobId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: usersRoot, doc: { name: bobUser.name, type: "atom.user" } })).body.id as Id;
    expect((await adminAsk("PUT", `/api/v1/users/${bobId}/password`, { password: bobUser.password, current: ADMIN.password })).status).toBe(200);
    const bobSess = await signInSession(bobUser);
    const bobAsk = (method: string, path: string, body?: unknown) =>
      apiReq(method, path, { cookie: bobSess.cookie, guard: method === "GET" ? undefined : bobSess.guard, body });
    expect((await bobAsk("GET", `/api/v1/atoms/${privApp.entry}`)).status).toBe(404);
    expect((await bobAsk("DELETE", `/api/v1/me/apps/${privApp.entry}`)).status).toBe(404);
    expect((await bobAsk("DELETE", `/api/v1/me/apps/${privApp.id}`)).status).toBe(404);
    // PUT by mark id and entry id also returns 404 alike when entry is unreadable and Bob holds no state.
    expect((await bobAsk("PUT", `/api/v1/me/apps/${privApp.id}`, { default_for: ["atom"] })).status).toBe(404);
    expect((await bobAsk("PUT", `/api/v1/me/apps/${privApp.entry}`, { default_for: ["not.a.type"] })).status).toBe(404);
    expect((await bobAsk("PUT", `/api/v1/me/apps/${privApp.entry}`, { default_for: [] })).status).toBe(404);
    await writingAs(atom!.kernel, { how: "session", user: bobId, kind: "person" } as any, tx => choose(tx, bobId, privApp.entry, ["atom"]));
    // Even without read permission on the entry, Bob can clear his own choice with default_for: [] (never set new ones),
    // and can still take back his own choice via DELETE (by entry or mark id), then gets 404 once nothing remains.
    expect((await bobAsk("PUT", `/api/v1/me/apps/${privApp.id}`, { default_for: ["atom"] })).status).toBe(404);
    expect((await bobAsk("PUT", `/api/v1/me/apps/${privApp.entry}`, { default_for: [] })).status).toBe(200);
    expect((await bobAsk("DELETE", `/api/v1/me/apps/${privApp.entry}`)).status).toBe(404);
    await writingAs(atom!.kernel, { how: "session", user: bobId, kind: "person" } as any, tx => choose(tx, bobId, privApp.entry, ["atom"]));
    expect((await bobAsk("DELETE", `/api/v1/me/apps/${privApp.id}`)).status).toBe(200);
    expect((await bobAsk("DELETE", `/api/v1/me/apps/${privApp.id}`)).status).toBe(404);
    // SH15 (E7): when no mark of the entry stands, PUT { default_for: [] } returns 404 even if Bob holds a choice.
    const noMarkAppId = await publishOutsideApp("@cs", "no-mark-put", "1.0.0", ["atom.get"]);
    const noMarkEntry = ((await adminAsk("GET", "/api/v1/apps")).body.apps as Array<{ id: Id; entry: Id }>).find(a => a.id === noMarkAppId)!.entry;
    await writingAs(atom!.kernel, { how: "session", user: bobId, kind: "person" } as any, tx => choose(tx, bobId, noMarkEntry, ["atom"]));
    expect((await adminAsk("PUT", `/api/v1/registry/@cs/no-mark-put/1.0.0/app`, { app: false })).status).toBe(200);
    expect((await bobAsk("PUT", `/api/v1/me/apps/${noMarkEntry}`, { default_for: [] })).status).toBe(404);

    // 13. (C) keepFrameConsent refuses an expired token (tokenEndedAt check) and writes NO consent.
    const expApp = await publishOutsideApp("@cs", "exp-keep", "1.0.0", ["atom.get"]);
    const expOpen = await adminAsk("POST", `/api/v1/apps/${expApp}/open`, { atom: doc, mode: "read", consent: doc, grants: ["atom.get"] });
    expect(expOpen.status).toBe(200);
    const parsedExp = parseFrameUrl(expOpen.body.frame)!;
    const adminSessionDigest = digestOf(adminCookie.slice(adminCookie.indexOf("=") + 1));
    const adminUser = (await adminAsk("GET", "/api/v1/me")).body.user.id as Id;
    const keptExpired = await writingAs(
      atom!.kernel,
      { how: "session", user: adminUser, kind: "person" } as any,
      tx =>
        keepFrameConsent(tx, { how: "session", user: adminUser, kind: "person" } as any, adminSessionDigest, parsedExp.appId, parsedExp.key, Date.now() + OPEN_MS + 1000),
    );
    expect(keptExpired).toBe(false);
    expect(await consentsOf(adminCookie, expApp)).toEqual([]);
  }, 45_000);

  test("Chrome: refusal before/during/after lost answer, post-unconsented 429/500/0, 500 ms guard, live parent move, stationary buttons, banner inset, busy Delete sheet", async () => {
    const p = page!;
    const typesRoot = (await atom!.kernel.byUrn("types"))!.id;
    expect((await adminAsk("POST", "/api/v1/atoms", { parent_id: typesRoot, doc: { name: "cs.ui", type: "atom.type" } })).status).toBe(201);
    expect((await adminAsk("POST", "/api/v1/atoms", { parent_id: typesRoot, doc: { name: "cs.gonelive", type: "atom.type" } })).status).toBe(201);
    const srcFolder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "MoveSrc", type: "atom.folder" } })).body.id as Id;
    const dstFolder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "MoveDst\u202e", type: "atom.folder" } })).body.id as Id;
    const doc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: srcFolder, doc: { name: "consent-doc\u202e", type: "cs.ui" } })).body.id as Id;
    const appId = await publishOutsideApp("@cs", "ui-app", "1.0.0", ["atom.get", "atom.edit"], ["atom.get", "atom.edit", "atom.delete"], ["cs.ui"]);

    await browserSignIn(p, ADMIN);
    await p.go(`${origin}/atoms/${srcFolder}`);
    // Deterministic CI regression check (#314 macOS queue failure):
    // delay POST /open by 120 ms, click unconsented row in Explorer, and immediately click
    // `.explorer-unconsented button` before the background walk finishes.
    expect(await clickWhen(p, `document.querySelector('[data-live-id="${doc}"]')`, { timeoutMs: 5000 })).toBe(true);
    await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button'))`), Boolean, 5000, "unconsented prompt mounted");
    await p.evaluate(`(() => {
      window.__reproOpenHeld = false;
      window.__releaseReproOpen = () => {};
      window.__reproOrigFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/open") && !window.__reproOpenHeld) {
          window.__reproOpenHeld = true;
          await new Promise(resolve => { window.__releaseReproOpen = resolve; });
        }
        return window.__reproOrigFetch(input, init);
      };
      document.querySelector('[data-live-id="${doc}"]')?.click();
    })()`);
    try {
      await waitFor(() => p.evaluate<boolean>(`window.__reproOpenHeld === true`), Boolean, 5000, "background walk POST /open held");
      await p.evaluate(`document.querySelector('.explorer-unconsented button')?.click(); window.__releaseReproOpen();`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.consent-title'))`), Boolean, 5000, "consent sheet opened despite held POST /open");
    } finally {
      await p.evaluate(`if (window.__releaseReproOpen) window.__releaseReproOpen(); if (window.__reproOrigFetch) window.fetch = window.__reproOrigFetch;`);
    }
    expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] .sheet-actions button')].find(x => x.textContent === "Don’t allow")`, { timeoutMs: 3000 })).toBe(true);
    await waitFor(() => p.evaluate<boolean>(`!document.querySelector('.consent-title')`), Boolean, 3000, "consent closed after regression check");

    const openSheet = async () => {
      await p.evaluate(`document.querySelector('[data-live-id="${doc}"]')?.click()`);
      await waitFor(
        () => p.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button') || [...document.querySelectorAll('.inspector button')].find(b => b.textContent?.includes("Open in") || b.textContent?.includes("Open with")))`),
        Boolean,
        5000,
        "Open button",
      );
      const direct = await p.evaluate<boolean>(`(() => {
        const un = document.querySelector('.explorer-unconsented button');
        if (un) { un.click(); return true; }
        const b = [...document.querySelectorAll('.inspector button')].find(x => x.textContent === "Open in Ui app");
        if (b) { b.click(); return true; }
        const m = [...document.querySelectorAll('.inspector button')].find(x => x.textContent === "Open with…");
        m?.click();
        return false;
      })()`);
      if (!direct) {
        expect(await clickWhen(p, `[...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes("Ui app"))`, { timeoutMs: 4000 })).toBe(true);
      }
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.consent-title'))`), Boolean, 5000, "consent sheet open");
    };

    const waitAllowEnabled = () =>
      waitFor(
        () => p.evaluate<boolean>(`(() => { const b = [...document.querySelectorAll('dialog[open] .sheet-actions button')].find(x => x.textContent === "Allow"); return Boolean(b && !b.disabled); })()`),
        Boolean,
        3000,
        "Allow enabled after 500 ms guard",
      );

    const consentBtn = (label: string) =>
      `([...document.querySelectorAll('dialog[open] .sheet-actions button')].find(x => x.textContent === ${JSON.stringify(label)}))`;

    // The 500 ms in which Allow cannot be pressed wait for the test, not for the clock.
    const guard = await holdTimers(p, 500);
    await openSheet();

    // MK13: the atom's own name stays apart from the question too, on the screen and for a reader of it.
    expect(await p.evaluate<string>(`document.querySelector('.consent-title')?.textContent ?? ""`)).toBe("Let @cs/ui-app 1.0.0 into “\u2068consent-doc‹U+202E›\u2069”?");
    expect(await p.evaluate<string>(`document.querySelector('dialog[open]')?.getAttribute("aria-label") ?? document.querySelector('dialog[open] .sheet-title')?.textContent ?? ""`)).toBe("Let Ui app into \u2068consent-doc‹U+202E›\u2069?");

    // 1. (B5, B7) Folder note wording & computed styling (body size + ink colour, never caption/soft) + "and" before last grant.
    const folderStyle = await p.evaluate<{ text: string; copyText: string; noteSize: string; copySize: string; noteColor: string; copyColor: string }>(`(() => {
      const note = document.querySelector('.consent-folder-note');
      const copy = document.querySelector('.consent-copy');
      const ns = getComputedStyle(note);
      const cs = getComputedStyle(copy);
      return { text: note?.textContent ?? "", copyText: copy?.textContent ?? "", noteSize: ns.fontSize, copySize: cs.fontSize, noteColor: ns.color, copyColor: cs.color };
    })()`);
    expect(folderStyle.text).toBe("“Allow in \u2068MoveSrc\u2069” lets it do this with everything in that folder, now and later.");
    expect(folderStyle.copyText).toBe("It may read it and change it, and reach what lies below it.");
    expect(folderStyle.noteSize).toBe(folderStyle.copySize);
    expect(folderStyle.noteColor).toBe(folderStyle.copyColor);

    // 1b. (B2) Single live status region mounted and exposed in the accessibility tree BEFORE any words arrive!
    expect(await p.evaluate<{ exists: boolean; role: string | null; text: string; nested: number; display: string }>(`(() => {
      const el = document.querySelector('.consent-status');
      return {
        exists: Boolean(el),
        role: el?.getAttribute('role') ?? null,
        text: el?.textContent ?? "",
        nested: el ? el.querySelectorAll('[role="status"]').length : -1,
        display: el ? getComputedStyle(el).display : "none",
      };
    })()`)).toEqual({ exists: true, role: "status", text: "", nested: 0, display: "block" });
    const axBefore = await p.send("Accessibility.getFullAXTree");
    expect((axBefore.nodes as any[]).some(n => !n.ignored && n.role?.value === "status")).toBe(true);

    // 1c. (B3) Wide-screen (1280x800) buttons stay on ONE row (same top).
    const rowTops = await p.evaluate<number[]>(`[...document.querySelectorAll('dialog[open] .sheet-actions button')].map(b => Math.round(b.getBoundingClientRect().top))`);
    expect(rowTops.length).toBe(3);
    expect(Math.max(...rowTops) - Math.min(...rowTops)).toBeLessThanOrEqual(1);

    // 2. (C) First draw guards Allow for 500 ms, never Don't allow; refusing leaves no consent.
    expect(await guard.waiting()).toBe(1);
    expect(await p.evaluate<boolean>(`${consentBtn("Allow")}.disabled`)).toBe(true);
    expect(await p.evaluate<boolean>(`${consentBtn("Don’t allow")}.disabled`)).toBe(false);
    expect(await guard.runOut()).toBe(1);
    await waitAllowEnabled();
    await guard.release();
    await p.evaluate(`${consentBtn("Don’t allow")}.click()`);
    await waitFor(() => p.evaluate<boolean>(`!document.querySelector('.consent-title')`), Boolean, 3000, "consent closed before POST");
    expect(await consentsOf(adminCookie, appId)).toEqual([]);

    // 3. Refusal during held POST (button click, Escape/cancel, backdrop scrim click): late answer goes to /leave, never /keep.
    await openSheet();
    await waitAllowEnabled();
    const beforeRects = await p.evaluate<{ allowTop: number; allowLeft: number; denyTop: number; denyLeft: number }>(`(() => {
      const a = ${consentBtn("Allow")}.getBoundingClientRect();
      const d = ${consentBtn("Don’t allow")}.getBoundingClientRect();
      return { allowTop: Math.round(a.top), allowLeft: Math.round(a.left), denyTop: Math.round(d.top), denyLeft: Math.round(d.left) };
    })()`);
    await p.evaluate(`(() => {
      window.__origFetch = window.fetch.bind(window);
      window.__holdOpen = true;
      window.__openRelease = null;
      window.__leaveCalls = 0;
      window.__keepCalls = 0;
      window.__postUnconsentedStatus = null;
      window.__armPostUnconsented = null;
      window.__failPostOpenStatus = null;
      window.__armAtomStatus = null;
      window.__armPostAppsBody = null;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/v1/apps/leave")) window.__leaveCalls++;
        if (url.includes("/api/v1/apps/keep")) window.__keepCalls++;
        if (url.includes("/open") && window.__failPostOpenStatus !== null) {
          const st = window.__failPostOpenStatus;
          window.__failPostOpenStatus = null;
          if (st === 0) throw new TypeError("network lost");
          return new Response(JSON.stringify({ error: "server.failed" }), { status: st, headers: { "content-type": "application/json" } });
        }
        if (url.includes("/open") && window.__holdOpen) {
          window.__holdOpen = false;
          const res = await window.__origFetch(input, init);
          await new Promise(resolve => { window.__openRelease = resolve; });
          return res;
        }
        if (url.includes("/open") && (window.__armPostUnconsented !== null || window.__armAtomStatus !== null || window.__armPostAppsBody !== null)) {
          window.__postUnconsentedStatus = window.__armPostUnconsented;
          window.__armPostUnconsented = null;
          return new Response(JSON.stringify({ error: "app.unconsented" }), { status: 403, headers: { "content-type": "application/json" } });
        }
        if (url.includes("/api/v1/apps?for=") && window.__armPostAppsBody !== null) {
          const body = window.__armPostAppsBody;
          window.__armPostAppsBody = null;
          return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.includes("/api/v1/atoms/") && window.__armAtomStatus !== null) {
          const st = window.__armAtomStatus;
          window.__armAtomStatus = null;
          return new Response(JSON.stringify({ error: st === 404 ? "atom.not_found" : "server.failed" }), { status: st, headers: { "content-type": "application/json" } });
        }
        if (url.includes("/api/v1/apps?for=") && window.__postUnconsentedStatus !== null) {
          const st = window.__postUnconsentedStatus;
          window.__postUnconsentedStatus = null;
          if (st === 0) throw new TypeError("network down");
          return new Response(JSON.stringify({ error: st === 429 ? "watch.too_many" : "server.failed" }), { status: st, headers: { "content-type": "application/json" } });
        }
        return window.__origFetch(input, init);
      };
    })()`);
    await p.evaluate(`${consentBtn("Allow")}.click()`);
    await waitFor(() => p.evaluate<boolean>(`window.__openRelease !== null`), Boolean, 5000, "POST /open held");
    // (B1) Stationary buttons while busy spinner is shown!
    await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('dialog[open] .sheet-actions .spinner'))`), Boolean, 5000, "busy spinner shown");
    const busyRects = await p.evaluate<{ allowTop: number; allowLeft: number; denyTop: number; denyLeft: number }>(`(() => {
      const a = ${consentBtn("Allow")}.getBoundingClientRect();
      const d = ${consentBtn("Don’t allow")}.getBoundingClientRect();
      return { allowTop: Math.round(a.top), allowLeft: Math.round(a.left), denyTop: Math.round(d.top), denyLeft: Math.round(d.left) };
    })()`);
    expect(Math.abs(busyRects.allowTop - beforeRects.allowTop)).toBeLessThanOrEqual(1);
    expect(Math.abs(busyRects.allowLeft - beforeRects.allowLeft)).toBeLessThanOrEqual(1);
    expect(Math.abs(busyRects.denyTop - beforeRects.denyTop)).toBeLessThanOrEqual(1);
    expect(Math.abs(busyRects.denyLeft - beforeRects.denyLeft)).toBeLessThanOrEqual(1);

    // (B1) Busy button keeps its accessible name ("Allow") in the accessibility tree!
    const axBusy = await p.send("Accessibility.getFullAXTree");
    expect((axBusy.nodes as any[]).some(n => !n.ignored && n.role?.value === "button" && n.name?.value === "Allow")).toBe(true);

    // (B4) Under prefers-reduced-motion: reduce, spinner stands still in place (absolute) and button/neighbour widths & positions stay fixed.
    await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await nextFrames(p);
    const reduced = await p.evaluate<{
      spinnerDisplay: string;
      spinnerAnim: string;
      spinnerPos: string;
      labelOpacity: string;
      allowLeft: number;
      allowWidth: number;
      denyLeft: number;
      denyWidth: number;
    }>(`(() => {
      const sp = document.querySelector('dialog[open] .sheet-actions .spinner');
      const allowEl = ${consentBtn("Allow")};
      const denyEl = ${consentBtn("Don’t allow")};
      const lb = allowEl.querySelector('.button-label');
      const spCs = sp ? getComputedStyle(sp) : null;
      const a = allowEl.getBoundingClientRect();
      const d = denyEl.getBoundingClientRect();
      return {
        spinnerDisplay: spCs ? spCs.display : "none",
        spinnerAnim: spCs ? spCs.animationName : "none",
        spinnerPos: spCs ? spCs.position : "static",
        labelOpacity: lb ? getComputedStyle(lb).opacity : "1",
        allowLeft: Math.round(a.left),
        allowWidth: Math.round(a.width),
        denyLeft: Math.round(d.left),
        denyWidth: Math.round(d.width),
      };
    })()`);
    expect(reduced.spinnerDisplay).not.toBe("none");
    expect(reduced.spinnerAnim).toBe("none");
    expect(reduced.spinnerPos).toBe("absolute");
    expect(Number(reduced.labelOpacity)).toBe(0);
    expect(Math.abs(reduced.allowLeft - beforeRects.allowLeft)).toBeLessThanOrEqual(1);
    expect(Math.abs(reduced.denyLeft - beforeRects.denyLeft)).toBeLessThanOrEqual(1);
    await p.send("Emulation.setEmulatedMedia", { features: [] });

    // Refuse via button while busy -> closes immediately; releasing late response calls /leave and never /keep.
    await p.evaluate(`${consentBtn("Don’t allow")}.click()`);
    await waitFor(() => p.evaluate<boolean>(`!document.querySelector('.consent-title')`), Boolean, 3000, "closed during held POST");
    await p.evaluate(`window.__openRelease(); window.__openRelease = null;`);
    await waitFor(() => p.evaluate<number>(`window.__leaveCalls`), n => n >= 1, 5000, "late frame passed to /leave");
    expect(await p.evaluate<number>(`window.__keepCalls`)).toBe(0);
    expect(await consentsOf(adminCookie, appId)).toEqual([]);

    // (C) Refuse via Escape (cancel event) while Allow POST is busy -> closes & calls /leave.
    await openSheet();
    await waitAllowEnabled();
    await p.evaluate(`window.__leaveCalls = 0; window.__holdOpen = true; ${consentBtn("Allow")}.click();`);
    await waitFor(() => p.evaluate<boolean>(`window.__openRelease !== null`), Boolean, 5000, "POST /open held for Escape");
    await p.evaluate(`document.querySelector('dialog[open]').dispatchEvent(new Event("cancel", { cancelable: true }))`);
    await waitFor(() => p.evaluate<boolean>(`!document.querySelector('.consent-title')`), Boolean, 3000, "closed via Escape during POST");
    await p.evaluate(`window.__openRelease(); window.__openRelease = null;`);
    await waitFor(() => p.evaluate<number>(`window.__leaveCalls`), n => n >= 1, 5000, "Escape late frame passed to /leave");
    expect(await consentsOf(adminCookie, appId)).toEqual([]);

    // (C) Refuse via backdrop scrim click while Allow POST is busy -> closes & calls /leave.
    await openSheet();
    await waitAllowEnabled();
    await p.evaluate(`window.__leaveCalls = 0; window.__holdOpen = true; ${consentBtn("Allow")}.click();`);
    await waitFor(() => p.evaluate<boolean>(`window.__openRelease !== null`), Boolean, 5000, "POST /open held for scrim click");
    await p.evaluate(`(() => { const d = document.querySelector('dialog[open]'); d.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); })()`);
    await waitFor(() => p.evaluate<boolean>(`!document.querySelector('.consent-title')`), Boolean, 3000, "closed via scrim click during POST");
    await p.evaluate(`window.__openRelease(); window.__openRelease = null;`);
    await waitFor(() => p.evaluate<number>(`window.__leaveCalls`), n => n >= 1, 5000, "scrim late frame passed to /leave");
    expect(await consentsOf(adminCookie, appId)).toEqual([]);

    // 4. (B3, B6) Failure banner: 0 px shift on 390x844 phone; elsewhere no Allow or Don't allow lands where another button was pressed; aligned with copy.
    await openSheet();
    await waitAllowEnabled();
    for (const [w, h, mob] of [[1280, 800, false], [390, 844, true], [844, 390, true]] as const) {
      await resize(p, { width: w, height: h, mobile: mob }, "document.querySelector('dialog[open] .sheet-body') !== null");
      await waitAllowEnabled();
      const pre = await p.evaluate<{ allow: { top: number; left: number; bottom: number; right: number }; deny: { top: number; left: number; bottom: number; right: number }; allowParent: { top: number; left: number; bottom: number; right: number } | null }>(`(() => {
        const box = el => { if (!el) return null; const r = el.getBoundingClientRect(); return { top: r.top, left: r.left, bottom: r.bottom, right: r.right }; };
        const btns = [...document.querySelectorAll('dialog[open] .sheet-actions button')];
        return { allow: box(btns.find(x => x.textContent === "Allow")), deny: box(btns.find(x => x.textContent === "Don’t allow")), allowParent: box(btns.find(x => x.textContent?.startsWith("Allow in"))) };
      })()`);
      await p.evaluate(`window.__failPostOpenStatus = 0; ${consentBtn("Allow")}.click();`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.sheet-body .banner.failure'))`), Boolean, 5000, `failure Banner at ${w}x${h}`);
      await nextFrames(p);
      const after = await p.evaluate<{ allowTop: number; allowLeft: number; denyTop: number; denyLeft: number; bannerLeft: number; copyLeft: number; sheetBottom: number; bannerVisible: boolean; hitAtOldAllow: string; hitAtOldDeny: string }>(`(() => {
        const a = ${consentBtn("Allow")}.getBoundingClientRect();
        const d = ${consentBtn("Don’t allow")}.getBoundingClientRect();
        const b = document.querySelector('.sheet-body .banner.failure').getBoundingClientRect();
        const c = document.querySelector('.consent-copy').getBoundingClientRect();
        const s = document.querySelector('dialog[open] .sheet').getBoundingClientRect();
        const hit = (x, y) => document.elementFromPoint(x, y)?.closest('button')?.textContent ?? "";
        return {
          allowTop: Math.round(a.top),
          allowLeft: Math.round(a.left),
          denyTop: Math.round(d.top),
          denyLeft: Math.round(d.left),
          bannerLeft: Math.round(b.left),
          copyLeft: Math.round(c.left),
          sheetBottom: Math.round(s.bottom),
          bannerVisible: b.height > 0 && b.bottom <= document.querySelector('.sheet-body').getBoundingClientRect().bottom + 2,
          hitAtOldAllow: hit((${JSON.stringify(pre)}.allow.left + ${JSON.stringify(pre)}.allow.right) / 2, (${JSON.stringify(pre)}.allow.top + ${JSON.stringify(pre)}.allow.bottom) / 2),
          hitAtOldDeny: hit((${JSON.stringify(pre)}.deny.left + ${JSON.stringify(pre)}.deny.right) / 2, (${JSON.stringify(pre)}.deny.top + ${JSON.stringify(pre)}.deny.bottom) / 2),
        };
      })()`);
      if (w === 390 && h === 844) {
        expect(Math.abs(after.allowTop - Math.round(pre.allow.top))).toBeLessThanOrEqual(1);
        expect(Math.abs(after.allowLeft - Math.round(pre.allow.left))).toBeLessThanOrEqual(1);
      } else {
        // Neither Allow nor Don't allow may end up where another button was pressed.
        expect(["", "Allow"]).toContain(after.hitAtOldAllow);
        expect(["", "Don’t allow"]).toContain(after.hitAtOldDeny);
      }
      expect(Math.abs(after.bannerLeft - after.copyLeft)).toBeLessThanOrEqual(1);
      if (h === 390) {
        expect(after.sheetBottom).toBeLessThanOrEqual(390);
        expect(after.bannerVisible).toBe(true);
      }
      // Dismiss and reopen cleanly for next viewport so failure banner resets.
      await p.evaluate(`${consentBtn("Don’t allow")}.click()`);
      await waitFor(() => p.evaluate<boolean>(`!document.querySelector('.consent-title')`), Boolean, 3000, `closed after ${w}x${h}`);
      await openSheet();
    }
    await resize(p, { width: 1280, height: 800, mobile: false }, "document.querySelector('dialog[open] .sheet-body') !== null");
    expect(await consentsOf(adminCookie, appId)).toEqual([]);

    // 5. Post-app.unconsented list failing with 429, 500, and 0 stops with failure Banner (never re-asks with old grants).
    for (const [status, want] of [
      [429, "Too many live connections are open right now. Wait a moment, then try again."],
      [500, "Something went wrong in avioos. Try again; if it goes on, look at avioos's log."],
      [0, "avioos can’t be reached. Check your connection, then try again."],
    ] as const) {
      await waitAllowEnabled();
      await p.evaluate(`window.__postUnconsentedStatus = null; window.__armPostUnconsented = ${status}; ${consentBtn("Allow")}.click();`);
      await waitFor(
        () => p.evaluate<string>(`document.querySelector('.sheet-body .banner.failure .banner-text')?.textContent ?? ""`),
        t => t.includes(want),
        5000,
        `failure Banner on post-unconsented ${status}`,
      );
      expect(await consentsOf(adminCookie, appId)).toEqual([]);
      expect(await p.evaluate<boolean>(`Boolean(document.querySelector('.consent-title'))`)).toBe(true);
    }

    // 5b. (C) Post-403 atom fetch failing with 500 and 404 stops with failure banner / VIEW_GONE.
    for (const [status, want] of [
      [500, "Something went wrong in avioos. Try again; if it goes on, look at avioos's log."],
      [404, VIEW_GONE],
    ] as const) {
      await waitAllowEnabled();
      await p.evaluate(`window.__armAtomStatus = ${status}; ${consentBtn("Allow")}.click();`);
      await waitFor(
        () => p.evaluate<string>(`document.querySelector('.sheet-body .banner.failure .banner-text')?.textContent ?? ""`),
        t => t.includes(want),
        5000,
        `failure Banner on post-unconsented atom ${status}`,
      );
    }

    // 5c. (C) Post-403 app.unconsented (without live update!) updates open sheet with new grants and "It now also asks to remove things in it."
    await waitAllowEnabled();
    await p.evaluate(`(() => {
      window.__armPostAppsBody = {
        apps: [{ id: ${JSON.stringify(appId)}, scope: "@cs", name: "ui-app", version: "1.0.0", opens: ["cs.ui"], grants: ["atom.get", "atom.edit", "atom.delete"] }],
      };
      ${consentBtn("Allow")}.click();
    })()`);
    const c5 = await waitFor(
      () => p.evaluate<string>(`JSON.stringify({ status: document.querySelector('.consent-status')?.textContent ?? "", copy: document.querySelector('.consent-copy')?.textContent ?? "", fail: document.querySelector('.banner.failure')?.textContent ?? "", arm: Boolean(window.__armPostAppsBody) })`),
      t => {
        const j = JSON.parse(t) as { status: string };
        return j.status.includes("It now also asks to remove things in it.");
      },
      5000,
      "post-403 app.unconsented updated open sheet",
    );
    expect(JSON.parse(c5).status).toContain("It now also asks to remove things in it.");

    // 5d. (A3) Pointer press bound to question: held mouse AND held touch clicks are refused after 500 ms guard;
    // empty pointerType click (keyboard / synthetic) passes after 500 ms guard without pointerdown!
    await waitAllowEnabled();
    await p.evaluate(`(() => {
      window.__openHits = 0;
      const prev = window.fetch;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/open")) window.__openHits++;
        return prev(input, init);
      };
      ${consentBtn("Allow")}.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "mouse" }));
    })()`);
    // Trigger live grant change (narrow first so live event fires!)
    expect((await adminAsk("PUT", "/api/v1/registry/@cs/ui-app/1.0.0/app", { app: true, opens: ["cs.ui"], grants: ["atom.get"], current: ADMIN.password })).status).toBe(200);
    await waitFor(
      () => p.evaluate<string>(`document.querySelector('.consent-copy')?.textContent ?? ""`),
      t => t.includes("read it") && !t.includes("change it"),
      5000,
      "live narrow applied after pointerdown",
    );
    // (B6) Old failure banner from step 5b was cleared automatically when the question changed!
    expect(await p.evaluate<boolean>(`!document.querySelector('.sheet-body .banner.failure')`)).toBe(true);
    await waitAllowEnabled();
    // Held mouse click -> refused (0 /open).
    await p.evaluate(`${consentBtn("Allow")}.dispatchEvent(new PointerEvent("click", { bubbles: true, cancelable: true, pointerType: "mouse", detail: 1 }))`);
    await nextFrames(p);
    expect(await p.evaluate<number>(`window.__openHits`)).toBe(0);
    // Held touch click (pointerdown on old rev -> question widens -> click) -> refused (0 /open).
    await p.evaluate(`${consentBtn("Allow")}.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "touch" }))`);
    expect((await adminAsk("PUT", "/api/v1/registry/@cs/ui-app/1.0.0/app", { app: true, opens: ["cs.ui"], grants: ["atom.get", "atom.delete"], current: ADMIN.password })).status).toBe(200);
    await waitFor(
      () => p.evaluate<string>(`document.querySelector('.consent-status')?.textContent ?? ""`),
      t => t.includes("It now also asks to remove things in it."),
      5000,
      "live widen line shown",
    );
    await waitAllowEnabled();
    await p.evaluate(`${consentBtn("Allow")}.dispatchEvent(new PointerEvent("click", { bubbles: true, cancelable: true, pointerType: "touch", detail: 1 }))`);
    await nextFrames(p);
    expect(await p.evaluate<number>(`window.__openHits`)).toBe(0);

    // 5e. (B8) Grants grew AND then item moves -> says BOTH, grants first!
    expect((await adminAsk("POST", `/api/v1/atoms/${doc}/move`, { parent_id: dstFolder })).status).toBe(200);
    await waitFor(
      () => p.evaluate<string>(`document.querySelector('.consent-status')?.textContent ?? ""`),
      t => t === "It now also asks to remove things in it. It moved to “\u2068MoveDst‹U+202E›\u2069”.",
      5000,
      "both grant growth and move announced with grants first",
    );
    // Move back to srcFolder before narrowing test.
    await waitAllowEnabled();
    expect((await adminAsk("POST", `/api/v1/atoms/${doc}/move`, { parent_id: srcFolder })).status).toBe(200);
    await waitFor(
      () => p.evaluate<string>(`document.querySelector('.consent-folder-note')?.textContent ?? ""`),
      t => t.includes("MoveSrc"),
      5000,
      "moved back to MoveSrc",
    );

    // 5f. (A6) Live narrow clears "It now also asks to …" AND re-arms 500 ms guard + B4 focus move!
    await waitAllowEnabled();
    await p.evaluate(`${consentBtn("Allow")}.focus()`);
    expect((await adminAsk("PUT", "/api/v1/registry/@cs/ui-app/1.0.0/app", { app: true, opens: ["cs.ui"], grants: ["atom.get"], current: ADMIN.password })).status).toBe(200);
    await waitFor(
      () => p.evaluate<string>(`document.querySelector('.consent-status')?.textContent ?? ""`),
      t => !t.includes("It now also asks to"),
      5000,
      "live narrow clears grant-growth text",
    );
    expect(await p.evaluate<boolean>(`${consentBtn("Allow")}.disabled`)).toBe(true);
    await expectFocus(p, `document.activeElement?.textContent === "Don’t allow"`);

    // 5g. (A3) Synthetic click with pointerType: "" (no pointerdown) and detail: 1 PASSES after 500 ms guard!
    await waitAllowEnabled();
    await p.evaluate(`window.__openHits = 0; window.__failPostOpenStatus = 0; ${consentBtn("Allow")}.dispatchEvent(new PointerEvent("click", { bubbles: true, cancelable: true, pointerType: "", detail: 1 }));`);
    await waitFor(() => p.evaluate<number>(`window.__openHits`), n => n >= 1, 3000, "empty pointerType click fired /open");
    await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.sheet-body .banner.failure'))`), Boolean, 3000, "failure banner after synthetic click");

    // 5f. (A5) Live rename of atom AND live rename of parent re-arm the 500 ms Allow guard!
    await waitAllowEnabled();
    let curDoc = (await adminAsk("GET", `/api/v1/atoms/${doc}`)).body;
    expect((await adminAsk("PATCH", `/api/v1/atoms/${doc}`, { doc: { name: "consent-doc-renamed", type: "cs.ui" }, version: curDoc.version })).status).toBe(200);
    await waitFor(
      () => p.evaluate<string>(`document.querySelector('.consent-title')?.textContent ?? ""`),
      t => t.includes("consent-doc-renamed"),
      5000,
      "atom rename reflected",
    );
    expect(await p.evaluate<boolean>(`${consentBtn("Allow")}.disabled`)).toBe(true);

    await waitAllowEnabled();
    let curSrc = (await adminAsk("GET", `/api/v1/atoms/${srcFolder}`)).body;
    expect((await adminAsk("PATCH", `/api/v1/atoms/${srcFolder}`, { doc: { name: "MoveSrcRenamed", type: "atom.folder" }, version: curSrc.version })).status).toBe(200);
    await waitFor(
      () => p.evaluate<string>(`document.querySelector('.consent-folder-note')?.textContent ?? ""`),
      t => t.includes("MoveSrcRenamed"),
      5000,
      "parent rename reflected",
    );
    expect(await p.evaluate<boolean>(`${consentBtn("Allow")}.disabled`)).toBe(true);

    // 6. Live parent move while sheet open -> updates folder copy, announces in role="status", and re-arms 500 ms Allow guard!
    await waitAllowEnabled();
    expect((await adminAsk("POST", `/api/v1/atoms/${doc}/move`, { parent_id: dstFolder })).status).toBe(200);
    await waitFor(
      () => p.evaluate<string>(`document.querySelector('.consent-folder-note')?.textContent ?? ""`),
      t => t.includes("MoveDst"),
      5000,
      "consent updated parent to MoveDst",
    );
    expect(await p.evaluate<string>(`document.querySelector('.consent-status')?.textContent ?? ""`)).toBe("It moved to “\u2068MoveDst‹U+202E›\u2069”.");
    expect(await p.evaluate<boolean>(`${consentBtn("Allow")}.disabled`)).toBe(true);

    // 6b. (C) Live app-gone closes open Consent sheet cleanly!
    expect((await adminAsk("PUT", "/api/v1/registry/@cs/ui-app/1.0.0/app", { app: false })).status).toBe(200);
    await waitFor(() => p.evaluate<boolean>(`!document.querySelector('.consent-title')`), Boolean, 5000, "consent closed when app revoked");
    expect(await p.evaluate<string>(`document.querySelector('.banner.info .banner-text')?.textContent ?? ""`)).toBe(appGone("Ui app"));

    // 6c. (C) Live atom-gone closes open Consent sheet cleanly!
    const goneAppId = await publishOutsideApp("@cs", "gone-live-app", "1.0.0", ["atom.get"], ["atom.get"], ["cs.gonelive"]);
    const goneLiveDoc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: dstFolder, doc: { name: "gone-live-doc", type: "cs.gonelive" } })).body.id as Id;
    await p.evaluate(`if (window.__origFetch) window.fetch = window.__origFetch;`);
    await p.go(`${origin}/atoms/${dstFolder}`);
    expect(await clickWhen(p, `document.querySelector('[data-live-id="${goneLiveDoc}"]')`, { timeoutMs: 5000 })).toBe(true);
    await waitFor(
      () => p.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button') || [...document.querySelectorAll('.inspector button')].find(b => b.textContent?.includes("Open with") || b.textContent?.includes("Open in")))`),
      Boolean,
      5000,
      "Open button for gone-live-doc",
    );
    const directGone = await p.evaluate<boolean>(`(() => {
      const un = document.querySelector('.explorer-unconsented button');
      if (un) { un.click(); return true; }
      const b = [...document.querySelectorAll('.inspector button')].find(x => x.textContent === "Open in Gone live app");
      if (b) { b.click(); return true; }
      ([...document.querySelectorAll('.inspector button')].find(x => x.textContent?.includes("Open with")))?.click();
      return false;
    })()`);
    if (!directGone) {
      expect(await clickWhen(p, `[...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes("Gone live app"))`, { timeoutMs: 4000 })).toBe(true);
    }
    await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.consent-title'))`), Boolean, 5000, "consent open for gone-live-doc");
    expect((await adminAsk("DELETE", `/api/v1/atoms/${goneLiveDoc}`)).status).toBe(200);
    await waitFor(() => p.evaluate<boolean>(`!document.querySelector('.consent-title')`), Boolean, 5000, "consent closed when atom deleted");
    expect(goneAppId).toBeTruthy();

    // 7. (B7) Busy Delete sheet re-opens on native dialog close AND returns focus to Cancel (MK11).
    await p.go(`${origin}/atoms/${dstFolder}`);
    await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="${doc}"]'))`), Boolean, 5000, "doc in MoveDst");
    await p.evaluate(`(() => {
      window.__origFetch2 = window.fetch.bind(window);
      window.__delRelease = null;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (init?.method === "DELETE" && url.includes(${JSON.stringify(doc)})) {
          if (url.includes("bin=required")) {
            return new Response(JSON.stringify({ error: "bin.not_allowed" }), { status: 409, headers: { "content-type": "application/json" } });
          }
          await new Promise(resolve => { window.__delRelease = resolve; });
        }
        return window.__origFetch2(input, init);
      };
    })()`);
    await p.evaluate(`(() => {
      const row = document.querySelector('[data-live-id="${doc}"]');
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 120 }));
    })()`);
    expect(await clickWhen(p, `[...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.includes("Move to Bin"))`, { timeoutMs: 4000 })).toBe(true);
    expect(await clickWhen(p, `document.querySelector('dialog[open] button.danger:not(:disabled)')`, { timeoutMs: 4000 })).toBe(true);
    await waitFor(() => p.evaluate<boolean>(`window.__delRelease !== null`), Boolean, 4000, "DELETE held");
    // Simulate Close-Watcher native close (second Escape) -> Sheet MUST re-open AND focus Cancel!
    await p.evaluate(`document.querySelector('dialog[open]')?.close()`);
    await nextFrames(p);
    expect(await p.evaluate<boolean>(`Boolean(document.querySelector('dialog[open]'))`)).toBe(true);
    await expectFocus(p, `Boolean(document.activeElement?.classList.contains('sheet-cancel'))`);
    await p.evaluate(`window.__delRelease(); window.__delRelease = null; window.fetch = window.__origFetch2;`);
    await waitFor(() => p.evaluate<boolean>(`!document.querySelector('dialog[open]')`), Boolean, 4000, "Delete sheet closed after finish");
  }, 90_000);

  test("Chrome: tab closed before keep records no consent; Edit right after Allow waits for keep; sign-out during POST drops late frame", async () => {
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "KeepCases", type: "atom.folder" } })).body.id as Id;
    const typesRoot = (await atom!.kernel.byUrn("types"))!.id;
    expect((await adminAsk("POST", "/api/v1/atoms", { parent_id: typesRoot, doc: { name: "cs.tab", type: "atom.type" } })).status).toBe(201);
    expect((await adminAsk("POST", "/api/v1/atoms", { parent_id: typesRoot, doc: { name: "cs.out", type: "atom.type" } })).status).toBe(201);
    expect((await adminAsk("POST", "/api/v1/atoms", { parent_id: typesRoot, doc: { name: "cs.other", type: "atom.type" } })).status).toBe(201);
    const doc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "keep-doc", type: "cs.tab" } })).body.id as Id;
    const docOut = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "out-doc", type: "cs.out" } })).body.id as Id;
    const appTabClose = await publishOutsideApp("@cs", "tab-close-app", "1.0.0", ["atom.get", "atom.edit"], ["atom.get", "atom.edit"], ["cs.tab"]);
    const appSignOut = await publishOutsideApp("@cs", "signout-app", "1.0.0", ["atom.get", "atom.edit"], ["atom.get", "atom.edit"], ["cs.out"]);

    // 1. Tab closed after POST /open succeeds but before /keep completes -> zero consent on record!
    const openAppConsent = async (tab: Page, docId: Id, label: string) => {
      await tab.evaluate(`document.querySelector('[data-live-id="${docId}"]')?.click()`);
      await waitFor(
        () => tab.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button') || [...document.querySelectorAll('.inspector button')].find(b => b.textContent?.includes("Open with") || b.textContent?.includes("Open in")))`),
        Boolean,
        5000,
        `Open button for ${label}`,
      );
      const direct = await tab.evaluate<boolean>(`(() => {
        const un = document.querySelector('.explorer-unconsented button');
        if (un) { un.click(); return true; }
        const b = [...document.querySelectorAll('.inspector button')].find(x => x.textContent === ${JSON.stringify(`Open in ${label}`)});
        if (b) { b.click(); return true; }
        ([...document.querySelectorAll('.inspector button')].find(x => x.textContent?.includes("Open with")))?.click();
        return false;
      })()`);
      if (!direct) {
        expect(await clickWhen(tab, `[...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes(${JSON.stringify(label)}))`, { timeoutMs: 4000 })).toBe(true);
      }
      await waitFor(() => tab.evaluate<boolean>(`Boolean([...document.querySelectorAll('dialog[open] .sheet-actions button')].find(x => x.textContent === "Allow" && !x.disabled))`), Boolean, 4000, `Allow enabled for ${label}`);
    };

    const pTab = await openChrome(chrome!);
    try {
      await pTab.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(pTab, ADMIN);
      await pTab.go(`${origin}/atoms/${folder}`);
      await waitFor(() => pTab.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="${doc}"]'))`), Boolean, 5000, "keep-doc listed");
      await pTab.evaluate(`(() => {
        window.__origF = window.fetch.bind(window);
        window.__keepHeld = false;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/api/v1/apps/keep")) {
            window.__keepHeld = true;
            await new Promise(() => {});
          }
          return window.__origF(input, init);
        };
      })()`);
      await openAppConsent(pTab, doc, "Tab close app");
      await pTab.evaluate(`([...document.querySelectorAll('dialog[open] .sheet-actions button')].find(x => x.textContent === "Allow")).click()`);
      await waitFor(() => pTab.evaluate<boolean>(`window.__keepHeld === true`), Boolean, 5000, "POST /keep intercepted");
    } finally {
      await pTab.close();
    }
    expect(await consentsOf(adminCookie, appTabClose)).toEqual([]);

    // 2. (A2) Edit right after Allow waits for in-flight /keep even when an unrelated app is let (ev.apps), and never re-prompts!
    const pEdit = await openChrome(chrome!);
    try {
      await pEdit.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(pEdit, ADMIN);
      await pEdit.go(`${origin}/atoms/${folder}`);
      await waitFor(() => pEdit.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="${doc}"]'))`), Boolean, 5000, "keep-doc listed for Edit test");
      await pEdit.evaluate(`(() => {
        window.__origF = window.fetch.bind(window);
        window.__keepRelease = null;
        window.__keepDone = false;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/api/v1/apps/keep") && !window.__keepDone) {
            await new Promise(resolve => { window.__keepRelease = resolve; });
            const res = await window.__origF(input, init);
            window.__keepDone = true;
            return res;
          }
          return window.__origF(input, init);
        };
      })()`);
      await openAppConsent(pEdit, doc, "Tab close app");
      await pEdit.evaluate(`([...document.querySelectorAll('dialog[open] .sheet-actions button')].find(x => x.textContent === "Allow")).click()`);
      await waitFor(() => pEdit.evaluate<boolean>(`Boolean(window.__keepRelease !== null && [...document.querySelectorAll('.app-view button')].find(b => b.textContent?.trim() === "Edit"))`), Boolean, 5000, "Edit shown while /keep held");
      // Publish an unrelated app so live ev.apps clears appsByType cache while keep is in flight (A2)!
      await publishOutsideApp("@cs", "unrelated-live-app", "1.0.0", ["atom.get"], ["atom.get"], ["cs.other"]);
      // timer-wait: wait past the 30 ms guard
      await Bun.sleep(150);
      await pEdit.evaluate(`([...document.querySelectorAll('.app-view button')].find(b => b.textContent?.trim() === "Edit")).click()`);
      await pEdit.evaluate(`window.__keepRelease(); window.__keepRelease = null;`);
      await waitFor(() => pEdit.evaluate<boolean>(`Boolean([...document.querySelectorAll('.app-view button')].find(b => b.textContent?.trim() === "Done"))`), Boolean, 5000, "Edit opened without re-prompt");
      expect(await pEdit.evaluate<boolean>(`!document.querySelector('.consent-title')`)).toBe(true);
      expect((await consentsOf(adminCookie, appTabClose)).length).toBe(1);
    } finally {
      await pEdit.close();
    }

    // 2b. A 5 s held keep -> Edit waits and opens without re-asking; a hung keep aborts after 10 s so Edit asks once, Allow records, and next Edit opens at once!
    const typesRootKeep = (await atom!.kernel.byUrn("types"))!.id;
    expect((await adminAsk("POST", "/api/v1/atoms", { parent_id: typesRootKeep, doc: { name: "cs.hung", type: "atom.type" } })).status).toBe(201);
    expect((await adminAsk("POST", "/api/v1/atoms", { parent_id: typesRootKeep, doc: { name: "cs.lastwins", type: "atom.type" } })).status).toBe(201);
    const docHung = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "hung-doc", type: "cs.hung" } })).body.id as Id;
    const appHung = await publishOutsideApp("@cs", "hung-keep-app", "1.0.0", ["atom.get", "atom.edit"], ["atom.get", "atom.edit"], ["cs.hung"]);
    const docHung2 = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "hung-doc-2", type: "cs.lastwins" } })).body.id as Id;
    const pSlow = await openChrome(chrome!);
    try {
      await pSlow.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(pSlow, ADMIN);
      await pSlow.go(`${origin}/atoms/${folder}`);
      await waitFor(() => pSlow.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="${docHung2}"]'))`), Boolean, 5000, "hung-doc-2 listed");
      const appLastWins = await publishOutsideApp("@cs", "last-wins-app", "1.0.0", ["atom.get", "atom.edit"], ["atom.get", "atom.edit"], ["cs.lastwins"]);
      await pSlow.go(`${origin}/atoms/${folder}`);
      await waitFor(() => pSlow.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="${docHung2}"]'))`), Boolean, 5000, "hung-doc-2 listed with app");
      await pSlow.evaluate(`(() => {
        window.__origF = window.fetch.bind(window);
        window.__slowKeepStarted = false;
        window.__releaseSlowKeep = null;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/api/v1/apps/keep")) {
            window.__slowKeepStarted = true;
            await new Promise(resolve => { window.__releaseSlowKeep = resolve; });
          }
          return window.__origF(input, init);
        };
      })()`);
      await openAppConsent(pSlow, docHung2, "Last wins app");
      await pSlow.evaluate(`([...document.querySelectorAll('dialog[open] .sheet-actions button')].find(x => x.textContent === "Allow")).click()`);
      expect(await clickWhen(pSlow, `(window.__slowKeepStarted) ? ([...document.querySelectorAll('.app-view button')].find(b => b.textContent?.trim() === "Edit")) : null`, { timeoutMs: 5000 })).toBe(true);
      await waitFor(() => pSlow.evaluate<boolean>(`typeof window.__releaseSlowKeep === "function"`), Boolean, 5000, "slow keep held");
      await pSlow.evaluate(`window.__releaseSlowKeep(); window.__releaseSlowKeep = null;`);
      await waitFor(() => pSlow.evaluate<boolean>(`Boolean([...document.querySelectorAll('.app-view button')].find(b => b.textContent?.trim() === "Done"))`), Boolean, 8000, "Edit opened after held keep without re-asking");
      expect(await pSlow.evaluate<boolean>(`!document.querySelector('.consent-title')`)).toBe(true);
      expect((await consentsOf(adminCookie, appLastWins)).length).toBe(1);
    } finally {
      await pSlow.close();
      await adminAsk("DELETE", `/api/v1/atoms/${docHung2}`);
    }

    const pHung = await openChrome(chrome!);
    try {
      await pHung.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(pHung, ADMIN);
      await pHung.go(`${origin}/atoms/${folder}`);
      await waitFor(() => pHung.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="${docHung}"]'))`), Boolean, 5000, "hung-doc listed");
      await pHung.evaluate(`(() => {
        window.__origF = window.fetch.bind(window);
        window.__keepCount = 0;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/api/v1/apps/keep")) {
            window.__keepCount++;
            if (window.__keepCount === 1) {
              await new Promise((_, reject) => {
                init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
              });
            }
          }
          return window.__origF(input, init);
        };
      })()`);
      await openAppConsent(pHung, docHung, "Hung keep app");
      await pHung.evaluate(`([...document.querySelectorAll('dialog[open] .sheet-actions button')].find(x => x.textContent === "Allow")).click()`);
      expect(await clickWhen(pHung, `(window.__keepCount === 1) ? ([...document.querySelectorAll('.app-view button')].find(b => b.textContent?.trim() === "Edit")) : null`, { timeoutMs: 5000 })).toBe(true);
      const t0 = Date.now();
      await waitFor(() => pHung.evaluate<boolean>(`Boolean(document.querySelector('.consent-title'))`), Boolean, 13000, "Edit asked once after 10 s keep abort");
      expect(Date.now() - t0).toBeGreaterThanOrEqual(9000);
      // Track leave calls when refusing after a 10 s aborted keep.
      await pHung.evaluate(`(() => {
        window.__leavesAfterAbort = [];
        const f = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (init?.method === "POST" && url.includes("/api/v1/apps/leave")) {
            window.__leavesAfterAbort.push(init.body ? JSON.parse(String(init.body)).frame : null);
          }
          return f(input, init);
        };
      })()`);
      expect(await clickWhen(pHung, `[...document.querySelectorAll('dialog[open] .sheet-actions button')].find(x => x.textContent === "Don’t allow" || x.textContent === "Don't allow")`, { timeoutMs: 4000 })).toBe(true);
      await waitFor(() => pHung.evaluate<boolean>(`window.__leavesAfterAbort.length >= 1 && !document.querySelector('.frame-host iframe.app-frame') && Boolean(document.querySelector('.explorer-unconsented button'))`), Boolean, 4000, "leave sent and calm notice shown for aborted keep frame on refusal");
      expect((await consentsOf(adminCookie, appHung)).length).toBe(0);
      // Re-open via the calm notice's button, Allow cleanly, verify 1 consent recorded and next Edit opens without re-asking.
      expect(await clickWhen(pHung, `document.querySelector('.explorer-unconsented button')`, { timeoutMs: 5000 })).toBe(true);
      expect(await clickWhen(pHung, `[...document.querySelectorAll('dialog[open] .sheet-actions button')].find(x => x.textContent === "Allow" && !x.disabled)`, { timeoutMs: 4000 })).toBe(true);
      await waitFor(() => consentsOf(adminCookie, appHung).then(cs => cs.length === 1), Boolean, 6000, "second keep recorded 1 consent after abort");
      expect(await clickWhen(pHung, `[...document.querySelectorAll('.app-view button')].find(b => b.textContent?.trim() === "Edit")`, { timeoutMs: 5000 })).toBe(true);
      await waitFor(() => pHung.evaluate<boolean>(`Boolean([...document.querySelectorAll('.app-view button')].find(b => b.textContent?.trim() === "Done"))`), Boolean, 5000, "next Edit opened at once without re-asking");
      expect(await pHung.evaluate<boolean>(`!document.querySelector('.consent-title')`)).toBe(true);
    } finally {
      await pHung.close();
      await adminAsk("DELETE", `/api/v1/atoms/${docHung}`);
    }

    // 2c. Back/navigation cancels an Edit waiting on an in-flight keep immediately without waiting 10 s.
    expect((await adminAsk("POST", "/api/v1/atoms", { parent_id: typesRootKeep, doc: { name: "cs.backkeep", type: "atom.type" } })).status).toBe(201);
    const docBack = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "back-keep-doc", type: "cs.backkeep" } })).body.id as Id;
    await publishOutsideApp("@cs", "back-keep-app", "1.0.0", ["atom.get", "atom.edit"], ["atom.get", "atom.edit"], ["cs.backkeep"]);
    const pBack = await openChrome(chrome!);
    try {
      await pBack.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(pBack, ADMIN);
      await pBack.go(`${origin}/atoms/${folder}`);
      await waitFor(() => pBack.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="${docBack}"]'))`), Boolean, 5000, "back-keep-doc listed");
      await pBack.evaluate(`(() => {
        window.__origF = window.fetch.bind(window);
        window.__backKeepStarted = false;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/api/v1/apps/keep")) {
            window.__backKeepStarted = true;
            await new Promise((_, reject) => {
              init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
            });
          }
          return window.__origF(input, init);
        };
      })()`);
      await openAppConsent(pBack, docBack, "Back keep app");
      await pBack.evaluate(`([...document.querySelectorAll('dialog[open] .sheet-actions button')].find(x => x.textContent === "Allow")).click()`);
      expect(await clickWhen(pBack, `(window.__backKeepStarted) ? ([...document.querySelectorAll('.app-view button')].find(b => b.textContent?.trim() === "Edit")) : null`, { timeoutMs: 5000 })).toBe(true);
      const tBack = Date.now();
      await pBack.evaluate(`document.querySelector('.app-view .top-bar button[aria-label^="Back"]')?.click() ?? history.back()`);
      await waitFor(() => pBack.evaluate<boolean>(`!document.querySelector('.app-view')`), Boolean, 5000, "Back closed app immediately");
      expect(Date.now() - tBack).toBeLessThan(2000);
    } finally {
      await pBack.close();
      await adminAsk("DELETE", `/api/v1/atoms/${docBack}`);
    }

    // 3. (C) Real POST /api/v1/sign-out while consent POST /open is in flight drops late frame and records zero consent!
    const pOut = await openChrome(chrome!);
    try {
      await pOut.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(pOut, ADMIN);
      await pOut.go(`${origin}/atoms/${folder}`);
      await waitFor(() => pOut.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="${docOut}"]'))`), Boolean, 5000, "doc listed for signout test");
      await pOut.evaluate(`(() => {
        window.__origF = window.fetch.bind(window);
        window.__holdSignoutOpen = false;
        window.__openRelease = null;
        window.__keepHits = 0;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/api/v1/apps/keep")) window.__keepHits++;
          if (window.__holdSignoutOpen && url.includes(${JSON.stringify(`/api/v1/apps/${appSignOut}/open`)})) {
            const res = await window.__origF(input, init);
            await new Promise(resolve => { window.__openRelease = resolve; });
            return res;
          }
          return window.__origF(input, init);
        };
      })()`);
      await openAppConsent(pOut, docOut, "Signout app");
      await pOut.evaluate(`window.__holdSignoutOpen = true; ([...document.querySelectorAll('dialog[open] .sheet-actions button')].find(x => x.textContent === "Allow")).click();`);
      await waitFor(() => pOut.evaluate<boolean>(`window.__openRelease !== null`), Boolean, 5000, "signout POST /open held");
      const guardForSignOut = await pOut.evaluate<string>(`window.__origF("/api/v1/me").then(r => r.json()).then(d => d.guard ?? "")`);
      expect((await pOut.evaluate<number>(`window.__origF("/api/v1/sign-out", { method: "POST", headers: { "x-atom-guard": ${JSON.stringify(guardForSignOut)} } }).then(r => r.status)`)).valueOf()).toBe(200);
      await waitFor(() => pOut.evaluate<boolean>(`Boolean(document.querySelector(".sign-in"))`), Boolean, 5000, "shell signed out after POST /api/v1/sign-out");
      await pOut.evaluate(`window.__openRelease(); window.__openRelease = null;`);
      await nextFrames(pOut);
      expect(await pOut.evaluate<number>(`window.__keepHits`)).toBe(0);
    } finally {
      await pOut.close();
    }
    expect(await consentsOf(adminCookie, appSignOut)).toEqual([]);
  }, 90_000);

  test("Chrome: consent for a file directly in My Atoms labels the parent My Atoms (never a raw id)", async () => {
    const typesRoot = (await atom!.kernel.byUrn("types"))!.id;
    expect((await adminAsk("POST", "/api/v1/atoms", { parent_id: typesRoot, doc: { name: "cs.rootfile", type: "atom.type" } })).status).toBe(201);
    const rootDoc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "in-my-atoms", type: "cs.rootfile" } })).body.id as Id;
    await publishOutsideApp("@cs", "my-atoms-app", "1.0.0", ["atom.get"], ["atom.get"], ["cs.rootfile"]);
    const p = await openChrome(chrome!);
    try {
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);
      await p.go(`${origin}/atoms/${adminDir}`);
      expect(await clickWhen(p, `document.querySelector('[data-live-id="${rootDoc}"]')`, { timeoutMs: 5000 })).toBe(true);
      await waitFor(
        () => p.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button') || [...document.querySelectorAll('.inspector button')].find(b => b.textContent?.includes("Open with") || b.textContent?.includes("Open in")))`),
        Boolean,
        5000,
        "Open button for My atoms app",
      );
      const direct = await p.evaluate<boolean>(`(() => {
        const un = document.querySelector('.explorer-unconsented button');
        if (un) { un.click(); return true; }
        const b = [...document.querySelectorAll('.inspector button')].find(x => x.textContent === "Open in My atoms app");
        if (b) { b.click(); return true; }
        ([...document.querySelectorAll('.inspector button')].find(x => x.textContent?.includes("Open with")))?.click();
        return false;
      })()`);
      if (!direct) {
        expect(await clickWhen(p, `[...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes("My atoms app"))`, { timeoutMs: 4000 })).toBe(true);
      }
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.consent-folder-note'))`), Boolean, 4000, "consent folder note visible");
      const info = await p.evaluate<{ note: string; btn: string }>(`({
        note: document.querySelector('.consent-folder-note')?.textContent ?? "",
        btn: [...document.querySelectorAll('dialog[open] .sheet-actions button')][1]?.textContent ?? "",
      })`);
      expect(info.note).toBe("“Allow in \u2068My Atoms\u2069” lets it do this with everything in My Atoms, now and later.");
      expect(info.btn).toBe("Allow in \u2068My Atoms\u2069");
      expect(info.note).not.toContain(adminDir);
      expect(info.btn).not.toContain(adminDir);
    } finally {
      await p.close();
      await adminAsk("DELETE", `/api/v1/atoms/${rootDoc}`);
    }
  }, 60_000);

  test("Chrome: SH15 outside app open in second tab after DELETE /me/apps/<id>", async () => {
    const typesRoot = (await atom!.kernel.byUrn("types"))!.id;
    expect((await adminAsk("POST", "/api/v1/atoms", { parent_id: typesRoot, doc: { name: "cs.tab2rev", type: "atom.type" } })).status).toBe(201);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "SecondTabRev", type: "atom.folder" } })).body.id as Id;
    const doc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "rev-doc", type: "cs.tab2rev" } })).body.id as Id;
    const appId = await publishOutsideApp("@cs", "second-tab-app", "1.0.0", ["atom.get"], ["atom.get"], ["cs.tab2rev"]);
    const p2 = await openChrome(chrome!);
    try {
      await p2.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p2, ADMIN);
      await p2.go(`${origin}/atoms/${folder}`);
      await waitFor(() => p2.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="${doc}"]'))`), Boolean, 5000, "rev-doc listed");
      await p2.evaluate(`(() => {
        window.__origTab2Fetch = window.fetch.bind(window);
        window.__tab2Open = null;
        window.fetch = async (input, init) => {
          const res = await window.__origTab2Fetch(input, init);
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/api/v1/apps/${appId}/open") && res.ok) {
            try { window.__tab2Open = await res.clone().json(); } catch {}
          }
          return res;
        };
      })()`);
      await p2.evaluate(`document.querySelector('[data-live-id="${doc}"]')?.click()`);
      await waitFor(
        () => p2.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button') || [...document.querySelectorAll('.inspector button')].find(b => b.textContent?.includes("Open in") || b.textContent?.includes("Open with")))`),
        Boolean,
        5000,
        "Open button for Second tab app",
      );
      const direct = await p2.evaluate<boolean>(`(() => {
        const un = document.querySelector('.explorer-unconsented button');
        if (un) { un.click(); return true; }
        const b = [...document.querySelectorAll('.inspector button')].find(x => x.textContent === "Open in Second tab app");
        if (b) { b.click(); return true; }
        ([...document.querySelectorAll('.inspector button')].find(x => x.textContent?.includes("Open with")))?.click();
        return false;
      })()`);
      if (!direct) {
        expect(await clickWhen(p2, `[...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes("Second tab app"))`, { timeoutMs: 4000 })).toBe(true);
      }
      expect(await clickWhen(p2, `[...document.querySelectorAll('dialog[open] .sheet-actions button')].find(x => x.textContent === "Allow" && !x.disabled)`, { timeoutMs: 4000 })).toBe(true);
      await waitFor(() => p2.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame') && window.__tab2Open?.token)`), Boolean, 5000, "second tab iframe open");
      const opened = await p2.evaluate<{ token: string; frame: string }>(`({ token: window.__tab2Open.token, frame: window.__tab2Open.frame })`);
      await waitFor(() => consentsOf(adminCookie, appId).then(cs => cs.length === 1), Boolean, 5000, "consent recorded before DELETE");
      expect((await adminAsk("DELETE", `/api/v1/me/apps/${appId}`)).status).toBe(200);
      // timer-wait: confirm live notice does not close or navigate the second tab
      await Bun.sleep(400);
      // SH15 + C2: app's token is refused, frame address answers 404, and the shown window stays until reload.
      expect((await apiReq("GET", `/api/v1/atoms/${doc}`, { bearer: opened.token })).status).toBe(401);
      expect((await apiReq("GET", `/api/v1/atoms/${doc}`, { bearer: opened.token, origin: "null" })).status).toBe(403);
      expect((await apiReq("GET", opened.frame, { cookie: adminCookie })).status).toBe(404);
      const after = await p2.evaluate<{ hasFrame: boolean; path: string }>(`({
        hasFrame: Boolean(document.querySelector('iframe.app-frame')),
        path: location.pathname,
      })`);
      expect(after.hasFrame).toBe(true);
      expect(after.path).toContain(doc);
    } finally {
      await p2.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("Chrome: UX11 ArrowDown onto an unconsented file in Explorer cancels a slow New file GET /apps?for= opening", async () => {
    const typesRoot = (await atom!.kernel.byUrn("types"))!.id;
    expect((await adminAsk("POST", "/api/v1/atoms", { parent_id: typesRoot, doc: { name: "cs.arrowwalk", type: "atom.type" } })).status).toBe(201);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "ArrowWalk", type: "atom.folder" } })).body.id as Id;
    const unconsented = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "z-unconsented", type: "cs.arrowwalk" } })).body.id as Id;
    await publishOutsideApp("@cs", "arrow-walk-app", "1.0.0", ["atom.get"], ["atom.get"], ["cs.arrowwalk"]);
    const p3 = await openChrome(chrome!);
    try {
      await p3.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p3, ADMIN);
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await p3.go(`${origin}/atoms/${folder}`);
      expect(await clickWhen(p3, `document.querySelector('[data-tree-id="${unconsented}"]')`, { timeoutMs: 5000 })).toBe(true);
      await waitFor(() => p3.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button'))`), Boolean, 5000, "unconsented notice visible");

      // Hold GET /api/v1/apps?for= for the newly created file with an explicit resolver and count /open calls for it.
      await p3.evaluate(`(() => {
        window.__origArrowFetch = window.fetch.bind(window);
        window.__newFileAppsStarted = false;
        window.__newFileAppsDone = false;
        window.__newFileOpenCalls = 0;
        window.__newFileId = null;
        window.__releaseNewFileApps = () => {};
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (init?.method === "POST" && url.endsWith("/api/v1/atoms")) {
            const res = await window.__origArrowFetch(input, init);
            try { const body = await res.clone().json(); if (body?.id) window.__newFileId = body.id; } catch {}
            return res;
          }
          if (url.includes("/api/v1/apps?for=") && window.__newFileId && url.includes(window.__newFileId)) {
            window.__newFileAppsStarted = true;
            const held = new Promise(resolve => { window.__releaseNewFileApps = resolve; });
            const res = await window.__origArrowFetch(input, init);
            await held;
            window.__newFileAppsDone = true;
            return res;
          }
          if (init?.method === "POST" && url.includes("/open") && window.__newFileId && typeof init.body === "string" && init.body.includes(window.__newFileId)) {
            window.__newFileOpenCalls++;
          }
          return window.__origArrowFetch(input, init);
        };
      })()`);

      expect(await clickWhen(p3, `document.querySelector('.top-bar button[aria-label="New"]')`, { timeoutMs: 5000 })).toBe(true);
      expect(await clickWhen(p3, `[...document.querySelectorAll('[role="menuitem"]')].find(b => b.textContent?.trim() === "New file")`, { timeoutMs: 4000 })).toBe(true);
      expect(await clickWhen(p3, `[...document.querySelectorAll('dialog[open] .sheet-actions button')].find(b => b.textContent?.trim() === "Create")`, { timeoutMs: 4000 })).toBe(true);
      await waitFor(() => p3.evaluate<boolean>(`window.__newFileAppsStarted === true && Boolean(document.querySelector('.open-surface')) && Boolean(document.querySelector('.segmented-btn[data-view="explorer"]'))`), Boolean, 5000, "slow GET /apps?for= started and Open surface mounted");

      // Return to Explorer via view switcher so contentState remains on z-unconsented, then ArrowDown from Untitled.md onto z-unconsented.
      expect(await clickWhen(p3, `document.querySelector('.segmented-btn[data-view="explorer"]')`)).toBe(true);
      await waitFor(() => p3.evaluate<boolean>(`[...document.querySelectorAll('[role="treeitem"]')].some(e => e.textContent?.includes("Untitled"))`), Boolean, 4000, "Untitled.md row in Explorer");
      await nextFrames(p3);
      await waitFor(() => p3.evaluate<boolean>(`(() => { const el = [...document.querySelectorAll('[role="treeitem"]')].find(e => e.textContent?.includes("Untitled")); el?.focus(); return document.activeElement === el; })()`), Boolean, 4000, "Untitled.md focused in Explorer");
      await nextFrames(p3);
      await p3.evaluate(`(() => { const el = [...document.querySelectorAll('[role="treeitem"]')].find(e => e.textContent?.includes("Untitled")); if (document.activeElement !== el) el?.focus(); })()`);
      await p3.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      await p3.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      await waitFor(() => p3.evaluate<boolean>(`document.activeElement?.getAttribute?.("data-tree-id") === "${unconsented}"`), Boolean, 4000, "ArrowDown selected z-unconsented");
      // timer-wait: wait past the 60 ms guard
      await Bun.sleep(150);
      await p3.evaluate(`window.__releaseNewFileApps()`);
      await waitFor(() => p3.evaluate<boolean>(`window.__newFileAppsDone === true`), Boolean, 5000, "slow GET /apps?for= settled");
      // timer-wait: confirm late /apps?for= answer did not open the new file behind z-unconsented
      await Bun.sleep(150);
      const state = await p3.evaluate<{ openCalls: number; hasFrame: boolean; unconsentedShown: boolean }>(`({
        openCalls: window.__newFileOpenCalls,
        hasFrame: Boolean(document.querySelector('iframe.app-frame')),
        unconsentedShown: Boolean(document.querySelector('.explorer-unconsented')),
      })`);
      expect(state).toEqual({ openCalls: 0, hasFrame: false, unconsentedShown: true });
    } finally {
      await p3.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("Chrome: UX11 re-selecting an unconsented file with a late /open answer keeps the question drawn instead of Loading", async () => {
    const typesRoot = (await atom!.kernel.byUrn("types"))!.id;
    expect((await adminAsk("POST", "/api/v1/atoms", { parent_id: typesRoot, doc: { name: "cs.keepask", type: "atom.type" } })).status).toBe(201);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "KeepAsk", type: "atom.folder" } })).body.id as Id;
    const unconsented = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "keep-ask-doc", type: "cs.keepask" } })).body.id as Id;
    const appId = await publishOutsideApp("@cs", "keep-ask-app", "1.0.0", ["atom.get"], ["atom.get"], ["cs.keepask"]);
    const p4 = await openChrome(chrome!);
    try {
      await p4.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p4, ADMIN);
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await p4.go(`${origin}/atoms/${folder}`);
      expect(await clickWhen(p4, `document.querySelector('[data-tree-id="${unconsented}"]')`, { timeoutMs: 5000 })).toBe(true);
      await waitFor(() => p4.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button'))`), Boolean, 5000, "unconsented notice visible");

      // Hold POST /api/v1/apps/<appId>/open past the 100 ms walkWaitTimer.
      await p4.evaluate(`(() => {
        window.__origKeepAskFetch = window.fetch.bind(window);
        window.__keepAskOpenCount = 0;
        window.__keepAskRelease = null;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (init?.method === "POST" && url.includes("/api/v1/apps/${appId}/open")) {
            window.__keepAskOpenCount++;
            if (window.__keepAskOpenCount === 1) {
              await new Promise(resolve => { window.__keepAskRelease = resolve; });
            }
          }
          return window.__origKeepAskFetch(input, init);
        };
      })()`);

      await p4.evaluate(`document.querySelector('[data-tree-id="${unconsented}"]')?.click()`);
      await waitFor(() => p4.evaluate<boolean>(`typeof window.__keepAskRelease === "function"`), Boolean, 5000, "first /open held");
      // timer-wait: wait past the 100 ms guard
      await Bun.sleep(150);
      const mid = await p4.evaluate<{ unconsentedBtn: boolean; waiting: boolean }>(`({
        unconsentedBtn: Boolean(document.querySelector('.explorer-unconsented button')),
        waiting: Boolean(document.querySelector('.explorer-body .waiting, .explorer-body [aria-busy="true"]')),
      })`);
      expect(mid).toEqual({ unconsentedBtn: true, waiting: false });

      // Press Open, then Don't allow; question stays drawn with no Loading spinner.
      await p4.evaluate(`window.__keepAskRelease(); document.querySelector('.explorer-unconsented button')?.click()`);
      expect(await clickWhen(p4, `[...document.querySelectorAll('dialog[open] .sheet-actions button')].find(b => b.textContent === "Don’t allow")`, { timeoutMs: 4000 })).toBe(true);
      await waitFor(() => p4.evaluate<boolean>(`!document.querySelector('dialog[open] .consent-title')`), Boolean, 4000, "consent sheet closed");
      // timer-wait: confirm late walk timer does not replace the question with Loading after Don't allow
      await Bun.sleep(200);
      const after = await p4.evaluate<{ unconsentedBtn: boolean; waiting: boolean }>(`({
        unconsentedBtn: Boolean(document.querySelector('.explorer-unconsented button')),
        waiting: Boolean(document.querySelector('.explorer-body .waiting, .explorer-body [aria-busy="true"]')),
      })`);
      expect(after).toEqual({ unconsentedBtn: true, waiting: false });
    } finally {
      await p4.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("Chrome: UX11 phone tap on unconsented button at first draw and desktop same-row click 100 ms after Open both open Consent", async () => {
    const typesRoot = (await atom!.kernel.byUrn("types"))!.id;
    expect((await adminAsk("POST", "/api/v1/atoms", { parent_id: typesRoot, doc: { name: "cs.phonefast", type: "atom.type" } })).status).toBe(201);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "PhoneFast", type: "atom.folder" } })).body.id as Id;
    const unconsented = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "phone-fast-doc", type: "cs.phonefast" } })).body.id as Id;
    const appId = await publishOutsideApp("@cs", "phone-fast-app", "1.0.0", ["atom.get"], ["atom.get"], ["cs.phonefast"]);
    const p5 = await openChrome(chrome!);
    try {
      // 1. Phone (390x844): press .explorer-unconsented button in the exact MutationObserver turn it renders.
      await p5.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
      await browserSignIn(p5, ADMIN);
      await p5.go(`${origin}/atoms/${folder}`);
      expect(await clickWhen(p5, `document.querySelector('[data-live-id="${unconsented}"]')`, { timeoutMs: 5000 })).toBe(true);
      await waitFor(() => p5.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button'))`), Boolean, 5000, "initial unconsented notice on phone");
      await p5.evaluate(`history.back()`);
      await waitFor(() => p5.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="${unconsented}"]'))`), Boolean, 5000, "returned to folder list on phone");

      // Observe PhoneRead rendering and click the unconsented button synchronously inside MutationObserver.
      await p5.evaluate(`(() => {
        window.__obsDone = false;
        const obs = new MutationObserver(() => {
          const btn = document.querySelector('.explorer-unconsented button');
          if (!window.__obsDone && btn) {
            window.__obsDone = true;
            obs.disconnect();
            btn.click();
          }
        });
        obs.observe(document.body, { childList: true, subtree: true });
        document.querySelector('[data-live-id="${unconsented}"]')?.click();
      })()`);
      await waitFor(() => p5.evaluate<boolean>(`window.__obsDone === true && Boolean(document.querySelector('dialog[open] .consent-title'))`), Boolean, 5000, "consent sheet opened after instant phone tap");
      expect(await p5.evaluate<boolean>(`Boolean(document.querySelector('dialog[open] .consent-title'))`)).toBe(true);
      await p5.evaluate(`[...document.querySelectorAll('dialog[open] .sheet-actions button')].find(x => x.textContent === "Don’t allow")?.click()`);
      await waitFor(() => p5.evaluate<boolean>(`!document.querySelector('dialog[open] .consent-title')`), Boolean, 4000, "consent sheet closed on phone");

      // 2. Desktop (1280x800): delay POST /open 250 ms, press Open, click the same tree row 100 ms later -> Consent still opens!
      await resize(p5, { width: 1280, height: 800, mobile: false }, `innerHeight === 800 && (!document.querySelector(".shell") || !!document.querySelector(".shell.wide"))`);
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await p5.go(`${origin}/`);
      await waitFor(() => p5.evaluate<boolean>(`Boolean(document.querySelector('.home-title'))`), Boolean, 5000, "home loaded before desktop Explorer check");
      await p5.go(`${origin}/atoms/${folder}`);
      expect(await clickWhen(p5, `document.querySelector('[data-tree-id="${unconsented}"]')`, { timeoutMs: 5000 })).toBe(true);
      await waitFor(() => p5.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button'))`), Boolean, 5000, "desktop unconsented notice visible");
      await p5.evaluate(`(() => {
        window.__origFastFetch = window.fetch.bind(window);
        window.__fastOpenStarted = false;
        window.__releaseFastOpen = null;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (init?.method === "POST" && url.includes("/api/v1/apps/${appId}/open")) {
            window.__fastOpenStarted = true;
            await new Promise(resolve => { window.__releaseFastOpen = resolve; });
          }
          return window.__origFastFetch(input, init);
        };
      })()`);
      await p5.evaluate(`document.querySelector('.explorer-unconsented button')?.click()`);
      await waitFor(() => p5.evaluate<boolean>(`window.__fastOpenStarted === true && typeof window.__releaseFastOpen === "function"`), Boolean, 5000, "openIn POST /open held");
      await p5.evaluate(`document.querySelector('[data-tree-id="${unconsented}"]')?.click()`);
      await p5.evaluate(`window.__releaseFastOpen(); window.__releaseFastOpen = null;`);
      await waitFor(() => p5.evaluate<boolean>(`Boolean(document.querySelector('dialog[open] .consent-title'))`), Boolean, 5000, "consent sheet opened despite same-row click");
      expect(await p5.evaluate<boolean>(`Boolean(document.querySelector('dialog[open] .consent-title'))`)).toBe(true);
    } finally {
      await p5.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("Chrome: UX11 deferred walk skips hidden views, fills Explorer after unshown openIn, and replaced openIn never traps Loading", async () => {
    const typesRoot = (await atom!.kernel.byUrn("types"))!.id;
    expect((await adminAsk("POST", "/api/v1/atoms", { parent_id: typesRoot, doc: { name: "cs.defer", type: "atom.type" } })).status).toBe(201);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "DeferWalk", type: "atom.folder" } })).body.id as Id;
    const note = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "note.md", type: "atom.file.markdown", text: "# Hello" } })).body.id as Id;
    const unconDoc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "aa-uncon", type: "cs.defer" } })).body.id as Id;
    const otherDoc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "bb-other", type: "atom.file.markdown", text: "other" } })).body.id as Id;
    const extMdApp = await publishOutsideApp("@cs", "col-defer-app", "1.0.0", ["atom.get"], ["atom.get"], ["atom.file.markdown"]);
    const unconApp = await publishOutsideApp("@cs", "replaced-open-app", "1.0.0", ["atom.get"], ["atom.get"], ["cs.defer"]);
    const builtinMd = ((await adminAsk("GET", "/api/v1/apps")).body.apps as Array<{ id: Id; builtin?: boolean; opens: string[] }>).find(
      a => a.builtin === true && a.opens.includes("atom.file.markdown"),
    )!;
    const p6 = await openChrome(chrome!);
    try {
      await p6.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p6, ADMIN);

      // 1. Columns -> Open with outside app (held) -> Explorer -> Columns before answer:
      //    no hidden built-in editor opens behind Columns when openIn settles as "asked".
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "columns", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await p6.go(`${origin}/atoms/${folder}`);
      await waitFor(() => p6.evaluate<boolean>(`Boolean(document.querySelector('.col-row[data-col-id="${note}"]'))`), Boolean, 5000, "note.md in Columns");
      await p6.evaluate(`(() => {
        window.__origDeferFetch = window.fetch.bind(window);
        window.__extOpenStarted = false;
        window.__releaseExtOpen = () => {};
        window.__builtinOpenCalls = 0;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (init?.method === "POST" && url.includes("/api/v1/apps/${builtinMd.id}/open")) {
            window.__builtinOpenCalls++;
          }
          if (init?.method === "POST" && url.includes("/api/v1/apps/${extMdApp}/open")) {
            window.__extOpenStarted = true;
            const held = new Promise(resolve => { window.__releaseExtOpen = resolve; });
            const res = await window.__origDeferFetch(input, init);
            await held;
            return res;
          }
          return window.__origDeferFetch(input, init);
        };
      })()`);
      await p6.evaluate(`document.querySelector('.col-row[data-col-id="${note}"]')?.click()`);
      expect(await clickWhen(p6, `[...document.querySelectorAll('.inspector button')].find(b => b.textContent?.includes("Open with"))`, { timeoutMs: 5000 })).toBe(true);
      expect(await clickWhen(p6, `[...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes("Col defer app"))`, { timeoutMs: 4000 })).toBe(true);
      expect(await clickWhen(p6, `(window.__extOpenStarted) ? (document.querySelector('.segmented-btn[data-view="explorer"]')) : null`, { timeoutMs: 5000 })).toBe(true);
      expect(await clickWhen(p6, `document.querySelector('.segmented-btn[data-view="columns"]')`, { timeoutMs: 4000 })).toBe(true);
      await waitFor(() => p6.evaluate<boolean>(`Boolean(document.querySelector('.atoms-columns'))`), Boolean, 4000, "switched back to Columns");
      await p6.evaluate(`window.__releaseExtOpen()`);
      await waitFor(() => p6.evaluate<boolean>(`Boolean(document.querySelector('dialog[open] .consent-title'))`), Boolean, 5000, "consent sheet opened in Columns");
      // timer-wait: confirm deferred walk did not open a hidden built-in editor frame behind Columns
      await Bun.sleep(200);
      expect(await p6.evaluate<{ builtinCalls: number; frames: number }>(`({ builtinCalls: window.__builtinOpenCalls, frames: document.querySelectorAll('iframe.app-frame').length })`)).toEqual({ builtinCalls: 0, frames: 0 });
      await p6.evaluate(`[...document.querySelectorAll('dialog[open] .sheet-actions button')].find(x => x.textContent === "Don’t allow")?.click()`);
      await waitFor(() => p6.evaluate<boolean>(`!document.querySelector('dialog[open] .consent-title')`), Boolean, 4000, "consent closed in Columns");

      // 2. Columns -> Open with outside app (held) -> stay in Explorer -> Don't allow:
      //    the deferred walk runs and fills Explorer with note.md.
      await p6.evaluate(`window.__extOpenStarted = false; window.__builtinOpenCalls = 0;`);
      await p6.evaluate(`[...document.querySelectorAll('.inspector button')].find(b => b.textContent?.includes("Open with"))?.click()`);
      expect(await clickWhen(p6, `[...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes("Col defer app"))`, { timeoutMs: 4000 })).toBe(true);
      expect(await clickWhen(p6, `(window.__extOpenStarted) ? (document.querySelector('.segmented-btn[data-view="explorer"]')) : null`, { timeoutMs: 5000 })).toBe(true);
      await waitFor(() => p6.evaluate<boolean>(`Boolean(document.querySelector('.atoms-explorer'))`), Boolean, 4000, "stayed in Explorer");
      // timer-wait: wait past the 60 ms guard
      await Bun.sleep(120);
      expect(await p6.evaluate<number>(`window.__builtinOpenCalls`)).toBe(0);
      await p6.evaluate(`window.__releaseExtOpen()`);
      expect(await clickWhen(p6, `[...document.querySelectorAll('dialog[open] .sheet-actions button')].find(x => x.textContent === "Don’t allow")`, { timeoutMs: 5000 })).toBe(true);
      await waitFor(() => p6.evaluate<boolean>(`window.__builtinOpenCalls >= 1 && Boolean(document.querySelector('iframe.app-frame'))`), Boolean, 5000, "deferred walk filled Explorer with note.md");
      expect(await p6.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame'))`)).toBe(true);

      // 3. Explorer: press Open (held with no answer) -> click another file -> click first file again:
      //    must show the unconsented prompt immediately, never trapped on Loading.
      await p6.evaluate(`if (window.__origDeferFetch) window.fetch = window.__origDeferFetch;`);
      await p6.evaluate(`document.querySelector('[data-tree-id="${unconDoc}"]')?.click()`);
      await waitFor(() => p6.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button'))`), Boolean, 5000, "aa-uncon notice visible");
      await p6.evaluate(`(() => {
        window.__origRepFetch = window.fetch.bind(window);
        window.__releaseStuckOpen = () => {};
        window.__stuckCount = 0;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (init?.method === "POST" && url.includes("/api/v1/apps/${unconApp}/open")) {
            window.__stuckCount++;
            if (window.__stuckCount === 1) {
              const held = new Promise(resolve => { window.__releaseStuckOpen = resolve; });
              const res = await window.__origRepFetch(input, init);
              await held;
              return res;
            }
          }
          return window.__origRepFetch(input, init);
        };
      })()`);
      await p6.evaluate(`document.querySelector('.explorer-unconsented button')?.click()`);
      expect(await clickWhen(p6, `(window.__stuckCount === 1) ? (document.querySelector('[data-tree-id="${otherDoc}"]')) : null`, { timeoutMs: 4000 })).toBe(true);
      expect(await clickWhen(p6, `document.querySelector('[data-tree-id="${unconDoc}"]')`, { timeoutMs: 4000 })).toBe(true);
      await waitFor(() => p6.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button'))`), Boolean, 3000, "aa-uncon prompt shown while old open still held");
      expect(await p6.evaluate<boolean>(`!document.querySelector('.explorer-body .waiting')`)).toBe(true);
      await p6.evaluate(`window.__releaseStuckOpen()`);
    } finally {
      await p6.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("UX11: Explorer Back after Allow restores the embedded frame instead of Loading", async () => {
    const typesRoot = (await atom!.kernel.byUrn("types"))!.id;
    const t = "cs.allowback316";
    await adminAsk("POST", "/api/v1/atoms", { parent_id: typesRoot, doc: { name: t, type: "atom.type" } });
    const appId = await publishOutsideApp("@cs", "allowback-316", "1.0.0", ["atom.get"], ["atom.get"], [t]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "AllowBack316", type: "atom.folder" } })).body.id as Id;
    const doc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "ab-doc", type: t } })).body.id as Id;
    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);
      await p.go(`${origin}/atoms/${folder}`);
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${doc}"]')`, { timeoutMs: 5000 })).toBe(true);
      expect(await clickWhen(p, `document.querySelector('.explorer-unconsented button')`, { timeoutMs: 5000 })).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] .sheet-actions button')].find(b => b.textContent === "Allow" && !b.disabled)`, { timeoutMs: 4000 })).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.app-view'))`), Boolean, 5000, "standalone app opened");
      await p.evaluate(`history.back()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.atoms-explorer'))`), Boolean, 5000, "back in Explorer");
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame'))`), Boolean, 5000, "embedded frame restored after Back");
      expect(await p.evaluate<boolean>(`!document.querySelector('.explorer-body .waiting')`)).toBe(true);

      // Same check after reloading the page while the standalone app is open.
      await p.evaluate(`history.forward()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.app-view'))`), Boolean, 5000, "forward to standalone app");
      await p.reload();
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.app-view'))`), Boolean, 5000, "standalone app after reload");
      await p.evaluate(`history.back()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.atoms-explorer'))`), Boolean, 5000, "back in Explorer after reload");
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame'))`), Boolean, 5000, "embedded frame restored after reload + Back");
      expect(await p.evaluate<boolean>(`!document.querySelector('.explorer-body .waiting')`)).toBe(true);
      expect(appId).toBeTruthy();
    } finally {
      await p.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("UX11: re-opening an unconsented file after visiting a folder shows its notice again (Phone, List, Tiles)", async () => {
    const typesRoot = (await atom!.kernel.byUrn("types"))!.id;
    const t = "cs.reopenuncon316";
    await adminAsk("POST", "/api/v1/atoms", { parent_id: typesRoot, doc: { name: t, type: "atom.type" } });
    await publishOutsideApp("@cs", "reopenuncon-316", "1.0.0", ["atom.get"], ["atom.get"], [t]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "ReopenUncon316", type: "atom.folder" } })).body.id as Id;
    const sub = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "sub", type: "atom.folder" } })).body.id as Id;
    await adminAsk("POST", "/api/v1/atoms", { parent_id: sub, doc: { name: "inner.md", type: "atom.file.markdown", text: "inner" } });
    const uncon = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "u-doc", type: t } })).body.id as Id;
    const p = await openChrome(chrome!);
    try {
      // Phone (390x844)
      await p.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
      await browserSignIn(p, ADMIN);
      await p.go(`${origin}/atoms/${folder}`);
      expect(await clickWhen(p, `document.querySelector('[data-live-id="${uncon}"]')`, { timeoutMs: 5000 })).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button'))`), Boolean, 5000, "phone first notice");
      await p.evaluate(`history.back()`);
      expect(await clickWhen(p, `document.querySelector('[data-live-id="${sub}"]')`, { timeoutMs: 5000 })).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`document.body.innerText.includes("inner.md")`), Boolean, 5000, "phone inside sub");
      await p.evaluate(`history.back()`);
      expect(await clickWhen(p, `document.querySelector('[data-live-id="${uncon}"]')`, { timeoutMs: 5000 })).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button'))`), Boolean, 5000, "phone second notice");

      // Desktop List and Tiles (1280x800)
      for (const view of ["list", "tiles"] as const) {
        const attr = view === "list" ? "data-list-id" : "data-tile-id";
        await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: view, atoms_order: { by: "name", dir: "asc" } });
        await resize(p, { width: 1280, height: 800, mobile: false }, `innerHeight === 800 && (!document.querySelector(".shell") || !!document.querySelector(".shell.wide"))`);
        await p.go(`${origin}/`);
        await p.go(`${origin}/atoms/${folder}`);
        await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[${attr}="${uncon}"]'))`), Boolean, 5000, `${view} u-doc listed`);
        const dbl = (id: string) =>
          p.evaluate<boolean>(`(() => {
            const el = document.querySelector('[${attr}="${id}"]');
            if (!el) return false;
            el.click();
            el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 }));
            return true;
          })()`);
        expect(await dbl(uncon)).toBe(true);
        await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button'))`), Boolean, 5000, `${view} first notice`);
        await p.evaluate(`history.back()`);
        await waitFor(() => p.evaluate<boolean>(`!document.querySelector('.explorer-body')`), Boolean, 5000, `${view} left open`);
        await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[${attr}="${sub}"]'))`), Boolean, 5000, `${view} sub listed`);
        expect(await dbl(sub)).toBe(true);
        await waitFor(() => p.evaluate<boolean>(`document.body.innerText.includes("inner.md")`), Boolean, 5000, `${view} inside sub`);
        await p.evaluate(`history.back()`);
        await waitFor(() => p.evaluate<boolean>(`location.pathname.includes(${JSON.stringify(folder)})`), Boolean, 5000, `${view} back from sub`);
        await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[${attr}="${uncon}"]'))`), Boolean, 5000, `${view} u-doc back`);
        expect(await dbl(uncon)).toBe(true);
        await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button'))`), Boolean, 5000, `${view} second notice`);
      }
    } finally {
      await p.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("UX11: rapid double-press on a slow connection opens the file cleanly (Explorer and Phone)", async () => {
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "DoubleSlow316", type: "atom.folder" } })).body.id as Id;
    const note = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "note.md", type: "atom.file.markdown", text: "# hi" } })).body.id as Id;
    const slowScript = `(() => {
      const orig = window.__origSlow ??= window.fetch.bind(window);
      window.__doubleReleases = [];
      window.__doubleHold = true;
      window.__doubleOpenStarted = 0;
      window.fetch = async (input, init) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (init?.method === "POST" && u.includes("/open") && window.__doubleHold) {
          window.__doubleOpenStarted++;
          await new Promise(r => { window.__doubleReleases.push(r); });
        }
        return orig(input, init);
      };
    })()`;
    const p = await openChrome(chrome!);
    try {
      // Explorer 1280x800 (0 ms and 120 ms double-press)
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);
      for (const gap of [0, 120]) {
        await p.go(`${origin}/`);
        await p.go(`${origin}/atoms/${folder}`);
        await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${note}"]'))`), Boolean, 5000, `explorer gap=${gap} listed`);
        await p.evaluate(slowScript);
        await p.evaluate(`document.querySelector('[data-tree-id="${note}"]').click()`);
        if (gap > 0) {
          await waitFor(() => p.evaluate<boolean>(`window.__doubleOpenStarted >= 1`), Boolean, 5000, `explorer gap=${gap} first open held`);
        }
        await p.evaluate(`(() => {
          const el2 = document.querySelector('[data-tree-id="${note}"]');
          el2.click();
          el2.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 }));
        })()`);
        await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.explorer-body .waiting'))`), Boolean, 5000, `explorer gap=${gap} waiting sign drawn`);
        await p.evaluate(`window.__doubleHold = false; for (const r of window.__doubleReleases.splice(0)) r();`);
        await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame'))`), Boolean, 6000, `explorer gap=${gap} opened frame`);
        expect(await p.evaluate<boolean>(`!document.querySelector('.explorer-body .waiting')`)).toBe(true);
      }

      // Phone 390x844 (0 ms and 120 ms double-tap)
      await resize(p, { width: 390, height: 844, mobile: true }, `innerHeight === 844 && (!document.querySelector(".shell") || !!document.querySelector(".shell.narrow"))`);
      for (const gap of [0, 120]) {
        await p.go(`${origin}/`);
        await p.go(`${origin}/atoms/${folder}`);
        await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="${note}"]'))`), Boolean, 5000, `phone gap=${gap} listed`);
        await p.evaluate(slowScript);
        await p.evaluate(`document.querySelector('[data-live-id="${note}"]').click()`);
        if (gap > 0) {
          await waitFor(() => p.evaluate<boolean>(`window.__doubleOpenStarted >= 1`), Boolean, 5000, `phone gap=${gap} first open held`);
        }
        await p.evaluate(`document.querySelector('[data-live-id="${note}"]')?.click()`);
        await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.phone-read-body .waiting'))`), Boolean, 5000, `phone gap=${gap} waiting sign drawn`);
        await p.evaluate(`window.__doubleHold = false; for (const r of window.__doubleReleases.splice(0)) r();`);
        await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame'))`), Boolean, 6000, `phone gap=${gap} opened frame`);
        expect(await p.evaluate<boolean>(`!document.querySelector('.phone-read-body .waiting')`)).toBe(true);
      }
    } finally {
      await p.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("UX11: choosing another file in Columns while Open with waits drops the earlier consent sheet", async () => {
    const ext = await publishOutsideApp("@cs", "col-drop-316", "1.0.0", ["atom.get"], ["atom.get"], ["atom.file.markdown"]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "ColDrop316", type: "atom.folder" } })).body.id as Id;
    const note = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "note.md", type: "atom.file.markdown", text: "# hi" } })).body.id as Id;
    const other = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "other.md", type: "atom.file.markdown", text: "# other" } })).body.id as Id;
    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "columns", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);
      await p.go(`${origin}/atoms/${folder}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.col-row[data-col-id="${note}"]'))`), Boolean, 5000, "note.md column row");
      await p.evaluate(`(() => {
        const orig = window.__origColDrop ??= window.fetch.bind(window);
        window.__openStarted = false;
        window.__openDone = false;
        window.__releaseColDrop = () => {};
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (init?.method === "POST" && u.includes(${JSON.stringify(ext)}) && u.includes("/open")) {
            window.__openStarted = true;
            const held = new Promise(resolve => { window.__releaseColDrop = resolve; });
            try {
              const res = await orig(input, init);
              await held;
              return res;
            } finally {
              window.__openDone = true;
            }
          }
          return orig(input, init);
        };
      })()`);
      await p.evaluate(`document.querySelector('.col-row[data-col-id="${note}"]')?.click()`);
      expect(await clickWhen(p, `[...document.querySelectorAll('.inspector button')].find(b => b.textContent?.includes("Open with"))`, { timeoutMs: 5000 })).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes("Col drop 316"))`, { timeoutMs: 4000 })).toBe(true);
      expect(await clickWhen(p, `(window.__openStarted) ? (document.querySelector('.col-row[data-col-id="${other}"]')) : null`, { timeoutMs: 4000 })).toBe(true);
      await p.evaluate(`window.__releaseColDrop()`);
      await waitFor(() => p.evaluate<boolean>(`window.__openDone === true`), Boolean, 4000, "Open with response finished");
      await nextFrames(p);
      // timer-wait: confirm late response does not open consent sheet after moving to another file
      await Bun.sleep(200);
      expect(await p.evaluate<boolean>(`Boolean(document.querySelector('dialog[open] .consent-title'))`)).toBe(false);
    } finally {
      await p.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("SH10, FL15: switching Explorer away from an edit frame refreshes drafts and unmounted frames are left", async () => {
    const typesRoot = (await atom!.kernel.byUrn("types"))!.id;
    const t = "cs.unmounted316";
    await adminAsk("POST", "/api/v1/atoms", { parent_id: typesRoot, doc: { name: t, type: "atom.type" } });
    await publishOutsideApp("@cs", "unmounted-316", "1.0.0", ["atom.get"], ["atom.get"], [t]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "Sec316", type: "atom.folder" } })).body.id as Id;
    const note = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "note.md", type: "atom.file.markdown", text: "# hi" } })).body.id as Id;
    const doc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "u-unmount", type: t } })).body.id as Id;
    const p = await openChrome(chrome!);
    try {
      // 1. Explorer -> Edit -> List refreshes /api/v1/me/drafts.
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);
      await p.go(`${origin}/atoms/${folder}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${note}"]'))`), Boolean, 5000, "note.md listed");
      await p.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__draftCalls = 0;
        window.fetch = (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (u.includes("/api/v1/me/drafts")) window.__draftCalls++;
          return orig(input, init);
        };
      })()`);
      await p.evaluate(`document.querySelector('[data-tree-id="${note}"]')?.click()`);
      expect(await clickWhen(p, `[...document.querySelectorAll('.atoms-bar-actions button')].find(b => b.textContent?.trim() === "Edit")`, { timeoutMs: 5000 })).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`[...document.querySelectorAll('.atoms-bar-actions button')].some(b => b.textContent?.trim() === "Done")`), Boolean, 5000, "Done button");
      const before = await p.evaluate<number>(`window.__draftCalls`);
      expect(await clickWhen(p, `document.querySelector('.segmented-btn[data-view="list"]')`)).toBe(true);
      await waitFor(() => p.evaluate<number>(`window.__draftCalls`), n => n > before, 5000, "drafts refreshed after leaving edit frame");

      // 2. Allow -> Back before lazy app-view chunk mounts still sends POST /api/v1/apps/leave for that frame.
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.go(`${origin}/atoms/${folder}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${doc}"]'))`), Boolean, 5000, "u-unmount listed");
      await p.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__openedFrames = [];
        window.__leftFrames = [];
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (init?.method === "POST" && u.includes("/api/v1/apps/leave")) {
            try {
              const b = JSON.parse(String(init.body ?? "{}"));
              if (typeof b.frame === "string") window.__leftFrames.push(b.frame);
            } catch {}
          }
          const res = await orig(input, init);
          if (init?.method === "POST" && u.includes("/open") && res.ok) {
            try {
              const d = await res.clone().json();
              if (typeof d.frame === "string") window.__openedFrames.push(d.frame);
            } catch {}
          }
          return res;
        };
      })()`);
      await p.evaluate(`document.querySelector('[data-tree-id="${doc}"]')?.click()`);
      expect(await clickWhen(p, `document.querySelector('.explorer-unconsented button')`, { timeoutMs: 5000 })).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('dialog[open] .consent-title'))`), Boolean, 4000, "consent sheet mounted before blocking scripts");
      await p.send("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Script" }] });
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] .sheet-actions button')].find(b => b.textContent === "Allow" && !b.disabled)`, { timeoutMs: 4000 })).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`window.__openedFrames.length >= 1 && Boolean(history.state?.app)`), Boolean, 5000, "opened frame before app-view chunk");
      await p.evaluate(`history.back()`);
      await p.send("Fetch.disable").catch(() => {});
      await waitFor(
        () => p.evaluate<boolean>(`window.__openedFrames.length >= 1 && window.__leftFrames.includes(window.__openedFrames[0])`),
        Boolean,
        5000,
        "unmounted frame left via /apps/leave",
      );
    } finally {
      await p.send("Fetch.disable").catch(() => {});
      await p.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("UX11: switching to another file hides the previous frame once Loading appears, not before", async () => {
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "HidePrev316", type: "atom.folder" } })).body.id as Id;
    const aurora = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Aurora.md", type: "atom.file.markdown", text: "# Aurora" } })).body.id as Id;
    const birch = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Birch.md", type: "atom.file.markdown", text: "# Birch" } })).body.id as Id;
    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);
      await p.go(`${origin}/atoms/${folder}`);
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${aurora}"]')`, { timeoutMs: 5000 })).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "Aurora frame shown");
      const auroraSrc = await p.evaluate<string>(`document.querySelector('iframe.app-frame[data-frame-state="shown"]').src`);

      await p.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__releaseBirch = () => {};
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (init?.method === "POST" && u.includes("/open") && String(init.body ?? "").includes(${JSON.stringify(birch)})) {
            await new Promise(resolve => { window.__releaseBirch = resolve; });
          }
          return orig(input, init);
        };
      })()`);

      // The 250 ms before another file's waiting sign wait for the test, not for the clock.
      const swap = await holdTimers(p, 250);
      await p.evaluate(`document.querySelector('[data-tree-id="${birch}"]')?.click()`);
      expect(await p.until(`window.__held.waiting() === 1`)).toBe(true);
      // Before the waiting sign is due, Aurora's frame stays visible (no flash on fast swaps).
      const immediate = await p.evaluate<{ exists: boolean; visibility: string }>(`(() => {
        const el = [...document.querySelectorAll('iframe')].find(f => f.src === ${JSON.stringify(auroraSrc)});
        return el ? { exists: true, visibility: getComputedStyle(el).visibility } : { exists: false, visibility: "" };
      })()`);
      expect(immediate).toEqual({ exists: true, visibility: "visible" });
      await swap.release();
      await waitFor(
        () =>
          p.evaluate<boolean>(`(() => {
            const el = [...document.querySelectorAll('iframe')].find(f => f.src === ${JSON.stringify(auroraSrc)});
            return el !== undefined && getComputedStyle(el).visibility === "hidden" && el.inert === true && Boolean(document.querySelector('.explorer-body .waiting'));
          })()`),
        Boolean,
        5000,
        "Aurora frame hidden and waiting sign shown after the wait",
      );

      await p.evaluate(`window.__releaseBirch()`);
      await waitFor(
        () =>
          p.evaluate<boolean>(`(() => {
            const el = document.querySelector('iframe.app-frame[data-frame-state="shown"]');
            return el !== null && el.src !== ${JSON.stringify(auroraSrc)} && getComputedStyle(el).visibility === "visible" && !el.inert;
          })()`),
        Boolean,
        5000,
        "Birch frame visible after release",
      );
    } finally {
      await p.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("UX11: row context menu Open with keeps its permission notice instead of opening the default editor until Don't allow", async () => {
    await publishOutsideApp("@cs", "ctx-open-316", "1.0.0", ["atom.get"], ["atom.get"], ["atom.file.markdown"]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "CtxOpen316", type: "atom.folder" } })).body.id as Id;
    const aurora = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Aurora.md", type: "atom.file.markdown", text: "# Aurora" } })).body.id as Id;
    const birch = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Birch.md", type: "atom.file.markdown", text: "# Birch" } })).body.id as Id;
    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);
      await p.go(`${origin}/atoms/${folder}`);
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${birch}"]')`, { timeoutMs: 5000 })).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "Birch frame shown");

      await p.evaluate(`(() => {
        const row = document.querySelector('[data-tree-id="${aurora}"]');
        const r = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.x + 20, clientY: r.y + r.height / 2 }));
      })()`);
      expect(await clickWhen(p, `[...document.querySelectorAll('[data-action="open-with"]')].find(b => /Ctx open 316/i.test(b.textContent ?? ""))`, { timeoutMs: 4000 })).toBe(true);

      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button'))`), Boolean, 5000, "permission notice drawn");
      // timer-wait: confirm automatic Open surface walk does not run while the permission notice stands
      await Bun.sleep(250);
      expect(await p.evaluate<{ notice: boolean; frames: number }>(`({ notice: Boolean(document.querySelector('.explorer-unconsented button')), frames: document.querySelectorAll('iframe.app-frame').length })`)).toEqual({ notice: true, frames: 0 });

      await p.evaluate(`document.querySelector('.explorer-unconsented button')?.click()`);
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] .sheet-actions button')].find(b => b.textContent === "Don’t allow")`, { timeoutMs: 4000 })).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "default editor opens after Don't allow");
    } finally {
      await p.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("UX11: reopen that cannot open leaves what was drawn (app gone, /open 500, revoked + Don't allow), and reload falls back to usual opening", async () => {
    const appId = await publishOutsideApp("@cs", "reopen-316", "1.0.0", ["atom.get"], ["atom.get"], ["atom.file.markdown"]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "Reopen316", type: "atom.folder" } })).body.id as Id;
    const doc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Reopen.md", type: "atom.file.markdown", text: "# Reopen" } })).body.id as Id;
    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);
      await p.go(`${origin}/atoms/${folder}`);
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${doc}"]')`, { timeoutMs: 5000 })).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "default frame shown");

      // Open with outside app and Allow -> moves to standalone step with history.state.app = appId.
      await p.evaluate(`(() => {
        const row = document.querySelector('[data-tree-id="${doc}"]');
        const r = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.x + 20, clientY: r.y + r.height / 2 }));
      })()`);
      expect(await clickWhen(p, `[...document.querySelectorAll('[data-action="open-with"]')].find(b => /Reopen 316/i.test(b.textContent ?? ""))`, { timeoutMs: 4000 })).toBe(true);
      expect(await clickWhen(p, `document.querySelector('.explorer-unconsented button')`, { timeoutMs: 5000 })).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] .sheet-actions button')].find(b => b.textContent === "Allow" && !b.disabled)`, { timeoutMs: 4000 })).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.app-view') && document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "standalone Reopen 316 shown");
      const appUrl = await p.evaluate<string>(`location.href`);

      // Go Back to Explorer (where embedded frame is shown).
      await p.evaluate(`history.back()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.explorer-body') && document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "back to Explorer frame");
      const explorerSrc = await p.evaluate<string>(`document.querySelector('iframe.app-frame[data-frame-state="shown"]')?.src ?? ""`);

      // Install reversible fetch interceptor for ways 1 & 2.
      await p.evaluate(`(() => {
        window.__reopenMode = "none";
        const orig = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (window.__reopenMode === "gone" && u.includes("/api/v1/apps?for=")) {
            return new Response(JSON.stringify({ apps: [] }), { status: 200, headers: { "content-type": "application/json" } });
          }
          if (window.__reopenMode === "fail500" && u.includes(${JSON.stringify(`/api/v1/apps/${appId}/open`)})) {
            return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
          }
          return orig(input, init);
        };
      })()`);

      // Way 1: Forward when app is not listed any more -> leaves Explorer frame visible, shows calm appGone notice, and clears history.state.app.
      await p.evaluate(`window.__reopenMode = "gone"; history.forward();`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.banner.info'))`), Boolean, 5000, "calm appGone notice on missing app");
      expect(await p.evaluate<{ frame: boolean; waiting: boolean; app: unknown; text: string }>(`({ frame: document.querySelector('iframe.app-frame[data-frame-state="shown"]')?.src === ${JSON.stringify(explorerSrc)}, waiting: Boolean(document.querySelector('.explorer-body .waiting')), app: history.state?.app ?? null, text: document.querySelector('.banner.info')?.textContent ?? "" })`)).toMatchObject({ frame: true, waiting: false, app: null });

      // Way 2: Restore app on this step, Back, then Forward when /open answers 500 -> leaves Explorer frame AND shows failure notice.
      await p.evaluate(`history.replaceState({ ...history.state, app: ${JSON.stringify(appId)} }, "", location.pathname); window.__reopenMode = "none"; history.back();`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.explorer-body') && document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "back before 500");
      await p.evaluate(`window.__reopenMode = "fail500"; history.forward();`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.banner.failure'))`), Boolean, 5000, "failure notice on /open 500");
      expect(await p.evaluate<{ frame: boolean; waiting: boolean; app: unknown }>(`({ frame: document.querySelector('iframe.app-frame[data-frame-state="shown"]')?.src === ${JSON.stringify(explorerSrc)}, waiting: Boolean(document.querySelector('.explorer-body .waiting')), app: history.state?.app ?? null })`)).toEqual({ frame: true, waiting: false, app: null });

      // Way 3: Restore app on this step, Back, revoke consent, Forward (same file drawn) -> consent sheet stands over what was there;
      // Don't allow leaves it, clears history.state.app, and reloading asks no question.
      await p.evaluate(`history.replaceState({ ...history.state, app: ${JSON.stringify(appId)} }, "", location.pathname); window.__reopenMode = "none"; history.back();`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.explorer-body') && document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "back before revoke");
      expect((await adminAsk("DELETE", `/api/v1/me/apps/${appId}`)).status).toBeLessThan(300);
      await p.evaluate(`history.forward()`);
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] .sheet-actions button')].find(b => b.textContent === "Don’t allow")`, { timeoutMs: 5000 })).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`document.querySelector('dialog[open]') === null`), Boolean, 4000, "consent sheet closed");
      expect(await p.evaluate<{ frame: boolean; waiting: boolean; app: unknown }>(`({ frame: document.querySelector('iframe.app-frame[data-frame-state="shown"]')?.src === ${JSON.stringify(explorerSrc)}, waiting: Boolean(document.querySelector('.explorer-body .waiting')), app: history.state?.app ?? null })`)).toEqual({ frame: true, waiting: false, app: null });
      await p.reload();
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "same file reloads cleanly without consent sheet");
      expect(await p.evaluate<boolean>(`document.querySelector('dialog[open] .consent-title') === null`)).toBe(true);

      // Way 4: Reload at app step (nothing drawn before) with app revoked + Don't allow -> file shown as chosen & default opening starts.
      await p.go(appUrl);
      await p.evaluate(`history.replaceState({ ...history.state, app: ${JSON.stringify(appId)} }, "", location.pathname);`);
      await p.reload();
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] .sheet-actions button')].find(b => b.textContent === "Don’t allow")`, { timeoutMs: 5000 })).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "default editor opens after reload Don't allow");
    } finally {
      await p.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 90_000);

  test("UX11: Forward while Allow /open is unanswered cancels it; failed Allow keeps question standing until Don't allow", async () => {
    const appId = await publishOutsideApp("@cs", "leave-ask-316", "1.0.0", ["atom.get"], ["atom.get"], ["atom.file.markdown"]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "LeaveAsk316", type: "atom.folder" } })).body.id as Id;
    const doc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Doc.md", type: "atom.file.markdown", text: "# Doc" } })).body.id as Id;
    const other = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Other.md", type: "atom.file.markdown", text: "# Other" } })).body.id as Id;
    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);
      await p.go(`${origin}/atoms/${folder}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${other}"]'))`), Boolean, 5000, "Other.md listed");
      await p.evaluate(`document.querySelector('[data-tree-id="${other}"]')?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }))`);
      await waitFor(() => p.evaluate<boolean>(`location.pathname.includes("${other}") || Boolean(document.querySelector('.open-surface'))`), Boolean, 5000, "opened Other");
      await p.evaluate(`history.back()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${doc}"]'))`), Boolean, 5000, "back to folder with Doc.md");

      await p.evaluate(`(() => {
        window.__mode316 = "none";
        window.__releaseOpen = null;
        window.__keepHits = 0;
        const orig = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (u.includes("/api/v1/apps/keep")) window.__keepHits++;
          if (u.includes(${JSON.stringify(`/api/v1/apps/${appId}/open`)})) {
            if (window.__mode316 === "hold") {
              const res = await orig(input, init);
              await new Promise(resolve => { window.__releaseOpen = resolve; });
              return res;
            }
            if (window.__mode316 === "fail") {
              return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
            }
          }
          return orig(input, init);
        };
      })()`);

      // Part A (MUST 4): Open with -> Allow (held) -> Forward while unanswered -> sheet gone, frame NOT kept.
      await p.evaluate(`(() => {
        const row = document.querySelector('[data-tree-id="${doc}"]');
        const r = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.x + 20, clientY: r.y + r.height / 2 }));
      })()`);
      expect(await clickWhen(p, `[...document.querySelectorAll('[data-action="open-with"]')].find(b => /Leave ask 316/i.test(b.textContent ?? ""))`, { timeoutMs: 4000 })).toBe(true);
      expect(await clickWhen(p, `document.querySelector('.explorer-unconsented button')`, { timeoutMs: 5000 })).toBe(true);
      await p.evaluate(`window.__mode316 = "hold";`);
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] .sheet-actions button')].find(b => b.textContent === "Allow" && !b.disabled)`, { timeoutMs: 4000 })).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`window.__releaseOpen !== null`), Boolean, 5000, "Allow /open held");
      await p.evaluate(`history.forward()`);
      await waitFor(() => p.evaluate<boolean>(`document.querySelector('dialog[open]') === null`), Boolean, 4000, "sheet closed on Forward");
      await p.evaluate(`window.__releaseOpen(); window.__releaseOpen = null;`);
      // timer-wait: confirm late /open does not keep consent or open the app view
      await Bun.sleep(250);
      expect(await p.evaluate<{ keep: number; appView: boolean }>(`({ keep: window.__keepHits, appView: Boolean(document.querySelector('.app-view')) })`)).toEqual({ keep: 0, appView: false });

      // Part B (SMALL): Return to Explorer, failed Allow keeps question standing; Don't allow after failed Allow shows default opening.
      await p.evaluate(`history.back();`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${doc}"]'))`), Boolean, 5000, "back to folder for Part B");
      await p.evaluate(`window.__mode316 = "none";`);
      await p.evaluate(`(() => {
        const row = document.querySelector('[data-tree-id="${doc}"]');
        const r = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.x + 20, clientY: r.y + r.height / 2 }));
      })()`);
      expect(await clickWhen(p, `[...document.querySelectorAll('[data-action="open-with"]')].find(b => /Leave ask 316/i.test(b.textContent ?? ""))`, { timeoutMs: 4000 })).toBe(true);
      expect(await clickWhen(p, `document.querySelector('.explorer-unconsented button')`, { timeoutMs: 5000 })).toBe(true);
      await p.evaluate(`window.__mode316 = "fail";`);
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] .sheet-actions button')].find(b => b.textContent === "Allow" && !b.disabled)`, { timeoutMs: 4000 })).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('dialog[open] .consent-feedback'))`), Boolean, 5000, "failure shown inside consent sheet");
      // timer-wait: confirm held automatic walk did not start behind the standing sheet
      await Bun.sleep(200);
      expect(await p.evaluate<{ sheet: boolean; frames: number }>(`({ sheet: Boolean(document.querySelector('dialog[open] .consent-title')), frames: document.querySelectorAll('iframe.app-frame').length })`)).toEqual({ sheet: true, frames: 0 });
      await p.evaluate(`[...document.querySelectorAll('dialog[open] .sheet-actions button')].find(b => b.textContent === "Don’t allow")?.click()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "default editor opens after Don't allow following failed Allow");
    } finally {
      await p.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 90_000);

  test("UX11: delayed /apps?for= onto an uncached type keeps the drawn frame for 250 ms, then hides it and shows waiting immediately", async () => {
    const typesRoot = (await atom!.kernel.byUrn("types"))!.id;
    expect((await adminAsk("POST", "/api/v1/atoms", { parent_id: typesRoot, doc: { name: "cs.slowapps316", type: "atom.type" } })).status).toBe(201);
    const appId = await publishOutsideApp("@cs", "slow-apps-316", "1.0.0", ["atom.get"], ["atom.get"], ["cs.slowapps316"]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "SlowApps316", type: "atom.folder" } })).body.id as Id;
    const first = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "A.md", type: "atom.file.markdown", text: "# First" } })).body.id as Id;
    const second = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "B.slow", type: "cs.slowapps316" } })).body.id as Id;
    // Pre-consent the outside app so releasing /apps?for= opens its frame directly.
    const opened = await adminAsk("POST", `/api/v1/apps/${appId}/open`, { atom: second, mode: "read", consent: second, grants: ["atom.get"] });
    expect(opened.status).toBe(200);
    expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: opened.body.frame })).status).toBe(200);

    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);
      await p.go(`${origin}/atoms/${folder}`);
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${first}"]')`, { timeoutMs: 5000 })).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "A.md frame shown");

      await p.evaluate(`(() => {
        window.__releaseApps316 = null;
        window.__appsHitAt316 = 0;
        const orig = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (u.includes(${JSON.stringify(`/api/v1/apps?for=${encodeURIComponent(second)}`)})) {
            window.__appsHitAt316 = performance.now();
            await new Promise(resolve => { window.__releaseApps316 = resolve; });
          }
          return orig(input, init);
        };
      })()`);

      // The page itself keeps when the old frame went and when the waiting sign came: a slow machine looks too late from outside.
      await p.evaluate(`(() => {
        window.__swap316 = { hiddenAt: 0, waitingAt: 0 };
        const look = () => {
          const f = document.querySelector('iframe.app-frame[data-frame-state="shown"]');
          const kept = window.__swap316;
          if (kept.hiddenAt === 0 && (f === null || getComputedStyle(f).visibility === "hidden")) kept.hiddenAt = performance.now();
          if (kept.waitingAt === 0 && document.querySelector('.explorer-body .waiting') !== null) kept.waitingAt = performance.now();
          if (kept.hiddenAt === 0 || kept.waitingAt === 0) requestAnimationFrame(look);
        };
        look();
        document.querySelector('[data-tree-id="${second}"]')?.click();
      })()`);
      await waitFor(() => p.evaluate<boolean>(`window.__releaseApps316 !== null`), Boolean, 4000, "/apps?for=cs.slowapps316 intercepted");

      // After 250 ms, old frame is hidden and waiting sign is shown immediately (no extra 100 ms delay).
      await waitFor(() => p.evaluate<boolean>(`(() => {
        const f = document.querySelector('iframe.app-frame[data-frame-state="shown"]');
        const w = document.querySelector('.explorer-body .waiting');
        return f !== null && getComputedStyle(f).visibility === "hidden" && w !== null && w.textContent.trim().length > 0;
      })()`), Boolean, 5000, "old frame hidden and waiting shown after 250 ms");
      await waitFor(() => p.evaluate<boolean>(`window.__swap316.hiddenAt > 0 && window.__swap316.waitingAt > 0`), Boolean, 5000, "the page kept both times");
      const swap = await p.evaluate<{ keptFor: number; signAfter: number }>(`({
        keptFor: window.__swap316.hiddenAt - window.__appsHitAt316,
        signAfter: window.__swap316.waitingAt - window.__swap316.hiddenAt,
      })`);
      expect(swap.keptFor).toBeGreaterThan(200);
      expect(Math.abs(swap.signAfter)).toBeLessThan(100);

      await p.evaluate(`window.__releaseApps316(); window.__releaseApps316 = null;`);
      await waitFor(() => p.evaluate<boolean>(`(() => {
        const f = document.querySelector('iframe.app-frame[data-frame-state="shown"]');
        return f !== null && f.getAttribute("src")?.includes(${JSON.stringify(`/api/v1/apps/${appId}/`)}) && getComputedStyle(f).visibility !== "hidden" && document.querySelector('.explorer-body .waiting') === null;
      })()`), Boolean, 5000, "second file frame shown and waiting cleared");
    } finally {
      await p.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("UX11: reopen of another file never leaves the previous file drawn under its name, clears history.state.app, and reload after choosing another file does not ask", async () => {
    const appId = await publishOutsideApp("@cs", "reopen-other-316", "1.0.0", ["atom.get"], ["atom.get"], ["atom.file.markdown"]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "ReopenOther316", type: "atom.folder" } })).body.id as Id;
    const uDoc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "u-doc.md", type: "atom.file.markdown", text: "# U-DOC BODY" } })).body.id as Id;
    const note = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "note.md", type: "atom.file.markdown", text: "# NOTE BODY" } })).body.id as Id;
    const other = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "other.md", type: "atom.file.markdown", text: "# OTHER BODY" } })).body.id as Id;
    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);
      await p.go(`${origin}/atoms/${folder}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${uDoc}"]'))`), Boolean, 5000, "u-doc listed");

      // Open u-doc with outside app and Allow -> pushes standalone step with history.state.app = appId.
      await p.evaluate(`(() => {
        const row = document.querySelector('[data-tree-id="${uDoc}"]');
        const r = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.x + 20, clientY: r.y + r.height / 2 }));
      })()`);
      expect(await clickWhen(p, `[...document.querySelectorAll('[data-action="open-with"]')].find(b => /Reopen other 316/i.test(b.textContent ?? ""))`, { timeoutMs: 4000 })).toBe(true);
      expect(await clickWhen(p, `document.querySelector('.explorer-unconsented button')`, { timeoutMs: 5000 })).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] .sheet-actions button')].find(b => b.textContent === "Allow" && !b.disabled)`, { timeoutMs: 4000 })).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.app-view') && document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "standalone app shown");

      // Back to Explorer, click note.md so note.md's frame is drawn, revoke consent, then Forward to u-doc's app step.
      await p.evaluate(`history.back()`);
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${note}"]')`, { timeoutMs: 5000 })).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "note.md frame drawn");
      const noteSrc = await p.evaluate<string>(`document.querySelector('iframe.app-frame[data-frame-state="shown"]')?.src ?? ""`);
      expect((await adminAsk("DELETE", `/api/v1/me/apps/${appId}`)).status).toBeLessThan(300);

      await p.evaluate(`history.forward()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('dialog[open] .consent-title'))`), Boolean, 5000, "consent sheet on Forward");
      // note.md's frame must NOT be drawn behind u-doc's consent sheet.
      expect(await p.evaluate<boolean>(`document.querySelectorAll('iframe.app-frame[data-frame-state="shown"]').length === 0`)).toBe(true);

      await p.evaluate(`[...document.querySelectorAll('dialog[open] .sheet-actions button')].find(b => b.textContent === "Don’t allow")?.click()`);
      await waitFor(() => p.evaluate<boolean>(`document.querySelector('dialog[open]') === null && Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "u-doc default frame shown after Don't allow");
      // history.state.app must be cleared, and the drawn frame must NOT be note.md's frame.
      expect(await p.evaluate<{ app: unknown; sameAsNote: boolean }>(`({ app: history.state?.app ?? null, sameAsNote: (document.querySelector('iframe.app-frame[data-frame-state="shown"]')?.src ?? "") === ${JSON.stringify(noteSrc)} })`)).toEqual({ app: null, sameAsNote: false });

      // Choose other.md and reload: NO consent question may appear.
      await p.evaluate(`document.querySelector('[data-tree-id="${other}"]')?.click()`);
      await waitFor(() => p.evaluate<boolean>(`history.state?.chosen === ${JSON.stringify(other)} && !history.state?.app`), Boolean, 5000, "other.md chosen with no app in step");
      await p.reload();
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.crumbs .crumb-last')) && Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "reloaded other.md cleanly");
      expect(await p.evaluate<boolean>(`document.querySelector('dialog[open] .consent-title') === null`)).toBe(true);
    } finally {
      await p.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 90_000);

  test("UX5 UX11: Back to an app step with slow /open shows the waiting sign on desktop and phone (never a blank pane)", async () => {
    const appId = await publishOutsideApp("@cs", "reopen-wait-316", "1.0.0", ["atom.get"], ["atom.get"], ["atom.file.markdown"]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "ReopenWait316", type: "atom.folder" } })).body.id as Id;
    const doc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Slow.md", type: "atom.file.markdown", text: "# Slow" } })).body.id as Id;
    const opened = await adminAsk("POST", `/api/v1/apps/${appId}/open`, { atom: doc, mode: "read", consent: doc, grants: ["atom.get"] });
    expect(opened.status).toBe(200);
    expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: opened.body.frame })).status).toBe(200);

    const openFreshPage = () => openChrome(chrome!);
    for (const cfg of [
      { name: "desktop", width: 1280, height: 800, mobile: false, selector: ".explorer-body .waiting, .app-view .waiting" },
      { name: "phone", width: 390, height: 844, mobile: true, selector: ".phone-read-body .waiting, .app-view .waiting" },
    ]) {
      const p = await openFreshPage();
      try {
        await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
        await p.send("Emulation.setDeviceMetricsOverride", { width: cfg.width, height: cfg.height, deviceScaleFactor: 1, mobile: cfg.mobile });
        await browserSignIn(p, ADMIN);
        await p.go(`${origin}/atoms/${doc}`);
        await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, `${cfg.name} initial file open`);
        await p.evaluate(`history.replaceState({ ...history.state, app: ${JSON.stringify(appId)} }, "", location.pathname)`);
        // Navigate genuinely to Home inside the SPA when the link exists (desktop sidebar / phone bottom bar), then Back.
        await p.evaluate(`(() => {
          const home = document.querySelector('a[href="/"]');
          if (home) home.click();
          else history.pushState({ pos: 99 }, "", "/");
        })()`);
        await waitFor(() => p.evaluate<boolean>(`location.pathname === "/"`), Boolean, 4000, `${cfg.name} navigated to Home`);
        await p.evaluate(`(() => {
          window.__releaseSlowReopen = null;
          const orig = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (u.includes(${JSON.stringify(`/api/v1/apps/${appId}/open`)})) {
              await new Promise(resolve => { window.__releaseSlowReopen = resolve; });
            }
            return orig(input, init);
          };
        })()`);
        await p.evaluate(`history.back()`);
        await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(cfg.selector)}))`), Boolean, 5000, `${cfg.name} waiting sign shown during slow reopen`);
        await p.evaluate(`window.__releaseSlowReopen(); window.__releaseSlowReopen = null;`);
        await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, `${cfg.name} frame shown after release`);
      } finally {
        await p.close();
      }
    }
    await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
  }, 90_000);

  test("UX11: Back during a slow reopen wait restores the drawn frame and leaves no waiting sign", async () => {
    const appId = await publishOutsideApp("@cs", "back-wait-316", "1.0.0", ["atom.get"], ["atom.get"], ["atom.file.markdown"]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "BackWait316", type: "atom.folder" } })).body.id as Id;
    const doc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Stay.md", type: "atom.file.markdown", text: "# Stay" } })).body.id as Id;
    const opened = await adminAsk("POST", `/api/v1/apps/${appId}/open`, { atom: doc, mode: "read", consent: doc, grants: ["atom.get"] });
    expect(opened.status).toBe(200);
    expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: opened.body.frame })).status).toBe(200);

    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);
      await p.go(`${origin}/atoms/${folder}`);
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${doc}"]')`, { timeoutMs: 5000 })).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "Stay.md frame shown");
      const explorerSrc = await p.evaluate<string>(`document.querySelector('iframe.app-frame[data-frame-state="shown"]')?.src ?? ""`);

      // Push an app step for the same file, then go Back so Forward triggers reopen over the drawn frame.
      await p.evaluate(`history.pushState({ pos: (history.state?.pos ?? 0) + 1, app: ${JSON.stringify(appId)}, chosen: ${JSON.stringify(doc)} }, "", "/atoms/${doc}"); history.back();`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "back in Explorer with frame drawn");

      // Hold `/apps?for=<doc>` so Forward enters waiting and hides the drawn frame.
      await p.evaluate(`(() => {
        window.__appsDone316 = false;
        window.__releaseApps316 = null;
        const orig = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (u.includes(${JSON.stringify(`/api/v1/apps?for=${encodeURIComponent(doc)}`)})) {
            await new Promise(resolve => { window.__releaseApps316 = resolve; });
            const res = await orig(input, init);
            window.__appsDone316 = true;
            return res;
          }
          return orig(input, init);
        };
      })()`);

      await p.evaluate(`history.forward()`);
      await waitFor(() => p.evaluate<boolean>(`(() => {
        const f = document.querySelector('iframe.app-frame[data-frame-state="shown"]');
        return f !== null && getComputedStyle(f).visibility === "hidden" && f.inert === true && document.querySelector('.explorer-body .waiting') !== null;
      })()`), Boolean, 5000, "reopen waiting sign hides drawn frame");

      // Press Back mid-wait, wait for popstate, assert directly (no 5 s until) that Back did not blank the frame,
      // then release the held response and confirm it stays visible.
      await p.evaluate(`(() => {
        window.__backPopped316 = false;
        window.addEventListener("popstate", () => { window.__backPopped316 = true; }, { once: true });
        history.back();
      })()`);
      await waitFor(() => p.evaluate<boolean>(`window.__backPopped316 === true`), Boolean, 5000, "popstate fired after Back");
      await nextFrames(p, 2);
      expect(await p.evaluate<{ sameSrc: boolean; visible: boolean; inert: boolean; waiting: boolean }>(`(() => {
        const f = document.querySelector('iframe.app-frame[data-frame-state="shown"]');
        return {
          sameSrc: f !== null && f.src === ${JSON.stringify(explorerSrc)},
          visible: f !== null && getComputedStyle(f).visibility !== "hidden",
          inert: f !== null && f.inert === true,
          waiting: document.querySelector('.explorer-body .waiting') !== null,
        };
      })()`), "immediate Back state before releasing held response").toEqual({ sameSrc: true, visible: true, inert: false, waiting: false });
      await p.evaluate(`window.__releaseApps316(); window.__releaseApps316 = null;`);
      await waitFor(() => p.evaluate<boolean>(`window.__appsDone316 === true`), Boolean, 5000, "held /apps?for= settled");
      await nextFrames(p, 2);
      expect(await p.evaluate<{ sameSrc: boolean; visible: boolean; inert: boolean; waiting: boolean }>(`(() => {
        const f = document.querySelector('iframe.app-frame[data-frame-state="shown"]');
        return {
          sameSrc: f !== null && f.src === ${JSON.stringify(explorerSrc)},
          visible: f !== null && getComputedStyle(f).visibility !== "hidden",
          inert: f !== null && f.inert === true,
          waiting: document.querySelector('.explorer-body .waiting') !== null,
        };
      })()`)).toEqual({ sameSrc: true, visible: true, inert: false, waiting: false });
    } finally {
      await p.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("UX11: reload with a withdrawn app clears history.state.app and opens the file even when atoms-store loads after /apps?for=", async () => {
    const appId = await publishOutsideApp("@cs", "late-store-316", "1.0.0", ["atom.get"], ["atom.get"], ["atom.file.markdown"]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "LateStore316", type: "atom.folder" } })).body.id as Id;
    const doc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "LateStore.md", type: "atom.file.markdown", text: "# Late" } })).body.id as Id;
    const opened = await adminAsk("POST", `/api/v1/apps/${appId}/open`, { atom: doc, mode: "read", consent: doc, grants: ["atom.get"] });
    expect(opened.status).toBe(200);
    expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: opened.body.frame })).status).toBe(200);

    // Find the lazy chunk that registers `atoms-store` hooks (separate from `opening.ts`).
    const built = await shellOf();
    const dec = new TextDecoder();
    let storeChunk = "";
    for (const [name, entry] of built.files.entries()) {
      if (!name.endsWith(".js")) continue;
      const body = typeof entry === "string" ? entry : entry instanceof Uint8Array ? dec.decode(entry) : dec.decode((entry as { body: Uint8Array }).body);
      if (body.includes("onClearStepApp") && !body.includes("That app is no longer available")) {
        storeChunk = `/${name}`;
        break;
      }
    }
    expect(storeChunk.endsWith(".js")).toBe(true);

    // Proxy that holds back ONLY the `atoms-store` chunk until `/api/v1/apps?for=<doc>` has answered
    // with the app omitted (simulating a withdrawn app while keeping the built-in fallback app).
    let holdStore = false;
    let releaseStore!: () => void;
    const storeGate = new Promise<void>(r => { releaseStore = r; });
    let appsAnswered = false;
    const targetOrigin = origin!;
    const targetHost = new URL(targetOrigin).host;
    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        const headers = new Headers(req.headers);
        headers.set("host", targetHost);
        if (headers.has("origin")) headers.set("origin", targetOrigin);
        if (headers.has("referer")) headers.set("referer", headers.get("referer")!.replace(u.origin, targetOrigin));
        headers.delete("accept-encoding");
        if (holdStore && u.pathname === storeChunk) {
          await storeGate;
        }
        const upstream = await fetch(`${targetOrigin}${u.pathname}${u.search}`, {
          method: req.method,
          headers,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
          redirect: "manual",
        });
        const resHeaders = new Headers(upstream.headers);
        resHeaders.delete("content-encoding");
        resHeaders.delete("content-length");
        if (holdStore && u.pathname === "/api/v1/apps" && u.searchParams.get("for") === doc) {
          const data = (await upstream.json()) as { apps: Array<{ id: string }> };
          const filtered = { ...data, apps: data.apps.filter(a => a.id !== appId) };
          appsAnswered = true;
          return new Response(JSON.stringify(filtered), { status: upstream.status, headers: resHeaders });
        }
        return new Response(upstream.body, { status: upstream.status, headers: resHeaders });
      },
    });
    const proxyOrigin = `http://127.0.0.1:${proxy.port}`;
    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await p.go(proxyOrigin);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector(".sign-in"))`), Boolean, 5000, "sign-in screen on proxy");
      await showPasswordSignIn(p);
      await p.evaluate(`(() => {
        const set = (el, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v); el.dispatchEvent(new Event("input", { bubbles: true })); };
        set(document.querySelector('input[autocomplete="username"]'), ${JSON.stringify(ADMIN.name)});
        set(document.querySelector('input[type="password"]'), ${JSON.stringify(ADMIN.password)});
        document.querySelector("form").requestSubmit();
      })()`);
      await waitFor(() => p.evaluate<boolean>(`!document.querySelector(".sign-in") && Boolean(document.querySelector(".shell"))`), Boolean, 5000, "signed in on proxy");
      await p.go(`${proxyOrigin}/atoms/${doc}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "initial file opened on proxy");
      await p.evaluate(`history.replaceState({ ...history.state, app: ${JSON.stringify(appId)} }, "", location.pathname)`);

      holdStore = true;
      await p.reload();
      await waitFor(() => Promise.resolve(appsAnswered), Boolean, 6000, "/apps?for= answered while atoms-store chunk held");
      await waitFor(() => p.evaluate<boolean>(`history.state?.app == null`), Boolean, 6000, "history.state.app cleared before atoms-store arrives");
      releaseStore();
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.banner.info'))`), Boolean, 6000, "no-app banner flushed when atoms-store registered");
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 6000, "fallback file frame opened");
      expect(await p.evaluate<{ app: unknown; text: string }>(`({ app: history.state?.app ?? null, text: document.querySelector('.banner.info')?.textContent ?? "" })`)).toEqual({
        app: null,
        text: "That app is no longer available.",
      });
    } finally {
      releaseStore();
      await p.close();
      proxy.stop(true);
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("UX11: switching between two standalone app steps with a slow lookup shows Waiting under the opening file's name", async () => {
    const appA = await publishOutsideApp("@cs", "switch-a-316", "1.0.0", ["atom.get"], ["atom.get"], ["atom.file.markdown"]);
    const appB = await publishOutsideApp("@cs", "switch-b-316", "1.0.0", ["atom.get"], ["atom.get"], ["atom.file.markdown"]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "SwitchApp316", type: "atom.folder" } })).body.id as Id;
    const docA = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Alpha.md", type: "atom.file.markdown", text: "# Alpha" } })).body.id as Id;
    const docB = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Beta.md", type: "atom.file.markdown", text: "# Beta" } })).body.id as Id;
    for (const [app, doc] of [[appA, docA], [appB, docB]] as const) {
      const o = await adminAsk("POST", `/api/v1/apps/${app}/open`, { atom: doc, mode: "read", consent: doc, grants: ["atom.get"] });
      expect(o.status).toBe(200);
      expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: o.body.frame })).status).toBe(200);
    }

    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);
      await p.go(`${origin}/atoms/${docA}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "Alpha.md opened");
      await p.evaluate(`(() => {
        history.replaceState({ ...history.state, app: ${JSON.stringify(appA)}, chosen: ${JSON.stringify(docA)} }, "", "/atoms/${docA}");
        history.pushState({ pos: (history.state?.pos ?? 0) + 1 }, "", "/");
        history.pushState({ pos: (history.state?.pos ?? 0) + 1, app: ${JSON.stringify(appB)}, chosen: ${JSON.stringify(docB)} }, "", "/atoms/${docB}");
      })()`);
      // Trigger standalone reopen on Beta.md (`appB`) by reloading at its step.
      await p.reload();
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.app-view') && document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "standalone AppView on Beta.md");

      // Delay `/apps?for=<docA>` so switching directly via `history.go(-2)` keeps AppView waiting.
      await p.evaluate(`(() => {
        window.__releaseSwitchA = null;
        const orig = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (u.includes(${JSON.stringify(`/api/v1/apps?for=${encodeURIComponent(docA)}`)})) {
            await new Promise(resolve => { window.__releaseSwitchA = resolve; });
          }
          return orig(input, init);
        };
      })()`);

      await p.evaluate(`history.go(-2)`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(window.__releaseSwitchA !== null && document.querySelector('.app-view .waiting'))`), Boolean, 3000, "AppView shows Waiting while switching to Alpha.md");
      const waitingView = await p.evaluate<{ title: string; boxHidden: boolean; frameHidden: boolean }>(`(() => {
        const f = document.querySelector('iframe.app-frame[data-frame-state="shown"]');
        return {
          title: document.querySelector('.app-view .band-title')?.textContent?.trim() ?? "",
          boxHidden: Boolean(document.querySelector('.app-view .app-frame-box')?.hasAttribute('hidden')),
          frameHidden: f !== null && getComputedStyle(f).visibility === "hidden",
        };
      })()`);
      expect(waitingView).toEqual({ title: "Alpha.md", boxHidden: true, frameHidden: true });

      await p.evaluate(`window.__releaseSwitchA(); window.__releaseSwitchA = null;`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.app-view') && !document.querySelector('.app-view .waiting') && document.querySelector('iframe.app-frame[data-frame-state="shown"]')?.src.includes(${JSON.stringify(`/api/v1/apps/${appA}/`)}))`), Boolean, 5000, "Alpha.md standalone frame shown");
    } finally {
      await p.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("UX11: queued reopen hooks from a left step never run on Back after a 503 atoms-store load", async () => {
    const appId = await publishOutsideApp("@cs", "stale-queue-316", "1.0.0", ["atom.get"], ["atom.get"], ["atom.file.markdown"]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "StaleQueue316", type: "atom.folder" } })).body.id as Id;
    const note = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "note.md", type: "atom.file.markdown", text: "# NOTE" } })).body.id as Id;
    const uDoc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "u-doc.md", type: "atom.file.markdown", text: "# UDOC" } })).body.id as Id;

    const built = await shellOf();
    const dec = new TextDecoder();
    let storeChunk = "";
    for (const [name, entry] of built.files.entries()) {
      if (!name.endsWith(".js")) continue;
      const body = typeof entry === "string" ? entry : entry instanceof Uint8Array ? dec.decode(entry) : dec.decode((entry as { body: Uint8Array }).body);
      if (body.includes("onClearStepApp") && !body.includes("That app is no longer available")) {
        storeChunk = `/${name}`;
        break;
      }
    }
    expect(storeChunk.endsWith(".js")).toBe(true);

    let failStore = false;
    let storeFailed = false;
    let appsAnsweredGone = false;
    const targetOrigin = origin!;
    const targetHost = new URL(targetOrigin).host;
    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (failStore && u.pathname === storeChunk) {
          storeFailed = true;
          return new Response("unavailable", { status: 503, headers: { "content-type": "text/plain" } });
        }
        const headers = new Headers(req.headers);
        headers.set("host", targetHost);
        if (headers.has("origin")) headers.set("origin", targetOrigin);
        if (headers.has("referer")) headers.set("referer", headers.get("referer")!.replace(u.origin, targetOrigin));
        headers.delete("accept-encoding");
        const upstream = await fetch(`${targetOrigin}${u.pathname}${u.search}`, {
          method: req.method,
          headers,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
          redirect: "manual",
        });
        const resHeaders = new Headers(upstream.headers);
        resHeaders.delete("content-encoding");
        resHeaders.delete("content-length");
        if (failStore && u.pathname === "/api/v1/apps" && u.searchParams.get("for") === uDoc) {
          const data = (await upstream.json()) as { apps: Array<{ id: string }> };
          appsAnsweredGone = true;
          return new Response(JSON.stringify({ ...data, apps: data.apps.filter(a => a.id !== appId) }), { status: upstream.status, headers: resHeaders });
        }
        return new Response(upstream.body, { status: upstream.status, headers: resHeaders });
      },
    });
    const proxyOrigin = `http://127.0.0.1:${proxy.port}`;
    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Network.enable");
      await p.send("Network.setCacheDisabled", { cacheDisabled: true });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await p.go(proxyOrigin);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector(".sign-in"))`), Boolean, 5000, "sign-in screen on proxy");
      await showPasswordSignIn(p);
      await p.evaluate(`(() => {
        const set = (el, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v); el.dispatchEvent(new Event("input", { bubbles: true })); };
        set(document.querySelector('input[autocomplete="username"]'), ${JSON.stringify(ADMIN.name)});
        set(document.querySelector('input[type="password"]'), ${JSON.stringify(ADMIN.password)});
        document.querySelector("form").requestSubmit();
      })()`);
      await waitFor(() => p.evaluate<boolean>(`!document.querySelector(".sign-in") && Boolean(document.querySelector(".shell"))`), Boolean, 5000, "signed in on proxy");

      // History: /atoms/<folder> { chosen: note.md, open: true }, then app step for u-doc.md (app gone).
      await p.go(`${proxyOrigin}/atoms/${folder}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector(".crumbs .crumb-last"))`), Boolean, 5000, "folder opened");
      await p.evaluate(`(() => {
        history.replaceState({ pos: 1, chosen: ${JSON.stringify(note)}, open: true }, "", "/atoms/${folder}");
        history.pushState({ pos: 2, app: ${JSON.stringify(appId)}, chosen: ${JSON.stringify(uDoc)} }, "", "/atoms/${uDoc}");
      })()`);
      expect(await p.evaluate<string>(`history.state?.app ?? ""`)).toBe(appId);

      // Reload u-doc's app step while atoms-store returns 503; /apps?for=u-doc answers gone and queues hooks.
      failStore = true;
      await p.reload();
      await waitFor(() => Promise.resolve(storeFailed && appsAnsweredGone), Boolean, 6000, "503 store chunk and gone /apps?for=u-doc");
      await waitFor(() => p.evaluate<boolean>(`Boolean([...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Try again"))`), Boolean, 5000, "Try again shown");

      // Go Back to note.md's step, allow atoms-store to load, then press Try again.
      await p.evaluate(`history.back()`);
      await waitFor(() => p.evaluate<boolean>(`history.state?.chosen === ${JSON.stringify(note)}`), Boolean, 4000, "Back landed on note.md step");
      failStore = false;
      await p.evaluate(`[...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Try again")?.click()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 6000, "note.md frame opened after Try again");

      const res = await p.evaluate<{ chosen: unknown; banner: string | null; text: string }>(`({
        chosen: history.state?.chosen ?? null,
        banner: document.querySelector(".banner.info")?.textContent ?? null,
        text: document.body.innerText,
      })`);
      expect(res.chosen).toBe(note);
      expect(res.banner).toBeNull();
      expect(res.text).toContain("note.md");
      expect(res.text).not.toContain("u-doc.md");
    } finally {
      await p.close();
      proxy.stop(true);
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("Chrome: UX11 Open with another app shows waiting; stale taken-back button refreshes to replacement version", async () => {
    const typesRoot = (await atom!.kernel.byUrn("types"))!.id;
    expect((await adminAsk("POST", "/api/v1/atoms", { parent_id: typesRoot, doc: { name: "cs.openwithwait", type: "atom.type" } })).status).toBe(201);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "OpenWithWait", type: "atom.folder" } })).body.id as Id;
    const doc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "ow-doc", type: "cs.openwithwait" } })).body.id as Id;
    const sent = archive([{ path: `package/${ENTRY}`, content: MODULE }]);
    expect((await adminAsk("PUT", `/api/v1/registry/@cs/ow-first/files/${sent.digest}`, undefined, sent.bytes)).status).toBeLessThan(202);
    expect((await adminAsk("PUT", "/api/v1/registry/@cs/ow-first/1.0.0", { kind: "fnet.flow", doc: { app: { entry: ENTRY, opens: ["cs.openwithwait"], asks: ["atom.get"] } }, files: { build: sent.digest } })).status).toBe(201);
    expect((await adminAsk("PUT", "/api/v1/registry/@cs/ow-first/1.0.0/app", { app: true, opens: ["cs.openwithwait"], grants: ["atom.get"], current: ADMIN.password })).status).toBe(200);
    const secondApp = await publishOutsideApp("@cs", "ow-second", "1.0.0", ["atom.get"], ["atom.get"], ["cs.openwithwait"]);
    const p6 = await openChrome(chrome!);
    try {
      await p6.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p6, ADMIN);
      expect((await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } })).status).toBe(200);
      await p6.go(`${origin}/atoms/${folder}`);
      expect(await clickWhen(p6, `document.querySelector('[data-tree-id="${doc}"]')`)).toBe(true);
      await waitFor(() => p6.evaluate<boolean>(`document.querySelector('.explorer-unconsented button')?.textContent?.includes("Ow first") === true`), Boolean, 5000, "Ow first notice visible");

      // 1. Hold second app's /open; Open with -> Ow second shows waiting sign (not Ow first's notice).
      await p6.evaluate(`(() => {
        window.__releaseOwOpen = null;
        window.__origOwFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (init?.method === "POST" && url.includes("/api/v1/apps/${secondApp}/open")) {
            await new Promise(resolve => { window.__releaseOwOpen = resolve; });
          }
          return window.__origOwFetch(input, init);
        };
      })()`);
      await p6.evaluate(`(() => {
        const row = document.querySelector('[data-tree-id="${doc}"]');
        const rc = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rc.left + 80, clientY: rc.top + 14 }));
      })()`);
      expect(await clickWhen(p6, `[...document.querySelectorAll('[role="menu"] [data-action="open-with"]')].find(b => b.textContent?.includes("Ow second"))`)).toBe(true);
      await waitFor(() => p6.evaluate<boolean>(`window.__releaseOwOpen !== null`), Boolean, 5000, "Ow second's /open held");
      await waitFor(
        () => p6.evaluate<{ waiting: boolean; firstBtn: boolean }>(`({
          waiting: Boolean(document.querySelector('.explorer-body .waiting, .open-surface .waiting, [aria-busy="true"]')),
          firstBtn: Boolean(document.querySelector('.explorer-unconsented button')?.textContent?.includes("Ow first")),
        })`),
        mid => mid.waiting && !mid.firstBtn,
        5000,
        "waiting sign in place of Ow first's notice while Ow second's /open is held",
      );
      await p6.evaluate(`window.fetch = window.__origOwFetch; window.__releaseOwOpen();`);
      await waitFor(() => p6.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button'))`), Boolean, 5000, "unconsented notice settled again");

      // 2. Take back ow-first 1.0.0; pressing the drawn button fails (404) and refreshes the pane to Ow second.
      await p6.go(`${origin}/atoms/${folder}`);
      expect(await clickWhen(p6, `document.querySelector('[data-tree-id="${doc}"]')`)).toBe(true);
      // The button is drawn from the page's own look at the apps: only then is its app taken back.
      await waitFor(() => p6.evaluate<boolean>(`document.querySelector('.explorer-unconsented button')?.textContent?.includes("Ow first") === true`), Boolean, 5000, "Ow first drawn again");
      expect((await adminAsk("PUT", "/api/v1/registry/@cs/ow-first/1.0.0/app", { app: false })).status).toBe(200);
      // Wait for stale button press to return 404 and re-ask for the file, updating to Ow second.
      expect(await clickWhen(p6, `document.querySelector('.explorer-unconsented button')?.textContent?.includes("Ow first") ? document.querySelector('.explorer-unconsented button') : null`, { timeoutMs: 5000 })).toBe(true);
      await waitFor(() => p6.evaluate<boolean>(`document.querySelector('.explorer-unconsented button')?.textContent?.includes("Ow second") === true`), Boolean, 5000, "pane refreshed to Ow second after failed stale button press");
    } finally {
      await p6.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("Create file held while navigating to Home never shows a consent sheet over Home", async () => {
    const appId = await publishOutsideApp("@cs", "home-stale-316", "1.0.0", ["atom.get", "atom.edit"], ["atom.get", "atom.edit"], ["atom.file.markdown"]);
    expect((await adminAsk("PUT", `/api/v1/me/apps/${encodeURIComponent(appId)}`, { default_for: ["atom.file.markdown"] })).status).toBe(200);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "HomeStale316", type: "atom.folder" } })).body.id as Id;
    const seed = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Seed.md", type: "atom.file.markdown", text: "# Seed" } })).body.id as Id;
    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);
      await p.go(`${origin}/atoms/${folder}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${seed}"]'))`), Boolean, 5000, "seed listed");
      await p.evaluate(`(() => {
        window.__releaseCreateAtom = null;
        const orig = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (init?.method === "POST" && url.endsWith("/api/v1/atoms")) {
            const res = await orig(input, init);
            await new Promise(resolve => { window.__releaseCreateAtom = resolve; });
            return res;
          }
          return orig(input, init);
        };
      })()`);
      expect(await clickWhen(p, `document.querySelector('button[aria-label="New"]')`)).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll('[role="menuitem"], dialog[open] button')].find(b => b.textContent?.includes("New file"))`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('dialog[open] input[type="text"], dialog[open] input:not([type])'))`), Boolean, 4000, "New file input mounted");
      await p.evaluate(`(() => {
        const input = document.querySelector('dialog[open] input[type="text"], dialog[open] input:not([type])');
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        set.call(input, "Late.md");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      expect(await clickWhen(p, `document.querySelector('dialog[open] input')?.value === "Late.md" ? document.querySelector('dialog[open] button[type="submit"]') : null`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`window.__releaseCreateAtom !== null`), Boolean, 5000, "create held");
      // Navigate to Home while Create is in flight, then release Create.
      expect(await clickWhen(p, `[...document.querySelectorAll(".side-place, a[href='/']")].find(b => b.textContent?.trim() === "Home")`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`location.pathname === "/"`), Boolean, 4000, "at Home");
      await p.evaluate(`window.__releaseCreateAtom(); window.__releaseCreateAtom = null;`);
      // timer-wait: confirm stale consent sheet does not pop over Home after create resolves
      await Bun.sleep(400);
      expect(await p.evaluate<boolean>(`location.pathname === "/" && !document.querySelector('.consent-title') && !document.querySelector('dialog[open]')`)).toBe(true);
    } finally {
      await p.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("SH13: Don't allow after a 500 keep closes the drawn frame immediately and shows the calm notice with its button", async () => {
    const appId = await publishOutsideApp("@cs", "keep-500-abandon", "1.0.0", ["atom.get", "atom.edit"], ["atom.get", "atom.edit"], ["atom.file.markdown"]);
    expect((await adminAsk("PUT", `/api/v1/me/apps/${encodeURIComponent(appId)}`, { default_for: ["atom.file.markdown"] })).status).toBe(200);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "Keep500Abandon", type: "atom.folder" } })).body.id as Id;
    const fileA = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "DocA.md", type: "atom.file.markdown", text: "# A" } })).body.id as Id;
    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);
      await p.go(`${origin}/atoms/${folder}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${fileA}"]'))`), Boolean, 5000, "DocA listed");
      await p.evaluate(`(() => {
        window.__leaveCalls = 0;
        const orig = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.endsWith("/api/v1/apps/keep")) {
            return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
          }
          if (url.endsWith("/api/v1/apps/leave")) {
            window.__leaveCalls++;
          }
          return orig(input, init);
        };
      })()`);
      // Select DocA -> calm notice -> Allow -> keep answers 500 -> frame A stays drawn.
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${fileA}"]')`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('.explorer-unconsented button')`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.consent-title'))`), Boolean, 4000, "consent shown");
      await waitFor(() => p.evaluate<boolean>(`Boolean([...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Allow" && !b.disabled))`), Boolean, 5000, "Allow enabled after 500 ms guard");
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Allow")`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.frame-host iframe.app-frame')) && !document.querySelector('dialog[open]')`), Boolean, 5000, "DocA frame drawn");

      // Click Edit -> consent sheet appears again -> simulate step holding app -> Don't allow.
      expect(await clickWhen(p, `[...document.querySelectorAll('.explorer-action-btn, .app-view button')].find(b => b.textContent?.trim() === "Edit")`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.consent-title'))`), Boolean, 4000, "edit consent shown");
      await p.evaluate(`history.replaceState({ ...(history.state ?? {}), app: ${JSON.stringify(appId)} }, "")`);
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Don’t allow" || b.textContent?.trim() === "Don't allow")`)).toBe(true);
      await waitFor(
        () => p.evaluate<boolean>(`!document.querySelector('.frame-host iframe.app-frame') && Boolean(document.querySelector('.explorer-unconsented button')) && window.__leaveCalls >= 1`),
        Boolean,
        5000,
        "drawn frame closed immediately with calm notice and leave sent",
      );
      expect(await p.evaluate<number>(`window.__leaveCalls`)).toBe(1);
      // history.state.app is cleared so reloading does not re-open the refused consent sheet.
      expect(await p.evaluate<string | null>(`history.state?.app ?? null`)).toBeNull();
      await p.reload();
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button'))`), Boolean, 5000, "reloaded without reopening consent");
      expect(await p.evaluate<boolean>(`!document.querySelector('.consent-title')`)).toBe(true);
    } finally {
      await p.close();
      await adminAsk("DELETE", `/api/v1/apps/${encodeURIComponent(appId)}`);
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("SH13: refusing after a drawn edit frame's keep answered 504 sends leave at once while draft save still works", async () => {
    const appId = await publishOutsideApp("@cs", "edit-keep504-309", "1.0.0", ["atom.get", "atom.edit"], ["atom.get", "atom.edit"], ["atom.file.markdown"]);
    expect((await adminAsk("PUT", `/api/v1/me/apps/${encodeURIComponent(appId)}`, { default_for: ["atom.file.markdown"] })).status).toBe(200);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "EditKeep504", type: "atom.folder" } })).body.id as Id;
    const fileA = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "DocA.md", type: "atom.file.markdown", text: "# A" } })).body.id as Id;
    const docARev = (await adminAsk("GET", `/api/v1/atoms/${fileA}`)).body.revision as number;
    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);
      await p.go(`${origin}/atoms/${folder}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${fileA}"]'))`), Boolean, 5000, "DocA listed");
      await p.evaluate(`(() => {
        window.__editOpens = [];
        window.__leaves = [];
        window.__refusedAt = 0;
        const orig = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.endsWith("/api/v1/apps/keep")) {
            return new Response(JSON.stringify({ error: "server.failed" }), { status: 504, headers: { "content-type": "application/json" } });
          }
          if (url.endsWith("/api/v1/apps/leave")) {
            const body = init?.body ? JSON.parse(String(init.body)) : {};
            window.__leaves.push({ frame: body.frame ?? null, dt: window.__refusedAt ? performance.now() - window.__refusedAt : -1 });
          }
          const res = await orig(input, init);
          if (url.includes("/open") && res.ok) {
            const body = init?.body ? JSON.parse(String(init.body)) : {};
            if (body.mode === "edit") {
              const data = await res.clone().json();
              window.__editOpens.push({ frame: data.frame, token: data.token });
            }
          }
          return res;
        };
      })()`);
      // Select DocA -> notice -> Open -> Allow (read) -> Edit -> Allow (edit, keep answers 504).
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${fileA}"]')`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('.explorer-unconsented button')`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.consent-title'))`), Boolean, 4000, "read consent shown");
      await waitFor(() => p.evaluate<boolean>(`Boolean([...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Allow" && !b.disabled))`), Boolean, 5000, "Allow enabled after 500 ms guard");
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Allow")`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.frame-host iframe.app-frame')) && !document.querySelector('dialog[open]')`), Boolean, 5000, "read frame drawn");
      expect(await clickWhen(p, `[...document.querySelectorAll('.explorer-action-btn, .app-view button')].find(b => b.textContent?.trim() === "Edit")`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.consent-title'))`), Boolean, 4000, "edit consent shown");
      await waitFor(() => p.evaluate<boolean>(`Boolean([...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Allow" && !b.disabled))`), Boolean, 5000, "Allow enabled after 500 ms guard");
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Allow")`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`window.__editOpens.length >= 1 && !document.querySelector('dialog[open]')`), Boolean, 5000, "edit frame drawn with 504 keep");

      // Click Done while the edit frame is drawn -> consent sheet appears again -> click Don't allow.
      expect(await clickWhen(p, `[...document.querySelectorAll('.explorer-action-btn, .app-view button')].find(b => b.textContent?.trim() === "Done")`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.consent-title'))`), Boolean, 4000, "read-after-edit consent shown");
      const editFrame = await p.evaluate<{ frame: string; token: string }>(`window.__editOpens[window.__editOpens.length - 1]`);
      expect(await clickWhen(p, `(() => {
        const btn = [...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Don’t allow" || b.textContent?.trim() === "Don't allow");
        if (btn) window.__refusedAt = performance.now();
        return btn;
      })()`)).toBe(true);

      // Leave for the drawn edit frame must go out immediately (well before the 1 s retiring timer).
      await waitFor(
        () => p.evaluate<boolean>(`window.__leaves.some(l => l.frame === ${JSON.stringify(editFrame.frame)})`),
        Boolean,
        5000,
        "leave sent immediately for drawn edit frame on refusal",
      );
      const hit = await p.evaluate<{ frame: string | null; dt: number } | undefined>(
        `window.__leaves.find(l => l.frame === ${JSON.stringify(editFrame.frame)})`,
      );
      expect(hit?.dt).toBeGreaterThanOrEqual(0);
      expect(hit?.dt).toBeLessThan(800);

      // Token still lives for the 10 s grace window so a pending draft save still succeeds.
      const draftRes = await fetch(`${origin}/api/v1/atoms/${fileA}/draft`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${editFrame.token}`,
          origin: "null",
        },
        body: JSON.stringify({ text: "# Draft saved after immediate leave", revision: docARev }),
      });
      expect(draftRes.status).toBe(200);
    } finally {
      await p.close();
      await adminAsk("DELETE", `/api/v1/apps/${encodeURIComponent(appId)}`);
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("SH13, UX5: phone clears stale failure banner on fallback open, distinguishes revoked app from gone file, and shows one failure banner on 500 open", async () => {
    const typesRoot = (await adminAsk("GET", "/api/v1/urn/types")).body.id as Id;
    expect((await adminAsk("POST", "/api/v1/atoms", { parent_id: typesRoot, doc: { name: "cs.revoked", type: "atom.type" } })).status).toBe(201);
    const appA = await publishOutsideApp("@cs", "gone-phone-a", "1.0.0", ["atom.get", "atom.edit"], ["atom.get", "atom.edit"], ["cs.revoked"]);
    const appKeep = await publishOutsideApp("@cs", "keep-phone-b", "1.0.0", ["atom.get", "atom.edit"], ["atom.get", "atom.edit"], ["cs.revoked"]);
    const appFallback = await publishOutsideApp("@cs", "fallback-phone-c", "1.0.0", ["atom.get", "atom.edit"], ["atom.get", "atom.edit"], ["atom.file.markdown"]);
    expect((await adminAsk("PUT", `/api/v1/me/apps/${encodeURIComponent(appA)}`, { default_for: ["cs.revoked"] })).status).toBe(200);
    expect((await adminAsk("PUT", `/api/v1/me/apps/${encodeURIComponent(appFallback)}`, { default_for: ["atom.file.markdown"] })).status).toBe(200);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "AppOpenErrors", type: "atom.folder" } })).body.id as Id;
    const fileRevoked = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Custom.rev", type: "cs.revoked" } })).body.id as Id;
    const fileA = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Note.md", type: "atom.file.markdown", text: "# Hello" } })).body.id as Id;
    const fileGone = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Vanish.md", type: "atom.file.markdown", text: "# Bye" } })).body.id as Id;

    // On phone: notice shows appA -> revoke appA while appKeep still opens cs.revoked -> banner names appA (not VIEW_GONE).
    const pPhone = await openChrome(chrome!);
    try {
      await pPhone.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
      await browserSignIn(pPhone, ADMIN);
      await pPhone.go(`${origin}/atoms/${fileRevoked}`);
      await waitFor(() => pPhone.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button'))`), Boolean, 5000, "phone notice shown for appA");
      expect((await adminAsk("PUT", `/api/v1/registry/@cs/gone-phone-a/1.0.0/app`, { app: false })).status).toBe(200);
      expect(await clickWhen(pPhone, `document.querySelector('.explorer-unconsented button')`)).toBe(true);
      await waitFor(
        () => pPhone.evaluate<boolean>(`(document.querySelector('.banner.failure')?.textContent ?? "").includes(${JSON.stringify(appGone("Gone phone a"))})`),
        Boolean,
        5000,
        "banner names the revoked app",
      );
      expect(await pPhone.until(`(document.querySelector('.explorer-unconsented button')?.textContent ?? "").includes("Keep phone b")`)).toBe(true);
      // On markdown: revoke appFallback so built-in editor opens cleanly and clears any stale red banner.
      await pPhone.go(`${origin}/atoms/${fileA}`);
      await waitFor(() => pPhone.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button'))`), Boolean, 5000, "phone notice shown for appFallback");
      expect((await adminAsk("PUT", `/api/v1/registry/@cs/fallback-phone-c/1.0.0/app`, { app: false })).status).toBe(200);
      expect(await clickWhen(pPhone, `document.querySelector('.explorer-unconsented button')`)).toBe(true);
      await waitFor(
        () => pPhone.evaluate<boolean>(`Boolean(document.querySelector('.frame-host iframe.app-frame')) && document.querySelectorAll('.banner.failure').length === 0`),
        Boolean,
        5000,
        "fallback app opened on phone with no failure banner left",
      );
    } finally {
      await pPhone.close();
      await adminAsk("DELETE", `/api/v1/apps/${encodeURIComponent(appKeep)}`);
    }

    // Re-publish fresh app for gone-file check, 500 open check, and Try again -> app.unconsented check.
    const appB = await publishOutsideApp("@cs", "err-500-b", "1.0.0", ["atom.get", "atom.edit"], ["atom.get", "atom.edit"], ["atom.file.markdown"]);
    expect((await adminAsk("PUT", `/api/v1/me/apps/${encodeURIComponent(appB)}`, { default_for: ["atom.file.markdown"] })).status).toBe(200);

    // File deleted before pressing Open with (phone & wide): shows one calm VIEW_GONE banner, never a failure banner or appB.
    const pGone = await openChrome(chrome!);
    try {
      await pGone.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
      await withoutLiveNews(pGone); // the press comes before the news of the removal
      await browserSignIn(pGone, ADMIN);
      for (const vp of [
        { width: 390, height: 844, mobile: true, label: "phone" },
        { width: 1280, height: 800, mobile: false, label: "wide" },
      ]) {
        if (!vp.mobile) await resize(pGone, vp, `document.body !== null`);
        const goneId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: `Gone-${vp.label}.md`, type: "atom.file.markdown", text: "x" } })).body.id as Id;
        await pGone.go(`${origin}/atoms/${goneId}`);
        await waitFor(() => pGone.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button'))`), Boolean, 5000, `${vp.label} notice shown`);
        expect((await adminAsk("DELETE", `/api/v1/atoms/${goneId}`)).status).toBe(200);
        await pGone.evaluate(`(() => {
          const orig = window.fetch.bind(window);
          window.__releaseGoneOpen = null;
          window.fetch = (input, init) => {
            const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (u.includes("/open") && (init?.method ?? "GET").toUpperCase() === "POST") {
              return new Promise(resolve => { window.__releaseGoneOpen = () => resolve(orig(input, init)); });
            }
            return orig(input, init);
          };
        })()`);
        expect(await clickWhen(pGone, `document.querySelector('.explorer-unconsented button')`)).toBe(true);
        await waitFor(() => pGone.evaluate<boolean>(`typeof window.__releaseGoneOpen === "function"`), Boolean, 5000, `${vp.label} /open held`);
        await pGone.evaluate(`window.__releaseGoneOpen()`);
        await waitFor(
          () => pGone.evaluate<boolean>(`(document.querySelector('.banner.info')?.textContent ?? "").includes(${JSON.stringify(VIEW_GONE)})`),
          Boolean,
          5000,
          `${vp.label} gone file shows VIEW_GONE instead of naming app`,
        );
        expect(await pGone.evaluate<number>(`document.querySelectorAll('.banner.failure').length`)).toBe(0);
        expect(await pGone.evaluate<boolean>(`!(document.querySelector('.banner.info')?.textContent ?? "").includes("err-500-b")`)).toBe(true);
      }
    } finally {
      await pGone.close();
    }

    // Wide Edit on a deleted open file shows one calm VIEW_GONE banner, never a failure banner alongside it.
    const wideEditGone = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "WideEditGone.md", type: "atom.file.markdown", text: "edit me" } })).body.id as Id;
    const oEdit = await adminAsk("POST", `/api/v1/apps/${encodeURIComponent(appB)}/open`, { atom: wideEditGone, mode: "read", consent: wideEditGone, grants: ["atom.get", "atom.edit"] });
    expect(oEdit.status).toBe(200);
    expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: oEdit.body.frame })).status).toBe(200);
    const pEditGone = await openChrome(chrome!);
    try {
      await pEditGone.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await withoutLiveNews(pEditGone); // the press comes before the news of the removal
      await browserSignIn(pEditGone, ADMIN);
      await pEditGone.go(`${origin}/atoms/${wideEditGone}`);
      await waitFor(() => pEditGone.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]')) && [...document.querySelectorAll(".explorer-action-btn")].some(b => b.textContent?.trim() === "Edit")`), Boolean, 5000, "wideEditGone open ready");
      expect((await adminAsk("DELETE", `/api/v1/atoms/${wideEditGone}`)).status).toBe(200);
      expect(await clickWhen(pEditGone, `[...document.querySelectorAll(".explorer-action-btn")].find(b => b.textContent?.trim() === "Edit")`)).toBe(true);
      await waitFor(
        () => pEditGone.evaluate<boolean>(`(document.querySelector('.banner.info')?.textContent ?? "").includes(${JSON.stringify(VIEW_GONE)})`),
        Boolean,
        5000,
        "wide Edit on deleted file shows VIEW_GONE",
      );
      expect(await pEditGone.evaluate<number>(`document.querySelectorAll('.banner.failure').length`)).toBe(0);
    } finally {
      await pEditGone.close();
    }

    // 500 on /open -> exactly ONE .banner.failure and one "Try again" on both desktop and phone;
    // Try again succeeding into app.unconsented clears any stale red failure banner.
    const pErr = await openChrome(chrome!);
    try {
      await pErr.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(pErr, ADMIN);
      for (const vp of [
        { width: 1280, height: 800, mobile: false },
        { width: 390, height: 844, mobile: true },
      ]) {
        if (vp.width === 390) {
          await resize(pErr, vp, `document.body !== null`);
        }
        await pErr.go(`${origin}/atoms/${fileA}`);
        await waitFor(() => pErr.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button'))`), Boolean, 5000, `notice shown at ${vp.width}`);
        await pErr.evaluate(`(() => {
          window.__failOpen = true;
          const orig = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (url.includes("/open") && init?.method === "POST" && window.__failOpen) {
              return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
            }
            return orig(input, init);
          };
        })()`);
        expect(await clickWhen(pErr, `document.querySelector('.explorer-unconsented button')`)).toBe(true);
        await waitFor(
          () => pErr.evaluate<boolean>(`[...document.querySelectorAll('button')].some(b => b.textContent?.trim() === "Try again")`),
          Boolean,
          5000,
          `Try again shown at ${vp.width}`,
        );
        expect(await pErr.evaluate<number>(`document.querySelectorAll('.banner.failure').length`)).toBe(1);
        expect(await pErr.evaluate<number>(`[...document.querySelectorAll('button')].filter(b => b.textContent?.trim() === "Try again").length`)).toBe(1);
        await pErr.evaluate(`window.__failOpen = false;`);
        expect(await clickWhen(pErr, `[...document.querySelectorAll('button')].find(b => b.textContent?.trim() === "Try again")`)).toBe(true);
        await waitFor(
          () => pErr.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button')) && document.querySelectorAll('.banner.failure').length === 0`),
          Boolean,
          5000,
          `calm notice alone after Try again at ${vp.width}`,
        );
      }
    } finally {
      await pErr.close();
      await adminAsk("DELETE", `/api/v1/apps/${encodeURIComponent(appB)}`);
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("S2 UX5/UX11: failed reopen Try again retries app without reloading Explorer, keeps history.state.app cleared, and returns focus for ArrowDown", async () => {
    const appId = await publishOutsideApp("@cs", "s2-retry-reopen", "1.0.0", ["atom.get"], ["atom.get"], ["atom.file.markdown"]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "S2Retry", type: "atom.folder" } })).body.id as Id;
    const docA = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Alpha.md", type: "atom.file.markdown", text: "# A" } })).body.id as Id;
    const docB = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Beta.md", type: "atom.file.markdown", text: "# B" } })).body.id as Id;
    const oA = await adminAsk("POST", `/api/v1/apps/${appId}/open`, { atom: docA, mode: "read", consent: docA, grants: ["atom.get"] });
    expect(oA.status).toBe(200);
    expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: oA.body.frame })).status).toBe(200);

    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);
      await p.go(`${origin}/atoms/${folder}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${docA}"]') && document.querySelector('[data-tree-id="${docB}"]'))`), Boolean, 5000, "both docs listed");

      await p.evaluate(`(() => {
        window.__failReopen = true;
        window.__childrenCalls = 0;
        window.__reopenAttempts = 0;
        const orig = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (u.includes(${JSON.stringify(`/api/v1/atoms/${folder}/children`)})) window.__childrenCalls++;
          if (u.includes(${JSON.stringify(`/api/v1/apps/${appId}/open`)})) {
            window.__reopenAttempts++;
            if (window.__failReopen) return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
          }
          return orig(input, init);
        };
        history.pushState({ pos: (history.state?.pos ?? 0) + 1, app: ${JSON.stringify(appId)}, chosen: ${JSON.stringify(docA)} }, "", "/atoms/${docA}");
        history.back();
      })()`);
      await waitFor(() => p.evaluate<boolean>(`history.state?.app === undefined`), Boolean, 3000, "back at folder");
      await p.evaluate(`window.__childrenCalls = 0; history.forward();`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.banner.failure .banner-action'))`), Boolean, 5000, "failure banner shown");

      // history.state.app stays cleared and focus returns to Alpha.md row.
      expect(await p.evaluate<unknown>(`history.state?.app`)).toBeUndefined();
      await waitFor(() => p.evaluate<string>(`document.activeElement?.getAttribute("data-tree-id") ?? ""`), id => id === docA, 3000, "focus returned to Alpha.md after failed Forward");

      // Clicking "Try again" retries the same app & file WITHOUT reloading Explorer's folder list.
      const beforeChildren = await p.evaluate<number>(`window.__childrenCalls`);
      await p.evaluate(`window.__failReopen = false;`);
      expect(await clickWhen(p, `document.querySelector('.banner.failure .banner-action')`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.app-view') && document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "Try again reopened app");
      expect(await p.evaluate<number>(`window.__reopenAttempts`)).toBeGreaterThanOrEqual(2);
      expect(await p.evaluate<number>(`window.__childrenCalls`)).toBe(beforeChildren);

      // Go back and fail reopen a second time, then confirm ArrowDown immediately moves from Alpha.md to Beta.md.
      await p.evaluate(`window.__failReopen = true; history.back();`);
      await waitFor(() => p.evaluate<boolean>(`location.pathname === "/atoms/${folder}" && !document.querySelector('.app-view')`), Boolean, 4000, "returned to Explorer");
      await p.evaluate(`history.pushState({ pos: (history.state?.pos ?? 0) + 1, app: ${JSON.stringify(appId)}, chosen: ${JSON.stringify(docA)} }, "", "/atoms/${docA}"); history.back();`);
      await waitFor(() => p.evaluate<boolean>(`history.state?.app === undefined`), Boolean, 3000, "back at folder again");
      await p.evaluate(`history.forward();`);
      await waitFor(() => p.evaluate<string>(`document.activeElement?.getAttribute("data-tree-id") ?? ""`), id => id === docA, 3000, "focus on Alpha.md after second failed Forward");
      await p.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }))`);
      await waitFor(() => p.evaluate<string>(`document.activeElement?.getAttribute("data-tree-id") ?? ""`), id => id === docB, 3000, "ArrowDown moved to Beta.md");
    } finally {
      await p.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("S2 UX11: focus returns to chosen row after Don't allow on unconsented Explorer app", async () => {
    const appId = await publishOutsideApp("@cs", "s2-refuse-focus", "1.0.0", ["atom.get"], ["atom.get"], ["atom.file.markdown"]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "S2RefuseFocus", type: "atom.folder" } })).body.id as Id;
    const docA = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Alpha.md", type: "atom.file.markdown", text: "# A" } })).body.id as Id;
    const docB = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Beta.md", type: "atom.file.markdown", text: "# B" } })).body.id as Id;
    expect((await adminAsk("PUT", `/api/v1/me/apps/${appId}`, { default_for: ["atom.file.markdown"] })).status).toBe(200);

    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);
      await p.go(`${origin}/atoms/${folder}`);
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${docA}"]')`, { focus: true })).toBe(true);
      expect(await clickWhen(p, `document.querySelector('.explorer-unconsented button')`, { timeoutMs: 5000 })).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] .sheet-actions button')].find(b => b.textContent === "Don’t allow")`, { timeoutMs: 4000 })).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`!document.querySelector('dialog[open]')`), Boolean, 3000, "consent closed");
      await waitFor(() => p.evaluate<string>(`document.activeElement?.getAttribute("data-tree-id") ?? ""`), id => id === docA, 3000, "focus returned to Alpha.md after Don't allow");
      await p.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }))`);
      await waitFor(() => p.evaluate<string>(`document.activeElement?.getAttribute("data-tree-id") ?? ""`), id => id === docB, 3000, "ArrowDown moved to Beta.md");
    } finally {
      await p.close();
      await adminAsk("PUT", `/api/v1/me/apps/${appId}`, { default_for: [] });
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("S2 UX11: slow Forward after Loading never flashes old file; back button names target folder; gone/binned atom closes old frame; leaveFrame retries once", async () => {
    const appA = await publishOutsideApp("@cs", "s2-sw-a", "1.0.0", ["atom.get"], ["atom.get"], ["atom.file.markdown"]);
    const appB = await publishOutsideApp("@cs", "s2-sw-b", "1.0.0", ["atom.get"], ["atom.get"], ["atom.file.markdown"]);
    const folderA = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "FolderAlpha", type: "atom.folder" } })).body.id as Id;
    const folderB = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "FolderBeta", type: "atom.folder" } })).body.id as Id;
    const docA = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folderA, doc: { name: "Alpha.md", type: "atom.file.markdown", text: "# A" } })).body.id as Id;
    const docB = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folderB, doc: { name: "Beta.md", type: "atom.file.markdown", text: "# B" } })).body.id as Id;
    for (const [app, doc] of [[appA, docA], [appB, docB]] as const) {
      const o = await adminAsk("POST", `/api/v1/apps/${app}/open`, { atom: doc, mode: "read", consent: doc, grants: ["atom.get"] });
      expect(o.status).toBe(200);
      expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: o.body.frame })).status).toBe(200);
    }

    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);
      await p.go(`${origin}/atoms/${docA}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "Alpha.md opened");
      await p.evaluate(`(() => {
        history.replaceState({ ...history.state, app: ${JSON.stringify(appA)}, chosen: ${JSON.stringify(docA)} }, "", "/atoms/${docA}");
        history.pushState({ pos: (history.state?.pos ?? 0) + 1 }, "", "/");
        history.pushState({ pos: (history.state?.pos ?? 0) + 1, app: ${JSON.stringify(appB)}, chosen: ${JSON.stringify(docB)} }, "", "/atoms/${docB}");
      })()`);
      await p.reload();
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.app-view') && document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "Beta.md standalone");

      // Delay GET /apps?for=<docA> while switching from Beta.md (FolderBeta) to Alpha.md (FolderAlpha);
      // verify back button names FolderAlpha while waiting, leaveFrame retries once and stops at 2,
      // and reopening a binned/gone atom shows the gone notice and leaves no old frame open.
      await p.evaluate(`(() => {
        window.__releaseAtom = null;
        window.__releaseApps = null;
        window.__leaveAttempts = 0;
        const orig = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (u.includes("/api/v1/apps/leave")) {
            window.__leaveAttempts++;
            if (window.__leaveAttempts === 1) return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
            if (window.__leaveAttempts === 2) return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
          }
          if (u.endsWith(${JSON.stringify(`/api/v1/atoms/${docA}`)})) {
            await new Promise(r => { window.__releaseAtom = r; });
          }
          if (u.includes(${JSON.stringify(`/api/v1/apps?for=${encodeURIComponent(docA)}`)})) {
            await new Promise(r => { window.__releaseApps = r; });
          }
          return orig(input, init);
        };
      })()`);

      await p.evaluate(`history.go(-2);`);
      await waitFor(() => p.evaluate<boolean>(`typeof window.__releaseAtom === "function"`), Boolean, 3000, "atom fetch held");
      // timer-wait: wait past the 100 ms guard
      await Bun.sleep(160);
      await p.evaluate(`window.__releaseAtom();`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(window.__releaseApps !== null)`), Boolean, 5000, "apps lookup held");
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.app-view .waiting'))`), Boolean, 5000, "AppView waiting");
      const mid = await p.evaluate<{ title: string; back: string }>(`({
        title: document.querySelector('.app-view .band-title')?.textContent?.trim() ?? "",
        back: document.querySelector('.app-view .back')?.textContent?.trim() ?? "",
      })`);
      expect(mid.title).toBe("Alpha.md");
      expect(mid.back).toContain("FolderAlpha");
      await p.evaluate(`window.__releaseApps();`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.app-view') && document.querySelector('iframe.app-frame[data-frame-state="shown"]')?.src.includes(${JSON.stringify(`/api/v1/apps/${appA}/`)}))`), Boolean, 5000, "Alpha.md opened");
      await waitFor(() => p.evaluate<number>(`window.__leaveAttempts`), n => n >= 2, 3000, "leaveFrame retried once");
      // timer-wait: confirm leaveFrame does not retry more than once
      await Bun.sleep(150);
      expect(await p.evaluate<number>(`window.__leaveAttempts`)).toBe(2);

      // Reopen of a binned/gone atom shows gone notice and leaves no old frame open.
      expect((await adminAsk("DELETE", `/api/v1/atoms/${docB}?bin=required`)).status).toBe(200);
      await p.evaluate(`history.go(2);`);
      await waitFor(() => p.evaluate<boolean>(`!document.querySelector('iframe.app-frame[data-frame-state="shown"]') && Boolean(document.querySelector('.banner.info'))`), Boolean, 5000, "binned reopen shows notice and closes old frame");

      // Unknown folder while opening over a drawn frame shows "Back" with aria-label "Back" (never "Back to Back" or the previous file).
      const folderC = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "FolderGamma", type: "atom.folder" } })).body.id as Id;
      const docC = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folderC, doc: { name: "Gamma.md", type: "atom.file.markdown", text: "# C" } })).body.id as Id;
      const openC = await adminAsk("POST", `/api/v1/apps/${appA}/open`, { atom: docC, mode: "read", consent: docC, grants: ["atom.get"] });
      expect(openC.status).toBe(200);
      expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: openC.body.frame })).status).toBe(200);
      await p.go(`${origin}/atoms/${docA}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "Alpha.md ready for unknown-folder Back check");
      await p.evaluate(`(() => {
        history.replaceState({ pos: 0, app: ${JSON.stringify(appA)}, chosen: ${JSON.stringify(docC)} }, "", "/atoms/${docC}");
        history.pushState({ pos: 1 }, "", "/");
        history.pushState({ pos: 2, app: ${JSON.stringify(appA)}, chosen: ${JSON.stringify(docA)} }, "", "/atoms/${docA}");
      })()`);
      await p.reload();
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.app-view') && document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "Alpha.md standalone ready");
      await p.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__origGammaFetch = orig;
        window.__releaseGammaApps = null;
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (u.includes(${JSON.stringify(`/api/v1/apps?for=${encodeURIComponent(docC)}`)})) {
            await new Promise(r => { window.__releaseGammaApps = r; });
          }
          if (u.endsWith(${JSON.stringify(`/api/v1/atoms/${docC}`)})) {
            const res = await orig(input, init);
            const data = await res.json();
            return new Response(JSON.stringify({ ...data, parent_id: "missing-parent" }), { status: 200, headers: { "content-type": "application/json" } });
          }
          return orig(input, init);
        };
      })()`);
      await p.evaluate(`history.go(-2);`);
      await waitFor(() => p.evaluate<boolean>(`typeof window.__releaseGammaApps === "function" && Boolean(document.querySelector('.app-view .waiting'))`), Boolean, 5000, "Gamma.md waiting with mismatched parent");
      const unknownBack = await p.evaluate<{ label: string; aria: string }>(`({
        label: document.querySelector('.app-view .back')?.textContent?.trim() ?? "",
        aria: document.querySelector('.app-view .back')?.getAttribute("aria-label") ?? "",
      })`);
      expect(unknownBack).toEqual({ label: "Back", aria: "Back" });
      await p.evaluate(`window.fetch = window.__origGammaFetch; delete window.__origGammaFetch; window.__releaseGammaApps?.();`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]')?.src.includes(${JSON.stringify(`/api/v1/apps/${appA}/`)}))`), Boolean, 5000, "Gamma.md settled");
      await adminAsk("DELETE", `/api/v1/atoms/${folderC}`);
    } finally {
      await p.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folderA}`);
      await adminAsk("DELETE", `/api/v1/atoms/${folderB}`);
    }
  }, 60_000);

  test("S2 UX11: Explorer slow Forward after Atoms Loading sign never flashes the previous embedded file between two waiting signs", async () => {
    const appA = await publishOutsideApp("@cs", "s2-exp-a", "1.0.0", ["atom.get"], ["atom.get"], ["atom.file.markdown"]);
    const appB = await publishOutsideApp("@cs", "s2-exp-b", "1.0.0", ["atom.get"], ["atom.get"], ["atom.file.markdown"]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "S2ExpFlash", type: "atom.folder" } })).body.id as Id;
    const docA = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Alpha.md", type: "atom.file.markdown", text: "# A" } })).body.id as Id;
    const docB = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Beta.md", type: "atom.file.markdown", text: "# B" } })).body.id as Id;
    for (const [app, doc] of [[appA, docA], [appB, docB]] as const) {
      const o = await adminAsk("POST", `/api/v1/apps/${app}/open`, { atom: doc, mode: "read", consent: doc, grants: ["atom.get"] });
      expect(o.status).toBe(200);
      expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: o.body.frame })).status).toBe(200);
    }

    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await adminAsk("PUT", `/api/v1/me/apps/${appA}`, { default_for: ["atom.file.markdown"] });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);
      await p.go(`${origin}/atoms/${folder}`);
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${docA}"]')`, { focus: true })).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.explorer-content iframe.app-frame[data-frame-state="shown"], iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "Alpha.md embedded frame drawn");

      // Push a history step for Beta.md in appB, go Back to Explorer on Alpha.md.
      await p.evaluate(`(() => {
        history.pushState({ pos: (history.state?.pos ?? 0) + 1, app: ${JSON.stringify(appB)}, chosen: ${JSON.stringify(docB)} }, "", "/atoms/${docB}");
        history.back();
      })()`);
      await waitFor(() => p.evaluate<boolean>(`location.pathname === "/atoms/${folder}" && history.state?.app === undefined`), Boolean, 3000, "back at Explorer on Alpha.md");

      // Hold GET /atoms/<docB> past 100 ms so Atoms shows Loading (noteSeekingLoading(true)),
      // and hold GET /apps?for=<docB> so reopen stays waiting; confirm Alpha.md's embedded frame never flashes visible in between.
      await p.evaluate(`(() => {
        window.__releaseBetaAtom = null;
        window.__releaseBetaApps = null;
        window.__sawLoading = false;
        window.__oldEmbeddedVisibleAfterLoad = false;
        window.__watchAlpha = () => setInterval(() => {
          if (document.querySelector('.main .waiting') && !document.querySelector('.app-view')) window.__sawLoading = true;
          if (window.__sawLoading && window.__releaseBetaAtom === "done") {
            const f = document.querySelector('iframe.app-frame[data-frame-state="shown"]');
            if (f && f.src.includes(${JSON.stringify(`/api/v1/apps/${appA}/`)}) && getComputedStyle(f).visibility !== "hidden" && !document.querySelector('.waiting')) {
              window.__oldEmbeddedVisibleAfterLoad = true;
            }
          }
        }, 10);
        const orig = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (u.endsWith(${JSON.stringify(`/api/v1/atoms/${docB}`)})) {
            await new Promise(r => { window.__releaseBetaAtom = r; });
            window.__releaseBetaAtom = "done";
          }
          if (u.includes(${JSON.stringify(`/api/v1/apps?for=${encodeURIComponent(docB)}`)})) {
            await new Promise(r => { window.__releaseBetaApps = r; });
          }
          return orig(input, init);
        };
      })()`);

      await p.evaluate(`window.__tAlpha = window.__watchAlpha(); history.forward();`);
      // timer-wait: wait past the 100 ms guard
      await Bun.sleep(180);
      await waitFor(() => p.evaluate<boolean>(`Boolean(window.__releaseBetaAtom && window.__releaseBetaAtom !== "done")`), Boolean, 5000, "docB atom fetch held");
      await p.evaluate(`window.__releaseBetaAtom();`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(window.__releaseBetaApps !== null)`), Boolean, 5000, "docB apps lookup held");
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.waiting'))`), Boolean, 5000, "reopen immediately entered waiting with 0 ms delay");
      expect(await p.evaluate<boolean>(`window.__oldEmbeddedVisibleAfterLoad`)).toBe(false);
      await p.evaluate(`clearInterval(window.__tAlpha); window.__releaseBetaApps();`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.app-view') && document.querySelector('iframe.app-frame[data-frame-state="shown"]')?.src.includes(${JSON.stringify(`/api/v1/apps/${appB}/`)}))`), Boolean, 5000, "Beta.md opened");
    } finally {
      await p.close();
      await adminAsk("PUT", `/api/v1/me/apps/${appA}`, { default_for: [] });
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("S2 UX11: actions waiting sign sits on right half of phone and centres on desktop content pane", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const picsDir = join(process.cwd(), "shell-pictures");
    mkdirSync(picsDir, { recursive: true });
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "S2WaitingPics", type: "atom.folder" } })).body.id as Id;
    const doc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "VeryLongDocumentTitleToCheckOverlap.md", type: "atom.file.markdown", text: "# Hi" } })).body.id as Id;

    const built = await shellOf();
    const dec = new TextDecoder();
    let actionsChunk = "";
    for (const [name, entry] of built.files.entries()) {
      if (!name.endsWith(".js")) continue;
      const body = typeof entry === "string" ? entry : entry instanceof Uint8Array ? dec.decode(entry) : dec.decode((entry as { body: Uint8Array }).body);
      if (body.includes("bin.not_allowed") && body.includes("Someone renamed this")) {
        actionsChunk = `/${name}`;
        break;
      }
    }
    expect(actionsChunk.endsWith(".js")).toBe(true);

    let holdChunk = false;
    let releaseChunk: (() => void) | null = null;
    const targetOrigin = origin!;
    const targetHost = new URL(targetOrigin).host;
    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (holdChunk && u.pathname === actionsChunk) {
          await new Promise<void>(r => { releaseChunk = r; });
        }
        const headers = new Headers(req.headers);
        headers.set("host", targetHost);
        if (headers.has("origin")) headers.set("origin", targetOrigin);
        if (headers.has("referer")) headers.set("referer", headers.get("referer")!.replace(u.origin, targetOrigin));
        headers.delete("accept-encoding");
        const upstream = await fetch(`${targetOrigin}${u.pathname}${u.search}`, {
          method: req.method,
          headers,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
          redirect: "manual",
        });
        const outHeaders = new Headers(upstream.headers);
        outHeaders.delete("content-encoding");
        outHeaders.delete("content-length");
        return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
      },
    });
    const proxyOrigin = `http://127.0.0.1:${proxy.port}`;
    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Network.enable");
      await p.send("Network.setCacheDisabled", { cacheDisabled: true });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await p.go(`${proxyOrigin}/`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector(".sign-in"))`), Boolean, 5000, "sign-in screen");
      await showPasswordSignIn(p);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('input[autocomplete="username"]') && document.querySelector('input[type="password"]'))`), Boolean, 5000, "password fields mounted");
      await p.evaluate(`(() => {
        const set = (el, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v); el.dispatchEvent(new Event("input", { bubbles: true })); };
        set(document.querySelector('input[autocomplete="username"]'), ${JSON.stringify(ADMIN.name)});
        set(document.querySelector('input[type="password"]'), ${JSON.stringify(ADMIN.password)});
        document.querySelector("form").requestSubmit();
      })()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector("h1.home-title"))`), Boolean, 5000, "signed in");
      holdChunk = true;
      await p.go(`${proxyOrigin}/atoms/${folder}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${doc}"]'))`), Boolean, 5000, "doc listed");

      // Hold actions chunk by triggering Move to Bin via context menu.
      await p.evaluate(`(() => {
        const r = document.querySelector('[data-tree-id="${doc}"]');
        const box = r.getBoundingClientRect();
        r.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.x + 80, clientY: box.y + 12 }));
      })()`);
      expect(await clickWhen(p, `document.querySelector('[role="menu"] [data-action="bin"]')`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.actions-waiting-overlay'))`), Boolean, 3000, "desktop waiting overlay shown");

      for (const scheme of ["light", "dark"] as const) {
        await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
        await nextFrames(p, 3);
        const geo = await p.evaluate<{ overlayLeft: number; overlayRight: number; contentLeft: number; contentRight: number; treeRight: number }>(`(() => {
          const o = document.querySelector('.actions-waiting-overlay').getBoundingClientRect();
          const c = document.querySelector('.explorer-content').getBoundingClientRect();
          const t = document.querySelector('.explorer-tree-pane').getBoundingClientRect();
          return { overlayLeft: o.left, overlayRight: o.right, contentLeft: c.left, contentRight: c.right, treeRight: t.right };
        })()`);
        expect(geo.overlayLeft).toBeGreaterThanOrEqual(geo.treeRight);
        const overlayCenter = (geo.overlayLeft + geo.overlayRight) / 2;
        const contentCenter = (geo.contentLeft + geo.contentRight) / 2;
        expect(Math.abs(overlayCenter - contentCenter)).toBeLessThan(8);
        const shot = await p.send("Page.captureScreenshot", { format: "png" });
        writeFileSync(join(picsDir, `s2-waiting-explorer-1280-${scheme}.png`), Buffer.from(shot.data as string, "base64"));
      }

      // Phone layout (390x844): trailing-aligned on the right half.
      await resize(p, { width: 390, height: 844, mobile: true }, `Boolean(document.querySelector('.shell.narrow'))`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.actions-waiting-overlay'))`), Boolean, 5000, "phone waiting overlay shown");
      for (const scheme of ["light", "dark"] as const) {
        await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
        await nextFrames(p, 3);
        const geo = await p.evaluate<{ overlayLeft: number; overlayRight: number; viewport: number }>(`(() => {
          const o = document.querySelector('.actions-waiting-overlay').getBoundingClientRect();
          return { overlayLeft: o.left, overlayRight: o.right, viewport: innerWidth };
        })()`);
        expect(geo.viewport - geo.overlayRight).toBeLessThanOrEqual(24);
        expect(geo.overlayLeft).toBeGreaterThan(geo.viewport / 2);
        const shot = await p.send("Page.captureScreenshot", { format: "png" });
        writeFileSync(join(picsDir, `s2-waiting-phone-390-${scheme}.png`), Buffer.from(shot.data as string, "base64"));
      }
    } finally {
      if (releaseChunk !== null) (releaseChunk as () => void)();
      await p.close();
      await proxy.stop();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("S2 UX5 UX11 UX4: reopen 404 stays calm and steps up, 500/offline offers Try again, and Explorer arrows work after 500-keep refusal", async () => {
    const appId = await publishOutsideApp("@cs", "s2-err-app", "1.0.0", ["atom.get", "atom.edit"], ["atom.get", "atom.edit"], ["atom.file.markdown"]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "S2ErrFolder", type: "atom.folder" } })).body.id as Id;
    const docA = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Alpha.md", type: "atom.file.markdown", text: "# A" } })).body.id as Id;
    const docB = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Beta.md", type: "atom.file.markdown", text: "# B" } })).body.id as Id;
    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);

      // Stubbed 500 on GET /apps?for=<docA> during reopen -> failure banner with Try again (NOT "No app opens this type.").
      await p.go(`${origin}/atoms/${folder}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${docA}"]'))`), Boolean, 5000, "folder listed");
      await p.evaluate(`(() => {
        window.__appsMode = "500";
        const orig = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (u.includes(${JSON.stringify(`/api/v1/apps?for=${encodeURIComponent(docA)}`)})) {
            if (window.__appsMode === "500") return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
            if (window.__appsMode === "offline") throw new TypeError("Failed to fetch");
            if (window.__appsMode === "404") return new Response(JSON.stringify({ error: "atom.not_found" }), { status: 404, headers: { "content-type": "application/json" } });
          }
          return orig(input, init);
        };
        history.pushState({ pos: (history.state?.pos ?? 0) + 1, app: ${JSON.stringify(appId)}, chosen: ${JSON.stringify(docA)} }, "", "/atoms/${docA}");
        history.back();
      })()`);
      await waitFor(() => p.evaluate<boolean>(`location.pathname === "/atoms/${folder}"`), Boolean, 3000, "at folder");
      await p.evaluate(`history.forward();`);
      await waitFor(
        () => p.evaluate<boolean>(`Boolean(document.querySelector('.banner.failure')) && [...document.querySelectorAll('button')].some(b => b.textContent?.trim() === "Try again")`),
        Boolean,
        5000,
        "500 reopen shows failure banner with Try again",
      );
      expect(await p.evaluate<boolean>(`document.body.innerText.includes("No app opens this type.")`)).toBe(false);

      // Offline on GET /apps?for=<docA> -> failure banner with Try again.
      await p.evaluate(`window.__appsMode = "offline"; history.replaceState({ ...(history.state ?? {}), app: ${JSON.stringify(appId)} }, "", "/atoms/${docA}");`);
      await p.evaluate(`history.back();`);
      await waitFor(() => p.evaluate<boolean>(`location.pathname === "/atoms/${folder}"`), Boolean, 3000, "back at folder for offline");
      await p.evaluate(`history.forward();`);
      await waitFor(
        () => p.evaluate<boolean>(`Boolean(document.querySelector('.banner.failure')) && [...document.querySelectorAll('button')].some(b => b.textContent?.trim() === "Try again")`),
        Boolean,
        5000,
        "offline reopen shows failure banner with Try again",
      );

      // Stubbed 404 on GET /apps?for=<docA> -> calm info banner (NO Try again), steps up to folder.
      await p.evaluate(`window.__appsMode = "404"; history.replaceState({ ...(history.state ?? {}), app: ${JSON.stringify(appId)} }, "", "/atoms/${docA}");`);
      await p.evaluate(`history.back();`);
      await waitFor(() => p.evaluate<boolean>(`location.pathname === "/atoms/${folder}"`), Boolean, 3000, "back at folder for 404");
      await p.evaluate(`history.forward();`);
      await waitFor(
        () => p.evaluate<boolean>(`Boolean(document.querySelector('.banner.info')) && document.querySelectorAll('.banner.failure').length === 0`),
        Boolean,
        5000,
        "404 reopen shows calm info banner",
      );
      expect(await p.evaluate<boolean>(`[...document.querySelectorAll('button')].some(b => b.textContent?.trim() === "Try again")`)).toBe(false);
      // C4 (E6): 404 steps up to the parent folder address.
      await waitFor(() => p.evaluate<boolean>(`location.pathname === ${JSON.stringify(`/atoms/${folder}`)}`), Boolean, 5000, "404 stepped up to parent folder");
      expect(await p.evaluate<string>(`location.pathname`)).toBe(`/atoms/${folder}`);

      // Restore normal fetch and verify D6: after 500 keep + Don't allow closes drawn frame, Explorer ArrowDown works from chosen row.
      await p.evaluate(`window.__appsMode = "ok";`);
      await adminAsk("PUT", `/api/v1/me/apps/${encodeURIComponent(appId)}`, { default_for: ["atom.file.markdown"] });
      await p.go(`${origin}/atoms/${folder}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${docA}"]')) && Boolean(document.querySelector('[data-tree-id="${docB}"]'))`), Boolean, 5000, "Alpha & Beta listed");
      await p.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (u.endsWith("/api/v1/apps/keep")) return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
          return orig(input, init);
        };
      })()`);
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${docA}"]')`, { focus: true })).toBe(true);
      expect(await clickWhen(p, `document.querySelector('.explorer-unconsented button')`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.consent-title'))`), Boolean, 4000, "consent shown");
      await waitFor(() => p.evaluate<boolean>(`Boolean([...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Allow" && !b.disabled))`), Boolean, 5000, "Allow enabled after 500 ms guard");
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Allow")`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.frame-host iframe.app-frame')) && !document.querySelector('dialog[open]')`), Boolean, 5000, "frame drawn");
      expect(await clickWhen(p, `[...document.querySelectorAll('.explorer-action-btn, .app-view button')].find(b => b.textContent?.trim() === "Edit")`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.consent-title'))`), Boolean, 4000, "edit consent shown");
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Don’t allow" || b.textContent?.trim() === "Don't allow")`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`!document.querySelector('.frame-host iframe.app-frame') && document.activeElement?.getAttribute("data-tree-id") === ${JSON.stringify(docA)}`), Boolean, 5000, "focus returned to Alpha row after Don't allow");
      await p.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }))`);
      await waitFor(() => p.evaluate<boolean>(`document.activeElement?.getAttribute("data-tree-id") === ${JSON.stringify(docB)}`), Boolean, 3000, "ArrowDown moved from Alpha to Beta");

      // D6 on phone (390x844): 500 keep + Don't allow closes drawn frame and moves focus to the file's title.
      await resize(p, { width: 390, height: 844, mobile: true }, `Boolean(document.querySelector('.shell.narrow'))`);
      // SC1: the file chosen in Explorer stays the one that is read; its way back leads to the list.
      expect(await p.until(`document.querySelector(".phone-read") !== null`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector(".top-bar .back")`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('.atoms-phone-list [data-live-id="${docA}"]') || document.querySelector('[data-live-id="${docA}"]')`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button'))`), Boolean, 5000, "phone unconsented shown");
      expect(await clickWhen(p, `document.querySelector('.explorer-unconsented button')`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.consent-title'))`), Boolean, 4000, "phone read consent shown");
      await waitFor(() => p.evaluate<boolean>(`Boolean([...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Allow" && !b.disabled))`), Boolean, 5000, "Allow enabled after 500 ms guard");
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Allow")`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.frame-host iframe.app-frame')) && !document.querySelector('dialog[open]')`), Boolean, 5000, "phone frame drawn");
      expect(await clickWhen(p, `[...document.querySelectorAll('button')].find(b => b.textContent?.trim() === "Edit")`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.consent-title'))`), Boolean, 4000, "phone edit consent shown");
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Don’t allow" || b.textContent?.trim() === "Don't allow")`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`!document.querySelector('.frame-host iframe.app-frame') && Boolean(document.activeElement?.matches('.phone-read .top-bar-title, .crumbs .crumb-last, h1'))`), Boolean, 5000, "phone focus moved to file title after Don't allow");
      await resize(p, { width: 1280, height: 800, mobile: false }, `Boolean(document.querySelector('.shell.wide'))`);
    } finally {
      await p.close();
      await adminAsk("DELETE", `/api/v1/apps/${encodeURIComponent(appId)}`);
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("E1, E6 (C7, D7): failed reopen lookup closes other file's app and offers Try again; C7 Back writes folder chosen; D7 Open with shows Loading", async () => {
    const appX = await publishOutsideApp("@cs", "e1-app-x", "1.0.0", ["atom.get"], ["atom.get"], ["atom.file.markdown"]);
    const appY = await publishOutsideApp("@cs", "e1-app-y", "1.0.0", ["atom.get"], ["atom.get"], ["atom.file.markdown"]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "E1Folder", type: "atom.folder" } })).body.id as Id;
    const docA = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "DocA.md", type: "atom.file.markdown", text: "# A" } })).body.id as Id;
    const docB = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "DocB.md", type: "atom.file.markdown", text: "# B" } })).body.id as Id;
    for (const [app, doc] of [[appX, docA], [appY, docB]] as const) {
      const o = await adminAsk("POST", `/api/v1/apps/${app}/open`, { atom: doc, mode: "read", consent: doc, grants: ["atom.get"] });
      expect(o.status).toBe(200);
      expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: o.body.frame })).status).toBe(200);
    }
    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);

      // E1: open app X on docA in standalone AppView via real history popstate, push step app Y on docB, stub 500 on /apps?for=docB, Forward.
      await p.go(`${origin}/atoms/${folder}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${docA}"]'))`), Boolean, 5000, "E1 folder listed");
      await p.evaluate(`(() => {
        const basePos = history.state?.pos ?? 0;
        history.pushState({ pos: basePos + 1, app: ${JSON.stringify(appX)}, chosen: ${JSON.stringify(docA)}, open: true }, "", "/atoms/${docA}");
        history.pushState({ pos: basePos + 2, app: ${JSON.stringify(appY)}, chosen: ${JSON.stringify(docB)}, open: true }, "", "/atoms/${docB}");
        history.back();
      })()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.app-view')) && Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]')?.src.includes(${JSON.stringify(`/api/v1/apps/${appX}/`)}))`), Boolean, 5000, "standalone app X drawn on docA");
      await p.evaluate(`(() => {
        window.__e1AppsMode = "500";
        window.__e1ReleaseOpen = null;
        window.__e1OpenHits = 0;
        const orig = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (u.includes(${JSON.stringify(`/api/v1/apps?for=${encodeURIComponent(docB)}`)})) {
            if (window.__e1AppsMode === "500") return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
          }
          if (window.__e1AppsMode === "slow-open" && u.includes(${JSON.stringify(`/api/v1/apps/${appY}/open`)})) {
            window.__e1OpenHits++;
            await new Promise(r => { window.__e1ReleaseOpen = r; });
          }
          return orig(input, init);
        };
        history.forward();
      })()`);
      // Address names docB, app X's frame is CLOSED, failure banner + Try again are visible!
      await waitFor(
        () => p.evaluate<boolean>(`location.pathname === "/atoms/${docB}" && !document.querySelector('.frame-host iframe.app-frame') && Boolean(document.querySelector('.banner.failure')) && [...document.querySelectorAll('button')].some(b => b.textContent?.trim() === "Try again")`),
        Boolean,
        5000,
        "E1 closes app X frame and shows failure banner + Try again",
      );
      expect(await p.evaluate<boolean>(`document.body.innerText.includes("No app opens this type.")`)).toBe(false);
      // Clicking Try again with 500 cleared opens app Y on docB.
      await p.evaluate(`window.__e1AppsMode = "ok";`);
      expect(await clickWhen(p, `[...document.querySelectorAll('button')].find(b => b.textContent?.trim() === "Try again")`)).toBe(true);
      await waitFor(
        () => p.evaluate<boolean>(`Boolean(document.querySelector('.app-view')) && Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]')?.src.includes(${JSON.stringify(`/api/v1/apps/${appY}/`)}))`),
        Boolean,
        5000,
        "E1 Try again opens app Y on docB",
      );
      // E6 (Design 4): AppView focuses h1.top-bar-title when mounted from Try again with focus on body.
      await expectFocus(p, `document.activeElement === document.querySelector('.app-view h1.top-bar-title')`, { label: "E6 AppView heading" });
      // E6 (C7): clicking Back from successful Try again steps back cleanly with history.state.chosen naming the screen shown (not stale docB).
      expect(await clickWhen(p, `document.querySelector('.app-view button.back')`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`location.pathname === "/atoms/${docA}" || location.pathname === "/atoms/${folder}"`), Boolean, 4000, "C7 stepped back");
      const chosenAfterBack = await p.evaluate<string | null>(`history.state?.chosen ?? null`);
      expect(chosenAfterBack).not.toBe(docB);

      // F5 (C7 non-stepped branch): when history.state has neither app nor open, closeStep clears chosen without going back.
      await p.evaluate(`(() => {
        const basePos = history.state?.pos ?? 0;
        history.pushState({ pos: basePos + 1, app: ${JSON.stringify(appY)}, chosen: ${JSON.stringify(docB)}, open: true }, "", "/atoms/${docB}");
      })()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.app-view')) && Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]'))`), Boolean, 5000, "C7 non-stepped app view ready");
      await p.evaluate(`history.replaceState({ pos: history.state?.pos ?? 0, chosen: ${JSON.stringify(docB)} }, "", "/atoms/${folder}");`);
      expect(await clickWhen(p, `document.querySelector('.app-view button.back')`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`location.pathname === "/atoms/${folder}" && !document.querySelector('.app-view')`), Boolean, 4000, "C7 non-stepped closeStep showed folder");
      expect(await p.evaluate<string | null>(`history.state?.chosen ?? null`)).toBeNull();

      // F5 (D7): install fetch stub AFTER p.go so /open is really held while wide Explorer Open with shows Loading…
      await p.go(`${origin}/atoms/${folder}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${docB}"]'))`), Boolean, 5000, "D7 folder listed");
      await p.evaluate(`(() => {
        window.__e1AppsMode = "slow-open";
        window.__e1ReleaseOpen = null;
        window.__e1OpenHits = 0;
        const orig = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (window.__e1AppsMode === "slow-open" && u.includes(${JSON.stringify(`/api/v1/apps/${appY}/open`)})) {
            window.__e1OpenHits++;
            await new Promise(r => { window.__e1ReleaseOpen = r; });
          }
          return orig(input, init);
        };
      })()`);
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${docB}"]')`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.crumbs .crumb-last')?.textContent?.includes("DocB.md"))`), Boolean, 4000, "DocB selected");
      await p.evaluate(`(() => {
        const row = document.querySelector('[data-tree-id="${docB}"]');
        const r = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.x + 20, clientY: r.y + r.height / 2 }));
      })()`);
      expect(await clickWhen(p, `[...document.querySelectorAll('[data-action="open-with"]')].find(b => /e1 app y/i.test(b.textContent ?? ""))`, { timeoutMs: 4000 })).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`window.__e1OpenHits === 1 && typeof window.__e1ReleaseOpen === "function" && Boolean(document.querySelector('.explorer-content .waiting, .waiting'))`), Boolean, 3000, "D7 Open with holds /open and shows Loading...");
      await p.evaluate(`window.__e1AppsMode = "ok"; window.__e1ReleaseOpen();`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]')?.src.includes(${JSON.stringify(`/api/v1/apps/${appY}/`)}))`), Boolean, 5000, "D7 slow app Y opened");
    } finally {
      await p.close();
      await adminAsk("PUT", "/api/v1/registry/@cs/e1-app-x/1.0.0/app", { app: false });
      await adminAsk("PUT", "/api/v1/registry/@cs/e1-app-y/1.0.0/app", { app: false });
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("F1, F2, F3, F4: failed reopen clears across visits (Back/Forward, Home) and same-row click clears banner; phone focuses title; Edit->Consent->Allow keeps focus", async () => {
    const appId = await publishOutsideApp("@cs", "f1-f4-app", "1.0.0", ["atom.get", "atom.edit"], ["atom.get", "atom.edit"], ["atom.file.markdown"]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "F1F4Folder", type: "atom.folder" } })).body.id as Id;
    const docA = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "FAlpha.md", type: "atom.file.markdown", text: "# A" } })).body.id as Id;
    const docB = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "FBeta.md", type: "atom.file.markdown", text: "# B" } })).body.id as Id;
    expect((await adminAsk("PUT", `/api/v1/me/apps/${encodeURIComponent(appId)}`, { default_for: ["atom.file.markdown"] })).status).toBe(200);
    // Grant read+edit on docB and save a draft so F1(a), F1(b) (Home Carry on), and F4 draw docB immediately.
    const oB = await adminAsk("POST", `/api/v1/apps/${appId}/open`, { atom: docB, mode: "read", consent: docB, grants: ["atom.get", "atom.edit"] });
    expect(oB.status).toBe(200);
    expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: oB.body.frame })).status).toBe(200);
    const docBInfo = await adminAsk("GET", `/api/v1/atoms/${docB}`);
    expect(docBInfo.status).toBe(200);
    expect((await adminAsk("PUT", `/api/v1/atoms/${docB}/draft`, { text: "# B draft", revision: docBInfo.body.revision })).status).toBe(200);

    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);

      // Helper to trigger a failed Forward reopen onto docB from folder.
      const setupFailedForward = async () => {
        await p.go(`${origin}/atoms/${folder}`);
        await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${docB}"], [data-live-id="${docB}"]'))`), Boolean, 5000, "F1 folder listed");
        await p.evaluate(`(() => {
          window.__f1Fail = true;
          const orig = window.fetch.bind(window);
          window.__f1OrigFetch = orig;
          window.fetch = async (input, init) => {
            const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (window.__f1Fail && u.includes(${JSON.stringify(`/api/v1/apps?for=${encodeURIComponent(docB)}`)})) {
              return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
            }
            return orig(input, init);
          };
          history.pushState({ pos: (history.state?.pos ?? 0) + 1, app: ${JSON.stringify(appId)}, chosen: ${JSON.stringify(docB)} }, "", "/atoms/${docB}");
          history.back();
        })()`);
        await waitFor(() => p.evaluate<boolean>(`location.pathname === "/atoms/${folder}"`), Boolean, 3000, "back at folder");
        await p.evaluate(`history.forward();`);
        await waitFor(() => p.evaluate<boolean>(`location.pathname === "/atoms/${docB}" && Boolean(document.querySelector('.banner.failure'))`), Boolean, 5000, "failed Forward banner shown");
      };

      // F1 (a): failed Forward to B, then Back, clear 500, Forward -> B opens for real (not blank!).
      await setupFailedForward();
      await p.evaluate(`window.__f1Fail = false; history.back();`);
      await waitFor(() => p.evaluate<boolean>(`location.pathname === "/atoms/${folder}"`), Boolean, 3000, "F1(a) back at folder");
      await p.evaluate(`history.forward();`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]')?.src.includes(${JSON.stringify(`/api/v1/apps/${appId}/`)}))`), Boolean, 5000, "F1(a) Forward opened docB");

      // F1 (b): failed Forward to B, go to Home, press Carry-on B there -> B opens for real (not blank!).
      await setupFailedForward();
      await p.evaluate(`window.__f1Fail = false;`);
      expect(await clickWhen(p, `[...document.querySelectorAll('.side-place')].find(b => b.textContent?.trim() === "Home")`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="carry:${docB}"]'))`), Boolean, 5000, "F1(b) docB on Home Carry on");
      expect(await clickWhen(p, `document.querySelector('[data-live-id="carry:${docB}"]')`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]')?.src.includes(${JSON.stringify(`/api/v1/apps/${appId}/`)}))`), Boolean, 5000, "F1(b) Home opened docB");

      // F4 (wide): after failed Forward to B, pressing row B opens B AND clears the red failure banner.
      await setupFailedForward();
      await p.evaluate(`window.__f1Fail = false;`);
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${docB}"]')`)).toBe(true);
      await waitFor(
        () => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]')) && document.querySelectorAll('.banner.failure').length === 0`),
        Boolean,
        5000,
        "F4 clicking row B opens B and clears red failure banner",
      );

      // F4 (phone): after failed Forward on a phone, focus lands on the visible title (not document.body).
      await resize(p, { width: 390, height: 844, mobile: true }, `Boolean(document.querySelector('.shell.narrow'))`);
      await setupFailedForward();
      await waitFor(
        () => p.evaluate<boolean>(`document.activeElement !== null && document.activeElement !== document.body && document.activeElement.matches('h1, .top-bar-title')`),
        Boolean,
        4000,
        "F4 phone failed Forward focuses title",
      );
      await resize(p, { width: 1280, height: 800, mobile: false }, `Boolean(document.querySelector('.shell.wide'))`);

      // Helper to open docA read frame with a 500 keep so clicking Edit asks consent again (exact F2/F3 flow).
      const openDocAWithUnkeptRead = async (label: string) => {
        await p.go(`${origin}/atoms/${folder}`);
        await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${docA}"]'))`), Boolean, 5000, `${label} folder listed`);
        await p.evaluate(`(() => {
          window.__failKeepOnce = true;
          const orig = window.fetch.bind(window);
          window.__origFetchKeep = orig;
          window.fetch = async (input, init) => {
            const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (window.__failKeepOnce && u.endsWith("/api/v1/apps/keep")) {
              window.__failKeepOnce = false;
              return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
            }
            return orig(input, init);
          };
        })()`);
        expect(await clickWhen(p, `document.querySelector('[data-tree-id="${docA}"]')`, { focus: true })).toBe(true);
        expect(await clickWhen(p, `document.querySelector('.explorer-unconsented button')`)).toBe(true);
        await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.consent-title'))`), Boolean, 4000, `${label} read consent shown`);
        await waitFor(() => p.evaluate<boolean>(`Boolean([...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Allow" && !b.disabled))`), Boolean, 5000, "Allow enabled after 500 ms guard");
        expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Allow")`)).toBe(true);
        await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.frame-host iframe.app-frame')) && !document.querySelector('dialog[open]')`), Boolean, 5000, `${label} docA read frame drawn`);
      };

      // F2 (consent refused): Edit on docA opens consent -> Don't allow -> navigate to Settings -> title has focus.
      await openDocAWithUnkeptRead("F2");
      expect(await clickWhen(p, `[...document.querySelectorAll('.explorer-action-btn, .app-view button')].find(b => b.textContent?.trim() === "Edit")`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.consent-title'))`), Boolean, 4000, "F2 edit consent shown");
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Don’t allow" || b.textContent?.trim() === "Don't allow")`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`!document.querySelector('dialog[open]')`), Boolean, 4000, "F2 consent closed");
      expect(await clickWhen(p, `[...document.querySelectorAll('.side-place')].find(b => b.textContent?.trim() === "Settings")`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`location.pathname.startsWith("/settings") && document.activeElement?.matches('.main h1.top-bar-title, .main h1')`), Boolean, 4000, "F2 Settings title focused after refused edit consent");

      // F3 (Edit -> Consent -> Allow with keyboard): edit iframe gets focus.
      await openDocAWithUnkeptRead("F3");
      expect(await clickWhen(p, `[...document.querySelectorAll('.explorer-action-btn, .app-view button')].find(b => b.textContent?.trim() === "Edit")`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.consent-title'))`), Boolean, 4000, "F3 edit consent shown");
      await waitFor(() => p.evaluate<boolean>(`Boolean([...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Allow" && !b.disabled))`), Boolean, 5000, "Allow enabled after 500 ms guard");
      await p.evaluate(`(() => { const b = [...document.querySelectorAll('dialog[open] button')].find(x => x.textContent?.trim() === "Allow"); b?.focus(); })()`);
      await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 });
      await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await waitFor(() => p.evaluate<boolean>(`document.activeElement === document.querySelector('iframe.app-frame[data-frame-state="shown"]')`), Boolean, 5000, "F3 Allow with keyboard focuses edit iframe");

      // F3 (frame never says ready): Edit -> Consent -> Allow with blocked `{ atom: "frame" }` keeps focus on title/frame, never body.
      await adminAsk("DELETE", `/api/v1/me/apps/${encodeURIComponent(appId)}`);
      expect((await adminAsk("PUT", `/api/v1/me/apps/${encodeURIComponent(appId)}`, { default_for: ["atom.file.markdown"] })).status).toBe(200);
      await openDocAWithUnkeptRead("F3b");
      expect(await clickWhen(p, `[...document.querySelectorAll('.explorer-action-btn, .app-view button')].find(b => b.textContent?.trim() === "Edit")`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.consent-title'))`), Boolean, 4000, "F3b edit consent shown");
      await p.evaluate(`window.addEventListener("message", ev => { if (ev.data && ev.data.atom === "frame") ev.stopImmediatePropagation(); }, true);`);
      await waitFor(() => p.evaluate<boolean>(`Boolean([...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Allow" && !b.disabled))`), Boolean, 5000, "Allow enabled after 500 ms guard");
      await p.evaluate(`(() => { const b = [...document.querySelectorAll('dialog[open] button')].find(x => x.textContent?.trim() === "Allow"); b?.focus(); })()`);
      await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 });
      await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await waitFor(() => p.evaluate<boolean>(`!document.querySelector('dialog[open]') && Boolean(document.querySelector('.explorer-action-btn, .app-view'))`), Boolean, 5000, "F3b Allow finished");
      // timer-wait: confirm focus does not fall back to body after Allow finishes
      await Bun.sleep(150);
      // focus-stayed: focus did not fall back to body after Allow
      expect(await p.evaluate<boolean>(`document.activeElement !== null && document.activeElement !== document.body && document.activeElement !== document.documentElement`)).toBe(true);
    } finally {
      await p.close();
      await adminAsk("PUT", `/api/v1/me/apps/${encodeURIComponent(appId)}`, { default_for: [] });
      await adminAsk("PUT", "/api/v1/registry/@cs/f1-f4-app/1.0.0/app", { app: false });
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);

  test("G1, G2, G4 (C2): failed reopen fallback keeps Try again banner; moved file Edit->Consent->Allow keeps focus in Atoms pane; Allow Open does not re-fetch atom", async () => {
    const appId = await publishOutsideApp("@cs", "g1-g2-app", "1.0.0", ["atom.get", "atom.edit"], ["atom.get", "atom.edit"], ["atom.file.markdown"]);
    const folder1 = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "G1Folder1", type: "atom.folder" } })).body.id as Id;
    const folderG1 = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "G1Only", type: "atom.folder" } })).body.id as Id;
    const folder2 = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "G2Folder2", type: "atom.folder" } })).body.id as Id;
    const docG1 = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folderG1, doc: { name: "G1Alpha.md", type: "atom.file.markdown", text: "# G1" } })).body.id as Id;
    const docG2 = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder1, doc: { name: "G2Moved.md", type: "atom.file.markdown", text: "# G2" } })).body.id as Id;
    // Allow appId in folder1 (so docG2 opens read in folder1 without consent; docG2 is alone in folder1 so moving it out makes Edit ask consent without live-sync opening a neighbour behind the dialog).
    const oSeed = await adminAsk("POST", `/api/v1/apps/${appId}/open`, { atom: docG2, mode: "read", consent: folder1, grants: ["atom.get", "atom.edit"] });
    expect(oSeed.status).toBe(200);
    expect((await adminAsk("POST", "/api/v1/apps/keep", { frame: oSeed.body.frame })).status).toBe(200);
    // Clear any outside-app markdown default left by earlier tests so G1's fallback opens the built-in editor.
    for (const a of (await adminAsk("GET", `/api/v1/apps?for=${encodeURIComponent(docG1)}`)).body.apps ?? []) {
      if (!a.builtin) await adminAsk("PUT", `/api/v1/me/apps/${encodeURIComponent(a.id)}`, { default_for: [] });
    }

    const p = await openChrome(chrome!);
    try {
      await adminAsk("PUT", "/api/v1/me/prefs", { atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } });
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, ADMIN);

      // G1: Forward to app step on docG1 (not drawn) where /open answers 500 -> fallback built-in opens AND failure banner + Try again stay standing!
      await p.go(`${origin}/atoms/${folderG1}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${docG1}"]'))`), Boolean, 5000, "G1 folderG1 listed");
      await p.evaluate(`(() => {
        window.__g1FailOpen = true;
        const orig = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (window.__g1FailOpen && u.includes(${JSON.stringify(`/api/v1/apps/${appId}/open`)})) {
            return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
          }
          return orig(input, init);
        };
        history.pushState({ pos: (history.state?.pos ?? 0) + 1, app: ${JSON.stringify(appId)}, chosen: ${JSON.stringify(docG1)} }, "", "/atoms/${docG1}");
        history.back();
      })()`);
      await waitFor(() => p.evaluate<boolean>(`location.pathname === "/atoms/${folderG1}"`), Boolean, 3000, "G1 back at folderG1");
      await p.evaluate(`history.forward();`);
      await waitFor(
        () => p.evaluate<boolean>(`Boolean(document.querySelector('.frame-host iframe.app-frame[data-frame-state="shown"]'))`),
        Boolean,
        5000,
        "G1 fallback editor opened docG1",
      );
      // timer-wait: confirm fallback onOpened does not clear the failure banner
      await Bun.sleep(150);
      expect(await p.evaluate<boolean>(`Boolean(document.querySelector('.banner.failure .banner-action'))`)).toBe(true);
      expect(await p.evaluate<string>(`document.querySelector('.banner.failure .banner-action')?.textContent?.trim() ?? ""`)).toBe("Try again");

      // G2: make appId default, open docG2 in Atoms Explorer (mode: read), move docG2 out of folder1 to folder2,
      // press Edit in Atoms -> consent closes the read frame (endDrawnFrame + detachBox) -> Allow with keyboard -> edit iframe gets focus!
      expect((await adminAsk("PUT", `/api/v1/me/apps/${encodeURIComponent(appId)}`, { default_for: ["atom.file.markdown"] })).status).toBe(200);
      // The person presses Edit before the page has heard of the move: once it has, Atoms goes to the folder and Edit is gone.
      await withoutLiveNews(p);
      await p.go(`${origin}/atoms/${folder1}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${docG2}"]'))`), Boolean, 5000, "G2 folder1 listed");
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${docG2}"]')`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame[data-frame-state="shown"]')?.src.includes(${JSON.stringify(`/api/v1/apps/${appId}/`)}))`), Boolean, 5000, "G2 read frame drawn before move");
      expect((await adminAsk("POST", `/api/v1/atoms/${docG2}/move`, { parent_id: folder2 })).status).toBe(200);
      // Track GET /api/v1/atoms/<docG2> after Allow for G4 (C2): Allow runs openIn -> go(here(), { app }).
      await p.evaluate(`(() => {
        window.__c2Hits = 0;
        const orig = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (u.endsWith(${JSON.stringify(`/api/v1/atoms/${docG2}`)}) && (!init?.method || init.method === "GET")) window.__c2Hits++;
          return orig(input, init);
        };
      })()`);
      expect(await clickWhen(p, `[...document.querySelectorAll('.explorer-action-btn')].find(b => b.textContent?.trim() === "Edit")`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.consent-title'))`), Boolean, 4000, "G2 edit consent shown");
      // Confirm read frame was truly closed (endDrawnFrame + detachBox ran!).
      expect(await p.evaluate<boolean>(`!document.querySelector('.frame-host iframe.app-frame')`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean([...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Allow" && !b.disabled))`), Boolean, 5000, "Allow enabled after 500 ms guard");
      await p.evaluate(`window.__c2Hits = 0; const b = [...document.querySelectorAll('dialog[open] button')].find(x => x.textContent?.trim() === "Allow"); b?.focus();`);
      await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 });
      await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await waitFor(() => p.evaluate<boolean>(`document.activeElement === document.querySelector('iframe.app-frame[data-frame-state="shown"]')`), Boolean, 5000, "G2 Allow with keyboard focuses edit iframe after detachBox");
      // G4 (C2): Allow navigates via go(here(), { app }) without re-fetching GET /api/v1/atoms/<docG2>.
      expect(await p.evaluate<number>(`window.__c2Hits`)).toBe(0);
    } finally {
      await p.close();
      await adminAsk("PUT", `/api/v1/me/apps/${encodeURIComponent(appId)}`, { default_for: [] });
      await adminAsk("PUT", "/api/v1/registry/@cs/g1-g2-app/1.0.0/app", { app: false });
      await adminAsk("DELETE", `/api/v1/atoms/${folder1}`);
      await adminAsk("DELETE", `/api/v1/atoms/${folderG1}`);
      await adminAsk("DELETE", `/api/v1/atoms/${folder2}`);
    }
  }, 60_000);
});
