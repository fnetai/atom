// Chrome tests for Focus UI frame-host geometry and phone empty-neighbour focus recovery.
// Builds a self-contained harness from the real `Focus` part, `mountOpened`, and shell CSS
// (tokens, base, components, action-menu, shell, focus) served on 127.0.0.1.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SHELL_BUILD } from "./shell/files";
import { chromeOf, clickWhen, expectFocus, nextFrames, openChrome, requireChromeInCi, resize, type Page } from "./testing/chrome";

const chrome = chromeOf();
requireChromeInCi(chrome, "Focus geometry: CI has no Chrome");

const ROOT = join(import.meta.dir, "..", "..");

interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface GeomSnapshot {
  sheet: Rect;
  host: Rect;
  box: Rect;
  iframe: Rect;
  headHeight: number;
  hostOverflow: string;
  hostBR: [number, number];
  sheetBR: [number, number];
}

let tempDir = "";
let server: ReturnType<typeof Bun.serve> | undefined;
let origin = "";
let finePage: Page | undefined;

beforeAll(async () => {
  if (!chrome) return;
  tempDir = mkdtempSync(join(tmpdir(), "atom-focus-geom-"));
  symlinkSync(join(ROOT, "node_modules"), join(tempDir, "node_modules"), "dir");
  const entryTsx = join(tempDir, "harness.tsx");
  const entryHtml = join(tempDir, "index.html");

  writeFileSync(
    entryHtml,
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>Focus Geometry Harness</title>
</head>
<body>
  <div id="root"></div>
  <script type="module" src="./harness.tsx"></script>
</body>
</html>`,
  );

  const shellDir = join(ROOT, "src", "shell");
  writeFileSync(
    entryTsx,
    `import { render } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import ${JSON.stringify(join(shellDir, "ui", "tokens.css"))};
import ${JSON.stringify(join(shellDir, "ui", "base.css"))};
import ${JSON.stringify(join(shellDir, "ui", "components.css"))};
import ${JSON.stringify(join(shellDir, "ui", "action-menu.css"))};
import ${JSON.stringify(join(shellDir, "views", "shell.css"))};
import ${JSON.stringify(join(shellDir, "views", "app-view.css"))};
import ${JSON.stringify(join(shellDir, "ui", "focus.css"))};
import { Focus } from ${JSON.stringify(join(shellDir, "ui", "focus.tsx"))};
import { Banner } from ${JSON.stringify(join(shellDir, "ui", "components.tsx"))};
import { sideBar } from ${JSON.stringify(join(shellDir, "ui", "layout.ts"))};
import { mountOpened } from ${JSON.stringify(join(shellDir, "frame-host.ts"))};
import { me, opened } from ${JSON.stringify(join(shellDir, "state.ts"))};

type NeighbourMode = "normal" | "empty" | "held" | "fail" | "long";

interface Ctrl {
  setTitle: (name: string) => void;
  setBanners: (on: boolean) => void;
  setActive: (on: boolean) => void;
  setListMode: (on: boolean) => void;
  setMenuMode: (mode: NeighbourMode) => void;
  setMenuKey: (key: string) => void;
  releaseNeighbours: (list: Array<{ id: string; name: string; current?: boolean }>) => void;
  rejectNeighbours: () => void;
}

let pendingRelease: ((list: Array<{ id: string; name: string; current?: boolean }>) => void) | null = null;
let pendingReject: ((err: Error) => void) | null = null;

function Harness() {
  const [title, setTitle] = useState("Q4 Product Plan");
  const [showBanners, setShowBanners] = useState(false);
  const [active, setActive] = useState(true);
  const [listMode, setListMode] = useState(false);
  const [menuKey, setMenuKey] = useState("k1");
  const modeRef = useRef<NeighbourMode>("normal");
  const boxRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    me.value = { id: "User00000001", name: "Ada", directory: "DirUser00001" };
    const open = {
      app: { id: "app-text", scope: "@avioos/text", name: "Text", version: "1.0.0", icon: null, grants: ["atom.get"], builtin: true },
      atom: { id: "DocFile00001", name: "Plan.md", type: "atom.file.markdown", parent_id: "Folder000001" },
      back: "Q4 Product Plan",
      frame: location.origin + "/fake-frame",
      token: "tok",
      mode: "read" as const,
      can_edit: false,
      builtin: true,
      draft: null,
      embedded: true,
    };
    opened.value = open;
    if (boxRef.current !== null) mountOpened(open, boxRef.current);

    (window as unknown as { __fg: Ctrl }).__fg = {
      setTitle,
      setBanners: setShowBanners,
      setActive,
      setListMode,
      setMenuMode: m => { modeRef.current = m; },
      setMenuKey,
      releaseNeighbours: list => {
        const fn = pendingRelease;
        pendingRelease = null;
        pendingReject = null;
        fn?.(list);
      },
      rejectNeighbours: () => {
        const fn = pendingReject;
        pendingRelease = null;
        pendingReject = null;
        fn?.(new Error("failed"));
      },
    };
  }, []);

  const wide = sideBar.value;
  return (
    <div class={wide ? (active ? "shell wide focus" : "shell wide") : (active ? "shell narrow focus" : "shell narrow")}>
      <main class="main">
        {showBanners ? (
          <div class="shell-update-banner" data-update-reload="1">
            <Banner tone="info">A new version is ready.</Banner>
          </div>
        ) : null}
        <Focus
          active={active}
          name={title}
          menuKey={menuKey}
          neighbours={() => {
            if (modeRef.current === "empty" || modeRef.current === "held" || modeRef.current === "fail") {
              return new Promise((resolve, reject) => {
                pendingRelease = resolve;
                pendingReject = reject;
              });
            }
            if (modeRef.current === "long") {
              return Promise.resolve(
                Array.from({ length: 40 }, (_, i) => ({
                  id: "Folder" + String(i + 1).padStart(6, "0"),
                  name: "Folder " + String(i + 1).padStart(2, "0"),
                  current: i === 0,
                })),
              );
            }
            return Promise.resolve([
              { id: "Folder000001", name: "Q4 Product Plan", current: true },
              { id: "Folder000002", name: "Design Review" },
            ]);
          }}
          onLeave={() => {}}
          leaveShortcut={{ shown: "⌥F", aria: "Alt+F" }}
        >
          {listMode ? (
            <div class="fg-list" style={{ flex: "1", minHeight: "0", overflowY: "auto" }}>
              {Array.from({ length: 40 }, (_, i) => (
                <button key={i} type="button" class="fg-row" data-row={String(i)} style={{ display: "block", width: "100%", height: "44px", textAlign: "start" }}>
                  {"Row " + (i + 1)}
                </button>
              ))}
            </div>
          ) : (
            <div ref={boxRef} class="app-frame-box" style={{ flex: "1", minHeight: "0", width: "100%" }} />
          )}
        </Focus>
        {listMode ? null : <div class="frame-host" data-frame-host="1" />}
      </main>
    </div>
  );
}

render(<Harness />, document.getElementById("root")!);
`,
  );

  const built = await Bun.build({
    entrypoints: [entryHtml],
    ...SHELL_BUILD,
    tsconfig: join(ROOT, "src", "shell", "tsconfig.json"),
  } as Parameters<typeof Bun.build>[0]);
  if (!built.success) {
    throw new Error(`Focus geometry harness build failed:\n${built.logs.map(String).join("\n")}`);
  }
  const files = new Map<string, { type: string; body: Uint8Array }>();
  let html: Uint8Array | null = null;
  for (const out of built.outputs) {
    const body = new Uint8Array(await out.arrayBuffer());
    const name = out.path.slice(out.path.lastIndexOf("/") + 1);
    if (out.kind === "entry-point" && name.endsWith(".html")) html = body;
    else files.set(name, { type: out.type, body });
  }
  if (html === null) throw new Error("Harness HTML missing");

  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/api/v1/apps/leave") return Response.json({ ok: true });
      if (path === "/fake-frame") {
        return new Response("<!doctype html><html><body style='margin:0;background:#f4f4f6'>frame</body></html>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      const file = path.lastIndexOf("/") === 0 ? files.get(path.slice(1)) : undefined;
      if (file !== undefined) return new Response(file.body, { headers: { "content-type": file.type } });
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
  finePage = await openChrome(chrome, { finePointer: true });
}, 60_000);

afterAll(async () => {
  await finePage?.close();
  server?.stop(true);
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

const rectOfExpr = (sel: string) =>
  `(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; })()`;

async function measure(p: Page): Promise<GeomSnapshot> {
  return await p.evaluate<GeomSnapshot>(`(() => {
    const sheetEl = document.querySelector(".focus-sheet");
    const hostEl = document.querySelector(".frame-host");
    const boxEl = document.querySelector(".app-frame-box");
    const iframeEl = document.querySelector('.frame-host > iframe[data-frame-state="shown"]');
    const headEl = document.querySelector(".focus-head");
    const hs = getComputedStyle(hostEl);
    const ss = getComputedStyle(sheetEl);
    const toR = el => {
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    return {
      sheet: toR(sheetEl),
      host: toR(hostEl),
      box: toR(boxEl),
      iframe: toR(iframeEl),
      headHeight: headEl.getBoundingClientRect().height,
      hostOverflow: hs.overflow,
      hostBR: [parseFloat(hs.borderBottomLeftRadius) || 0, parseFloat(hs.borderBottomRightRadius) || 0],
      sheetBR: [parseFloat(ss.borderBottomLeftRadius) || 0, parseFloat(ss.borderBottomRightRadius) || 0],
    };
  })()`);
}

function expectInside(g: GeomSnapshot, label: string): void {
  expect(Math.abs(g.iframe.left - g.box.left), `${label} iframe.left`).toBeLessThanOrEqual(1);
  expect(Math.abs(g.iframe.top - g.box.top), `${label} iframe.top`).toBeLessThanOrEqual(1);
  expect(Math.abs(g.iframe.right - g.box.right), `${label} iframe.right`).toBeLessThanOrEqual(1);
  expect(Math.abs(g.iframe.bottom - g.box.bottom), `${label} iframe.bottom`).toBeLessThanOrEqual(1);
  expect(Math.abs(g.iframe.width - g.box.width), `${label} iframe.width`).toBeLessThanOrEqual(1);
  expect(Math.abs(g.iframe.height - g.box.height), `${label} iframe.height`).toBeLessThanOrEqual(1);

  expect(g.iframe.left, `${label} inside sheet.left`).toBeGreaterThanOrEqual(g.sheet.left - 0.5);
  expect(g.iframe.top, `${label} inside sheet.top`).toBeGreaterThanOrEqual(g.sheet.top - 0.5);
  expect(g.iframe.right, `${label} inside sheet.right`).toBeLessThanOrEqual(g.sheet.right + 1);
  expect(g.iframe.bottom, `${label} inside sheet.bottom`).toBeLessThanOrEqual(g.sheet.bottom + 1);

  expect(g.iframe.left, `${label} inside host.left`).toBeGreaterThanOrEqual(g.host.left - 0.5);
  expect(g.iframe.top, `${label} inside host.top`).toBeGreaterThanOrEqual(g.host.top - 0.5);
  expect(g.iframe.right, `${label} inside host.right`).toBeLessThanOrEqual(g.host.right + 1);
  expect(g.iframe.bottom, `${label} inside host.bottom`).toBeLessThanOrEqual(g.host.bottom + 1);

  expect(g.hostOverflow, `${label} host overflow`).toBe("hidden");
  expect(g.hostBR[0], `${label} host BL radius`).toBeGreaterThan(0);
  expect(g.hostBR[1], `${label} host BR radius`).toBeGreaterThan(0);
  expect(g.hostBR, `${label} host bottom radius matches sheet`).toEqual(g.sheetBR);
}

describe.skipIf(chrome === null)("Focus frame-host geometry and phone empty-menu focus", () => {
  test("shown iframe sits inside .focus-sheet and .frame-host across widths, two-line titles, and update banner", async () => {
    const p = finePage!;
    await p.go(origin);
    expect(await p.until(`Boolean(window.__fg && document.querySelector('.frame-host > iframe[data-frame-state="shown"]'))`)).toBe(true);

    const viewports = [
      { width: 1440, height: 900, mobile: false, expectClass: ".shell.wide.focus" },
      { width: 820, height: 1180, mobile: false, expectClass: ".shell.wide.focus" },
      { width: 1024, height: 460, mobile: false, expectClass: ".shell.wide.focus" },
      { width: 390, height: 844, mobile: true, expectClass: ".shell.narrow.focus" },
    ] as const;

    const longTitle = "Regional Engineering Quarterly Architecture Review and Migration Notes";
    for (const vp of viewports) {
      await resize(p, { width: vp.width, height: vp.height, mobile: vp.mobile }, `document.querySelector(${JSON.stringify(vp.expectClass)}) !== null`);
      await p.evaluate(`window.__fg.setTitle("Notes"); window.__fg.setBanners(false);`);
      await nextFrames(p, 3);
      const base = await measure(p);
      expectInside(base, `${vp.width}x${vp.height} base`);

      if (vp.width >= 820) {
        await p.evaluate(`window.__fg.setTitle("Chapter 4 — Optics"); window.__fg.setBanners(false);`);
        await nextFrames(p, 3);
        const titled = await p.evaluate<{ scrollWidth: number; clientWidth: number }>(
          `(() => { const el = document.querySelector(".focus-title-text"); return { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }; })()`,
        );
        expect(titled.scrollWidth, `${vp.width}x${vp.height} Chapter 4 — Optics not truncated`).toBeLessThanOrEqual(titled.clientWidth + 1);
      }

      await p.evaluate(`window.__fg.setTitle(${JSON.stringify(longTitle)}); window.__fg.setBanners(false);`);
      await nextFrames(p, 3);
      const wrapped = await measure(p);
      expectInside(wrapped, `${vp.width}x${vp.height} long`);
      if (vp.width === 390) {
        expect(wrapped.headHeight, "phone two-line title grows header").toBeGreaterThan(base.headHeight);
      }

      await p.evaluate(`document.documentElement.style.setProperty("--focus-pad-top", "44px"); window.__fg.setTitle(${JSON.stringify(longTitle)}); window.__fg.setBanners(false);`);
      await nextFrames(p, 2);
      const padWithoutBanner = await p.evaluate<number>(`parseFloat(getComputedStyle(document.querySelector(".focus-desk.focus-on")).paddingTop) || 0`);
      expect(padWithoutBanner, `${vp.width}x${vp.height} desk owns top inset without update banner`).toBe(44);

      await p.evaluate(`window.__fg.setTitle(${JSON.stringify(longTitle)}); window.__fg.setBanners(true);`);
      await nextFrames(p, 3);
      const withBanners = await measure(p);
      expectInside(withBanners, `${vp.width}x${vp.height} banners`);
      expect(withBanners.sheet.top, `${vp.width}x${vp.height} banners push sheet down`).toBeGreaterThan(wrapped.sheet.top);
      const updateBanner = await p.evaluate<{ marginLeft: number; left: number; sheetLeft: number; deskPadTop: number }>(`(() => {
        const b = document.querySelector(".shell-update-banner .banner");
        const s = document.querySelector(".focus-sheet");
        const d = document.querySelector(".focus-desk.focus-on");
        return {
          marginLeft: parseFloat(getComputedStyle(b).marginLeft) || 0,
          left: b.getBoundingClientRect().left,
          sheetLeft: s.getBoundingClientRect().left,
          deskPadTop: parseFloat(getComputedStyle(d).paddingTop) || 0,
        };
      })()`);
      await p.evaluate(`document.documentElement.style.removeProperty("--focus-pad-top");`);
      expect(updateBanner.marginLeft, `${vp.width}x${vp.height} update banner margin-left`).toBe(0);
      expect(Math.abs(updateBanner.left - updateBanner.sheetLeft), `${vp.width}x${vp.height} update banner flush with sheet`).toBeLessThanOrEqual(1);
      expect(updateBanner.deskPadTop, `${vp.width}x${vp.height} desk drops top inset under update banner`).toBe(0);
      // Verify the sheet rect reference helper compiles/uses clean DOM queries.
      expect((await p.evaluate<Rect>(rectOfExpr(".focus-sheet"))).height).toBeGreaterThan(0);
    }
  });

  test("desktop 1440px: held and failing neighbour lists preserve keyboard focus and align menu to title start", async () => {
    const p = finePage!;
    await p.go(origin);
    expect(await p.until(`Boolean(window.__fg)`)).toBe(true);
    await resize(p, { width: 1440, height: 900, mobile: false }, `document.querySelector(".shell.wide.focus") !== null`);
    await p.evaluate(`window.__fg.setMenuMode("held"); window.__fg.setMenuKey("held-1"); window.__fg.setTitle("Chapter 4 — Optics"); window.__fg.setBanners(false);`);
    await nextFrames(p, 2);

    // Check Leave Focus hint metadata.
    const leaveMeta = await p.evaluate<{ key: string | null; hint: string | null }>(`(() => {
      const b = document.querySelector(".focus-leave");
      return { key: b.getAttribute("aria-keyshortcuts"), hint: b.getAttribute("data-hint") };
    })()`);
    expect(leaveMeta).toEqual({ key: "Alt+F", hint: "Leave Focus" });

    // Open held menu -> "Loading…" focused -> menu left edge matches title button left edge.
    expect(await clickWhen(p, `document.querySelector(".focus-title-btn")`, { focus: true })).toBe(true);
    expect(await p.until(`document.querySelector(".atom-menu") !== null && document.querySelector(".atom-menu")?.textContent.includes("Loading…")`)).toBe(true);
    await expectFocus(p, `document.activeElement?.closest(".atom-menu") !== null && document.activeElement?.textContent.trim() === "Loading…"`, { label: "Loading row focused" });

    const align = await p.evaluate<{ btnLeft: number; menuLeft: number }>(`(() => ({
      btnLeft: document.querySelector(".focus-title-btn").getBoundingClientRect().left,
      menuLeft: document.querySelector(".atom-menu").getBoundingClientRect().left,
    }))()`);
    expect(Math.abs(align.menuLeft - align.btnLeft), "menu aligns to title start").toBeLessThanOrEqual(2);

    // Release 3 neighbours -> checked item gets focus.
    await p.evaluate(`window.__fg.releaseNeighbours([
      { id: "Folder000001", name: "Chapter 3 — Waves" },
      { id: "Folder000002", name: "Chapter 4 — Optics", current: true },
      { id: "Folder000003", name: "Chapter 5 — Quantum" },
    ])`);
    expect(await p.until(`document.querySelectorAll('.atom-menu [role="menuitemcheckbox"]').length === 3`)).toBe(true);
    await expectFocus(p, `document.activeElement?.getAttribute("aria-checked") === "true" && document.activeElement?.textContent.includes("Chapter 4 — Optics")`, { label: "checked neighbour focused after resolve" });

    // Close menu, re-open held, move focus to Leave Focus, then resolve -> focus stays on Leave Focus.
    await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    expect(await p.until(`document.querySelector(".atom-menu") === null`)).toBe(true);
    expect(await clickWhen(p, `document.querySelector(".focus-title-btn")`, { focus: true })).toBe(true);
    expect(await p.until(`document.querySelector(".atom-menu") !== null`)).toBe(true);
    await p.evaluate(`document.querySelector(".focus-leave").focus()`);
    await expectFocus(p, `document.activeElement === document.querySelector(".focus-leave")`, { label: "moved to Leave Focus" });
    await p.evaluate(`window.__fg.releaseNeighbours([{ id: "Folder000001", name: "Chapter 3 — Waves" }, { id: "Folder000002", name: "Chapter 4 — Optics", current: true }])`);
    expect(await p.until(`document.querySelectorAll('.atom-menu [role="menuitemcheckbox"]').length === 2`)).toBe(true);
    await expectFocus(p, `document.activeElement === document.querySelector(".focus-leave")`, { label: "focus not stolen after resolve" });

    // Failing promise -> focus lands on the disabled failure row.
    await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    expect(await p.until(`document.querySelector(".atom-menu") === null`)).toBe(true);
    await p.evaluate(`window.__fg.setMenuMode("fail"); window.__fg.setMenuKey("fail-1");`);
    await nextFrames(p, 2);
    expect(await clickWhen(p, `document.querySelector(".focus-title-btn")`, { focus: true })).toBe(true);
    expect(await p.until(`document.querySelector(".atom-menu")?.textContent.includes("Loading…") === true`)).toBe(true);
    await expectFocus(p, `document.activeElement?.textContent.trim() === "Loading…"`, { label: "Loading row focused before reject" });
    await p.evaluate(`window.__fg.rejectNeighbours()`);
    expect(await p.until(`document.querySelector(".atom-menu")?.textContent.includes("Couldn’t load this list.") === true`)).toBe(true);
    await expectFocus(p, `document.activeElement?.textContent.trim() === "Couldn’t load this list." && document.activeElement?.getAttribute("aria-disabled") === "true"`, { label: "failure row focused after reject" });
  });

  test("desktop 1024x420: 40-folder neighbour menu scrolls within viewport and End reaches Folder 40", async () => {
    const p = finePage!;
    await p.go(origin);
    expect(await p.until(`Boolean(window.__fg)`)).toBe(true);
    await resize(p, { width: 1024, height: 420, mobile: false }, `document.querySelector(".shell.wide.focus") !== null && window.innerHeight === 420`);
    await p.evaluate(`window.__fg.setMenuMode("long"); window.__fg.setMenuKey("long-40"); window.__fg.setTitle("Folder 01"); window.__fg.setBanners(false);`);
    await nextFrames(p, 2);

    expect(await clickWhen(p, `document.querySelector(".focus-title-btn")`, { focus: true })).toBe(true);
    expect(await p.until(`document.querySelectorAll('.atom-menu [role="menuitemcheckbox"]').length === 40`)).toBe(true);
    await nextFrames(p, 2);

    const bounds = await p.evaluate<{ top: number; bottom: number; scrollHeight: number; clientHeight: number }>(`(() => {
      const m = document.querySelector(".atom-menu");
      const r = m.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, scrollHeight: m.scrollHeight, clientHeight: m.clientHeight };
    })()`);
    expect(bounds.top, "menu top inside viewport").toBeGreaterThanOrEqual(0);
    expect(bounds.bottom, "menu bottom inside 420px viewport").toBeLessThanOrEqual(420);
    expect(bounds.scrollHeight, "menu scrolls vertically").toBeGreaterThan(bounds.clientHeight);

    await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "End", code: "End", windowsVirtualKeyCode: 35 });
    await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "End", code: "End", windowsVirtualKeyCode: 35 });
    await expectFocus(p, `document.activeElement?.textContent.trim() === "Folder 40"`, { label: "End reaches Folder 40" });

    const last = await p.evaluate<{ itemTop: number; itemBottom: number; menuTop: number; menuBottom: number }>(`(() => {
      const m = document.querySelector(".atom-menu").getBoundingClientRect();
      const it = document.activeElement.getBoundingClientRect();
      return { itemTop: it.top, itemBottom: it.bottom, menuTop: m.top, menuBottom: m.bottom };
    })()`);
    expect(last.itemTop, "Folder 40 top visible in menu").toBeGreaterThanOrEqual(last.menuTop - 1);
    expect(last.itemBottom, "Folder 40 bottom visible in menu").toBeLessThanOrEqual(last.menuBottom + 1);
    expect(last.itemBottom, "Folder 40 inside 420px viewport").toBeLessThanOrEqual(420);
  });

  test("permanent .focus-sheet keeps box size > 0, scroll place, and focused row across Focus toggle; Leave Focus hint stays in view", async () => {
    const p = finePage!;
    await p.go(origin);
    expect(await p.until(`Boolean(window.__fg)`)).toBe(true);
    await resize(p, { width: 1440, height: 900, mobile: false }, `window.innerWidth === 1440`);
    await p.evaluate(`window.__fg.setListMode(true); window.__fg.setActive(false); window.__fg.setBanners(false);`);
    expect(await p.until(`document.querySelectorAll(".fg-row").length === 40`)).toBe(true);
    await nextFrames(p, 2);

    // Off Focus: sheet keeps a real non-zero box.
    const offBox = await p.evaluate<{ w: number; h: number }>(`(() => { const r = document.querySelector(".focus-sheet").getBoundingClientRect(); return { w: r.width, h: r.height }; })()`);
    expect(offBox.w).toBeGreaterThan(0);
    expect(offBox.h).toBeGreaterThan(0);

    // Scroll list to 300 and focus row 15.
    await p.evaluate(`(() => {
      const list = document.querySelector(".fg-list");
      list.scrollTop = 300;
      const row = document.querySelector('.fg-row[data-row="15"]');
      window.__fgRow15 = row;
      row.focus({ preventScroll: true });
    })()`);
    await expectFocus(p, `document.activeElement === window.__fgRow15`, { label: "row 15 focused before Focus" });

    // Enter Focus: sheet stays > 0, scroll place and focused row node stay identical.
    await p.evaluate(`window.__fg.setActive(true)`);
    expect(await p.until(`document.querySelector(".focus-desk.focus-on") !== null`)).toBe(true);
    await nextFrames(p, 2);
    const onState = await p.evaluate<{ w: number; h: number; scrollTop: number; sameRow: boolean }>(`(() => {
      const r = document.querySelector(".focus-sheet").getBoundingClientRect();
      return {
        w: r.width,
        h: r.height,
        scrollTop: document.querySelector(".fg-list").scrollTop,
        sameRow: document.activeElement === window.__fgRow15,
      };
    })()`);
    expect(onState).toEqual({ w: expect.any(Number), h: expect.any(Number), scrollTop: 300, sameRow: true });
    expect(onState.w).toBeGreaterThan(0);
    expect(onState.h).toBeGreaterThan(0);

    // Leave Focus: sheet stays > 0, scroll place and focused row node still stay identical.
    await p.evaluate(`window.__fg.setActive(false)`);
    expect(await p.until(`document.querySelector(".focus-desk:not(.focus-on)") !== null`)).toBe(true);
    await nextFrames(p, 2);
    const backState = await p.evaluate<{ w: number; h: number; scrollTop: number; sameRow: boolean }>(`(() => {
      const r = document.querySelector(".focus-sheet").getBoundingClientRect();
      return {
        w: r.width,
        h: r.height,
        scrollTop: document.querySelector(".fg-list").scrollTop,
        sameRow: document.activeElement === window.__fgRow15,
      };
    })()`);
    expect(backState).toEqual({ w: expect.any(Number), h: expect.any(Number), scrollTop: 300, sameRow: true });
    expect(backState.w).toBeGreaterThan(0);
    expect(backState.h).toBeGreaterThan(0);

    // Keyboard-focus Leave Focus inside Focus and verify the flipped hint stays inside 1440px.
    await p.evaluate(`window.__fg.setActive(true)`);
    expect(await p.until(`document.querySelector(".focus-title-btn") !== null && document.querySelector(".focus-leave") !== null`)).toBe(true);
    await p.evaluate(`document.querySelector(".focus-title-btn").focus()`);
    await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await expectFocus(p, `document.activeElement === document.querySelector(".focus-leave")`, { label: "Leave Focus keyboard-focused" });
    expect(await p.until(`document.querySelector('.hint[data-hint-side="start"]') !== null`)).toBe(true);
    const hintRect = await p.evaluate<{ left: number; right: number }>(`(() => { const r = document.querySelector('.hint[data-hint-side="start"]').getBoundingClientRect(); return { left: r.left, right: r.right }; })()`);
    expect(hintRect.left).toBeGreaterThanOrEqual(0);
    expect(hintRect.right).toBeLessThanOrEqual(1440);
  });

  test("phone 390px: empty neighbour list unmounts <dialog> and moves focus to h1.focus-title", async () => {
    const p = finePage!;
    await p.go(origin);
    expect(await p.until(`Boolean(window.__fg)`)).toBe(true);
    await resize(p, { width: 390, height: 844, mobile: true }, `document.querySelector(".shell.narrow.focus") !== null`);
    await p.evaluate(`window.__fg.setMenuMode("empty"); window.__fg.setMenuKey("phone-empty"); window.__fg.setTitle("Solo Chapter");`);
    await nextFrames(p, 2);

    expect(await clickWhen(p, `document.querySelector(".focus-title-btn")`, { focus: true })).toBe(true);
    expect(await p.until(`document.querySelector("dialog.atom-phone-sheet[open]") !== null`)).toBe(true);
    await expectFocus(p, `document.querySelector("dialog.atom-phone-sheet[open]")?.contains(document.activeElement) === true`, { label: "phone dialog focused" });

    await p.evaluate(`window.__fg.releaseNeighbours([])`);
    expect(await p.until(`document.querySelector("dialog[open]") === null && document.querySelector(".focus-title-btn") === null`)).toBe(true);
    await expectFocus(p, `document.activeElement === document.querySelector("h1.focus-title")`, { label: "focus lands on plain h1 after phone dialog closes" });
  });

  test("print media shows Focus title as plain text without chevron or Leave Focus", async () => {
    const p = finePage!;
    await p.go(origin);
    expect(await p.until(`Boolean(window.__fg)`)).toBe(true);
    await resize(p, { width: 1280, height: 800, mobile: false }, `document.querySelector(".shell.wide.focus") !== null`);
    await p.evaluate(`window.__fg.setMenuMode("ok"); window.__fg.setMenuKey("print-check"); window.__fg.setTitle("Printable Folder"); window.__fg.setActive(true);`);
    expect(await p.until(`document.querySelector(".focus-title-btn") !== null && document.querySelector(".focus-leave") !== null`)).toBe(true);

    await p.send("Emulation.setEmulatedMedia", { media: "print" });
    try {
      await nextFrames(p, 2);
      const printInfo = await p.evaluate<{
        headDisplay: string;
        titleText: string;
        titleVisible: boolean;
        svgDisplay: string;
        leaveDisplay: string;
      }>(`(() => {
        const head = document.querySelector(".focus-head");
        const title = document.querySelector(".focus-title");
        const svg = document.querySelector(".focus-title-btn > svg");
        const leave = document.querySelector(".focus-leave");
        const r = title.getBoundingClientRect();
        return {
          headDisplay: getComputedStyle(head).display,
          titleText: title.textContent.trim(),
          titleVisible: r.width > 0 && r.height > 0,
          svgDisplay: svg ? getComputedStyle(svg).display : "none",
          leaveDisplay: leave ? getComputedStyle(leave).display : "none",
        };
      })()`);
      expect(printInfo).toEqual({
        headDisplay: "block",
        titleText: "Printable Folder",
        titleVisible: true,
        svgDisplay: "none",
        leaveDisplay: "none",
      });
    } finally {
      await p.send("Emulation.setEmulatedMedia", { media: "" });
    }
  });
});
