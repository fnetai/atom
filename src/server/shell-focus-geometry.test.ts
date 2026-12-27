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
import ${JSON.stringify(join(shellDir, "ui", "focus.css"))};
import { Focus } from ${JSON.stringify(join(shellDir, "ui", "focus.tsx"))};
import { Banner } from ${JSON.stringify(join(shellDir, "ui", "components.tsx"))};
import { sideBar } from ${JSON.stringify(join(shellDir, "ui", "layout.ts"))};
import { mountOpened } from ${JSON.stringify(join(shellDir, "frame-host.ts"))};
import { me, opened } from ${JSON.stringify(join(shellDir, "state.ts"))};

type NeighbourMode = "normal" | "empty";

interface Ctrl {
  setTitle: (name: string) => void;
  setBanners: (on: boolean) => void;
  setMenuMode: (mode: NeighbourMode) => void;
  setMenuKey: (key: string) => void;
  releaseNeighbours: (list: Array<{ id: string; name: string; current?: boolean }>) => void;
}

let pendingRelease: ((list: Array<{ id: string; name: string; current?: boolean }>) => void) | null = null;

function Harness() {
  const [title, setTitle] = useState("Q4 Product Plan");
  const [showBanners, setShowBanners] = useState(false);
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
      setMenuMode: m => { modeRef.current = m; },
      setMenuKey,
      releaseNeighbours: list => {
        const fn = pendingRelease;
        pendingRelease = null;
        fn?.(list);
      },
    };
  }, []);

  const wide = sideBar.value;
  return (
    <div class={wide ? "shell wide focus" : "shell narrow focus"}>
      <main class="main">
        {showBanners ? (
          <div class="shell-update-banner" data-update-reload="1">
            <Banner tone="info">A new version is ready.</Banner>
          </div>
        ) : null}
        <Focus
          active
          name={title}
          menuKey={menuKey}
          neighbours={() => {
            if (modeRef.current === "empty") {
              return new Promise(resolve => { pendingRelease = resolve; });
            }
            return Promise.resolve([
              { id: "Folder000001", name: "Q4 Product Plan", current: true },
              { id: "Folder000002", name: "Design Review" },
            ]);
          }}
          onLeave={() => {}}
          banners={showBanners ? <Banner tone="info">Moved to Archive.</Banner> : undefined}
        >
          <div ref={boxRef} class="app-frame-box" style={{ flex: "1", minHeight: "0", width: "100%" }} />
        </Focus>
        <div class="frame-host" data-frame-host="1" />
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
});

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
  test("shown iframe sits inside .focus-sheet and .frame-host across widths, two-line titles, and desk banners", async () => {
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

      await p.evaluate(`window.__fg.setTitle(${JSON.stringify(longTitle)}); window.__fg.setBanners(true);`);
      await nextFrames(p, 3);
      const withBanners = await measure(p);
      expectInside(withBanners, `${vp.width}x${vp.height} banners`);
      expect(withBanners.sheet.top, `${vp.width}x${vp.height} banners push sheet down`).toBeGreaterThan(wrapped.sheet.top);
      // Verify the sheet rect reference helper compiles/uses clean DOM queries.
      expect((await p.evaluate<Rect>(rectOfExpr(".focus-sheet"))).height).toBeGreaterThan(0);
    }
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
});
