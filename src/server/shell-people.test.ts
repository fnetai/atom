// UX1 to UX4, UX8 (the-shell-for-people.md): the shell in a Chrome with no window, at a phone's
// size, a tablet's and a desktop's, in the light and the dark: text read without zooming, 44 by 44 to touch
// with no two controls on one spot, nothing scrolling sideways, every control reached by the Tab
// key with its focus shown and a name, a stack on a phone and columns on a wide screen. Each
// view is kept as a picture in shell-pictures/. In CI the browser must be there; elsewhere,
// without one, the test says so and is skipped.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import type { Asker } from "./asker";
import { archive } from "./registry/files/testing";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { keepPasskey } from "./store/passkeys";
import { hashOf, keepPassword } from "./store/passwords";
import { makeSession } from "./store/sessions";
import { makeToken } from "./store/tokens";
import { chromeOf, nextFrames, openChrome, requireChromeInCi, resize, type Page } from "./testing/chrome";
import { keepPrefs } from "./yours/prefs";

const chrome = chromeOf();
requireChromeInCi(chrome, "UX8: CI has no Chrome to check the shell with");
const PICTURES = join(import.meta.dir, "..", "..", "shell-pictures");
const log: Log = { info: () => {}, error: () => {} };

let atom: Started;
let page: Page;
let origin: string;
let rootId: Id;
let guestId: Id;
let rootSessionToken = "";

/** Who asks: a request of the test with `x-test-as`, else the guest where the page set `as=guest`, else the root in a session. */
const tested = (req: Request): Asker => {
  const as = req.headers.get("x-test-as");
  if (as !== null) return { user: as, how: "token" };
  if ((req.headers.get("cookie") ?? "").includes("as=guest")) return { user: guestId, how: "guest" };
  return { user: rootId, how: "session", session: "a-session" };
};

const SIZES = [
  { name: "phone", width: 390, height: 844, mobile: true, touch: true },
  { name: "tablet", width: 820, height: 1180, mobile: true, touch: true },
  { name: "desktop", width: 1280, height: 800, mobile: false, touch: false },
] as const;

/** What the page holds that UX2, UX3 and UX4 ask of it, measured as the browser drew it. */
interface Measured {
  small: string[];
  bodySmall: string[];
  targets: string[];
  overlaps: string[];
  unnamed: string[];
  buttonOverflow: string[];
  sideways: boolean;
  controls: number;
}

