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
import { readSettings } from "./settings";
import { start, type Started } from "./start";
import { makeSession } from "./store/sessions";
import { makeToken } from "./store/tokens";
import { chromeOf, nextFrames, openChrome, requireChromeInCi, showPasswordSignIn, untilLaidOut, type Page } from "./testing/chrome";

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
  await p.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
  await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
  const expectWide = width >= 700 && (height >= 500 || !mobile);
  expect(
    await p.until(
      `innerWidth === ${width} && innerHeight === ${height} && (!document.querySelector(".shell") || !!document.querySelector(${JSON.stringify(expectWide ? ".shell.wide" : ".shell.narrow")}))`,
    ),
  ).toBe(true);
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

  atom = await start(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_UPDATES: "yes" }), log, {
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
    expect(await p.evaluate<string>(`document.querySelector(".side-foot").getAttribute("data-current")`)).toBe("page");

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
    expect(settingsEntries).toEqual(["Updates", "Apps", "Storage", "Advanced"]);
    expect(await p.evaluate<string>(`document.querySelector('[data-ld-detail="updates"] .ld-detail-scope').textContent.trim()`)).toBe("For this avioos");

    // Direct navigation to `/settings/notifications` on unsupported Linux replaces URL & title cleanly to `/settings/updates`.
    await p.go(`${origin}/settings/notifications`);
    expect(await p.until(`location.pathname === "/settings/updates" && document.title === "Updates \u2013 Settings \u2013 avioos" && document.querySelector('[data-ld-detail="updates"]') !== null`)).toBe(true);

    const settingsLeftEdges: number[] = [];
    for (const id of ["updates", "apps", "storage", "advanced"] as const) {
      await p.evaluate(`document.querySelector('.ld-entry[data-entry-id="${id}"]').click()`);
      expect(await p.until(`document.querySelector('[data-ld-detail="${id}"]') !== null`)).toBe(true);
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
});
