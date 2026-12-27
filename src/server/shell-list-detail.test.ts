// Focused browser test for shared ListDetail additions: `sections`, `listBar`, and `renderHead`.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { chromeOf, clickWhen, expectFocus, openChrome, requireChromeInCi, type Page } from "./testing/chrome";

const chrome = chromeOf();
requireChromeInCi(chrome, "ListDetail: CI has no Chrome to check shared UI behavior with");

let server: ReturnType<typeof Bun.serve> | null = null;
let page: Page | null = null;
let bundleJs = "";
let origin = "";

describe.skipIf(chrome === null)("UX4, UX7: shared ListDetail extensions (sections, listBar, renderHead)", () => {
  beforeAll(async () => {
    if (chrome === null) return;
    const shellDir = join(import.meta.dir, "..", "shell");
    const virtualEntry = join(shellDir, "__list-detail-test-entry__.tsx");
    const source = `
import { render } from "preact";
import { useState } from "preact/hooks";
import { ListDetail, type ListDetailSection } from "./ui/list-detail";
import { sideBar } from "./ui/layout";

function Harness() {
  const [selected, setSelected] = useState<string | null>("a1");
  const [phoneStep, setPhoneStep] = useState<string | null>(null);
  const mode = new URLSearchParams(location.search).get("mode") ?? "custom";
  const isPhone = !sideBar.value;
  const sections: ListDetailSection<string>[] = [
    {
      id: "alpha",
      title: "First group",
      entries: [
        { id: "a1", icon: <span>A</span>, title: "Alpha One", stateLine: "Ready", renderDetail: () => <button type="button" class="demo-allow-btn" onClick={() => { (window as any).__allowClicks = ((window as any).__allowClicks ?? 0) + 1; }}>Allow</button> },
        { id: "a2", icon: <span>B</span>, title: "Alpha Two", stateLine: "Idle", renderDetail: () => <p class="custom-body">Body A2</p> },
      ],
    },
    {
      id: "beta",
      title: "Second group",
      entries: [
        { id: "b1", icon: <span>C</span>, title: "Beta One", stateLine: "Busy", renderDetail: () => <p class="custom-body">Body B1</p> },
      ],
    },
  ];
  return (
    <div class={isPhone ? "shell narrow" : "shell wide"}>
      <main class="main">
        <ListDetail
          placeId="demo"
          placeTitle="Demo"
          sections={sections}
          listBar={<div class="demo-list-bar">Filter bar</div>}
          renderHead={
            mode === "custom"
              ? entry => (
                  <header class="custom-head" data-head-for={entry.id}>
                    <strong>{\`Custom: \${entry.title}\`}</strong>
                  </header>
                )
              : undefined
          }
          selectedId={isPhone ? phoneStep : selected}
          onSelect={id => {
            if (isPhone) setPhoneStep(id);
            else setSelected(id);
          }}
          onBackToList={() => setPhoneStep(null)}
          phoneFooter={<li class="demo-phone-footer"><button type="button">Phone footer</button></li>}
        />
      </main>
    </div>
  );
}

render(<Harness />, document.getElementById("root")!);
`;

    const built = await Bun.build({
      entrypoints: [virtualEntry],
      files: { [virtualEntry]: source },
      target: "browser",
      jsx: { runtime: "automatic", importSource: "preact", development: false },
      minify: false,
    });
    expect(built.success).toBe(true);
    bundleJs = await built.outputs[0]!.text();

    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/app.js") {
          return new Response(bundleJs, { headers: { "content-type": "text/javascript; charset=utf-8" } });
        }
        return new Response(
          `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });
    origin = `http://127.0.0.1:${server.port}`;
    page = await openChrome(chrome);
  }, 60_000);

  afterAll(async () => {
    await page?.close();
    server?.stop(true);
  });

  test("UX4, UX7: desktop renders listBar, sections, renderHead, and moves activeElement focus across section boundaries", async () => {
    await page!.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await page!.go(`${origin}/?mode=custom`);
    expect(await page!.until(`document.querySelector(".demo-list-bar") !== null && document.querySelectorAll(".section").length === 2`)).toBe(true);

    const initial = await page!.evaluate<{
      barText: string;
      headings: string[];
      headText: string | null;
      defaultHeadPresent: boolean;
    }>(`({
      barText: document.querySelector(".demo-list-bar")?.textContent?.trim() ?? "",
      headings: [...document.querySelectorAll(".section-heading")].map(h => h.textContent?.trim() ?? ""),
      headText: document.querySelector(".custom-head")?.textContent?.trim() ?? null,
      defaultHeadPresent: document.querySelector(".ld-detail-head") !== null,
    })`);
    expect(initial).toEqual({
      barText: "Filter bar",
      headings: ["First group", "Second group"],
      headText: "Custom: Alpha One",
      defaultHeadPresent: true,
    });
    expect(await page!.evaluate<string>(`document.querySelector(".ld-detail-title")?.textContent?.trim() ?? ""`)).toBe("Alpha One");

    // Pressing Enter twice from a list row focuses the detail title and never activates the first detail button (with or without renderHead).
    for (const mode of ["custom", "default"]) {
      await page!.go(`${origin}/?mode=${mode}`);
      expect(await page!.until(`document.querySelector('[data-entry-id="a1"]') !== null`)).toBe(true);
      await page!.evaluate(`window.__allowClicks = 0; document.querySelector('[data-entry-id="a1"]').focus()`);
      for (let i = 0; i < 2; i++) {
        await page!.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r", unmodifiedText: "\r" });
        await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      }
      await expectFocus(page!, `document.activeElement?.matches("h2.ld-detail-title") === true`, { label: `Enter, Enter (${mode}) focuses detail title` });
      expect(await page!.evaluate<number>(`window.__allowClicks ?? 0`)).toBe(0);
    }
    await page!.go(`${origin}/?mode=custom`);
    expect(await page!.until(`document.querySelector('[data-entry-id="a1"]') !== null`)).toBe(true);

    // Dispatch keys strictly to document.activeElement and assert focus moves via listRef across section boundaries.
    const sendToFocused = (key: string) =>
      page!.evaluate(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true }))`,
      );
    await page!.evaluate(`document.querySelector('[data-entry-id="a1"]').focus()`);
    await sendToFocused("ArrowDown");
    expect(await page!.until(`document.activeElement?.getAttribute("data-entry-id") === "a2" && document.querySelector(".custom-head")?.getAttribute("data-head-for") === "a2"`)).toBe(true);
    await sendToFocused("ArrowDown");
    expect(await page!.until(`document.activeElement?.getAttribute("data-entry-id") === "b1" && document.querySelector(".custom-head")?.getAttribute("data-head-for") === "b1"`)).toBe(true);
    await sendToFocused("ArrowUp");
    expect(await page!.until(`document.activeElement?.getAttribute("data-entry-id") === "a2" && document.querySelector(".custom-head")?.getAttribute("data-head-for") === "a2"`)).toBe(true);
    await sendToFocused("End");
    expect(await page!.until(`document.activeElement?.getAttribute("data-entry-id") === "b1" && document.querySelector(".custom-head")?.getAttribute("data-head-for") === "b1"`)).toBe(true);
    await sendToFocused("Home");
    expect(await page!.until(`document.activeElement?.getAttribute("data-entry-id") === "a1" && document.querySelector(".custom-head")?.getAttribute("data-head-for") === "a1"`)).toBe(true);

    // Default head with omitted sentence renders title and no empty sentence element
    await page!.go(`${origin}/?mode=default`);
    expect(await page!.until(`document.querySelector(".ld-detail-title")?.textContent?.trim() === "Alpha One"`)).toBe(true);
    expect(await page!.evaluate<boolean>(`document.querySelector(".ld-detail-sentence") === null`)).toBe(true);
  }, 30_000);

  test("UX4, UX7: phone renders listBar, sections, phoneFooter, cross-section row indices, and default head with omitted sentence", async () => {
    await page!.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await page!.go(`${origin}/?mode=custom`);
    expect(
      await page!.until(
        `document.querySelector(".ld-phone-list-pane .demo-list-bar") !== null && document.querySelectorAll(".section").length === 2 && document.querySelector(".ld-phone-list-pane .demo-phone-footer") !== null`,
      ),
    ).toBe(true);

    // Cross-section keyboard move on phone proves row indices count continuously across sections (not reset per section).
    await page!.evaluate(`document.querySelector('[data-entry-id="a2"]').focus()`);
    await page!.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }))`);
    expect(await page!.until(`document.activeElement?.getAttribute("data-entry-id") === "b1"`)).toBe(true);
    await page!.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }))`);
    expect(await page!.until(`document.activeElement?.getAttribute("data-entry-id") === "a2"`)).toBe(true);

    await page!.evaluate(`document.querySelector('[data-entry-id="b1"]').click()`);
    expect(await page!.until(`document.querySelector(".ld-phone-detail-pane .custom-head")?.textContent?.trim() === "Custom: Beta One"`)).toBe(true);

    // mode=default exercises the default phone detail head branch: omitted sentence renders no empty element.
    await page!.go(`${origin}/?mode=default`);
    expect(await clickWhen(page!, `document.querySelector('[data-entry-id="b1"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector(".ld-phone-detail-pane") !== null`)).toBe(true);
    expect(await page!.evaluate<string>(`document.querySelector(".top-bar-title")?.textContent?.trim() ?? ""`)).toBe("Beta One");
    expect(await page!.evaluate<boolean>(`document.querySelector(".ld-phone-detail-pane .ld-detail-sentence") === null`)).toBe(true);
  }, 30_000);
});

