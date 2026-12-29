// UX1 to UX4, UX8 (the-shell-for-people.md): the shell in a Chrome with no window, at a phone's
// size, a tablet's and a desktop's, in the light and the dark: text read without zooming, 44 by 44 to touch
// with no two controls on one spot, nothing scrolling sideways, every control reached by the Tab
// key with its focus shown and a name, a stack on a phone and columns on a wide screen. Each
// view is kept as a picture in shell-pictures/. In CI the browser must be there; elsewhere,
// without one, the test says so and is skipped.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import type { Asker } from "./asker";
import { archive } from "./registry/files/testing";
import type { Log } from "./serve";
import { standingAskers } from "./testing/askers";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { keepPasskey } from "./store/passkeys";
import { hashOf, keepPassword } from "./store/passwords";
import { makeSession } from "./store/sessions";
import { makeToken } from "./store/tokens";
import { chromeOf, nextFrames, openChrome, requireChromeInCi, resize, shellReady, type Page } from "./testing/chrome";
import { UX8_MEASURE, tabbingOnPage, type Measured } from "./testing/ux8";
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

const MEASURE = UX8_MEASURE;
const tabbing = (count: number) => tabbingOnPage(page, count);

const until = (expression: string) => page.until(expression);

/** Waits until nothing in the shell is waiting (UX5's Waiting is shown after 100 ms) and no slide of a stack is under way (UX18). */
const settled = () => until(`!document.querySelector(".waiting") && !document.documentElement.dataset.move`);

/** Waits until `shown(false)` -> `setTimeout(refocusPending)` has finished focusing the view's title so it cannot steal focus mid-Tab (UX4, #208). */
const titleFocused = () =>
  until(`!!document.activeElement?.matches(".main .home-title, .main .agent-title, .main .ld-detail-title, .main h1.top-bar-title")`);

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
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, { askedBy: standingAskers(() => atom!.kernel, tested) });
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
        await resize(page, { width: size.width, height: size.height, mobile: size.mobile }, shellReady(size.height));
        await page.send("Emulation.setTouchEmulationEnabled", size.touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
        await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
        const problems: Record<string, unknown> = {};
        const check = async (name: string) => {
          const measured = await look(name, size, scheme);
          // UX4: programmatically focused heading titles show no ring outside forced-colors.
          const titleRing = await page.evaluate<string | null>(`(() => {
            const el = document.activeElement;
            if (!el || !el.matches(".top-bar-title, .door-title, .ld-detail-title, .empty-title, .focus-title")) return null;
            const cs = getComputedStyle(el);
            return cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0 ? el.className + ": " + cs.outlineWidth + " " + cs.outlineStyle : null;
          })()`);
          if (titleRing !== null) problems[`${name}: titleRing`] = titleRing;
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
        if (size.width >= 700) expect(await until(`document.querySelector(".explorer-folder-pane .atoms-list-grid")`)).toBe(true);
        else expect(await titleFocused()).toBe(true);
        await settled();
        // UX1: on phone, the way back at the top left.
        if (size.width < 700) expect(await page.evaluate<boolean>(`(() => { const b = document.querySelector(".top-bar .back"); const view = document.querySelector(".main"); return !!b && !!view && b.getBoundingClientRect().left - view.getBoundingClientRect().left < 40; })()`)).toBe(true);
        await check("atom");
        // Sites, and an open host.
        expect(await press("Sites")).toBe(true);
        expect(await until(`document.querySelector(${size.width < 700 ? '".sites.ld-phone-list-pane"' : '".sites-columns"'})`)).toBe(true);
        expect(await until(`[...document.querySelectorAll("button")].some(b => (b.textContent || "").trim().startsWith("hello.localhost"))`)).toBe(true);
        expect(await until(`document.title === "Sites \u2013 avioos"`)).toBe(true);
        expect(await titleFocused()).toBe(true);
        await check("sites");
        expect(await press("hello.localhost")).toBe(true);
        expect(await until(`document.querySelector(".address-tree")`)).toBe(true);
        expect(await until(`document.title === "hello.localhost \u2013 avioos"`)).toBe(true);
        if (size.width < 700) expect(await titleFocused()).toBe(true);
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
          // Open "Who you are" detail step on Phone -> shows name & MoreButton action triggers on sign-in ways.
          expect(await press("Who you are")).toBe(true);
          expect(await until(`document.querySelector(".you-name") && document.querySelectorAll(".ld-card .phone-row-dots").length >= 2`)).toBe(true);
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
        // UX4: in forced-colors mode, a programmatically focused title shows a solid 3 px ring in Chrome.
        if (size.name === "desktop" && scheme === "light") {
          await page.send("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" }] });
          const ring = await page.evaluate<{ style: string; width: string } | null>(`(() => {
            const t = document.querySelector(".main h1.top-bar-title");
            if (!t) return null;
            t.focus();
            const cs = getComputedStyle(t);
            return { style: cs.outlineStyle, width: cs.outlineWidth };
          })()`);
          expect(ring).not.toBeNull();
          expect(ring!.style).toBe("solid");
          expect(ring!.width).toBe("3px");
          await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
        }
        expect(problems).toEqual({});
      }, 60_000);
    }
  }

  test("UX4 all 6 real heading-only titles show no focus ring outside forced-colors while real controls keep theirs", () => {
    const shellDir = join(import.meta.dir, "..", "shell");
    const targets: Array<[string, string]> = [
      ["ui/components.css", ".top-bar-title"],
      ["ui/crumbs.css", ".crumbs .top-bar-title"],
      ["ui/door.css", ".door-title"],
      ["ui/list-detail.css", ".ld-detail-title"],
      ["ui/empty-view.css", ".empty-title"],
      ["ui/focus.css", ".focus-title"],
    ];
    for (const [rel, sel] of targets) {
      const css = readFileSync(join(shellDir, rel), "utf8");
      const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      expect(css, `${rel} ${sel}:focus-visible outline: none`).toMatch(new RegExp(`${esc}:focus-visible\\s*\\{[^}]*outline:\\s*none`));
      expect(css, `${rel} ${sel} forced-colors outline`).toMatch(
        new RegExp(`@media\\s*\\(forced-colors:\\s*active\\)[\\s\\S]*?${esc}:focus-visible\\s*\\{[^}]*outline:\\s*var\\(--focus-ring\\)\\s+solid\\s+Highlight`),
      );
    }
    const focusCss = readFileSync(join(shellDir, "ui", "focus.css"), "utf8");
    expect(focusCss).toMatch(/\.focus-title-btn:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring\)/);
    const crumbsCss = readFileSync(join(shellDir, "ui", "crumbs.css"), "utf8");
    expect(crumbsCss).toMatch(/\.crumbs \.crumb:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring\)/);
  });
});