const MEASURE = (phone: boolean, touch: boolean) => `(() => {
  const shown = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && !el.closest("[hidden], [inert]"); };
  const name = el => (el.getAttribute("aria-label") || el.labels?.[0]?.textContent || el.textContent || el.getAttribute("title") || "").trim();
  const fine = !${touch} && matchMedia("(hover: hover) and (pointer: fine)").matches;
  const out = { small: [], bodySmall: [], targets: [], overlaps: [], unnamed: [], buttonOverflow: [], sideways: false, controls: 0 };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node; (node = walker.nextNode()); ) {
    const text = node.textContent.trim();
    const el = node.parentElement;
    if (!text || !el || !shown(el) || el.closest(".visually-hidden")) continue;
    const size = parseFloat(getComputedStyle(el).fontSize);
    if (size < 13) out.small.push(text.slice(0, 30) + " " + size);
    if (el.closest(".row-title, .field-input, .empty, .field-row, .you-name, .inspector-quiet, .address-name") && size < (${phone} ? 17 : 15)) out.bodySmall.push(text.slice(0, 30) + " " + size);
  }
  const controls = [...document.querySelectorAll("button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled)")].filter(shown);
  // Roving-tabindex controls (Activity role=tab and Atoms list rows with tabindex=-1) are reached by Arrow keys, not Tab (AC9, UX4).
  out.controls = controls.filter(el => el.getAttribute("tabindex") !== "-1").length;
  // Also measure ARIA combobox options (role=option) for UX3 touch targets and overlaps (not Tab-stopped).
  const touchables = [...controls, ...[...document.querySelectorAll('[role="option"]')].filter(shown)];
  const boxes = touchables.map(el => ({ el, r: el.getBoundingClientRect() }));
  for (const { el, r } of boxes) {
    // UX3: touch (phone/tablet) requires >= 44; fine-pointer desktop allows dense 30px tree/col rows, 32px toolbar/search, 36px list/sidebar rows.
    const isDense = fine && !!el.closest(".atoms-bar-actions, .explorer-bar, .atoms-list-header, .atoms-list-row, .col-row, .tree-row, .side-search, .side-place, .draft-bar");
    const minDim = isDense ? 29.5 : 43.5;
    if (r.width < minDim || r.height < minDim) out.targets.push(name(el).slice(0, 30) + " " + Math.round(r.width) + "x" + Math.round(r.height));
    if (!name(el)) out.unnamed.push(el.outerHTML.slice(0, 60));
    if (el.classList.contains("button")) {
      if (el.scrollWidth > el.clientWidth + 1) {
        out.buttonOverflow.push(name(el).slice(0, 30) + " scroll " + Math.round(el.scrollWidth) + ">" + Math.round(el.clientWidth));
      } else {
        const bw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        for (let tn; (tn = bw.nextNode()); ) {
          if (!tn.textContent.trim() || tn.parentElement?.closest(".visually-hidden")) continue;
          range.selectNodeContents(tn);
          for (const tr of range.getClientRects()) {
            if (tr.width === 0 || tr.height === 0) continue;
            if (tr.left < r.left - 1 || tr.right > r.right + 1 || tr.top < r.top - 1 || tr.bottom > r.bottom + 1) {
              out.buttonOverflow.push(name(el).slice(0, 30) + " text outside box");
              break;
            }
          }
        }
      }
    }
  }
  // Two controls on one spot: of those a finger reaches, at the top where they lie and on the screen
  // (a row scrolled under the bar at the bottom is under it, as on any phone, and is not touched there).
  const reached = boxes.filter(({ el, r }) => {
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return false;
    const top = document.elementFromPoint(x, y);
    return top !== null && (el === top || el.contains(top));
  });
  for (let i = 0; i < reached.length; i++) for (let j = i + 1; j < reached.length; j++) {
    const a = reached[i], b = reached[j];
    if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
    const w = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left), h = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
    if (w > 1 && h > 1) out.overlaps.push(name(a.el).slice(0, 20) + " / " + name(b.el).slice(0, 20));
  }
  out.sideways = document.documentElement.scrollWidth > innerWidth + 1;
  return out;
})()`;

/**
 * Presses Tab as often as there are controls, and panes that take the focus themselves (UX20: a
 * pane with nothing in it to focus is in the order of Tab), and more: which controls were reached
 * (a pane reached is not counted: it is no control), and whether each showed its focus.
 */