describe("shared late focus rule (PA7, UX4)", () => {
  test("refuses focus move when a dialog/modal is open, a field is focused, user moved focus, or keys scrolled", async () => {
    const { installShellGlobals } = await import("./testing/shell-globals");
    class FakeEl {
      tagName: string;
      isContentEditable: boolean;
      constructor(tag = "DIV", editable = false) {
        this.tagName = tag;
        this.isContentEditable = editable;
      }
    }
    let hasDialog = false;
    let active: FakeEl | null = null;
    const body = new FakeEl("BODY");
    const docEl = new FakeEl("HTML");
    const prevHtml = Object.getOwnPropertyDescriptor(globalThis, "HTMLElement");
    Object.defineProperty(globalThis, "HTMLElement", { value: FakeEl, configurable: true, writable: true });
    const restoreGlobals = installShellGlobals({
      document: {
        body,
        documentElement: docEl,
        get activeElement() {
          return active;
        },
        querySelector: (sel: string) => (sel === "dialog[open]" && hasDialog ? {} : null),
      },
    });
    const LATE_MOD = "../shell/late-focus.ts";
    const ANNOUNCE_MOD = "../shell/announce.ts";
    const STATE_MOD = "../shell/state.ts";
    const { canApplyLateFocus } = (await import(LATE_MOD)) as {
      canApplyLateFocus: (opts?: {
        allowed?: (el: unknown) => boolean;
        blocked?: (el: unknown) => boolean;
        fromStart?: boolean;
        scrolledByKeys?: () => boolean;
      }) => boolean;
    };
    const { sheetOpen } = (await import(ANNOUNCE_MOD)) as { sheetOpen: { value: unknown } };
    const { asking, finding, forget, lateFocusOrigin, pendingFocusChosen, pendingFocusListDetail } = (await import(STATE_MOD)) as {
      asking: { value: unknown };
      finding: { value: boolean };
      forget: () => void;
      lateFocusOrigin: { current: unknown };
      pendingFocusChosen: { value: boolean };
      pendingFocusListDetail: { value: boolean };
    };
    try {
      active = body;
      expect(canApplyLateFocus()).toBe(true);
      expect(canApplyLateFocus({ scrolledByKeys: () => true })).toBe(false);

      hasDialog = true;
      expect(canApplyLateFocus()).toBe(false);
      hasDialog = false;

      finding.value = true;
      expect(canApplyLateFocus()).toBe(false);
      finding.value = false;

      sheetOpen.value = { sheet: "rename", of: "a1" };
      expect(canApplyLateFocus()).toBe(false);
      sheetOpen.value = null;

      asking.value = { app: { id: "app", scope: "@a", name: "n", version: "1.0.0", grants: [] }, atom: { id: "x", name: "x", type: "atom" }, parent: undefined, rev: 1 };
      expect(canApplyLateFocus()).toBe(false);
      asking.value = null;

      active = new FakeEl("INPUT");
      expect(canApplyLateFocus()).toBe(false);

      active = new FakeEl("DIV", true);
      expect(canApplyLateFocus()).toBe(false);

      const sidebarBtn = new FakeEl("BUTTON");
      const allowedBtn = new FakeEl("BUTTON");
      const detailBtn = new FakeEl("BUTTON");
      active = sidebarBtn;
      expect(canApplyLateFocus({ allowed: el => el === allowedBtn })).toBe(false);
      // Still on the element focused before navigation began -> allowed (UX4 Back to Settings/You).
      lateFocusOrigin.current = sidebarBtn;
      expect(canApplyLateFocus({ allowed: el => el === allowedBtn })).toBe(true);
      expect(canApplyLateFocus({ fromStart: false, allowed: el => el === allowedBtn })).toBe(false);
      // User moved focus to another control during wait -> refused.
      active = new FakeEl("BUTTON");
      expect(canApplyLateFocus({ allowed: el => el === allowedBtn })).toBe(false);
      // Detail pane is always blocked even if focus started there.
      lateFocusOrigin.current = detailBtn;
      active = detailBtn;
      expect(canApplyLateFocus({ blocked: el => el === detailBtn })).toBe(false);
      lateFocusOrigin.current = null;
      active = allowedBtn;
      expect(canApplyLateFocus({ allowed: el => el === allowedBtn })).toBe(true);

      // Sign-out clears pending late-focus flags and origin.
      lateFocusOrigin.current = sidebarBtn;
      pendingFocusChosen.value = true;
      pendingFocusListDetail.value = true;
      forget();
      expect(pendingFocusChosen.value).toBe(false);
      expect(pendingFocusListDetail.value).toBe(false);
      active = sidebarBtn;
      expect(canApplyLateFocus()).toBe(false);
    } finally {
      sheetOpen.value = null;
      finding.value = false;
      asking.value = null;
      restoreGlobals();
      if (prevHtml) Object.defineProperty(globalThis, "HTMLElement", prevHtml);
      else delete (globalThis as Record<string, unknown>).HTMLElement;
    }
  });
});
