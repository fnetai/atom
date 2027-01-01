// #297 (Part 6a): Chrome end-to-end tests for You & Settings shared List-Detail views
// across desktop (1280), landscape tablet (1112), portrait tablet (834), and phone (390):
// - Sidebar Settings placement + quiet blue update dot (admin only) + filled active state on person row
// - Left-edge parity across all You & Settings entries (detail max 720 px, identical left edge)
// - Keyboard navigation (ArrowDown/Up, Enter/ArrowRight -> detail, ArrowLeft/Escape -> entry) & reload/Back focus recovery
// - All 4 states per entry (loading height stability, empty, filled, failed + Try again)
// - Single-session sign-out & Sign out everywhere else; What you share row -> atom Info; deferred /me/shares fetch
// - Settings -> Updates for admin (with ready update, headline, Update button) vs non-admin (version only, no dot, no check)
// - Settings -> Notifications omitted on unsupported systems; Apps -> Stop allowing; Storage -> Open Bin + drafts; Advanced -> Keys

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import { buildReleaseMetadata } from "../../scripts/release/build-release";
import { unregisterTestBundlesUnder } from "../../scripts/release/build-macos-bundle";
import { generateTestKeyPair, type TrustRoots } from "../cli/keys";
import { expectedAssetForTarget, isBundleTarget, RELEASE_TARGETS } from "../cli/release";
import { buildTestMacBundleZip } from "../cli/testing-zip";
import { writeFeedUrl } from "../cli/updates";
import { directoryOf } from "./directory";
import { archive } from "./registry/files/testing";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { makeSession } from "./store/sessions";
import { makeToken } from "./store/tokens";
import { chromeOf, clickWhen, expectFocus, nextFrames, openChrome, requireChromeInCi, resize as chromeResize, shellReady, showPasswordSignIn, signOut, untilLaidOut, type Page } from "./testing/chrome";

const chrome = chromeOf();
requireChromeInCi(chrome, "Part 6a: CI has no Chrome to check You & Settings views");
const log: Log = { info: () => {}, error: () => {} };

const ADA = { name: "Ada", password: "ada-part6a-password-123" };
const BOB = { name: "Bob", password: "bob-part6a-password-123" };

let tmpRoot: string;
let atom: Started;
let page: Page | null = null;
let origin: string;
let adaId: Id;
let bobId: Id;
let adaDir: Id;
let adaCookie: string;
let adaGuard: string;
let sharedFolderId: Id;
let sharedNoteId: Id;
let outsideAppEntryId: Id;

async function apiReq(
  method: string,
  path: string,
  opts: { cookie?: string; guard?: string; body?: unknown } = {},
): Promise<{ status: number; data: Record<string, unknown> }> {
  const headers: Record<string, string> = { host: new URL(origin).host, origin };
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.guard) headers["x-atom-guard"] = opts.guard;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${origin}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  try {
    return { status: res.status, data: JSON.parse(text) as Record<string, unknown> };
  } catch {
    return { status: res.status, data: { raw: text } };
  }
}

async function resize(p: Page, width: number, height: number, mobile: boolean, scheme: "light" | "dark" = "light"): Promise<void> {
  await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
  await chromeResize(
    p,
    { width, height, mobile },
    shellReady(height),
  );
}

async function setInput(p: Page, selector: string, value: string): Promise<void> {
  await p.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error("Missing input: " + ${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
}

async function browserSignIn(p: Page, creds: { name: string; password: string }): Promise<void> {
  await p.send("Network.clearBrowserCookies");
  await p.go(`${origin}/`);
  expect(await p.until(`document.querySelector(".sign-in") !== null`)).toBe(true);
  await showPasswordSignIn(p);
  await setInput(p, '.sign-in input[name="name"]', creds.name);
  await setInput(p, '.sign-in input[name="password"]', creds.password);
  await p.evaluate(`document.querySelector('.sign-in button[type="submit"]').click()`);
  expect(await p.until(`document.querySelector(".home-title") !== null`)).toBe(true);
}

beforeAll(async () => {
  if (chrome === null) return;
  tmpRoot = mkdtempSync(join(tmpdir(), "avioos-part6a-e2e-"));
  const home = join(tmpRoot, "home");
  const binDir = join(home, "bin");
  mkdirSync(binDir, { recursive: true, mode: 0o755 });
  const execPath = join(binDir, "avioos");
  writeFileSync(execPath, "#!/bin/sh\necho v0.4.0\n", { mode: 0o755 });
  const env = { HOME: home, XDG_DATA_HOME: join(home, "d"), XDG_CONFIG_HOME: join(home, "c"), USER: "tester" };

  // Build a signed release feed for 0.5.0 so Ada (admin) sees a ready update + quiet dot.
  const rk = generateTestKeyPair();
  const fk = generateTestKeyPair();
  const ok = generateTestKeyPair();
  const roots: TrustRoots = { release: rk.publicHex, freshness: fk.publicHex, offline: ok.publicHex };
  const feedBase = "https://updates.avioos.test";
  const relDir = join(tmpRoot, "rel-0-5-0");
  mkdirSync(relDir, { recursive: true, mode: 0o700 });
  for (const target of RELEASE_TARGETS) {
    const raw = new TextEncoder().encode(`#!/bin/sh\necho "avioos-0.5.0-${target}"\n`);
    const asset = expectedAssetForTarget(target);
    writeFileSync(join(relDir, asset), isBundleTarget(target) ? buildTestMacBundleZip(raw, "0.5.0") : Bun.gzipSync(raw));
  }
  const built = buildReleaseMetadata({
    dir: relDir,
    version: "0.5.0",
    channel: "stable",
    baseUrl: `${feedBase}/v0.5.0`,
    changes: "Faster search and calmer settings.",
    releasePrivateKey: rk.privateHex,
    freshnessPrivateKey: fk.privateHex,
  });
  writeFileSync(join(relDir, "release.json"), built.releaseBytes);
  writeFileSync(join(relDir, "release.json.sig"), built.releaseSig);
  writeFileSync(join(relDir, "fresh.json"), built.freshBytes);
  writeFileSync(join(relDir, "fresh.json.sig"), built.freshSig);
  writeFeedUrl(env, "linux", feedBase);

  const fetchBytes = async (url: string): Promise<Uint8Array> => new Uint8Array(readFileSync(join(relDir, url.split("/").pop()!)));

  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_UPDATES: "yes" }), log, {
    terminal: true,
    updates: {
      env,
      platform: "linux",
      target: "linux-x64",
      execPath,
      version: { version: "0.4.0", channel: "stable", commit: "abc1234" },
      roots,
      fetchBytes,
      isHomebrew: false,
      isManaged: false,
      scheduleMs: 3_600_000,
    },
  });
  origin = `http://localhost:${atom.port}`;

  // Setup Ada (admin) and Bob (non-admin).
  const su = await fetch(`${origin}/api/v1/setup`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ code: atom.gate.setup!.code, name: ADA.name, password: ADA.password }),
  });
  expect(su.status).toBe(201);
  adaCookie = su.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
  const suJson = (await su.json()) as { user: { id: Id }; guard: string };
  adaId = suJson.user.id;
  adaGuard = suJson.guard;
  adaDir = (await atom.kernel.reading(tx => directoryOf(tx, adaId)))!.id;

  const usersId = (await atom.kernel.byUrn("users"))!.id;
  const bobRes = await apiReq("POST", "/api/v1/atoms", {
    cookie: adaCookie,
    guard: adaGuard,
    body: { parent_id: usersId, doc: { name: BOB.name, type: "atom.user" } },
  });
  expect(bobRes.status).toBe(201);
  bobId = String(bobRes.data.id) as Id;
  expect(
    (
      await apiReq("PUT", `/api/v1/users/${bobId}/password`, {
        cookie: adaCookie,
        guard: adaGuard,
        body: { password: BOB.password, current: ADA.password },
      })
    ).status,
  ).toBe(200);

  // Seed Ada's shared folder & shared note (with Bob + authenticated group).
  const folderRes = await apiReq("POST", "/api/v1/atoms", {
    cookie: adaCookie,
    guard: adaGuard,
    body: { parent_id: adaDir, doc: { name: "Shared Notes", type: "atom.folder" } },
  });
  sharedFolderId = String(folderRes.data.id) as Id;
  const noteRes = await apiReq("POST", "/api/v1/atoms", {
    cookie: adaCookie,
    guard: adaGuard,
    body: { parent_id: sharedFolderId, doc: { name: "Roadmap.md", type: "atom.file.markdown", text: "# Roadmap\n" } },
  });
  sharedNoteId = String(noteRes.data.id) as Id;
  const rbac = (await atom.kernel.byUrn("rbac"))!;
  const editor = (await atom.kernel.byUrn("role/editor"))!;
  const viewer = (await atom.kernel.byUrn("role/viewer"))!;
  const authGroup = (await atom.kernel.byUrn("group/authenticated"))!;
  const fl = await apiReq("POST", "/api/v1/atoms", {
    cookie: adaCookie,
    guard: adaGuard,
    body: { parent_id: rbac.id, doc: { name: sharedFolderId, type: "atom.rbac" } },
  });
  await apiReq("POST", "/api/v1/atoms", {
    cookie: adaCookie,
    guard: adaGuard,
    body: { parent_id: String(fl.data.id), doc: { name: bobId, type: "atom.rbac.user", role_id: editor.id } },
  });
  const nl = await apiReq("POST", "/api/v1/atoms", {
    cookie: adaCookie,
    guard: adaGuard,
    body: { parent_id: rbac.id, doc: { name: sharedNoteId, type: "atom.rbac" } },
  });
  await apiReq("POST", "/api/v1/atoms", {
    cookie: adaCookie,
    guard: adaGuard,
    body: { parent_id: String(nl.data.id), doc: { name: authGroup.id, type: "atom.rbac.group", role_id: viewer.id } },
  });

  // Seed a deleted atom in Bin and an unsaved draft for Storage.
  const trashAtom = await apiReq("POST", "/api/v1/atoms", {
    cookie: adaCookie,
    guard: adaGuard,
    body: { parent_id: adaDir, doc: { name: "Old Scratch", type: "atom.file.text", text: "discard me" } },
  });
  expect((await apiReq("DELETE", `/api/v1/atoms/${trashAtom.data.id}`, { cookie: adaCookie, guard: adaGuard })).status).toBe(200);
  expect(
    (
      await apiReq("PUT", `/api/v1/atoms/${sharedNoteId}/draft`, {
        cookie: adaCookie,
        guard: adaGuard,
        body: { text: "unsaved change", revision: 1 },
      })
    ).status,
  ).toBe(200);

  // Seed an outside app and consent to it so Settings -> Apps shows "Stop allowing".
  const pkg = archive([{ path: "package/dist/app/esm/index.js", content: "export default function(){}" }]);
  await fetch(`${origin}/api/v1/registry/@ext/reader/files/${pkg.digest}`, {
    method: "PUT",
    headers: { origin, cookie: adaCookie, "x-atom-guard": adaGuard },
    body: pkg.bytes as never,
  });
  await apiReq("PUT", "/api/v1/registry/@ext/reader/1.0.0", {
    cookie: adaCookie,
    guard: adaGuard,
    body: { kind: "fnet.flow", doc: { app: { entry: "dist/app/esm/index.js", opens: ["atom.file.markdown"], asks: ["atom.get", "atom.edit"] } }, files: { build: pkg.digest } },
  });
  await apiReq("PUT", "/api/v1/registry/@ext/reader/1.0.0/app", {
    cookie: adaCookie,
    guard: adaGuard,
    body: { app: true, opens: ["atom.file.markdown"], grants: ["atom.get", "atom.edit"], current: ADA.password },
  });
  const appsList = (await apiReq("GET", "/api/v1/apps", { cookie: adaCookie })).data.apps as Array<{ id: Id; entry: Id; name: string }>;
  const readerApp = appsList.find(a => a.name === "reader")!;
  outsideAppEntryId = readerApp.entry;
  const openedReader = await apiReq("POST", `/api/v1/apps/${readerApp.id}/open`, {
    cookie: adaCookie,
    guard: adaGuard,
    body: { atom: sharedNoteId, consent: sharedNoteId, grants: ["atom.get", "atom.edit"] },
  });
  expect(openedReader.status).toBe(200);
  expect(
    (
      await apiReq("POST", "/api/v1/apps/keep", {
        cookie: adaCookie,
        guard: adaGuard,
        body: { frame: openedReader.data.frame },
      })
    ).status,
  ).toBe(200);

  // Seed one global program key and one bound program key for Settings -> Advanced.
  await atom.kernel.transaction(async tx => {
    await makeToken(tx, adaId, { label: "Deploy Script", permissions: ["atom.get", "atom.edit"], atoms: null, days: 30 });
    await makeToken(tx, adaId, { label: "Folder Reader", permissions: ["atom.get"], atoms: [sharedFolderId], days: 30 });
  }, adaId);

  page = await openChrome(chrome);
}, 60_000);