async function tabbing(count: number): Promise<{ reached: number; missed: string[]; unshown: string[] }> {
  // Tab starts from where the focus last was, not from a blur (the sequential focus navigation
  // starting point): put it at the start of the page, so the first Tab reaches the first control
  // and none is skipped at the turn back to the browser (a queue miss of #249 missed "Hide side bar").
  await page.evaluate(`(() => {
    document.activeElement?.blur();
    window.scrollTo(0, 0);
    const body = document.body;
    const had = body.getAttribute("tabindex");
    body.setAttribute("tabindex", "-1");
    body.focus({ preventScroll: true });
    if (had === null) body.removeAttribute("tabindex"); else body.setAttribute("tabindex", had);
  })()`);
  const panes = await page.evaluate<number>(`document.querySelectorAll('[data-pane][tabindex="0"]').length`);
  const expected = await page.evaluate<string[]>(`(() => {
    const shown = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && !el.closest("[hidden], [inert]"); };
    const all = [...document.querySelectorAll("button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled)")];
    return all
      .map((el, idx) => ({ el, idx }))
      .filter(({ el }) => shown(el) && el.getAttribute("tabindex") !== "-1")
      .map(({ el, idx }) => String(idx) + ":" + (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 20));
  })()`);
  const seen = new Set<string>();
  const unshown: string[] = [];
  for (let i = 0; i < count + panes + 2; i++) {
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    const focused = await page.evaluate<{ key: string; outline: string } | null>(`(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      const all = [...document.querySelectorAll("button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled)")];
      const idx = all.indexOf(el);
      if (idx === -1) return null;
      return { key: String(idx) + ":" + (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 20), outline: getComputedStyle(el).outlineStyle };
    })()`);
    if (focused === null) continue;
    // A pane that takes the focus itself (UX20) is no control to count, but its focus is to be seen (UX4).
    if (!focused.key.startsWith("-1:")) seen.add(focused.key);
    if (focused.outline === "none" && !unshown.includes(focused.key)) unshown.push(focused.key);
  }
  const missed = expected.filter(key => !seen.has(key));
  return { reached: seen.size, missed, unshown };
}

const until = (expression: string) => page.until(expression);

/** Waits until nothing in the shell is waiting (UX5's Waiting is shown after 100 ms) and no slide of a stack is under way (UX18). */
const settled = () => until(`!document.querySelector(".waiting") && !document.documentElement.dataset.move`);

/** Waits until `shown(false)` -> `setTimeout(refocusPending)` has finished focusing the view's title so it cannot steal focus mid-Tab (UX4, #208). */
const titleFocused = () =>
  until(`!!document.activeElement?.matches(".main .home-title, .main .ask-title, .main .activity-title, .main .vault-title, .main .agent-title, .main .phone-folder-title, .main h1.top-bar-title")`);

async function look(name: string, size: (typeof SIZES)[number], scheme: string): Promise<Measured> {
  await settled();
  // Flush microtask MutationObservers (e.g. Pane clearing tabindex="0" once children render) and paint before measuring/tabbing.
  await nextFrames(page);
  const measured = await page.evaluate<Measured>(MEASURE(size.name === "phone", size.touch));
  const picture = await page.send("Page.captureScreenshot", { format: "png" });
  await Bun.write(join(PICTURES, `${name}-${size.name}-${scheme}.png`), Buffer.from(picture.data, "base64"));
  return measured;
}

const press = (text: string) => page.press(text);

