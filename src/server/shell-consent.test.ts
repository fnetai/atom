// SH13, SH14, SH15, LV7, MK11 (#309): pending consent + POST /api/v1/apps/keep, paired
// (consent, grants) validation, always-open refusal, 500 ms Allow guard, in-place live updates,
// Sheet Close-Watcher guard while busy, and wide-screen stationary consent buttons.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { appGone, VIEW_GONE } from "../shell/words";
import { writingAs } from "./asker";
import { archive } from "./registry/files/testing";
import { keepFrameConsent, OPEN_MS, parseFrameUrl } from "./apps/tokens";
import { digestOf } from "./secrets";
import type { Log } from "./serve";
import { readSettings } from "./settings";
import { start, type Started } from "./start";
import { chromeOf, nextFrames, openChrome, requireChromeInCi, showPasswordSignIn, type Page } from "./testing/chrome";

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
  atom = await start(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, {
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

    // 12. (A1) DELETE /api/v1/me/apps/<id> ends outside-app openings across user's sessions,
    // prevents keep from writing consent, leaves other users'/apps'/built-ins' openings standing,
    // and PUT { default_for: [] } ends nothing.
    const revokeApp = await publishOutsideApp("@cs", "revoke-open", "1.0.0", ["atom.get", "atom.edit"]);
    const otherApp = await publishOutsideApp("@cs", "other-keep", "1.0.0", ["atom.get"]);
    const adminOpen = await adminAsk("POST", `/api/v1/apps/${revokeApp}/open`, { atom: doc, mode: "read", consent: doc, grants: ["atom.get", "atom.edit"] });
    const tab2Open = await apiReq("POST", `/api/v1/apps/${revokeApp}/open`, { cookie: tab2.cookie, guard: tab2.guard, body: { atom: doc, mode: "read", consent: doc, grants: ["atom.get", "atom.edit"] } });
    const otherAppOpen = await adminAsk("POST", `/api/v1/apps/${otherApp}/open`, { atom: doc, mode: "read", consent: doc, grants: ["atom.get"] });
    const aliceDoc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: aliceDir, doc: { name: "alice-doc", type: "atom" } })).body.id as Id;
    const aliceOpen = await apiReq("POST", `/api/v1/apps/${revokeApp}/open`, { cookie: aliceCookie, guard: aliceGuard, body: { atom: aliceDoc, mode: "read", consent: aliceDoc, grants: ["atom.get", "atom.edit"] } });
    expect([adminOpen.status, tab2Open.status, otherAppOpen.status, aliceOpen.status]).toEqual([200, 200, 200, 200]);

    // PUT { default_for: [] } ends nothing.
    expect((await adminAsk("PUT", `/api/v1/me/apps/${revokeApp}`, { default_for: [] })).status).toBe(200);
    expect((await apiReq("GET", `/api/v1/atoms/${doc}`, { bearer: adminOpen.body.token, origin: "null" })).status).toBe(200);

    // Built-in app opening stays untouched on DELETE /api/v1/me/apps/<builtin-id>.
    const builtinList = (await adminAsk("GET", "/api/v1/apps")).body.apps as Array<{ id: Id; builtin?: boolean }>;
    const builtinText = builtinList.find(a => a.builtin === true);
    expect(builtinText).toBeDefined();
    const mdDoc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folderB, doc: { name: "bi-note.md", type: "atom.file.markdown", text: "hi" } })).body.id as Id;
    const biOpen = await adminAsk("POST", `/api/v1/apps/${builtinText!.id}/open`, { atom: mdDoc, mode: "read" });
    if (biOpen.status === 200) {
      expect((await adminAsk("DELETE", `/api/v1/me/apps/${builtinText!.id}`)).status).toBe(200);
      expect((await apiReq("GET", `/api/v1/atoms/${mdDoc}`, { bearer: biOpen.body.token, origin: "null" })).status).toBe(200);
    }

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
    const dstFolder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: adminDir, doc: { name: "MoveDst", type: "atom.folder" } })).body.id as Id;
    const doc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: srcFolder, doc: { name: "consent-doc", type: "cs.ui" } })).body.id as Id;
    const appId = await publishOutsideApp("@cs", "ui-app", "1.0.0", ["atom.get", "atom.edit"], ["atom.get", "atom.edit", "atom.delete"], ["cs.ui"]);

    await browserSignIn(p, ADMIN);
    await p.go(`${origin}/atoms/${srcFolder}`);
    await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="${doc}"]'))`), Boolean, 5000, "consent-doc listed");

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
        await waitFor(() => p.evaluate<boolean>(`Boolean([...document.querySelectorAll('.sheet .row-title')].find(e => e.textContent === "Ui app"))`), Boolean, 4000, "Ui app in Open with");
        await p.evaluate(`([...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes("Ui app")))?.click()`);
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

    await openSheet();

    // 1. (B5) Folder note wording & computed styling (body size + ink colour, never caption/soft).
    const folderStyle = await p.evaluate<{ text: string; noteSize: string; copySize: string; noteColor: string; copyColor: string }>(`(() => {
      const note = document.querySelector('.consent-folder-note');
      const copy = document.querySelector('.consent-copy');
      const ns = getComputedStyle(note);
      const cs = getComputedStyle(copy);
      return { text: note?.textContent ?? "", noteSize: ns.fontSize, copySize: cs.fontSize, noteColor: ns.color, copyColor: cs.color };
    })()`);
    expect(folderStyle.text).toBe("“Allow in MoveSrc” lets it do this with everything in that folder, now and later.");
    expect(folderStyle.noteSize).toBe(folderStyle.copySize);
    expect(folderStyle.noteColor).toBe(folderStyle.copyColor);

    // 1b. (B4) Single live status region mounted from first render (empty at first, no nested role="status").
    expect(await p.evaluate<{ exists: boolean; role: string | null; text: string; nested: number }>(`(() => {
      const el = document.querySelector('.consent-status');
      return { exists: Boolean(el), role: el?.getAttribute('role') ?? null, text: el?.textContent ?? "", nested: el ? el.querySelectorAll('[role="status"]').length : -1 };
    })()`)).toEqual({ exists: true, role: "status", text: "", nested: 0 });

    // 1c. (B3) Wide-screen (1280x800) buttons stay on ONE row (same top).
    const rowTops = await p.evaluate<number[]>(`[...document.querySelectorAll('dialog[open] .sheet-actions button')].map(b => Math.round(b.getBoundingClientRect().top))`);
    expect(rowTops.length).toBe(3);
    expect(Math.max(...rowTops) - Math.min(...rowTops)).toBeLessThanOrEqual(1);

    // 2. (C) First draw guards Allow for 500 ms (still disabled at ~250 ms, catching a 150 ms regression), never Don't allow; refusing leaves no consent.
    expect(await p.evaluate<boolean>(`${consentBtn("Allow")}.disabled`)).toBe(true);
    expect(await p.evaluate<boolean>(`${consentBtn("Don’t allow")}.disabled`)).toBe(false);
    // timer-wait: verify Allow stays disabled past 150 ms during the 500 ms guard
    await Bun.sleep(250);
    expect(await p.evaluate<boolean>(`${consentBtn("Allow")}.disabled`)).toBe(true);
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
    await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('dialog[open] .sheet-actions .spinner'))`), Boolean, 2000, "busy spinner shown");
    const busyRects = await p.evaluate<{ allowTop: number; allowLeft: number; denyTop: number; denyLeft: number }>(`(() => {
      const a = ${consentBtn("Allow")}.getBoundingClientRect();
      const d = ${consentBtn("Don’t allow")}.getBoundingClientRect();
      return { allowTop: Math.round(a.top), allowLeft: Math.round(a.left), denyTop: Math.round(d.top), denyLeft: Math.round(d.left) };
    })()`);
    expect(Math.abs(busyRects.allowTop - beforeRects.allowTop)).toBeLessThanOrEqual(1);
    expect(Math.abs(busyRects.allowLeft - beforeRects.allowLeft)).toBeLessThanOrEqual(1);
    expect(Math.abs(busyRects.denyTop - beforeRects.denyTop)).toBeLessThanOrEqual(1);
    expect(Math.abs(busyRects.denyLeft - beforeRects.denyLeft)).toBeLessThanOrEqual(1);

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

    // 4. (B3, B6) Failure banner keeps buttons stationary at 1280x800, 390x844, AND 844x390 (fitting inside viewport!), aligned with copy.
    await openSheet();
    await waitAllowEnabled();
    for (const [w, h, mob] of [[1280, 800, false], [390, 844, true], [844, 390, true]] as const) {
      await p.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: mob });
      await nextFrames(p);
      await waitAllowEnabled();
      const pre = await p.evaluate<{ allowTop: number; allowLeft: number }>(`(() => {
        const a = ${consentBtn("Allow")}.getBoundingClientRect();
        return { allowTop: Math.round(a.top), allowLeft: Math.round(a.left) };
      })()`);
      await p.evaluate(`window.__failPostOpenStatus = 0; ${consentBtn("Allow")}.click();`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.sheet-body .banner.failure'))`), Boolean, 5000, `failure Banner at ${w}x${h}`);
      await nextFrames(p);
      const after = await p.evaluate<{ allowTop: number; allowLeft: number; bannerLeft: number; copyLeft: number; bannerH: number; feedbackH: number; sheetBottom: number; bannerVisible: boolean }>(`(() => {
        const a = ${consentBtn("Allow")}.getBoundingClientRect();
        const b = document.querySelector('.sheet-body .banner.failure').getBoundingClientRect();
        const f = document.querySelector('.consent-feedback').getBoundingClientRect();
        const c = document.querySelector('.consent-copy').getBoundingClientRect();
        const s = document.querySelector('dialog[open] .sheet').getBoundingClientRect();
        return {
          allowTop: Math.round(a.top),
          allowLeft: Math.round(a.left),
          bannerLeft: Math.round(b.left),
          copyLeft: Math.round(c.left),
          bannerH: Math.round(b.height),
          feedbackH: Math.round(f.height),
          sheetBottom: Math.round(s.bottom),
          bannerVisible: b.height > 0 && b.bottom <= document.querySelector('.sheet-body').getBoundingClientRect().bottom + 2,
        };
      })()`);
      expect(Math.abs(after.allowTop - pre.allowTop)).toBeLessThanOrEqual(1);
      expect(Math.abs(after.allowLeft - pre.allowLeft)).toBeLessThanOrEqual(1);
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
    await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await nextFrames(p);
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

    // 5d. (A4) Pointer press bound to question: pointerdown on Allow -> live grant change -> wait > 500 ms -> pointerup/click ignored!
    await waitAllowEnabled();
    await p.evaluate(`(() => {
      window.__openHits = 0;
      const prev = window.fetch;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/open")) window.__openHits++;
        return prev(input, init);
      };
      ${consentBtn("Allow")}.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
    })()`);
    // Trigger live grant change (widen to match server or narrow first so live event fires!)
    expect((await adminAsk("PUT", "/api/v1/registry/@cs/ui-app/1.0.0/app", { app: true, opens: ["cs.ui"], grants: ["atom.get"], current: ADMIN.password })).status).toBe(200);
    await waitFor(
      () => p.evaluate<string>(`document.querySelector('.consent-copy')?.textContent ?? ""`),
      t => t.includes("read it") && !t.includes("change it"),
      5000,
      "live narrow applied after pointerdown",
    );
    await waitAllowEnabled();
    await p.evaluate(`${consentBtn("Allow")}.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }))`);
    await nextFrames(p);
    expect(await p.evaluate<number>(`window.__openHits`)).toBe(0);

    // 5e. (A6) Live widen shows "It now also asks to …", then live narrow clears line AND re-arms 500 ms guard!
    expect((await adminAsk("PUT", "/api/v1/registry/@cs/ui-app/1.0.0/app", { app: true, opens: ["cs.ui"], grants: ["atom.get", "atom.delete"], current: ADMIN.password })).status).toBe(200);
    await waitFor(
      () => p.evaluate<string>(`document.querySelector('.consent-status')?.textContent ?? ""`),
      t => t.includes("It now also asks to remove things in it."),
      5000,
      "live widen line shown",
    );
    await waitAllowEnabled();
    // Focus Allow before narrowing so B4 focus-move check is verified too!
    await p.evaluate(`${consentBtn("Allow")}.focus()`);
    expect((await adminAsk("PUT", "/api/v1/registry/@cs/ui-app/1.0.0/app", { app: true, opens: ["cs.ui"], grants: ["atom.get"], current: ADMIN.password })).status).toBe(200);
    await waitFor(
      () => p.evaluate<string>(`document.querySelector('.consent-status')?.textContent ?? ""`),
      t => t === "",
      5000,
      "live narrow clears status line",
    );
    expect(await p.evaluate<boolean>(`${consentBtn("Allow")}.disabled`)).toBe(true);
    // (B4) Focus moved from Allow to Don't allow (never body)!
    expect(await p.evaluate<string>(`document.activeElement?.textContent ?? ""`)).toBe("Don’t allow");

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
    expect(await p.evaluate<string>(`document.querySelector('.consent-status')?.textContent ?? ""`)).toBe("It moved to “MoveDst”.");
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
    await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="${goneLiveDoc}"]'))`), Boolean, 5000, "gone-live-doc listed");
    await p.evaluate(`document.querySelector('[data-live-id="${goneLiveDoc}"]')?.click()`);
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
      await waitFor(() => p.evaluate<boolean>(`Boolean([...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes("Gone live app")))`), Boolean, 4000, "Gone live app row");
      await p.evaluate(`([...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes("Gone live app")))?.click()`);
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
    await waitFor(() => p.evaluate<boolean>(`Boolean([...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.includes("Move to Bin")))`), Boolean, 4000, "Move to Bin menu item");
    await p.evaluate(`[...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.includes("Move to Bin")).click()`);
    await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('dialog[open] button.danger:not(:disabled)'))`), Boolean, 4000, "Delete sheet open");
    await p.evaluate(`document.querySelector('dialog[open] button.danger:not(:disabled)').click()`);
    await waitFor(() => p.evaluate<boolean>(`window.__delRelease !== null`), Boolean, 4000, "DELETE held");
    // Simulate Close-Watcher native close (second Escape) -> Sheet MUST re-open AND focus Cancel!
    await p.evaluate(`document.querySelector('dialog[open]')?.close()`);
    await nextFrames(p);
    expect(await p.evaluate<boolean>(`Boolean(document.querySelector('dialog[open]'))`)).toBe(true);
    expect(await p.evaluate<boolean>(`Boolean(document.activeElement?.classList.contains('sheet-cancel'))`)).toBe(true);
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
        await waitFor(() => tab.evaluate<boolean>(`Boolean([...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes(${JSON.stringify(label)})))`), Boolean, 4000, `${label} row`);
        await tab.evaluate(`([...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes(${JSON.stringify(label)})))?.click()`);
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
      // timer-wait: give live ev.apps (batchMs 30 ms) time to clear appsByType while keep is held
      await Bun.sleep(150);
      await pEdit.evaluate(`([...document.querySelectorAll('.app-view button')].find(b => b.textContent?.trim() === "Edit")).click()`);
      await pEdit.evaluate(`window.__keepRelease(); window.__keepRelease = null;`);
      await waitFor(() => pEdit.evaluate<boolean>(`Boolean([...document.querySelectorAll('.app-view button')].find(b => b.textContent?.trim() === "Done"))`), Boolean, 5000, "Edit opened without re-prompt");
      expect(await pEdit.evaluate<boolean>(`!document.querySelector('.consent-title')`)).toBe(true);
      expect((await consentsOf(adminCookie, appTabClose)).length).toBe(1);
    } finally {
      await pEdit.close();
    }

    // 2b. (A3) Hung keep (never resolves) -> Edit proceeds after ~3 s bound instead of hanging forever!
    const docHung = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "hung-doc", type: "cs.tab" } })).body.id as Id;
    const pHung = await openChrome(chrome!);
    try {
      await pHung.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(pHung, ADMIN);
      await pHung.go(`${origin}/atoms/${folder}`);
      await waitFor(() => pHung.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="${docHung}"]'))`), Boolean, 5000, "hung-doc listed");
      await pHung.evaluate(`(() => {
        window.__origF = window.fetch.bind(window);
        window.__hungKeep = false;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/api/v1/apps/keep")) {
            window.__hungKeep = true;
            await new Promise(() => {});
          }
          return window.__origF(input, init);
        };
      })()`);
      await openAppConsent(pHung, docHung, "Tab close app");
      await pHung.evaluate(`([...document.querySelectorAll('dialog[open] .sheet-actions button')].find(x => x.textContent === "Allow")).click()`);
      await waitFor(() => pHung.evaluate<boolean>(`Boolean(window.__hungKeep && [...document.querySelectorAll('.app-view button')].find(b => b.textContent?.trim() === "Edit"))`), Boolean, 5000, "Edit shown while keep hung");
      await pHung.evaluate(`([...document.querySelectorAll('.app-view button')].find(b => b.textContent?.trim() === "Edit")).click()`);
      // docHung has no consent on record, so after the ~3 s bound Edit proceeds to POST /open and re-opens the Consent sheet!
      const t0 = Date.now();
      await waitFor(() => pHung.evaluate<boolean>(`Boolean(document.querySelector('.consent-title'))`), Boolean, 6000, "Edit proceeded after ~3 s bound on hung keep");
      expect(Date.now() - t0).toBeGreaterThanOrEqual(2400);
    } finally {
      await pHung.close();
      await adminAsk("DELETE", `/api/v1/atoms/${docHung}`);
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
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="${rootDoc}"]'))`), Boolean, 5000, "in-my-atoms listed");
      await p.evaluate(`document.querySelector('[data-live-id="${rootDoc}"]')?.click()`);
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
        await waitFor(() => p.evaluate<boolean>(`Boolean([...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes("My atoms app")))`), Boolean, 4000, "My atoms app row");
        await p.evaluate(`([...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes("My atoms app")))?.click()`);
      }
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.consent-folder-note'))`), Boolean, 4000, "consent folder note visible");
      const info = await p.evaluate<{ note: string; btn: string }>(`({
        note: document.querySelector('.consent-folder-note')?.textContent ?? "",
        btn: [...document.querySelectorAll('dialog[open] .sheet-actions button')][1]?.textContent ?? "",
      })`);
      expect(info.note).toBe("“Allow in My Atoms” lets it do this with everything in My Atoms, now and later.");
      expect(info.btn).toBe("Allow in My Atoms");
      expect(info.note).not.toContain(adminDir);
      expect(info.btn).not.toContain(adminDir);
    } finally {
      await p.close();
      await adminAsk("DELETE", `/api/v1/atoms/${rootDoc}`);
    }
  }, 60_000);

  test("Chrome: (A1) outside app open in second tab after DELETE /me/apps/<id>", async () => {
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
        await waitFor(() => p2.evaluate<boolean>(`Boolean([...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes("Second tab app")))`), Boolean, 4000, "Second tab app row");
        await p2.evaluate(`([...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes("Second tab app")))?.click()`);
      }
      await waitFor(() => p2.evaluate<boolean>(`Boolean([...document.querySelectorAll('dialog[open] .sheet-actions button')].find(x => x.textContent === "Allow" && !x.disabled))`), Boolean, 4000, "Allow enabled");
      await p2.evaluate(`([...document.querySelectorAll('dialog[open] .sheet-actions button')].find(x => x.textContent === "Allow")).click()`);
      await waitFor(() => p2.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame'))`), Boolean, 5000, "second tab iframe open");
      await waitFor(() => consentsOf(adminCookie, appId).then(cs => cs.length === 1), Boolean, 5000, "consent recorded before DELETE");
      expect((await adminAsk("DELETE", `/api/v1/me/apps/${appId}`)).status).toBe(200);
      // timer-wait: give any live notice time to settle before observing what the second tab shows
      await Bun.sleep(400);
      const after = await p2.evaluate<{ hasFrame: boolean; frameText: string; banner: string; path: string; bodyText: string }>(`({
        hasFrame: Boolean(document.querySelector('iframe.app-frame')),
        frameText: document.querySelector('.app-view')?.textContent ?? "",
        banner: document.querySelector('.banner .banner-text')?.textContent ?? "",
        path: location.pathname,
        bodyText: document.body.innerText.slice(0, 400),
      })`);
      expect(after.path).toContain(doc);
    } finally {
      await p2.close();
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
    }
  }, 60_000);
});