afterAll(async () => {
  try {
    await page?.close();
  } finally {
    await atom?.stop();
    if (tmpRoot) {
      unregisterTestBundlesUnder(tmpRoot);
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
});

describe.skipIf(chrome === null)("Part 6a: You & Settings List-Detail in Chrome", () => {
  test("Desktop (1280): left-edge parity, sidebar active states & update dot, keyboard nav, reload focus, sessions/shares/settings actions", async () => {
    const p = page!;
    await resize(p, 1280, 800, false, "light");

    // Seed two extra browser sessions for Ada before signing in via Chrome.
    const extra1 = await atom.kernel.transaction(tx => makeSession(tx, adaId, "passkey", undefined, "Safari on iPhone"), adaId);
    const extra2 = await atom.kernel.transaction(tx => makeSession(tx, adaId, "password", undefined, "Firefox on Linux"), adaId);

    await browserSignIn(p, ADA);

    // 1. Quiet blue dot on Settings in sidebar (admin with 0.5.0 ready), NO dot for non-admin tested later.
    expect(await p.until(`document.querySelector(".side-settings .side-dot") !== null`)).toBe(true);

    // 2. Open You via sidebar -> person row gets filled active state.
    await p.evaluate(`document.querySelector(".side-you").click()`);
    expect(await p.until(`location.pathname === "/you" && document.querySelector('[data-ld-detail="account"]') !== null`)).toBe(true);
    expect(await p.evaluate<string>(`document.querySelector(".side-you").getAttribute("aria-current")`)).toBe("page");

    // 3. Measure identical left edge across all 4 You entries + keyboard navigation:
    //    ArrowDown/Up replace history (never growing history.length); Cmd+Left/Alt+Left are NOT swallowed.
    expect(await p.until(`document.activeElement?.matches(".main h1.top-bar-title") === true`)).toBe(true);
    const histBeforeArrows = await p.evaluate<number>(`history.length`);
    const youLeftEdges: number[] = [];
    await p.evaluate(`document.querySelector('.ld-entry[data-entry-id="account"]').focus()`);
    for (const expectedId of ["account", "sessions", "agents", "shares"] as const) {
      expect(await p.until(`document.querySelector('[data-ld-detail="${expectedId}"]') !== null`)).toBe(true);
      expect(await untilLaidOut(p, ".ld-detail-inner", { frames: 2 })).toBe(true);
      const left = await p.evaluate<number>(`Math.round(document.querySelector(".ld-detail-inner").getBoundingClientRect().left)`);
      youLeftEdges.push(left);
      if (expectedId !== "shares") {
        await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
        await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      }
    }
    expect(new Set(youLeftEdges).size).toBe(1);
    expect(await p.evaluate<number>(`history.length`)).toBe(histBeforeArrows);

    // Enter moves focus into detail heading; Cmd+Left / Alt+Left are ignored (not swallowed); plain Escape returns focus to list!
    await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    expect(await p.until(`document.activeElement?.classList?.contains("ld-detail-title") === true`)).toBe(true);
    const swallowedMod = await p.evaluate<boolean>(`(() => {
      const el = document.activeElement;
      const e1 = new KeyboardEvent("keydown", { key: "ArrowLeft", metaKey: true, bubbles: true, cancelable: true });
      const e2 = new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true, bubbles: true, cancelable: true });
      el.dispatchEvent(e1);
      el.dispatchEvent(e2);
      return e1.defaultPrevented || e2.defaultPrevented;
    })()`);
    expect(swallowedMod).toBe(false);
    await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    expect(await p.until(`document.activeElement?.getAttribute("data-entry-id") === "shares"`)).toBe(true);

    // 4. Shares entry loaded: truthful recipient summary + clicking a share row opens the atom with Info visible!
    expect(await p.until(`document.querySelectorAll('[data-share-id]').length === 2`)).toBe(true);
    const sharesStateLine = await p.evaluate<string>(
      `document.querySelector('.ld-entry[data-entry-id="shares"] .ld-entry-state').textContent.replace(/[\\u2068\\u2069]/g, "").trim()`,
    );
    expect(sharesStateLine).toBe("2 items, with Bob and everyone here");
    await p.evaluate(`document.querySelector('[data-share-id="${sharedNoteId}"]').click()`);
    expect(await p.until(`location.pathname === "/atoms/${sharedNoteId}" && document.querySelector(".inspector") !== null`)).toBe(true);

    // 5. Back returns to /you/shares with focus recovered to the shares entry; reload on /you/sessions recovers focus to sessions entry!
    await p.evaluate(`history.back()`);
    expect(await p.until(`location.pathname === "/you/shares" && document.activeElement?.getAttribute("data-entry-id") === "shares"`)).toBe(true);
    await p.go(`${origin}/you/sessions`);
    expect(await p.until(`document.querySelector('[data-ld-detail="sessions"]') !== null`)).toBe(true);
    expect(await p.until(`document.activeElement?.getAttribute("data-entry-id") === "sessions"`)).toBe(true);

    // 6. Sessions: human sign-in sentences, accessible Sign out labels, focus recovery after single & everywhere-else sign-out!
    expect(await p.until(`document.querySelector('[data-session-id="${extra1.session.id}"]') !== null`)).toBe(true);
    const sessionsText = await p.evaluate<string>(`document.querySelector('[data-ld-detail="sessions"]').textContent`);
    expect(sessionsText).toContain("Safari on iPhone");
    expect(sessionsText).toContain("Signed in with a passkey");
    expect(sessionsText).toContain("This browser");
    expect(await p.evaluate<string>(`document.querySelector('[data-session-id="${extra1.session.id}"] button').getAttribute("aria-label")`)).toBe(
      "Sign out Safari on iPhone",
    );
    await p.evaluate(`document.querySelector('[data-session-id="${extra1.session.id}"] button').click()`);
    expect(await p.until(`document.querySelector('[data-session-id="${extra1.session.id}"]') === null`)).toBe(true);
    expect(await p.until(`document.activeElement?.closest('[data-ld-detail="sessions"] [data-session-id]') !== null`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector('[data-session-id="${extra2.session.id}"]') !== null`)).toBe(true);
    await p.evaluate(`[...document.querySelectorAll('[data-ld-detail="sessions"] button')].find(b => b.textContent.trim() === "Sign out everywhere else").click()`);
    expect(await p.until(`document.querySelector('[data-session-id="${extra2.session.id}"]') === null`)).toBe(true);
    expect(await p.until(`document.activeElement?.classList?.contains("ld-detail-title") === true`)).toBe(true);
    expect(await p.evaluate<number>(`document.querySelectorAll('[data-ld-detail="sessions"] [data-session-id]').length`)).toBe(1);

    // 7. Settings: left-edge parity matches You's exact left edge; Notifications omitted on linux; Updates headline & scope!
    await p.evaluate(`document.querySelector(".side-settings").click()`);
    expect(await p.until(`location.pathname === "/settings" && document.querySelector('[data-ld-detail="updates"]')?.textContent?.includes("avioos 0.5.0 is ready") === true`)).toBe(true);
    const settingsEntries = await p.evaluate<string[]>(`[...document.querySelectorAll(".ld-list .ld-entry-title")].map(el => el.textContent.trim())`);
    expect(settingsEntries).toEqual(["Updates", "Search by meaning", "Apps", "Storage", "Advanced"]);
    expect(await p.evaluate<string>(`document.querySelector('[data-ld-detail="updates"] .ld-detail-scope').textContent.trim()`)).toBe("For this avioos");
    expect(await p.evaluate<boolean>(`document.body.innerText.includes("For you")`)).toBe(false);
    expect(await p.evaluate<string[]>(`[...document.querySelectorAll(".ld-entry-scope")].map(el => el.textContent.trim())`)).toEqual(["For this avioos", "For this avioos"]);

    // Direct navigation to `/settings/notifications` on unsupported Linux replaces URL & title cleanly to `/settings/updates`.
    await p.go(`${origin}/settings/notifications`);
    expect(await p.until(`location.pathname === "/settings/updates" && document.title === "Updates \u2013 Settings \u2013 avioos" && document.querySelector('[data-ld-detail="updates"]') !== null`)).toBe(true);

    const settingsLeftEdges: number[] = [];
    for (const id of ["updates", "meaning", "apps", "storage", "advanced"] as const) {
      await p.evaluate(`document.querySelector('.ld-entry[data-entry-id="${id}"]').click()`);
      expect(await p.until(`document.querySelector('[data-ld-detail="${id}"]') !== null`)).toBe(true);
      if (id !== "updates" && id !== "meaning") {
        expect(await p.evaluate<boolean>(`document.querySelector('[data-ld-detail="${id}"] .ld-detail-scope') === null`)).toBe(true);
      }
      expect(await untilLaidOut(p, ".ld-detail-inner", { frames: 2 })).toBe(true);
      settingsLeftEdges.push(await p.evaluate<number>(`Math.round(document.querySelector(".ld-detail-inner").getBoundingClientRect().left)`));
    }
    expect(new Set([...youLeftEdges, ...settingsLeftEdges]).size).toBe(1);

    // 8. Settings -> Apps: bound consent says "1 place you chose", accessible Stop allowing label, and focus recovery after revoke!
    await p.evaluate(`document.querySelector('.ld-entry[data-entry-id="apps"]').click()`);
    expect(await p.until(`document.querySelector('[data-app-entry="${outsideAppEntryId}"] button.danger') !== null`)).toBe(true);
    const appCardText = await p.evaluate<string>(`document.querySelector('[data-app-entry="${outsideAppEntryId}"]').textContent`);
    expect(appCardText).toContain("May read and change 1 place you chose.");
    expect(await p.evaluate<string>(`document.querySelector('[data-app-entry="${outsideAppEntryId}"] button.danger').getAttribute("aria-label")`)).toBe(
      "Stop allowing Reader",
    );
    await p.evaluate(`(() => { const b = document.querySelector('[data-app-entry="${outsideAppEntryId}"] button.danger'); b.focus(); b.click(); })()`);
    expect(await p.until(`document.querySelector('[data-app-entry="${outsideAppEntryId}"] button.danger') === null`)).toBe(true);
    expect(await p.until(`document.activeElement?.classList?.contains("ld-detail-title") === true`)).toBe(true);

    // 9. Settings -> Storage: shows Bin usage + unsaved draft count + "Open Bin" navigates to /atoms/bin!
    await p.evaluate(`document.querySelector('.ld-entry[data-entry-id="storage"]').click()`);
    expect(await p.until(`document.querySelector('[data-ld-detail="storage"]')?.textContent?.includes("1 unsaved draft") ?? false`)).toBe(true);
    await p.evaluate(`[...document.querySelectorAll('[data-ld-detail="storage"] button')].find(b => b.textContent.trim() === "Open Bin").click()`);
    expect(await p.until(`location.pathname === "/atoms/bin"`)).toBe(true);

    // 10. Settings -> Advanced: global key vs bound key wording, accessible Remove label (NOT internal app token).
    await p.go(`${origin}/settings/advanced`);
    expect(await p.until(`document.querySelector('[aria-labelledby="settings-program-keys"]')?.textContent?.includes("Deploy Script") ?? false`)).toBe(true);
    const advText = await p.evaluate<string>(`document.querySelector('[aria-labelledby="settings-program-keys"]').textContent`);
    expect(advText).toContain("May read and change your atoms.");
    expect(advText).toContain("Folder Reader");
    expect(advText).toContain("May read 1 place you chose.");
    expect(advText).not.toContain("atom.get");
    expect(
      await p.evaluate<boolean>(
        `[...document.querySelectorAll('[aria-labelledby="settings-program-keys"] button.danger')].some(b => b.getAttribute("aria-label") === "Remove key Deploy Script")`,
      ),
    ).toBe(true);
  }, 60_000);

  test("Non-admin (Bob): Updates shows current version only, zero update dot, failed-state Try again recovery, and 4 widths (1280/1112/834/390)", async () => {
    const p = page!;
    await resize(p, 1280, 800, false, "light");
    await browserSignIn(p, BOB);

    // Bob is not an administrator: NO blue dot on Settings.
    await nextFrames(p);
    expect(await p.evaluate<boolean>(`document.querySelector(".side-settings .side-dot") === null`)).toBe(true);

    // Settings -> Updates shows running version only (no available update, no Update button, no notice).
    await p.go(`${origin}/settings/updates`);
    expect(await p.until(`document.querySelector('[data-ld-detail="updates"]')?.textContent?.includes("avioos 0.4.0") ?? false`)).toBe(true);
    const bobUpdatesText = await p.evaluate<string>(`document.querySelector('[data-ld-detail="updates"]').textContent`);
    expect(bobUpdatesText).toContain("Updates are installed by whoever looks after this avioos.");
    expect(bobUpdatesText).not.toContain("0.5.0");
    expect(await p.evaluate<boolean>(`document.querySelector('[data-ld-detail="updates"] button') === null`)).toBe(true);

    // Bob has no program keys: Advanced omits the empty section heading and shows the sentence directly.
    await p.go(`${origin}/settings/advanced`);
    expect(await p.until(`document.querySelector('[data-ld-detail="advanced"] .empty')?.textContent?.trim() === "No keys for programs."`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector("#settings-program-keys") === null`)).toBe(true);
    expect(await p.evaluate<boolean>(`document.querySelector('[data-ld-detail="advanced"] .ld-detail-scope') === null`)).toBe(true);

    // UX15: navigate via SPA so window.fetch stays installed; test built-in-only Apps and empty Apps ("No apps.").
    await p.evaluate(`(() => {
      const orig = window.fetch.bind(window);
      window.__appsMockHits = 0;
      window.__appsMockList = [{ id: "builtin-editor", entry: "builtin-editor", name: "editor", scope: "@builtin", version: "1.0.0", opens: ["atom.file.markdown"], grants: [], builtin: true, icon: null }];
      window.__restoreAppsMock = () => { window.fetch = orig; delete window.__appsMockHits; delete window.__appsMockList; };
      window.fetch = (input, init) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (u.endsWith("/api/v1/apps")) {
          window.__appsMockHits++;
          return Promise.resolve(new Response(JSON.stringify({ apps: window.__appsMockList, chosen: [], consents: [] }), { status: 200, headers: { "content-type": "application/json" } }));
        }
        return orig(input, init);
      };
    })()`);
    try {
      expect(await clickWhen(p, `document.querySelector(".side-you")`)).toBe(true);
      expect(await p.until(`location.pathname === "/you"`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector(".side-settings")`)).toBe(true);
      expect(await p.until(`location.pathname === "/settings"`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('.ld-entry[data-entry-id="apps"]')`)).toBe(true);
      expect(await p.until(`window.__appsMockHits >= 1 && document.querySelector("#settings-apps-builtin") !== null`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.querySelector("#settings-apps-outside") === null`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.querySelector('[data-ld-detail="apps"] .ld-detail-scope') === null`)).toBe(true);

      // UX15: with zero apps, neither heading renders and Apps shows "No apps.".
      await p.evaluate(`window.__appsMockList = []`);
      expect(await clickWhen(p, `document.querySelector(".side-you")`)).toBe(true);
      expect(await p.until(`location.pathname === "/you"`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector(".side-settings")`)).toBe(true);
      expect(await p.until(`location.pathname === "/settings"`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('.ld-entry[data-entry-id="apps"]')`)).toBe(true);
      expect(await p.until(`window.__appsMockHits >= 2 && document.querySelector('[data-ld-detail="apps"] .empty')?.textContent?.trim() === "No apps."`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.querySelector("#settings-apps-builtin") === null`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.querySelector("#settings-apps-outside") === null`)).toBe(true);
    } finally {
      await p.evaluate(`window.__restoreAppsMock?.()`);
    }

    // Failed state + Try again recovery on You -> Shared (block /api/v1/me/shares, visit, see "Could not load" + Try again, unblock, recover to empty state).
    await p.send("Network.enable");
    await p.send("Network.setBlockedURLs", { urls: ["*/api/v1/me/shares"] });
    try {
      await p.go(`${origin}/you/shares`);
      expect(
        await p.until(
          `document.querySelector('.ld-entry[data-entry-id="shares"] .ld-entry-state.failed')?.textContent?.trim() === "Could not load" && document.querySelector('[data-ld-detail="shares"] .banner.failure') !== null`,
        ),
      ).toBe(true);
    } finally {
      await p.send("Network.setBlockedURLs", { urls: [] });
    }
    await p.evaluate(`document.querySelector('[data-ld-detail="shares"] .banner.failure button').click()`);
    expect(await p.until(`document.querySelector('[data-ld-detail="shares"] .empty')?.textContent?.includes("Nothing in My Atoms is shared with anyone else.") ?? false`)).toBe(true);

    // Truncated `/api/v1/me/shares` responses never claim certainty ("Not fully checked" at 0; "At least N items" when > 0).
    await p.evaluate(`(() => {
      const orig = window.fetch;
      window.__restoreSharesMock = () => { window.fetch = orig; };
      window.__mockSharesBody = { shares: [], total: 0, limit: 10000, truncated: true };
      window.fetch = (input, init) => {
        const u = typeof input === "string" ? input : input.url;
        if (u.includes("/api/v1/me/shares")) {
          return Promise.resolve(new Response(JSON.stringify(window.__mockSharesBody), { status: 200, headers: { "content-type": "application/json" } }));
        }
        return orig(input, init);
      };
    })()`);
    try {
      // Navigate away and back to You -> Shares via SPA so our fetch mock answers both truncated cases.
      await p.evaluate(`document.querySelector(".side-settings").click()`);
      expect(await p.until(`location.pathname === "/settings"`)).toBe(true);
      await p.evaluate(`document.querySelector(".side-you").click()`);
      expect(await p.until(`document.querySelector('.ld-entry[data-entry-id="shares"] .ld-entry-state')?.textContent?.trim() === "Not fully checked"`)).toBe(true);
      await p.evaluate(`document.querySelector('.ld-entry[data-entry-id="shares"]').click()`);
      expect(await p.until(`document.querySelector('[data-ld-detail="shares"] .empty')?.textContent?.trim() === "Nothing shared among the first 10,000 atoms checked."`)).toBe(true);

      // Case 2: truncated with total > 0 ("At least 998 items" + "and 997 more" + checked-first-10,000 note).
      await p.evaluate(`(() => {
        window.__mockSharesBody = {
          shares: [{ id: "abc123456789", name: "Notes.md", type: "atom.file.markdown", is_directory: false, with: [{ kind: "user", id: "u1", name: "Bob", role: "viewer" }] }],
          total: 998,
          limit: 10000,
          truncated: true,
        };
      })()`);
      await p.evaluate(`document.querySelector(".side-settings").click()`);
      expect(await p.until(`location.pathname === "/settings"`)).toBe(true);
      await p.evaluate(`document.querySelector(".side-you").click()`);
      expect(await p.until(`document.querySelector('.ld-entry[data-entry-id="shares"] .ld-entry-state')?.textContent?.trim() === "At least 998 items"`)).toBe(true);
      await p.evaluate(`document.querySelector('.ld-entry[data-entry-id="shares"]').click()`);
      expect(
        await p.until(
          `[...document.querySelectorAll('[data-ld-detail="shares"] .ld-note')].map(n => n.textContent?.trim()).join(" | ") === "and 997 more | Checked the first 10,000 atoms in My Atoms."`,
        ),
      ).toBe(true);
    } finally {
      await p.evaluate(`window.__restoreSharesMock?.()`);
    }

    // Responsive check across all 4 required widths (1280, 1112, 834, 390): zero horizontal overflow, Phone pushes detail step + Settings row in You list.
    for (const [w, h, mobile] of [
      [1280, 800, false],
      [1112, 834, false],
      [834, 1112, false],
      [390, 844, true],
    ] as const) {
      await resize(p, w, h, mobile, "light");
      await p.go(`${origin}/you`);
      expect(await untilLaidOut(p, mobile ? ".ld-phone-group" : ".ld-split", { frames: 2 })).toBe(true);
      const overflowYou = await p.evaluate<boolean>(`document.documentElement.scrollWidth > document.documentElement.clientWidth + 1`);
      expect([w, "you", overflowYou]).toEqual([w, "you", false]);
      if (mobile) {
        // Phone You list has Settings as its last row; tapping it opens /settings list, and Back returns to /you.
        const lastRow = await p.evaluate<string>(`[...document.querySelectorAll(".ld-phone-group .ld-entry-title")].at(-1)?.textContent?.trim() ?? ""`);
        expect(lastRow).toBe("Settings");
        await p.evaluate(`[...document.querySelectorAll(".ld-phone-row")].at(-1).click()`);
        expect(await p.until(`location.pathname === "/settings"`)).toBe(true);
        expect(await untilLaidOut(p, ".settings.ld-phone-list-pane", { frames: 2 })).toBe(true);
        const overflowSettings = await p.evaluate<boolean>(`document.documentElement.scrollWidth > document.documentElement.clientWidth + 1`);
        expect([w, "settings", overflowSettings]).toEqual([w, "settings", false]);
      }
    }
  }, 60_000);

  test("UX21: Sign out stays reachable and working in You when ways, sessions, or agents fail (500) or hang pending", async () => {
    const p = page!;
    await resize(p, 1280, 800, false, "light");
    await browserSignIn(p, ADA);
    const cases: Array<{ path: string; entry: string; mode: "500" | "held" }> = [
      { path: "/api/v1/me/ways", entry: "account", mode: "500" },
      { path: "/api/v1/me/ways", entry: "account", mode: "held" },
      { path: "/api/v1/me/sessions", entry: "sessions", mode: "500" },
      { path: "/api/v1/me/sessions", entry: "sessions", mode: "held" },
      { path: "/api/v1/me/agents", entry: "agents", mode: "500" },
      { path: "/api/v1/me/agents", entry: "agents", mode: "held" },
    ];
    for (const c of cases) {
      await p.go(`${origin}/`);
      expect(await p.until(`document.querySelector(".side-you") !== null`)).toBe(true);
      await p.evaluate(`(() => {
        const orig = window.fetch.bind(window);
        window.__origFetch = orig;
        window.fetch = (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes(${JSON.stringify(c.path)})) {
            ${
              c.mode === "500"
                ? `return Promise.resolve(new Response(JSON.stringify({ error: "store.failed" }), { status: 500, headers: { "content-type": "application/json" } }));`
                : `return new Promise(() => {});`
            }
          }
          return orig(input, init);
        };
      })()`);
      await p.evaluate(`document.querySelector(".side-you").click()`);
      expect(await p.until(`location.pathname === "/you"`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('.ld-entry[data-entry-id="${c.entry}"]')`)).toBe(true);
      expect(await p.until(`document.querySelectorAll(".you-sign-out button").length === 1`)).toBe(true);
      if (c.mode === "500") {
        expect(await p.until(`document.querySelector(".banner.failure") !== null`)).toBe(true);
      } else {
        expect(await p.until(`document.querySelector(".ld-entry[data-entry-id='${c.entry}']") !== null && document.querySelector(".you-sign-out button") !== null`)).toBe(true);
      }
      expect(await signOut(p)).toBe(true);
      expect(await p.until(`document.querySelector(".sign-in") !== null`)).toBe(true);
      await p.evaluate(`if (window.__origFetch) { window.fetch = window.__origFetch; delete window.__origFetch; }`);
      await browserSignIn(p, ADA);
    }
    // Phone: two taps (You tab -> Sign out).
    await resize(p, 390, 844, true, "light");
    expect(await signOut(p)).toBe(true);
    expect(await p.until(`document.querySelector(".sign-in") !== null`)).toBe(true);
  }, 60_000);

  test("UX21: Sign out fallback works when You's own script fails to load", async () => {
    let blockYouChunk = false;
    let youChunkBlocked = 0;
    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 30,
      async fetch(req) {
        const u = new URL(req.url);
        const headers = new Headers(req.headers);
        headers.set("host", `localhost:${atom.port}`);
        if (headers.has("origin")) headers.set("origin", origin);
        const res = await fetch(`http://127.0.0.1:${atom.port}${u.pathname}${u.search}`, {
          method: req.method,
          headers,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
          redirect: "manual",
        });
        if (!blockYouChunk || !u.pathname.endsWith(".js")) return res;
        const body = await res.text();
        if (body.includes("you-sign-out") && !body.includes("you-sign-out-fallback")) {
          youChunkBlocked++;
          return new Response("chunk unavailable", { status: 500, headers: { "content-type": "text/plain", "cache-control": "no-store" } });
        }
        const next = new Headers(res.headers);
        next.set("cache-control", "no-store");
        next.delete("etag");
        next.delete("content-encoding");
        next.delete("content-length");
        return new Response(body, { status: res.status, headers: next });
      },
    });
    const proxyOrigin = `http://localhost:${proxy.port}`;
    const p2 = await openChrome(chrome!);
    try {
      await p2.send("Network.enable");
      await p2.send("Network.setCacheDisabled", { cacheDisabled: true });
      await resize(p2, 1280, 800, false, "light");
      await p2.go(`${proxyOrigin}/`);
      expect(await p2.until(`document.querySelector(".sign-in") !== null || document.querySelector(".home-title") !== null`)).toBe(true);
      if (!(await p2.evaluate<boolean>(`document.querySelector(".home-title") !== null`))) {
        await showPasswordSignIn(p2);
        await p2.evaluate(`(() => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
          const n = document.querySelector('.sign-in input[name="name"]');
          const pw = document.querySelector('.sign-in input[name="password"]');
          setter.call(n, ${JSON.stringify(ADA.name)});
          n.dispatchEvent(new Event("input", { bubbles: true }));
          setter.call(pw, ${JSON.stringify(ADA.password)});
          pw.dispatchEvent(new Event("input", { bubbles: true }));
          document.querySelector('.sign-in button[type="submit"]').click();
        })()`);
        expect(await p2.until(`document.querySelector(".home-title") !== null`)).toBe(true);
      }
      blockYouChunk = true;
      expect(await clickWhen(p2, `document.querySelector(".side-you")`)).toBe(true);
      expect(await p2.until(`document.querySelector(".banner.failure") !== null && document.querySelector(".you-sign-out-fallback button") !== null`)).toBe(true);
      expect(youChunkBlocked).toBeGreaterThanOrEqual(1);
      expect(await clickWhen(p2, `document.querySelector(".you-sign-out-fallback button")`)).toBe(true);
      expect(await p2.until(`document.querySelector(".sign-in") !== null`)).toBe(true);
    } finally {
      await p2.close();
      proxy.stop(true);
    }
  }, 60_000);

  test("SC3: signing out forgets the screen at once, warns on network error, 5xx, or 10 s hang, and retries with the session guard until confirmed", async () => {
    const p = page!;
    await resize(p, 1280, 800, false, "light");
    await browserSignIn(p, ADA);
    await p.evaluate(`document.querySelector(".side-you").click()`);
    expect(await p.until(`location.pathname === "/you" && document.querySelector(".you-sign-out button") !== null`)).toBe(true);

    // Intercept POST /api/v1/sign-out to drive network error, 500, real pass-through, hang, and 401.
    await p.evaluate(`(() => {
      window.__outMode = "net";
      window.__outGuards = [];
      window.__outAborted = false;
      window.__origFetchOut = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const parsed = new URL(url, location.origin);
        if (parsed.pathname === "/api/v1/sign-out" && (init?.method ?? "GET").toUpperCase() === "POST") {
          const hdrs = new Headers(init?.headers);
          window.__outGuards.push(hdrs.get("x-atom-guard") ?? "");
          if (window.__outMode === "net") {
            throw new TypeError("Failed to fetch");
          }
          if (window.__outMode === "500") {
            if (window.__holdRetry) {
              await new Promise(resolve => { window.__releaseRetry = resolve; });
            }
            return new Response(JSON.stringify({ error: "store.busy" }), { status: 500, headers: { "content-type": "application/json" } });
          }
          if (window.__outMode === "hang") {
            return await new Promise((_, reject) => {
              const sig = init?.signal;
              if (sig?.aborted) {
                window.__outAborted = true;
                reject(new DOMException("Aborted", "AbortError"));
                return;
              }
              sig?.addEventListener("abort", () => {
                window.__outAborted = true;
                reject(new DOMException("Aborted", "AbortError"));
              });
            });
          }
          if (window.__outMode === "401") {
            return new Response(JSON.stringify({ error: "session.unknown" }), { status: 401, headers: { "content-type": "application/json" } });
          }
        }
        return window.__origFetchOut(input, init);
      };
    })()`);

    try {
      // A: network error -> screen forgets immediately, warning banner + Try again shown.
      expect(await clickWhen(p, `document.querySelector(".you-sign-out button")`)).toBe(true);
      expect(await p.until(`location.pathname === "/" && document.querySelector(".sign-in") !== null`)).toBe(true);
      expect(await p.until(`document.querySelector(".banner.failure")?.textContent?.includes("You may still be signed in on this browser.") === true`)).toBe(true);
      expect(await p.evaluate<boolean>(`[...document.querySelectorAll(".banner.failure button")].some(b => b.textContent?.trim() === "Try again")`)).toBe(true);

      // B: 500 -> retry button shows aria-busy while in flight, carries matching x-atom-guard, and second failure changes sentence.
      await p.evaluate(`window.__outMode = "500"; window.__holdRetry = true; window.__releaseRetry = null;`);
      expect(await clickWhen(p, `[...document.querySelectorAll(".banner.failure button")].find(b => b.textContent?.trim() === "Try again")`)).toBe(true);
      expect(await p.until(`window.__outGuards.length === 2 && [...document.querySelectorAll(".banner.failure button")].some(b => b.getAttribute("aria-busy") === "true")`)).toBe(true);
      await p.evaluate(`window.__holdRetry = false; window.__releaseRetry?.();`);
      const guardsB = await p.evaluate<string[]>(`window.__outGuards`);
      expect(guardsB[0]!.length).toBeGreaterThan(0);
      expect(guardsB[1]).toBe(guardsB[0]);
      expect(await p.until(`document.querySelector(".banner.failure")?.textContent?.includes("Still not confirmed. You may still be signed in on this browser.") === true`)).toBe(true);

      // B2: 3rd failure keeps the same sentence and announces it again to screen readers.
      expect(await clickWhen(p, `[...document.querySelectorAll(".banner.failure button")].find(b => b.textContent?.trim() === "Try again")`)).toBe(true);
      expect(await p.until(`window.__outGuards.length === 3`)).toBe(true);
      expect(await p.until(`document.querySelector('.visually-hidden[role="status"]')?.textContent?.includes("Still not confirmed. You may still be signed in on this browser.") === true`)).toBe(true);

      // C: real 200 -> retry carries same x-atom-guard, clears warning, announces sign-out, focuses door title, and server session is now guest.
      await p.evaluate(`window.__outMode = "real"`);
      expect(await clickWhen(p, `[...document.querySelectorAll(".banner.failure button")].find(b => b.textContent?.trim() === "Try again")`)).toBe(true);
      expect(await p.until(`window.__outGuards.length === 4 && document.querySelector(".banner.failure") === null`)).toBe(true);
      const guardsC = await p.evaluate<string[]>(`window.__outGuards`);
      expect(guardsC[3]).toBe(guardsB[0]);
      expect(await p.until(`document.querySelector('.visually-hidden[role="status"]')?.textContent?.includes("You are signed out.") === true`)).toBe(true);
      await expectFocus(p, `document.activeElement?.classList.contains("door-title") === true`, { label: "focus moves to door title after confirmed sign-out" });
      const meAfter = await p.evaluate<{ guest: boolean }>(`fetch("/api/v1/me").then(r => r.json())`);
      expect(meAfter.guest).toBe(true);

      // D: 10 s hang -> screen forgets at once, request aborts at ~10 s, warning appears; 401 confirms sign-out.
      await p.evaluate(`if (window.__origFetchOut) { window.fetch = window.__origFetchOut; delete window.__origFetchOut; }`);
      await browserSignIn(p, ADA);
      await p.evaluate(`document.querySelector(".side-you").click()`);
      expect(await p.until(`location.pathname === "/you" && document.querySelector(".you-sign-out button") !== null`)).toBe(true);
      await p.evaluate(`(() => {
        window.__outMode = "hang";
        window.__outGuards = [];
        window.__outAborted = false;
        window.__origFetchOut = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const parsed = new URL(url, location.origin);
          if (parsed.pathname === "/api/v1/sign-out" && (init?.method ?? "GET").toUpperCase() === "POST") {
            const hdrs = new Headers(init?.headers);
            window.__outGuards.push(hdrs.get("x-atom-guard") ?? "");
            if (window.__outMode === "hang") {
              return await new Promise((_, reject) => {
                const sig = init?.signal;
                sig?.addEventListener("abort", () => {
                  window.__outAborted = true;
                  reject(new DOMException("Aborted", "AbortError"));
                });
              });
            }
            if (window.__outMode === "401") {
              return new Response(JSON.stringify({ error: "session.unknown" }), { status: 401, headers: { "content-type": "application/json" } });
            }
          }
          return window.__origFetchOut(input, init);
        };
      })()`);
      const hangStartedAt = Date.now();
      expect(await clickWhen(p, `document.querySelector(".you-sign-out button")`)).toBe(true);
      expect(await p.until(`location.pathname === "/" && document.querySelector(".sign-in") !== null`)).toBe(true);
      expect(await p.evaluate<boolean>(`window.__outAborted`)).toBe(false);
      let timedOut = false;
      for (const end = Date.now() + 15_000; Date.now() < end; await Bun.sleep(100)) {
        if (
          await p.evaluate<boolean>(
            `window.__outAborted === true && document.querySelector(".banner.failure")?.textContent?.includes("You may still be signed in on this browser.") === true`,
          )
        ) {
          timedOut = true;
          break;
        }
      }
      expect(timedOut).toBe(true);
      expect(Date.now() - hangStartedAt).toBeGreaterThanOrEqual(9_000);
      await p.evaluate(`window.__outMode = "401"`);
      expect(await clickWhen(p, `[...document.querySelectorAll(".banner.failure button")].find(b => b.textContent?.trim() === "Try again")`)).toBe(true);
      expect(await p.until(`window.__outGuards.length === 2 && document.querySelector(".banner.failure") === null`)).toBe(true);
    } finally {
      await p.evaluate(`if (window.__origFetchOut) { window.fetch = window.__origFetchOut; delete window.__origFetchOut; }`);
    }
  }, 45_000);

  test("SC3: signing in while sign-out is still in flight waits with busy button and keepalive keeps the request alive", async () => {
    const p = page!;
    await resize(p, 1280, 860, false);
    await browserSignIn(p, ADA);
    await p.evaluate(`document.querySelector(".side-you").click()`);
    expect(await p.until(`location.pathname === "/you" && document.querySelector(".you-sign-out button") !== null`)).toBe(true);

    await p.evaluate(`(() => {
      window.__outKeepalive = null;
      window.__outStarted = false;
      window.__releaseOut = null;
      window.__signInCalls = 0;
      window.__origFetchRace = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const parsed = new URL(url, location.origin);
        const method = (init?.method ?? "GET").toUpperCase();
        if (parsed.pathname === "/api/v1/sign-out" && method === "POST") {
          window.__outKeepalive = init?.keepalive === true;
          window.__outStarted = true;
          const real = window.__origFetchRace(input, init);
          await new Promise(resolve => { window.__releaseOut = resolve; });
          return await real;
        }
        if (parsed.pathname === "/api/v1/sign-in/password" && method === "POST") {
          window.__signInCalls++;
        }
        return window.__origFetchRace(input, init);
      };
    })()`);

    try {
      expect(await clickWhen(p, `document.querySelector(".you-sign-out button")`)).toBe(true);
      expect(await p.until(`location.pathname === "/" && document.querySelector(".sign-in") !== null && window.__outStarted === true`)).toBe(true);
      await showPasswordSignIn(p);
      await p.evaluate(`(() => {
        const set = (sel, val) => {
          const el = document.querySelector(sel);
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, val);
          el.dispatchEvent(new Event("input", { bubbles: true }));
        };
        set('.sign-in input[name="name"]', ${JSON.stringify(ADA.name)});
        set('.sign-in input[name="password"]', ${JSON.stringify(ADA.password)});
        document.querySelector('.sign-in button[type="submit"]').click();
      })()`);
      await nextFrames(p, 4);
      const mid = await p.evaluate<{ keepalive: boolean; signInCalls: number; busy: boolean }>(`(() => {
        const btn = document.querySelector('.sign-in button[type="submit"]');
        return {
          keepalive: window.__outKeepalive,
          signInCalls: window.__signInCalls,
          busy: Boolean(btn && (btn.disabled || btn.getAttribute("aria-busy") === "true")),
        };
      })()`);
      expect(mid).toEqual({ keepalive: true, signInCalls: 0, busy: true });
      // Warning banner stays hidden while sign-in is running, and > 2 s wait shows the quiet status note.
      expect(await p.evaluate<boolean>(`document.querySelector(".banner.failure") === null`)).toBe(true);
      expect(await p.until(`document.querySelector('.door-note[role="status"]')?.textContent?.trim() === "Finishing your sign-out first…"` )).toBe(true);

      // Release the held real sign-out response (200 + Set-Cookie clearing cookie).
      await p.evaluate(`window.__releaseOut?.()`);
      expect(await p.until(`window.__signInCalls === 1 && document.querySelector(".home-title, [data-home-first='1']") !== null`)).toBe(true);

      // Reloading must still be signed in (the late sign-out response did not wipe the new cookie).
      await p.go(`${origin}/`);
      expect(await p.until(`document.querySelector(".home-title, [data-home-first='1']") !== null`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.querySelector(".sign-in") === null`)).toBe(true);
    } finally {
      await p.evaluate(`if (window.__origFetchRace) { window.fetch = window.__origFetchRace; delete window.__origFetchRace; delete window.__releaseOut; }`);
    }
  }, 30_000);

  test("UX9: invisible own name falls back to An administrator or You in You and sidebar", async () => {
    const p = page!;
    await resize(p, 1280, 860, false);
    const renameUser = async (id: Id, name: string) => {
      const cur = await atom.kernel.get(id);
      await atom.kernel.update(id, { doc: { ...(cur!.doc as Record<string, unknown>), name } });
    };
    const cases: Array<{ who: { name: string; password: string }; id: Id; line: string }> = [
      { who: ADA, id: adaId, line: "An administrator" },
      { who: BOB, id: bobId, line: "You" },
    ];
    for (const c of cases) {
      await browserSignIn(p, c.who);
      try {
        await renameUser(c.id, "\u2800");
        await p.go(`${origin}/you`);
        expect(await p.until(`document.querySelector(".you-name") !== null`)).toBe(true);
        const stateText = await p.evaluate<string>(`(() => {
          const items = [...document.querySelectorAll(".ld-entry")];
          const who = items.find(el => el.textContent?.includes("Who you are"));
          return who?.querySelector(".ld-entry-state")?.textContent?.trim() ?? who?.textContent ?? "";
        })()`);
        expect(stateText).toContain(c.line);
        expect(stateText).not.toContain(", an administrator");
        expect(stateText).not.toContain("Someone else");
        const youName = await p.evaluate<string>(`document.querySelector(".you-name")?.textContent?.trim() ?? ""`);
        expect(youName).toBe("You");
        const sideYou = await p.evaluate<{ sign: string; text: string; aria: string }>(`({
          sign: document.querySelector(".side-you .avatar")?.textContent?.trim() ?? "",
          text: document.querySelector(".side-you .who")?.textContent?.trim() ?? "",
          aria: document.querySelector(".side-you")?.getAttribute("aria-label") ?? "",
        })`);
        expect(sideYou).toEqual({ sign: "?", text: "You", aria: "You" });
      } finally {
        await renameUser(c.id, c.who.name);
        await signOut(p);
      }
    }
  }, 30_000);

  test("OW16: Ways to sign in inset list, In use here, hostile Rename sheet, Remove sheet remaining ways, Password row, and 390 px phone menu", async () => {
    const p3 = await openChrome(chrome!);
    try {
      await p3.send("WebAuthn.enable");
      await p3.send("WebAuthn.addVirtualAuthenticator", {
        options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
      });
      await resize(p3, 1440, 900, false, "light");
      await p3.go(`${origin}/`);
      expect(await p3.until(`document.querySelector(".sign-in") !== null || document.querySelector(".home-title") !== null`)).toBe(true);
      if (!(await p3.evaluate<boolean>(`document.querySelector(".home-title") !== null`))) {
        await showPasswordSignIn(p3);
        await p3.evaluate(`(() => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
          const n = document.querySelector('.sign-in input[name="name"]');
          const pw = document.querySelector('.sign-in input[name="password"]');
          setter.call(n, ${JSON.stringify(ADA.name)});
          n.dispatchEvent(new Event("input", { bubbles: true }));
          setter.call(pw, ${JSON.stringify(ADA.password)});
          pw.dispatchEvent(new Event("input", { bubbles: true }));
          document.querySelector('.sign-in button[type="submit"]').click();
        })()`);
        expect(await p3.until(`document.querySelector(".home-title") !== null`)).toBe(true);
      }

      // Add a hostile-named passkey directly for Ada so we can test Rename + Remove + inset group.
      const { keepPasskey } = await import("./store/passkeys");
      const { ALGORITHMS } = await import("./passkeys");
      const hostile = await atom.kernel.transaction(async tx => {
        const ada = (await tx.child((await tx.byUrn("users"))!.id, ADA.name))!;
        return keepPasskey(tx, ada.id, {
          id: new Uint8Array(16).fill(7),
          key: { jwk: { kty: "EC", crv: "P-256", x: "AA", y: "BB" }, alg: ALGORITHMS[0]! },
          counter: 0,
          label: "Evil\u202EMac",
        });
      });

      await p3.go(`${origin}/you/account`);
      expect(await p3.until(`document.querySelector('#you-signing-in') !== null && document.querySelector('[data-way-id="${hostile.id}"]') !== null`)).toBe(true);

      // One inset list, "In use here" on Password (since Ada signed in with password), "Never used" on unused passkey.
      const state = await p3.evaluate<{ inset: boolean; pwInUse: boolean; pkText: string; hostileClean: boolean }>(`(() => {
        const sec = document.querySelector('ul[aria-labelledby="you-signing-in"]');
        const pwRow = document.querySelector('[data-way-id="password"], [data-way-id]:last-child');
        const pkRow = document.querySelector('[data-way-id="${hostile.id}"]');
        return {
          inset: !!sec && sec.classList.contains("list") && sec.classList.contains("inset"),
          pwInUse: !!pwRow && pwRow.textContent.includes("In use here"),
          pkText: pkRow ? pkRow.textContent : "",
          hostileClean: pkRow ? !pkRow.textContent.includes("\\u202E") : false,
        };
      })()`);
      expect(state.inset).toBe(true);
      expect(state.pwInUse).toBe(true);
      expect(state.pkText).toContain("Never used");
      expect(state.hostileClean).toBe(true);

      // Rename sheet opens with title Rename, detail under title, field focused/selected, hostile name cleaned inside input value.
      await p3.evaluate(`document.querySelector('[data-way-id="${hostile.id}"] button').click()`);
      expect(await p3.until(`document.querySelector('dialog[open]')?.textContent?.includes("Rename") === true`)).toBe(true);
      await expectFocus(p3, `document.activeElement?.getAttribute("name") === "passkey-name"`);
      const renField = await p3.evaluate<{ value: string; max: string | null; selStart: number | null; selEnd: number | null; clean: boolean }>(`(() => {
        const inp = document.querySelector('dialog[open] input[name="passkey-name"]');
        return {
          value: inp ? inp.value : "",
          max: inp ? inp.getAttribute("maxlength") : null,
          selStart: inp ? inp.selectionStart : null,
          selEnd: inp ? inp.selectionEnd : null,
          clean: inp ? !inp.value.includes("\\u202E") && inp.value.includes("U+202E") : false,
        };
      })()`);
      expect(renField.max).toBe("100");
      expect(renField.clean).toBe(true);
      expect(renField.selStart).toBe(0);
      expect(renField.selEnd).toBe(renField.value.length);
      expect(await clickWhen(p3, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Cancel")`)).toBe(true);
      expect(await p3.until(`document.querySelector('dialog[open]') === null`)).toBe(true);

      // Remove sheet names what stays to sign in & says browsers already signed in stay signed in.
      await p3.evaluate(`[...document.querySelectorAll('[data-way-id="${hostile.id}"] button')].find(b => b.textContent.trim() === "Remove").click()`);
      expect(await p3.until(`document.querySelector('dialog[open]')?.textContent?.includes("Browsers already signed in stay signed in.") === true`)).toBe(true);
      expect(await p3.evaluate<boolean>(`document.querySelector('dialog[open]').textContent.includes("your password")`)).toBe(true);
      expect(await clickWhen(p3, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Cancel")`)).toBe(true);
      expect(await p3.until(`document.querySelector('dialog[open]') === null`)).toBe(true);

      // Password sheet shows "Saving a password signs out your other browsers." ONLY when other sessions exist.
      const { makeSession, endSession } = await import("./store/sessions");
      await atom.kernel.transaction(async tx => {
        const ada = (await tx.child((await tx.byUrn("users"))!.id, ADA.name))!;
        return makeSession(tx, ada.id, "password", { way_id: "password" });
      });
      await p3.go(`${origin}/you/account`);
      expect(await clickWhen(p3, `[...document.querySelectorAll('[aria-labelledby="you-signing-in"] button')].find(b => b.textContent?.includes("Change password"))`)).toBe(true);
      expect(await p3.until(`document.querySelector('dialog[open]')?.textContent?.includes("Saving a password signs out your other browsers.") === true`)).toBe(true);
      expect(await clickWhen(p3, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Cancel")`)).toBe(true);
      expect(await p3.until(`document.querySelector('dialog[open]') === null`)).toBe(true);

      // End all other sessions for Ada -> note disappears on next open!
      const otherIds = await p3.evaluate<string[]>(`fetch("/api/v1/me/sessions").then(r => r.json()).then(d => d.sessions.filter(s => !s.this).map(s => s.id))`);
      expect(otherIds.length).toBeGreaterThanOrEqual(1);
      await atom.kernel.transaction(async tx => {
        for (const sid of otherIds) {
          const sAtom = await tx.get(sid);
          if (sAtom !== null) await endSession(tx, sAtom, "test");
        }
      });
      await p3.go(`${origin}/you/account`);
      expect(await clickWhen(p3, `[...document.querySelectorAll('[aria-labelledby="you-signing-in"] button')].find(b => b.textContent?.includes("Change password"))`)).toBe(true);
      expect(await p3.until(`document.querySelector('dialog[open]') !== null`)).toBe(true);
      expect(await p3.evaluate<boolean>(`!document.querySelector('dialog[open]').textContent.includes("Saving a password signs out your other browsers.")`)).toBe(true);
      expect(await clickWhen(p3, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Cancel")`)).toBe(true);
      expect(await p3.until(`document.querySelector('dialog[open]') === null`)).toBe(true);

      // 390 px phone uses MoreButton instead of inline Rename + Remove, and the menu holds Remove too.
      await resize(p3, 390, 844, true, "light");
      expect(await p3.until(`document.querySelector('[data-way-id="${hostile.id}"] .phone-row-dots') !== null`)).toBe(true);
      expect(await p3.evaluate<number>(`document.querySelectorAll('[data-way-id="${hostile.id}"] button').length`)).toBe(1);
      await p3.evaluate(`document.querySelector('[data-way-id="${hostile.id}"] .phone-row-dots').click()`);
      expect(await p3.until(`document.querySelector('dialog[open]')?.textContent?.includes("Rename") === true && document.querySelector('dialog[open]')?.textContent?.includes("Remove") === true`)).toBe(true);
      expect(await p3.evaluate<boolean>(`document.documentElement.scrollWidth <= 390`)).toBe(true);
      await p3.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await p3.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });

      // Cleanup hostile passkey.
      await atom.kernel.remove(hostile.id);
    } finally {
      await p3.close();
    }
  }, 60_000);

  test("OW16, UX7: full virtual-authenticator flow, password errors/stays, passwords off, last way, equal/long names, and wrapped button alignment", async () => {
    const p = await openChrome(chrome!);
    const { keepPasskey } = await import("./store/passkeys");
    const { ALGORITHMS } = await import("./passkeys");
    const { makeToken } = await import("./store/tokens");
    const setVal = async (selector: string, val: string) => {
      await p.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) throw new Error("missing " + ${JSON.stringify(selector)});
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(val)});
        el.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
    };
    const settings = (await atom.kernel.byUrn("settings/sign-in"))!;
    const origSettingsDoc = settings.doc;
    const createdExtra: Id[] = [];
    const ada = (await atom.kernel.child((await atom.kernel.byUrn("users"))!.id, ADA.name))!;
    let tempPw = ADA.password;
    try {
      await p.send("WebAuthn.enable");
      await p.send("WebAuthn.addVirtualAuthenticator", {
        options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
      });
      await resize(p, 1440, 900, false, "light");
      await p.go(`${origin}/`);
      expect(await p.until(`document.querySelector(".sign-in") !== null || document.querySelector(".home-title") !== null`)).toBe(true);
      if (!(await p.evaluate<boolean>(`document.querySelector(".home-title") !== null`))) {
        await showPasswordSignIn(p);
        await setVal('.sign-in input[name="name"]', ADA.name);
        await setVal('.sign-in input[name="password"]', ADA.password);
        await p.evaluate(`document.querySelector('.sign-in button[type="submit"]').click()`);
        expect(await p.until(`document.querySelector(".home-title") !== null`)).toBe(true);
      }

      // 1. Add a passkey with an empty name (marked Optional) via the virtual authenticator and verify announcement.
      await p.go(`${origin}/you/account`);
      expect(await clickWhen(p, `[...document.querySelectorAll('#you-signing-in button, button')].find(b => b.textContent?.trim() === "Add a passkey")`)).toBe(true);
      expect(await p.until(`document.querySelector('dialog[open]')?.textContent?.includes("Add a passkey") === true`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.querySelector('dialog[open]').textContent.includes("Optional")`)).toBe(true);
      await setVal('dialog[open] input[type="password"]', tempPw);
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Create a passkey")`)).toBe(true);
      expect(await p.until(`document.querySelector('dialog[open]') === null && [...document.querySelectorAll('ul[aria-labelledby="you-signing-in"] [data-way-id]')].some(r => r.textContent?.includes("Passkey"))`)).toBe(true);
      const addedInfo = await p.evaluate<{ id: string; title: string; text: string; live: string }>(`(() => {
        const row = [...document.querySelectorAll('ul[aria-labelledby="you-signing-in"] [data-way-id]')].find(r => r.textContent.includes("Passkey"));
        const title = row?.querySelector(".ld-card-title")?.textContent?.trim() ?? "";
        const live = [...document.querySelectorAll('[aria-live]')].map(e => e.textContent).join(" ");
        return { id: row ? row.getAttribute("data-way-id") : "", title, text: row ? row.textContent : "", live };
      })()`);
      expect(addedInfo.id.length).toBeGreaterThan(0);
      expect(addedInfo.title).not.toBe("Passkey");
      expect(addedInfo.title).toMatch(/^(Chrome|Safari|Firefox|Edge|Browser) on (a )?(Mac|Linux|Windows)/);
      expect(addedInfo.live).toContain(`Added passkey “${addedInfo.title}”`);
      // Added date-only (no HH:MM clock time inside "Added ...").
      expect(addedInfo.text).toMatch(/Added\s+(today|yesterday|[A-Z][a-z]+\s+\d+|\d+\s+[A-Z][a-z]+)/);
      expect(addedInfo.text).not.toMatch(/Added\s+.*\d{1,2}:\d{2}/);

      // 2. Rename that passkey.
      expect(await clickWhen(p, `document.querySelector('[data-way-id="${addedInfo.id}"] button')`)).toBe(true);
      expect(await p.until(`document.querySelector('dialog[open]')?.textContent?.includes("Rename") === true`)).toBe(true);
      await setVal('dialog[open] input[name="passkey-name"]', "Daily Mac");
      await setVal('dialog[open] input[type="password"]', tempPw);
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Rename")`)).toBe(true);
      expect(await p.until(`document.querySelector('dialog[open]') === null && document.querySelector('[data-way-id="${addedInfo.id}"]')?.textContent?.includes("Daily Mac") === true`)).toBe(true);

      // 3. Remove password -> shows "Not set. Useful where a passkey is not at hand." and "Set a password"; last way shows second .ld-card-detail line & no Remove!
      expect(await clickWhen(p, `[...document.querySelectorAll('[aria-labelledby="you-signing-in"] button')].find(b => b.getAttribute("aria-label") === "Remove password")`)).toBe(true);
      expect(await p.until(`document.querySelector('dialog[open]')?.textContent?.includes("Remove your password?") === true`)).toBe(true);
      await setVal('dialog[open] input[type="password"]', tempPw);
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Remove")`)).toBe(true);
      expect(await p.until(`document.querySelector('dialog[open]') === null && document.querySelector('[aria-labelledby="you-signing-in"]')?.textContent?.includes("Not set. Useful where a passkey is not at hand.") === true`)).toBe(true);
      await expectFocus(p, `document.activeElement?.textContent?.trim() === "Set a password"`);
      const lastWayState = await p.evaluate<{ details: string[]; hasRemove: boolean }>(`(() => {
        const row = document.querySelector('[data-way-id="${addedInfo.id}"]');
        return {
          details: row ? [...row.querySelectorAll('.ld-card-detail')].map(d => d.textContent.trim()) : [],
          hasRemove: row ? [...row.querySelectorAll('button')].some(b => b.textContent.trim() === "Remove") : true,
        };
      })()`);
      expect(lastWayState.hasRemove).toBe(false);
      expect(lastWayState.details.length).toBe(2);
      expect(lastWayState.details[1]).toBe("Your only way to sign in here. Add another to remove it.");

      // 4. Set a first password through the page using the passkey created in step 1.
      expect(await clickWhen(p, `[...document.querySelectorAll('[aria-labelledby="you-signing-in"] button')].find(b => b.textContent?.trim() === "Set a password")`)).toBe(true);
      expect(await p.until(`document.querySelector('dialog[open] input[name="new-password"]') !== null`)).toBe(true);
      expect(await p.evaluate<string>(`document.querySelector('dialog[open] .field-hint')?.textContent?.trim() ?? ""`)).toBe("Use at least 10 characters.");
      await setVal('dialog[open] input[name="new-password"]', tempPw);
      await setVal('dialog[open] input[name="confirm-password"]', tempPw);
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Confirm with passkey")`)).toBe(true);
      expect(await p.until(`document.querySelector('dialog[open]')?.textContent?.includes("Identity confirmed with passkey.") === true`)).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Save password")`)).toBe(true);
      expect(await p.until(`document.querySelector('dialog[open]') === null && document.querySelector('[aria-labelledby="you-signing-in"]')?.textContent?.includes("Set today") === true`)).toBe(true);
      expect(await p.evaluate<boolean>(`[...document.querySelectorAll('[aria-labelledby="you-signing-in"] button')].some(b => b.textContent?.trim() === "Change password")`)).toBe(true);
      // Create a passkey with `used` timestamp containing a space (no-break space check) and two equal-name passkeys + a 100-char unbroken name.
      const eq1 = await atom.kernel.transaction(tx =>
        keepPasskey(tx, ada.id, { id: new Uint8Array(16).fill(11), key: { jwk: { kty: "EC", crv: "P-256", x: "AA", y: "BB" }, alg: ALGORITHMS[0]! }, counter: 0, label: "Same Key" }),
      );
      const eq2 = await atom.kernel.transaction(tx =>
        keepPasskey(tx, ada.id, { id: new Uint8Array(16).fill(12), key: { jwk: { kty: "EC", crv: "P-256", x: "AA", y: "BB" }, alg: ALGORITHMS[0]! }, counter: 0, label: "Same Key" }),
      );
      const longName = "L".repeat(100);
      const longPk = await atom.kernel.transaction(tx =>
        keepPasskey(tx, ada.id, { id: new Uint8Array(16).fill(13), key: { jwk: { kty: "EC", crv: "P-256", x: "AA", y: "BB" }, alg: ALGORITHMS[0]! }, counter: 0, label: longName }),
      );
      const usedPk = await atom.kernel.transaction(async tx => {
        const pk = await keepPasskey(tx, ada.id, { id: new Uint8Array(16).fill(14), key: { jwk: { kty: "EC", crv: "P-256", x: "AA", y: "BB" }, alg: ALGORITHMS[0]! }, counter: 1, label: "Used Key" });
        await tx.update(pk.id, { doc: { ...pk.doc, used: new Date("2026-12-20T14:30:00.000Z").toISOString() } });
        return pk;
      });
      createdExtra.push(eq1.id, eq2.id, longPk.id, usedPk.id);
      const tokSince = await atom.kernel.transaction(tx => makeToken(tx, ada.id, { label: "Stay Token", permissions: ["atom.get"], atoms: null, days: 30 }));
      createdExtra.push(tokSince.atom.id);

      await p.go(`${origin}/you/account`);
      expect(await p.until(`document.querySelector('[data-way-id="${eq1.id}"]') !== null && document.querySelector('[data-way-id="${longPk.id}"]') !== null`)).toBe(true);

      // Equal names both show "Added ..." (date-only); Used Key keeps `\u00A0` inside time when formatted with AM/PM (or no plain space inside time).
      const eq1Text = await p.evaluate<string>(`document.querySelector('[data-way-id="${eq1.id}"]').textContent`);
      const eq2Text = await p.evaluate<string>(`document.querySelector('[data-way-id="${eq2.id}"]').textContent`);
      expect(eq1Text).toContain("Added ");
      expect(eq2Text).toContain("Added ");
      expect(eq1Text).not.toMatch(/Added\s+.*\d{1,2}:\d{2}/);
      const usedText = await p.evaluate<string>(`document.querySelector('[data-way-id="${usedPk.id}"]').textContent`);
      expect(usedText).toContain("Last used ");
      expect(usedText).not.toMatch(/\d{1,2}:\d{2} [AP]M/);

      // Remove sheet groups equal names ("2 passkeys named “Same Key”") and puts password first.
      await p.evaluate(`[...document.querySelectorAll('[data-way-id="${addedInfo.id}"] button')].find(b => b.textContent.trim() === "Remove").click()`);
      expect(await p.until(`document.querySelector('dialog[open]')?.textContent?.includes("2 passkeys named") === true`)).toBe(true);
      const remNote = await p.evaluate<string>(`document.querySelector('dialog[open] .sheet-note').textContent`);
      expect(remNote).toContain("your password, 2 passkeys named “Same Key” and 2 more");
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Cancel")`)).toBe(true);
      expect(await p.until(`document.querySelector('dialog[open]') === null`)).toBe(true);

      // Marked passkey with `used: null` shows "In use here" + "Added ...", never "Never used".
      const { folderOf, SESSION } = await import("./store/folders");
      const sessFolder = await atom.kernel.reading(tx => folderOf(tx, "sessions", ada.id, false));
      const adaSessions = (await atom.kernel.children(sessFolder!.id, { limit: 20 })).atoms.filter(a => a.type === SESSION);
      const savedWayIds = adaSessions.map(s => ({ id: s.id, doc: s.doc }));
      try {
        await atom.kernel.transaction(async tx => {
          for (const s of savedWayIds) await tx.update(s.id, { doc: { ...s.doc, way_id: eq1.id } });
        });
        await p.go(`${origin}/you/account`);
        expect(await p.until(`document.querySelector('[data-way-id="${eq1.id}"]')?.textContent?.includes("In use here") === true`)).toBe(true);
        const markedText = await p.evaluate<string>(`document.querySelector('[data-way-id="${eq1.id}"]').textContent`);
        expect(markedText).toContain("Added ");
        expect(markedText).not.toContain("Never used");
      } finally {
        await atom.kernel.transaction(async tx => {
          for (const s of savedWayIds) await tx.update(s.id, { doc: s.doc });
        });
      }
      await p.go(`${origin}/you/account`);
      expect(await p.until(`document.querySelector('[data-way-id="${longPk.id}"]') !== null`)).toBe(true);

      // 100-char unbroken passkey name stays inside .sheet at 1440 and 390.
      for (const [w, h, mob] of [[1440, 900, false], [390, 844, true]] as const) {
        await resize(p, w, h, mob, "light");
        if (mob) {
          // On a phone, "Passkey · " stays visually hidden so the visible line starts with "Last used ".
          const phoneDetail = await p.evaluate<{ hidden: string; visible: string }>(`(() => {
            const det = document.querySelector('[data-way-id="${usedPk.id}"] .ld-card-detail');
            const hid = det.querySelector('.visually-hidden');
            const clone = det.cloneNode(true);
            clone.querySelector('.visually-hidden')?.remove();
            return { hidden: hid?.textContent ?? "", visible: clone.textContent ?? "" };
          })()`);
          expect(phoneDetail.hidden).toContain("Passkey");
          expect(phoneDetail.visible.startsWith("Last used ")).toBe(true);
          expect(phoneDetail.visible).not.toContain("Passkey");
          expect(await clickWhen(p, `document.querySelector('[data-way-id="${longPk.id}"] .phone-row-dots')`)).toBe(true);
          expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Remove")`)).toBe(true);
        } else {
          await p.evaluate(`[...document.querySelectorAll('[data-way-id="${longPk.id}"] button')].find(b => b.textContent.trim() === "Remove").click()`);
        }
        expect(await p.until(`document.querySelector('dialog[open] .sheet-title')?.textContent?.includes("LLLLLL") === true`)).toBe(true);
        const fits = await p.evaluate<boolean>(`(() => {
          const sheet = document.querySelector('dialog[open] .sheet');
          const sr = sheet.getBoundingClientRect();
          const note = sheet.querySelector('.sheet-note');
          const nr = note ? note.getBoundingClientRect() : sr;
          return sheet.scrollWidth <= sheet.clientWidth + 1 && nr.right <= sr.right + 1;
        })()`);
        expect(fits).toBe(true);
        expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Cancel")`)).toBe(true);
        expect(await p.until(`document.querySelector('dialog[open]') === null`)).toBe(true);
      }

      // Change password sheet: short pw -> error on New password & focus; mismatch -> error on Confirm password & focus; valid save -> "Password saved" with .door-list & .sheet-words!
      await resize(p, 1440, 900, false, "light");
      expect(await clickWhen(p, `[...document.querySelectorAll('[aria-labelledby="you-signing-in"] button')].find(b => b.textContent?.includes("Change password"))`)).toBe(true);
      expect(await p.until(`document.querySelector('dialog[open] input[name="new-password"]') !== null`)).toBe(true);
      expect(await p.evaluate<string>(`document.querySelector('dialog[open] .field-hint')?.textContent?.trim() ?? ""`)).toBe("Use at least 10 characters.");
      await setVal('dialog[open] input[name="new-password"]', "short");
      await setVal('dialog[open] input[name="confirm-password"]', "short");
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Change password")`)).toBe(true);
      expect(await p.until(`document.querySelector('#field-new-password-error')?.textContent?.includes("Use at least 10 characters.") === true`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.querySelector('dialog[open] .field-hint') === null`)).toBe(true);
      await expectFocus(p, `document.activeElement?.getAttribute("name") === "new-password"`);

      await setVal('dialog[open] input[name="new-password"]', "valid-new-password-999");
      await setVal('dialog[open] input[name="confirm-password"]', "different-password-999");
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Change password")`)).toBe(true);
      expect(await p.until(`document.querySelector('#field-confirm-password-error')?.textContent?.includes("The passwords don't match.") === true`)).toBe(true);
      await expectFocus(p, `document.activeElement?.getAttribute("name") === "confirm-password"`);

      const nextPw = "ada-part6a-password-999";
      await setVal('dialog[open] input[name="new-password"]', nextPw);
      await setVal('dialog[open] input[name="confirm-password"]', nextPw);
      await setVal('dialog[open] input[name="current-password"], dialog[open] input[type="password"]:not([name="new-password"]):not([name="confirm-password"])', tempPw);
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Change password")`)).toBe(true);
      expect(await p.until(`document.querySelector('dialog[open]')?.textContent?.includes("Password saved") === true`)).toBe(true);
      tempPw = nextPw;
      const savedSheet = await p.evaluate<{ hasDoorList: boolean; hasOldClass: boolean; leadText: string; hasKeyDetail: boolean }>(`(() => {
        const d = document.querySelector('dialog[open]');
        return {
          hasDoorList: d.querySelectorAll('.door-list .door-list-title').length >= 1,
          hasOldClass: d.querySelector('.you-stays-list') !== null,
          leadText: d.querySelector('.sheet-words')?.textContent ?? "",
          hasKeyDetail: [...d.querySelectorAll('.door-list-detail')].some(e => e.textContent.trim() === "Key"),
        };
      })()`);
      expect(savedSheet.hasDoorList).toBe(true);
      expect(savedSheet.hasOldClass).toBe(false);
      expect(savedSheet.leadText).toBe("These can still sign in:");
      expect(savedSheet.hasKeyDetail).toBe(true);
      await expectFocus(p, `document.activeElement?.textContent?.trim() === "Done"`);
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Done")`)).toBe(true);
      expect(await p.until(`document.querySelector('dialog[open]') === null`)).toBe(true);
      await expectFocus(p, `document.activeElement?.textContent?.trim() === "Change password"`);

      // 5. Passwords off (while password is kept): row says "Signing in with a password is turned off.", Remove sheet for a passkey omits "your password".
      await atom.kernel.update(settings.id, { doc: { ...origSettingsDoc, ways: { ...(origSettingsDoc.ways as object), password: false, passkey: true } } });
      await p.go(`${origin}/you/account`);
      expect(await p.until(`document.querySelector('[aria-labelledby="you-signing-in"]')?.textContent?.includes("Signing in with a password is turned off.") === true`)).toBe(true);
      await p.evaluate(`[...document.querySelectorAll('[data-way-id="${eq1.id}"] button')].find(b => b.textContent.trim() === "Remove").click()`);
      expect(await p.until(`document.querySelector('dialog[open] .sheet-note') !== null`)).toBe(true);
      expect(await p.evaluate<boolean>(`!document.querySelector('dialog[open] .sheet-note').textContent.includes("your password")`)).toBe(true);
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent?.trim() === "Cancel")`)).toBe(true);
      expect(await p.until(`document.querySelector('dialog[open]') === null`)).toBe(true);

      // 6. can_add_passkey: false hides "Add a passkey".
      await atom.kernel.update(settings.id, { doc: { ...origSettingsDoc, ways: { ...(origSettingsDoc.ways as object), password: true, passkey: false } } });
      await p.go(`${origin}/you/account`);
      expect(await p.until(`document.querySelector('#you-signing-in')?.closest('section')?.textContent?.includes("Password") === true`)).toBe(true);
      expect(await p.evaluate<boolean>(`![...document.querySelectorAll('button')].some(b => b.textContent?.trim() === "Add a passkey")`)).toBe(true);
      await atom.kernel.update(settings.id, { doc: origSettingsDoc });

      // 7. Phone alignment: wrapped Password action button starts at text edge (not icon edge) when list <= 30rem.
      await resize(p, 390, 844, true, "light");
      for (const id of createdExtra) {
        if ((await atom.kernel.get(id)) !== null) await atom.kernel.remove(id);
      }
      if ((await atom.kernel.get(addedInfo.id)) !== null) await atom.kernel.remove(addedInfo.id);
      await p.go(`${origin}/you/account`);
      expect(await p.until(`[...document.querySelectorAll('[aria-labelledby="you-signing-in"] button')].some(b => b.textContent?.includes("Change password"))`)).toBe(true);
      const align = await p.evaluate<{ btnLeft: number; textLeft: number; iconLeft: number }>(`(() => {
        const pwRow = document.querySelector('[data-way-id]:last-child');
        const btn = [...pwRow.querySelectorAll('button')].find(b => b.textContent.includes("Change password"));
        const txt = pwRow.querySelector('.ld-card-text');
        const icon = pwRow.querySelector('.you-way-icon');
        return {
          btnLeft: Math.round(btn.getBoundingClientRect().left),
          textLeft: Math.round(txt.getBoundingClientRect().left),
          iconLeft: Math.round(icon.getBoundingClientRect().left),
        };
      })()`);
      expect(Math.abs(align.btnLeft - align.textLeft)).toBeLessThanOrEqual(2);
      expect(align.btnLeft).toBeGreaterThan(align.iconLeft + 10);
    } finally {
      await atom.kernel.update(settings.id, { doc: origSettingsDoc });
      const { hashOf, keepPassword } = await import("./store/passwords");
      const restoreHash = await hashOf(atom.gate.key, ADA.password);
      await atom.kernel.transaction(tx => keepPassword(tx, ada.id, restoreHash));
      for (const id of createdExtra) {
        if ((await atom.kernel.get(id)) !== null) await atom.kernel.remove(id);
      }
      await p.close();
    }
  }, 90_000);

  test("OW16: failed GET /api/v1/me/sessions keeps the other-browsers note in PasswordSheet", async () => {
    const pFail = await openChrome(chrome!);
    try {
      await resize(pFail, 1440, 900, false, "light");
      await pFail.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `const origF = window.fetch; window.fetch = (u, o) => String(u).includes("/api/v1/me/sessions") ? Promise.resolve(new Response('{"error":"internal"}', { status: 500, headers: { "content-type": "application/json" } })) : origF(u, o);`,
      });
      await pFail.go(`${origin}/`);
      expect(await pFail.until(`document.querySelector(".sign-in") !== null || document.querySelector(".home-title") !== null`)).toBe(true);
      if (!(await pFail.evaluate<boolean>(`document.querySelector(".home-title") !== null`))) {
        await showPasswordSignIn(pFail);
        await pFail.evaluate(`(() => {
          const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
          const n = document.querySelector('.sign-in input[name="name"]');
          const pw = document.querySelector('.sign-in input[name="password"]');
          set.call(n, ${JSON.stringify(ADA.name)});
          n.dispatchEvent(new Event("input", { bubbles: true }));
          set.call(pw, ${JSON.stringify(ADA.password)});
          pw.dispatchEvent(new Event("input", { bubbles: true }));
          document.querySelector('.sign-in button[type="submit"]').click();
        })()`);
        expect(await pFail.until(`document.querySelector(".home-title") !== null`)).toBe(true);
      }
      await pFail.go(`${origin}/you/account`);
      expect(await clickWhen(pFail, `[...document.querySelectorAll('[aria-labelledby="you-signing-in"] button')].find(b => b.textContent?.includes("Change password"))`)).toBe(true);
      expect(await pFail.until(`document.querySelector('dialog[open]')?.textContent?.includes("Saving a password signs out your other browsers.") === true`)).toBe(true);
    } finally {
      await pFail.close();
    }
  }, 90_000);

  test("OW16: failed lazy load of way sheets shows failure Banner inside Who you are", async () => {
    let blockedSheet = 0;
    const sheetProxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 30,
      async fetch(req) {
        const u = new URL(req.url);
        const headers = new Headers(req.headers);
        headers.set("host", `localhost:${atom.port}`);
        if (headers.has("origin")) headers.set("origin", origin);
        const res = await fetch(`http://127.0.0.1:${atom.port}${u.pathname}${u.search}`, {
          method: req.method,
          headers,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
          redirect: "manual",
        });
        if (!u.pathname.endsWith(".js")) return res;
        const body = await res.text();
        if (body.includes("Create a passkey") && body.includes("Browsers already signed in stay signed in.")) {
          blockedSheet++;
          return new Response("sheet chunk unavailable", { status: 500, headers: { "content-type": "text/plain", "cache-control": "no-store" } });
        }
        const next = new Headers(res.headers);
        next.set("cache-control", "no-store");
        next.delete("etag");
        next.delete("content-encoding");
        next.delete("content-length");
        return new Response(body, { status: res.status, headers: next });
      },
    });
    const pSheet = await openChrome(chrome!);
    try {
      await pSheet.send("Network.enable");
      await pSheet.send("Network.setCacheDisabled", { cacheDisabled: true });
      await resize(pSheet, 1440, 900, false, "light");
      await pSheet.go(`http://localhost:${sheetProxy.port}/`);
      expect(await pSheet.until(`document.querySelector(".sign-in") !== null || document.querySelector(".home-title") !== null`)).toBe(true);
      if (!(await pSheet.evaluate<boolean>(`document.querySelector(".home-title") !== null`))) {
        await showPasswordSignIn(pSheet);
        await pSheet.evaluate(`(() => {
          const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
          const n = document.querySelector('.sign-in input[name="name"]');
          const pw = document.querySelector('.sign-in input[name="password"]');
          set.call(n, ${JSON.stringify(ADA.name)});
          n.dispatchEvent(new Event("input", { bubbles: true }));
          set.call(pw, ${JSON.stringify(ADA.password)});
          pw.dispatchEvent(new Event("input", { bubbles: true }));
          document.querySelector('.sign-in button[type="submit"]').click();
        })()`);
        expect(await pSheet.until(`document.querySelector(".home-title") !== null`)).toBe(true);
      }
      await pSheet.go(`http://localhost:${sheetProxy.port}/you/account`);
      expect(await clickWhen(pSheet, `[...document.querySelectorAll('button')].find(b => b.textContent?.trim() === "Add a passkey")`)).toBe(true);
      expect(await pSheet.until(`document.querySelector('#you-signing-in')?.closest('section')?.querySelector('.banner.failure') !== null`)).toBe(true);
      expect(blockedSheet).toBeGreaterThanOrEqual(1);
    } finally {
      await pSheet.close();
      sheetProxy.stop(true);
    }
  }, 90_000);
});