beforeAll(async () => {
  if (chrome === null) return;
  mkdirSync(PICTURES, { recursive: true });
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, { askedBy: tested });
  origin = `http://localhost:${atom.port}`;
  // A site with files, a redirect and an unmet version so Sites draws healthy and problem rows (UX8).
  rootId = (await atom.kernel.byUrn("user/root"))!.id;
  guestId = (await atom.kernel.byUrn("user/guest"))!.id;
  // FL2: show system roots so Atoms exposes system (and its Inspector) across all viewports/themes.
  await keepPrefs(atom.kernel, rootId, { show_system_atoms: true });
  // #162: seed multiple sign-in ways and a long-named program key so You renders Remove danger buttons at 390 px.
  await keepPassword(atom.kernel, rootId, await hashOf(atom.gate.key, "test-password-1234"));
  await keepPasskey(atom.kernel, rootId, {
    id: new Uint8Array([1, 2, 3, 4]),
    key: { jwk: { kty: "EC", crv: "P-256", x: "AA", y: "BB" }, alg: -7 },
    counter: 0,
    label: "Touch ID on MacBook Pro (Primary Passkey)",
  });
  await makeToken(atom.kernel, rootId, {
    label: "Continuous Integration Deployment Helper Key",
    permissions: ["atom.get", "atom.list", "atom.edit", "atom.create"],
    atoms: null,
    days: 90,
  });
  const rootSession = await makeSession(atom.kernel, rootId, "password");
  rootSessionToken = rootSession.token;
  const gatewayId = (await atom.kernel.byUrn("gateway"))!.id;
  const sent = archive([{ path: "package/dist/app/esm/index.html", content: "<!doctype html><title>Hello</title>" }]);
  const headers = { host: `localhost:${atom.port}`, "x-test-as": rootId };
  const put = (path: string, body: Uint8Array | Record<string, unknown>) =>
    fetch(`http://127.0.0.1:${atom.port}${path}`, {
      method: "PUT",
      headers: body instanceof Uint8Array ? headers : { ...headers, "content-type": "application/json" },
      body: body instanceof Uint8Array ? (body as never) : JSON.stringify(body),
    });
  expect((await put(`/api/v1/registry/@ux/hello/files/${sent.digest}`, sent.bytes)).status).toBeLessThan(202);
  expect((await put("/api/v1/registry/@ux/hello/1.0.0", { kind: "fnet.flow", files: { build: sent.digest } })).status).toBe(201);
  await atom.kernel.transaction(async tx => {
    const host = await tx.create({
      parent_id: gatewayId,
      doc: { name: "hello.localhost", type: "gateway.host", serves: { files: { of: "@ux/hello", version: "^1.0.0", folder: "package/dist/app/esm" } } },
    });
    await tx.create({ parent_id: host.id, doc: { name: "docs", type: "gateway.address", serves: { files: { of: "@ux/hello", version: "^2.0.0" } } } });
    await tx.create({ parent_id: host.id, doc: { name: "old", type: "gateway.address", serves: { redirect: { to: "/docs/", status: 302 } } } });
  }, rootId);
  page = await openChrome(chrome);
  await page.go(origin);
}, 60_000);

afterAll(async () => {
  try {
    await page?.close();
  } finally {
    await atom?.stop();
  }
});

describe.skipIf(chrome === null)("the shell in a browser (UX1 to UX4, UX8)", () => {
  for (const size of SIZES) {
    for (const scheme of ["light", "dark"]) {
      test(`UX1 UX2 UX3 UX4 at ${size.width} by ${size.height}, ${scheme}: the views read, touch and tab as people need`, async () => {
        await resize(page, { width: size.width, height: size.height, mobile: size.mobile }, `innerHeight === ${size.height} && (!document.querySelector(".shell") || !!document.querySelector(${JSON.stringify(size.width >= 700 && (size.height >= 500 || !size.mobile) ? ".shell.wide" : ".shell.narrow")}))`);
        await page.send("Emulation.setTouchEmulationEnabled", size.touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
        await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
        const problems: Record<string, unknown> = {};
        const check = async (name: string) => {
          const measured = await look(name, size, scheme);
          const tabbed = await tabbing(measured.controls);
          const found = {
            ...measured,
            controls: undefined,
            reached:
              tabbed.reached < measured.controls
                ? `${tabbed.reached} of ${measured.controls}${tabbed.missed.length > 0 ? ` (missed: ${tabbed.missed.join(", ")})` : ""}`
                : undefined,
            unshown: tabbed.unshown,
          };
          for (const [key, value] of Object.entries(found)) if (value !== undefined && value !== false && !(Array.isArray(value) && value.length === 0)) problems[`${name}: ${key}`] = value;
        };

        // Signed out: the way to sign in.
        await page.go(origin);
        await page.evaluate(`document.cookie = "as=guest; path=/"`);
        await page.go(origin);
        // The way to sign in is drawn before the shell knows who asks: it must still be there once it does,
        // and SignIn's lazy chunk + async hasPlatformAuthenticator() check must settle before measuring/tabbing.
        expect(await page.evaluate<boolean>(`fetch("/api/v1/me").then(r => r.json()).then(me => me.guest === true)`)).toBe(true);
        expect(await until(`performance.getEntriesByType("resource").filter(e => e.name.endsWith("/api/v1/me")).length >= 2`)).toBe(true);
        expect(await until(`document.querySelector(".sign-in form, .sign-in .door-command, .sign-in .door-body .button") && !document.querySelector(".home")`)).toBe(true);
        await nextFrames(page);
        await check("sign-in");

        // Signed in: Home, then Atoms.
        await page.evaluate(`document.cookie = "as=; max-age=0; path=/"; document.cookie = ${JSON.stringify(`avioos-session-${atom.port}=${rootSessionToken}; path=/`)};`);
        await page.go(origin);
        expect(await until(`document.querySelector(".home")`)).toBe(true);
        // UX1: the places at the side from 700 CSS pixels, at the bottom of a phone's.
        expect(await page.evaluate<boolean>(`!!document.querySelector(${size.width < 700 ? '".tab-bar"' : '".side-bar"'})`)).toBe(true);
        await check("home");
        expect(await press("Atoms")).toBe(true);
        // UX1: Explorer on desktop and tablet (>= 700), Phone list below 700; wait for firstLevel() and title focus (#208) before tabbing.
        expect(await until(`document.querySelector(${size.width < 700 ? '".atoms-phone-list"' : '".atoms-explorer"'})`)).toBe(true);
        expect(await until(`[...document.querySelectorAll('[role="treeitem"], .phone-atom-row')].some(b => (b.textContent || "").trim().startsWith("system"))`)).toBe(true);
        expect(await until(`document.title === "Atoms \u2013 avioos"`)).toBe(true);
        expect(await titleFocused()).toBe(true);
        await check("atoms");
        // An atom chosen: its children in Explorer tree (desktop/tablet) or Phone list (< 700).
        await page.evaluate(`([...document.querySelectorAll('[role="treeitem"], .phone-atom-row')].find(b => (b.textContent || "").trim().startsWith("system")))?.click()`);
        expect(await until(`[...document.querySelectorAll('[role="treeitem"], .phone-atom-row')].some(b => (b.textContent || "").trim().startsWith("users"))`)).toBe(true);
        if (size.width >= 700) expect(await until(`document.querySelector(".explorer-info-wrap .inspector")`)).toBe(true);
        else expect(await titleFocused()).toBe(true);
        await settled();
        // UX1: on phone, the way back at the top left.
        if (size.width < 700) expect(await page.evaluate<boolean>(`(() => { const b = document.querySelector(".top-bar .back"); const view = document.querySelector(".main"); return !!b && !!view && b.getBoundingClientRect().left - view.getBoundingClientRect().left < 40; })()`)).toBe(true);
        await check("atom");
        // Sites, and an open host.
        expect(await press("Sites")).toBe(true);
        expect(await until(`document.querySelector(${size.width < 1000 ? '".sites-stack"' : '".sites-columns"'})`)).toBe(true);
        expect(await until(`[...document.querySelectorAll("button")].some(b => (b.textContent || "").trim().startsWith("hello.localhost"))`)).toBe(true);
        expect(await until(`document.title === "Sites \u2013 avioos"`)).toBe(true);
        expect(await titleFocused()).toBe(true);
        await check("sites");
        expect(await press("hello.localhost")).toBe(true);
        expect(await until(`document.querySelector(".address-tree")`)).toBe(true);
        expect(await until(`document.title === "hello.localhost \u2013 avioos"`)).toBe(true);
        if (size.width < 1000) expect(await titleFocused()).toBe(true);
        await check("site");
        // ⌘K search box: opened via side bar on wide screens or top bar on phone.
        expect(await page.evaluate<boolean>(`(() => { const b = document.querySelector(".side-search") || document.querySelector('.top-bar button[aria-label="Search"]'); if (!b) return false; b.click(); return true; })()`)).toBe(true);
        expect(await until(`document.querySelector(".find-box")`)).toBe(true);
        await check("find");
        await page.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`);
        expect(await until(`!document.querySelector(".find-box")`)).toBe(true);
        if (size.name === "phone") {
          // Part 6b: on a phone, the 5th tab is You (`Home · Waiting · Atoms · Sites · You`);
          // Activity is reached from Home's "All activity" or Phone You's Activity row.
          expect(await press("You")).toBe(true);
          expect(await until(`document.querySelector(".you.ld-phone-list-pane") && document.querySelectorAll(".ld-phone-row").length >= 6`)).toBe(true);
          expect(
            await until(
              `["/api/v1/me/ways", "/api/v1/me/sessions", "/api/v1/me/agents"].every(p => performance.getEntriesByType("resource").some(e => e.name.endsWith(p)))`,
            ),
          ).toBe(true);
          expect(await until(`document.title === "You \u2013 avioos"`)).toBe(true);
          expect(await titleFocused()).toBe(true);
          await check("you");
          expect(await press("Activity")).toBe(true);
          expect(await until(`document.querySelector(".activity-view")`)).toBe(true);
          expect(await until(`document.title === "Activity \u2013 avioos"`)).toBe(true);
          expect(await titleFocused()).toBe(true);
          await check("activity");
          expect(await press("You")).toBe(true);
          expect(await until(`document.querySelector(".you.ld-phone-list-pane")`)).toBe(true);
          // Open "Who you are" detail step on Phone -> shows name & Remove danger buttons on sign-in ways.
          expect(await press("Who you are")).toBe(true);
          expect(await until(`document.querySelector(".you-name") && document.querySelectorAll(".ld-card .button.danger").length >= 2`)).toBe(true);
          expect(await until(`document.title === "Who you are \u2013 You \u2013 avioos"`)).toBe(true);
          expect(await titleFocused()).toBe(true);
          await check("you-account");
          // Back to You, then Settings list on Phone.
        } else {
          // Desktop/tablet sidebar keeps Activity as the 5th place.
          expect(await press("Activity")).toBe(true);
          expect(await until(`document.querySelector(".activity-view")`)).toBe(true);
          expect(await until(`document.title === "Activity \u2013 avioos"`)).toBe(true);
          expect(await titleFocused()).toBe(true);
          await check("activity");
        }
        if (size.name === "phone") {
          expect(await press("Back to You")).toBe(true);
          expect(await until(`document.querySelector(".you.ld-phone-list-pane")`)).toBe(true);
          expect(await press("Settings")).toBe(true);
          expect(await until(`document.querySelector(".settings.ld-phone-list-pane") && document.querySelectorAll(".ld-phone-row").length >= 4`)).toBe(true);
          expect(await until(`document.title === "Settings \u2013 avioos"`)).toBe(true);
          expect(await titleFocused()).toBe(true);
          await check("settings");
        } else {
          // Wide screens (tablet & desktop): check You and Settings split List-Detail views.
          expect(await page.evaluate<boolean>(`(() => { const b = document.querySelector(".side-you"); if (!b) return false; b.click(); return true; })()`)).toBe(true);
          expect(await until(`document.querySelector('.ld-split[data-ld-place="you"]') && document.querySelector(".you-name")`)).toBe(true);
          expect(await until(`document.title === "You \u2013 avioos"`)).toBe(true);
          expect(await titleFocused()).toBe(true);
          await check("you");
          expect(await page.evaluate<boolean>(`(() => { const b = document.querySelector(".side-settings"); if (!b) return false; b.click(); return true; })()`)).toBe(true);
          expect(await until(`document.querySelector('.ld-split[data-ld-place="settings"]') && document.querySelector('[data-ld-detail="updates"]')`)).toBe(true);
          expect(await until(`document.title === "Settings \u2013 avioos"`)).toBe(true);
          expect(await titleFocused()).toBe(true);
          await check("settings");
        }
        // UX4: where less motion is asked, the shell moves in no time.
        await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }, { name: "prefers-reduced-motion", value: "reduce" }] });
        expect(await page.evaluate<number>(`parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--quick"))`)).toBe(0);
        expect(problems).toEqual({});
      }, 60_000);
    }
  }
});
