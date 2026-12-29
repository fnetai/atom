// Focused browser test for shared ListDetail additions: `sections`, `listBar`, and `renderHead`.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chromeOf, clickWhen, expectFocus, openChrome, requireChromeInCi, resize, type Page } from "./testing/chrome";

const chrome = chromeOf();
requireChromeInCi(chrome, "ListDetail: CI has no Chrome to check shared UI behavior with");

let server: ReturnType<typeof Bun.serve> | null = null;
let page: Page | null = null;
let bundleJs = "";
let bundleCss = "";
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
  const [rowSel, setRowSel] = useState<string | null>(new URLSearchParams(location.search).get("sel") ?? "r1");
  const [phoneStep, setPhoneStep] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<boolean>(false);
  const [loadMoreClicks, setLoadMoreClicks] = useState(0);
  const [refuseClicks, setRefuseClicks] = useState(0);
  const mode = new URLSearchParams(location.search).get("mode") ?? "custom";
  const isPhone = !sideBar.value;
  if (mode === "chevronlist") {
    return (
      <div class="shell wide">
        <main class="main" style={{ padding: "16px" }}>
          <ul class="list inset">
            <li class="row-item"><button type="button" class="row"><span class="row-text"><span class="row-title">First</span></span><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg></button></li>
            <li class="row-item"><button type="button" class="row"><span class="row-text"><span class="row-title">Second</span></span><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg></button></li>
          </ul>
        </main>
      </div>
    );
  }
  if (mode === "icongroup" || mode === "icongroupend") {
    const ic = <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" /></svg>;
    const entries = [
      {
        id: "g1",
        icon: ic,
        title: "Grouped Agent",
        scope: "2 waiting",
        stateLine: "Hide requests",
        expanded: true,
        onToggle: () => {},
        groupLabel: "Grouped Agent",
        trailingAction: <button type="button" class="demo-trailing-btn">Refuse all</button>,
        children: [
          { id: "c1", icon: ic, title: "Child One", stateLine: "Waiting", renderDetail: () => <p class="custom-body">Body C1</p> },
          { id: "c2", icon: ic, title: "Child Two", stateLine: "Waiting", renderDetail: () => <p class="custom-body">Body C2</p> },
        ],
        renderDetail: () => null,
      },
      ...(mode === "icongroupend" ? [] : [{ id: "s1", icon: ic, title: "Solo Row", stateLine: "Ready", renderDetail: () => <p class="custom-body">Body S1</p> }]),
    ];
    return (
      <div class="shell wide">
        <main class="main">
          <ListDetail placeId="demo-ig" placeTitle="Demo IG" entries={entries} selectedId={rowSel} onSelect={id => setRowSel(id)} onBackToList={() => {}} />
        </main>
      </div>
    );
  }
  if (mode === "rows" || mode === "plainrows") {
    const withIcons = mode === "rows";
    const entries = [0, 1, 2, 3].map(i => ({
      id: \`r\${i}\`,
      ...(withIcons ? { icon: <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" /></svg> } : {}),
      title: \`Row \${i}\`,
      stateLine: \`Detail \${i}\`,
      renderDetail: () => <p class="custom-body">Body R\${i}</p>,
    }));
    return (
      <div class={isPhone ? "shell narrow" : "shell wide"}>
        <main class="main">
          <ListDetail
            placeId="demo-rows"
            placeTitle="Demo rows"
            entries={entries}
            selectedId={isPhone ? phoneStep : rowSel}
            onSelect={id => {
              if (isPhone) setPhoneStep(id);
              else setRowSel(id);
            }}
            onBackToList={() => setPhoneStep(null)}
          />
        </main>
      </div>
    );
  }
  if (mode === "empty") {
    return (
      <div class={isPhone ? "shell narrow" : "shell wide"}>
        <main class="main">
          <ListDetail
            placeId="demo"
            placeTitle="Demo"
            entries={[]}
            empty={<p class="demo-whole-empty">Nothing here yet</p>}
            selectedId={null}
            onSelect={() => {}}
            onBackToList={() => {}}
          />
        </main>
      </div>
    );
  }
  if (mode === "extended") {
    const entries = [
      {
        id: "g1",
        icon: <span>G</span>,
        title: "Grouped Agent",
        scope: "4 waiting",
        stateLine: expanded ? "Hide requests" : "Show requests",
        expanded,
        onToggle: () => setExpanded(v => !v),
        groupLabel: "Grouped Agent",
        trailingAction: (
          <button type="button" class="demo-trailing-btn" onClick={() => setRefuseClicks(n => n + 1)}>
            Refuse all
          </button>
        ),
        children: [
          { id: "c1", title: "Child One", scope: "Child", stateLine: "Waiting", renderDetail: () => <p class="custom-body">Body C1</p> },
          { id: "c2", title: "Child Two", stateLine: "Waiting", renderDetail: () => <p class="custom-body">Body C2</p> },
        ],
        renderDetail: () => null,
      },
      {
        id: "s1",
        title: "Solo Row",
        scope: "Custom scope",
        stateLine: "Ready",
        renderDetail: () => <p class="custom-body">Body S1</p>,
      },
    ];
    const offPage = new URLSearchParams(location.search).get("offpage") === "1";
    const activeEntry = offPage
      ? { id: "off1", title: "Off-Page Entry", stateLine: "Loaded directly", renderDetail: () => <p class="custom-body">Body Off</p> }
      : null;
    return (
      <div class={isPhone ? "shell narrow" : "shell wide"}>
        <main class="main">
          <ListDetail
            placeId="demo"
            placeTitle="Demo"
            entries={entries}
            activeEntry={activeEntry}
            listFooter={<button type="button" class="demo-load-more" data-clicks={String(loadMoreClicks)} onClick={() => setLoadMoreClicks(n => n + 1)}>Load more</button>}
            selectedId={offPage ? "off1" : isPhone ? phoneStep : selected}
            onSelect={id => {
              if (isPhone) setPhoneStep(id);
              else setSelected(id);
            }}
            onBackToList={() => setPhoneStep(null)}
          />
          <span class="demo-refuse-clicks" hidden>{refuseClicks}</span>
        </main>
      </div>
    );
  }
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
    bundleCss = [
      "ui/tokens.css",
      "ui/base.css",
      "ui/components.css",
      "ui/split.css",
      "ui/list-detail.css",
      "views/shell.css",
    ]
      .map(rel => readFileSync(join(shellDir, rel), "utf8"))
      .join("\n");

    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/app.js") {
          return new Response(bundleJs, { headers: { "content-type": "text/javascript; charset=utf-8" } });
        }
        if (url.pathname === "/app.css") {
          return new Response(bundleCss, { headers: { "content-type": "text/css; charset=utf-8" } });
        }
        return new Response(
          `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`,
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

  test("UX4, UX7: empty whole pane, listFooter (wide + phone), arbitrary scope, collapsible group row, and off-page activeEntry", async () => {
    // 1) Whole-pane empty state when entries is empty.
    await page!.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await page!.go(`${origin}/?mode=empty`);
    expect(await page!.until(`document.querySelector(".ld-whole-pane .demo-whole-empty")?.textContent?.trim() === "Nothing here yet"`)).toBe(true);

    // 2) Wide extended mode: listFooter, arbitrary scope, group row mouse + keyboard toggle, trailingAction outside toggle button.
    await page!.go(`${origin}/?mode=extended`);
    expect(await page!.until(`document.querySelector(".ld-list-pane .demo-load-more") !== null && document.querySelector('[data-entry-id="g1"]') !== null`)).toBe(true);
    const meta = await page!.evaluate<{
      scopeText: string;
      nestedButtons: number;
      hasExpanded: string | null;
      childCount: number;
    }>(`(() => {
      const toggle = document.querySelector('[data-entry-id="g1"]');
      return {
        scopeText: document.querySelector('[data-entry-id="s1"] .ld-entry-scope')?.textContent?.trim() ?? "",
        nestedButtons: toggle ? toggle.querySelectorAll("button").length : -1,
        hasExpanded: toggle ? toggle.getAttribute("aria-expanded") : null,
        childCount: document.querySelectorAll(".ld-group-children [data-entry-id]").length,
      };
    })()`);
    expect(meta).toEqual({ scopeText: "Custom scope", nestedButtons: 0, hasExpanded: "false", childCount: 0 });

    // Footer click works on wide.
    await page!.evaluate(`document.querySelector(".ld-list-pane .demo-load-more").click()`);
    expect(await page!.until(`document.querySelector(".ld-list-pane .demo-load-more")?.getAttribute("data-clicks") === "1"`)).toBe(true);

    // Trailing action click fires independently without toggling group.
    await page!.evaluate(`document.querySelector(".ld-group-action .demo-trailing-btn").click()`);
    expect(await page!.until(`document.querySelector(".demo-refuse-clicks")?.textContent === "1"`)).toBe(true);
    expect(await page!.evaluate<string>(`document.querySelector('[data-entry-id="g1"]')?.getAttribute("aria-expanded") ?? ""`)).toBe("false");

    // Collapsed ArrowDown skips children and moves straight to s1.
    const sendKey = (key: string) =>
      page!.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true }))`);
    await page!.evaluate(`document.querySelector('[data-entry-id="g1"]').focus()`);
    await sendKey("ArrowDown");
    expect(await page!.until(`document.activeElement?.getAttribute("data-entry-id") === "s1"`)).toBe(true);

    // Mouse toggle expands group; ArrowDown moves into c1 -> c2 -> s1; Enter toggles collapsed again.
    await page!.evaluate(`document.querySelector('[data-entry-id="g1"]').click()`);
    expect(await page!.until(`document.querySelector('[data-entry-id="g1"]')?.getAttribute("aria-expanded") === "true" && document.querySelectorAll(".ld-group-children [data-entry-id]").length === 2`)).toBe(true);
    await page!.evaluate(`document.querySelector('[data-entry-id="g1"]').focus()`);
    await sendKey("ArrowDown");
    expect(await page!.until(`document.activeElement?.getAttribute("data-entry-id") === "c1"`)).toBe(true);
    await sendKey("ArrowDown");
    expect(await page!.until(`document.activeElement?.getAttribute("data-entry-id") === "c2"`)).toBe(true);
    await page!.evaluate(`document.querySelector('[data-entry-id="g1"]').focus()`);
    await sendKey("Enter");
    expect(await page!.until(`document.querySelector('[data-entry-id="g1"]')?.getAttribute("aria-expanded") === "false"`)).toBe(true);
    await sendKey("ArrowRight");
    expect(await page!.until(`document.querySelector('[data-entry-id="g1"]')?.getAttribute("aria-expanded") === "true"`)).toBe(true);

    // 3) Off-page activeEntry renders detail while keeping first list row Tab-reachable (tabindex="0").
    await page!.go(`${origin}/?mode=extended&offpage=1`);
    expect(await page!.until(`document.querySelector(".ld-detail-title")?.textContent?.trim() === "Off-Page Entry"`)).toBe(true);
    expect(await page!.evaluate<string>(`document.querySelector('[data-entry-id="g1"]')?.getAttribute("tabindex") ?? ""`)).toBe("0");

    // 4) Phone extended mode renders listFooter and group row cleanly.
    await resize(page!, { width: 390, height: 844, mobile: true }, `innerWidth === 390`);
    await page!.go(`${origin}/?mode=extended`);
    expect(await clickWhen(page!, `document.querySelector(".ld-phone-list-pane .demo-load-more")`)).toBe(true);
    expect(await page!.until(`document.querySelector(".ld-phone-list-pane .demo-load-more")?.getAttribute("data-clicks") === "1"`)).toBe(true);
    expect(await clickWhen(page!, `document.querySelector('[data-entry-id="g1"]')`)).toBe(true);
    expect(await page!.until(`document.querySelector('[data-entry-id="g1"]')?.getAttribute("aria-expanded") === "true"`)).toBe(true);
  }, 30_000);

  test("UX4, UX7: chosen row fills edge to edge square, hairlines align under words and hide beside chosen row, focus ring stays visible", async () => {
    await resize(page!, { width: 1280, height: 800, mobile: false }, `innerWidth === 1280`);

    // 1) Icon rows: r1 chosen (middle), check square edge-to-edge fill, hidden dividers above/below r1, inset divider on r3.
    await page!.go(`${origin}/?mode=rows&sel=r1`);
    expect(await page!.until(`document.querySelector('[data-entry-id="r1"][aria-current="page"]') !== null`)).toBe(true);
    const desk = await page!.evaluate<{
      radius: string;
      leftDiff: number;
      rightDiff: number;
      r1Before: string;
      r2Before: string;
      r3BeforeDisplay: string;
      r3BeforeHeight: string;
      r3BeforeTitleDiff: number;
      listBottomColor: string;
    }>(`(() => {
      const paneEl = document.querySelector(".ld-list-pane");
      const pane = paneEl.getBoundingClientRect();
      const innerLeft = pane.left + paneEl.clientLeft;
      const innerRight = innerLeft + paneEl.clientWidth;
      const list = document.querySelector(".ld-list");
      const items = [...list.querySelectorAll(":scope > li")];
      const r1 = items[1].querySelector(".ld-entry");
      const r1Rect = r1.getBoundingClientRect();
      const r3Before = getComputedStyle(items[3], "::before");
      const r3Title = items[3].querySelector(".ld-entry-title").getBoundingClientRect();
      const r3ItemRect = items[3].getBoundingClientRect();
      const beforeLeft = r3ItemRect.left + (parseFloat(r3Before.left) || 0);
      return {
        radius: getComputedStyle(r1).borderRadius,
        leftDiff: Math.abs(r1Rect.left - innerLeft),
        rightDiff: Math.abs(r1Rect.right - innerRight),
        r1Before: getComputedStyle(items[1], "::before").display,
        r2Before: getComputedStyle(items[2], "::before").display,
        r3BeforeDisplay: r3Before.display,
        r3BeforeHeight: r3Before.height,
        r3BeforeTitleDiff: Math.abs(beforeLeft - r3Title.left),
        listBottomColor: getComputedStyle(list).borderBottomColor,
      };
    })()`);
    expect(desk.radius).toBe("0px");
    expect(desk.leftDiff).toBeLessThanOrEqual(1);
    expect(desk.rightDiff).toBeLessThanOrEqual(1);
    expect(desk.r1Before).toBe("none");
    expect(desk.r2Before).toBe("none");
    expect(desk.r3BeforeDisplay).not.toBe("none");
    expect(desk.r3BeforeHeight).toBe("1px");
    expect(desk.r3BeforeTitleDiff).toBeLessThanOrEqual(1.5);
    expect(desk.listBottomColor).not.toBe("rgba(0, 0, 0, 0)");

    // 1b) Classic 15 px vertical scrollbar (Linux Chromium): chosen row ends at inner scrollport right edge.
    const classic = await page!.evaluate<{ sbWidth: number; leftDiff: number; rightDiff: number }>(`(() => {
      const style = document.createElement("style");
      style.id = "classic-sb-test";
      style.textContent = ".ld-list-pane { overflow-y: scroll !important; } .ld-list-pane::-webkit-scrollbar { width: 15px; } .ld-list-pane::-webkit-scrollbar-thumb { background: rgba(0, 0, 0, 0.3); }";
      document.head.appendChild(style);
      const paneEl = document.querySelector(".ld-list-pane");
      void paneEl.offsetWidth;
      const pane = paneEl.getBoundingClientRect();
      const csPane = getComputedStyle(paneEl);
      const bwL = parseFloat(csPane.borderLeftWidth) || 0;
      const bwR = parseFloat(csPane.borderRightWidth) || 0;
      const innerLeft = pane.left + paneEl.clientLeft;
      const innerRight = innerLeft + paneEl.clientWidth;
      const r1Rect = document.querySelector('[data-entry-id="r1"]').getBoundingClientRect();
      const sbWidth = paneEl.offsetWidth - paneEl.clientWidth - bwL - bwR;
      const leftDiff = Math.abs(r1Rect.left - innerLeft);
      const rightDiff = Math.abs(r1Rect.right - innerRight);
      style.remove();
      return { sbWidth, leftDiff, rightDiff };
    })()`);
    expect(classic.sbWidth).toBeGreaterThanOrEqual(12);
    expect(classic.leftDiff).toBeLessThanOrEqual(1);
    expect(classic.rightDiff).toBeLessThanOrEqual(1);

    // 2) Keyboard focus ring stays visible on chosen row, including in forced-colors.
    await page!.evaluate(`document.querySelector('[data-entry-id="r1"]').focus()`);
    await page!.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
    await page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
    expect(await page!.until(`document.activeElement?.getAttribute("data-entry-id") === "r2" && document.activeElement?.getAttribute("aria-current") === "page"`)).toBe(true);
    const ring = await page!.evaluate<{ style: string; width: string; offset: string }>(`(() => {
      const cs = getComputedStyle(document.activeElement);
      return { style: cs.outlineStyle, width: cs.outlineWidth, offset: cs.outlineOffset };
    })()`);
    expect(ring).toEqual({ style: "solid", width: "3px", offset: "-3px" });

    await page!.send("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" }] });
    try {
      const fcRing = await page!.evaluate<{ style: string; width: string }>(`(() => {
        const cs = getComputedStyle(document.activeElement);
        return { style: cs.outlineStyle, width: cs.outlineWidth };
      })()`);
      expect(fcRing).toEqual({ style: "solid", width: "3px" });
    } finally {
      await page!.send("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "none" }] });
    }

    // 3) Last row chosen hides list's bottom hairline without shifting height.
    await page!.go(`${origin}/?mode=rows&sel=r3`);
    expect(await page!.until(`document.querySelector('[data-entry-id="r3"][aria-current="page"]') !== null`)).toBe(true);
    expect(await page!.evaluate<string>(`getComputedStyle(document.querySelector(".ld-list")).borderBottomColor`)).toBe("rgba(0, 0, 0, 0)");

    // 4) Plain rows (no icons): hairline aligns with title text at --space-4.
    await page!.go(`${origin}/?mode=plainrows&sel=r0`);
    expect(await page!.until(`document.querySelector('[data-entry-id="r0"][aria-current="page"]') !== null`)).toBe(true);
    const plainDiff = await page!.evaluate<number>(`(() => {
      const items = [...document.querySelectorAll(".ld-list > li")];
      const before = getComputedStyle(items[2], "::before");
      const title = items[2].querySelector(".ld-entry-title").getBoundingClientRect();
      const itemRect = items[2].getBoundingClientRect();
      return Math.abs(itemRect.left + (parseFloat(before.left) || 0) - title.left);
    })()`);
    expect(plainDiff).toBeLessThanOrEqual(1.5);

    // 5) Phone rows: no borderTop, hairline via ::before aligned under words.
    await resize(page!, { width: 390, height: 844, mobile: true }, `innerWidth === 390`);
    await page!.go(`${origin}/?mode=rows`);
    expect(await page!.until(`document.querySelectorAll(".ld-phone-item").length === 4`)).toBe(true);
    const phoneRow = await page!.evaluate<{ borderTop: string; beforeBorderTop: string; beforeBg: string; titleDiff: number }>(`(() => {
      const items = [...document.querySelectorAll(".ld-phone-item")];
      const cs = getComputedStyle(items[1]);
      const before = getComputedStyle(items[1], "::before");
      const title = items[1].querySelector(".ld-entry-title").getBoundingClientRect();
      const itemRect = items[1].getBoundingClientRect();
      return {
        borderTop: cs.borderTopWidth,
        beforeBorderTop: before.borderTopWidth,
        beforeBg: before.backgroundColor,
        titleDiff: Math.abs(itemRect.left + (parseFloat(before.left) || 0) - title.left),
      };
    })()`);
    expect(phoneRow.borderTop).toBe("0px");
    expect(phoneRow.beforeBorderTop).toBe("1px");
    expect(phoneRow.beforeBg).toBe("rgba(0, 0, 0, 0)");
    expect(phoneRow.titleDiff).toBeLessThanOrEqual(1.5);

    // 6) Forced colors + dark: chosen ListDetail row uses SelectedItem background and SelectedItemText foreground/ring.
    await resize(page!, { width: 1280, height: 800, mobile: false }, `innerWidth === 1280`);
    await page!.go(`${origin}/?mode=rows&sel=r1`);
    expect(await page!.until(`document.querySelector('[data-entry-id="r1"][aria-current="page"]') !== null`)).toBe(true);
    await page!.evaluate(`document.querySelector('[data-entry-id="r1"]').focus()`);
    await page!.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: "dark" },
        { name: "forced-colors", value: "active" },
      ],
    });
    try {
      const fc = await page!.evaluate<{
        expectedBg: string; expectedFg: string; bg: string; fg: string; titleFg: string; stateFg: string; iconFg: string; outlineFg: string;
        dividerBorderTop: string; dividerBg: string;
      }>(`(() => {
        const probe = document.createElement("span");
        probe.style.cssText = "forced-color-adjust:none;background:SelectedItem;color:SelectedItemText";
        document.body.append(probe);
        const exp = getComputedStyle(probe);
        const expectedBg = exp.backgroundColor;
        const expectedFg = exp.color;
        probe.remove();
        const row = document.querySelector('[data-entry-id="r1"][aria-current="page"]');
        const cs = getComputedStyle(row);
        const div = getComputedStyle(document.querySelectorAll(".ld-list > li")[3], "::before");
        return {
          expectedBg, expectedFg,
          bg: cs.backgroundColor,
          fg: cs.color,
          titleFg: getComputedStyle(row.querySelector(".ld-entry-title")).color,
          stateFg: getComputedStyle(row.querySelector(".ld-entry-state")).color,
          iconFg: getComputedStyle(row.querySelector(".ld-entry-icon")).color,
          outlineFg: cs.outlineColor,
          dividerBorderTop: div.borderTopWidth,
          dividerBg: div.backgroundColor,
        };
      })()`);
      expect(fc.bg).toBe(fc.expectedBg);
      expect(fc.fg).toBe(fc.expectedFg);
      expect(fc.titleFg).toBe(fc.expectedFg);
      expect(fc.stateFg).toBe(fc.expectedFg);
      expect(fc.iconFg).toBe(fc.expectedFg);
      expect(fc.outlineFg).toBe(fc.expectedFg);
      expect(fc.dividerBorderTop).toBe("1px");
      expect(fc.dividerBg).toBe("rgba(0, 0, 0, 0)");
    } finally {
      await page!.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: "light" },
          { name: "forced-colors", value: "none" },
        ],
      });
    }

    // 7) Open group with icons: child divider aligns under child words; last child chosen hides lines on both sides.
    await page!.go(`${origin}/?mode=icongroup&sel=c2`);
    expect(await page!.until(`document.querySelector('[data-entry-id="c2"][aria-current="page"]') !== null`)).toBe(true);
    const grp = await page!.evaluate<{ c2Before: string; soloBefore: string }>(`(() => {
      const children = [...document.querySelectorAll(".ld-list.ld-group-children > li")];
      const solo = document.querySelector(".ld-list > li:has(> [data-entry-id='s1'])");
      return {
        c2Before: getComputedStyle(children[1], "::before").display,
        soloBefore: getComputedStyle(solo, "::before").display,
      };
    })()`);
    expect(grp.c2Before).toBe("none");
    expect(grp.soloBefore).toBe("none");
    await page!.go(`${origin}/?mode=icongroupend&sel=c2`);
    expect(await page!.until(`document.querySelector('[data-entry-id="c2"][aria-current="page"]') !== null`)).toBe(true);
    const outerBottom = await page!.evaluate<string>(`getComputedStyle(document.querySelector(".ld-list:not(.ld-group-children)")).borderBottomColor`);
    expect(outerBottom).toBe("rgba(0, 0, 0, 0)");
    await page!.go(`${origin}/?mode=icongroup&sel=s1`);
    expect(await page!.until(`document.querySelector('[data-entry-id="s1"][aria-current="page"]') !== null`)).toBe(true);
    const childLineDiff = await page!.evaluate<number>(`(() => {
      const c2Item = document.querySelectorAll(".ld-list.ld-group-children > li")[1];
      const before = getComputedStyle(c2Item, "::before");
      const title = c2Item.querySelector(".ld-entry-title").getBoundingClientRect();
      return Math.abs(c2Item.getBoundingClientRect().left + (parseFloat(before.left) || 0) - title.left);
    })()`);
    expect(childLineDiff).toBeLessThanOrEqual(1.5);

    // 8) Chevron-only List Row: hairline aligns under words (not shifted by trailing chevron) and uses border-top.
    await page!.go(`${origin}/?mode=chevronlist`);
    expect(await page!.until(`document.querySelectorAll(".row-item").length === 2`)).toBe(true);
    const chev = await page!.evaluate<{ diff: number; borderTop: string; bg: string }>(`(() => {
      const second = document.querySelectorAll(".row-item")[1];
      const before = getComputedStyle(second, "::before");
      const title = second.querySelector(".row-title").getBoundingClientRect();
      return {
        diff: Math.abs(second.getBoundingClientRect().left + (parseFloat(before.left) || 0) - title.left),
        borderTop: before.borderTopWidth,
        bg: before.backgroundColor,
      };
    })()`);
    expect(chev.diff).toBeLessThanOrEqual(1.5);
    expect(chev.borderTop).toBe("1px");
    expect(chev.bg).toBe("rgba(0, 0, 0, 0)");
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
      pendingFocusChosen: { value: object | false };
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
      pendingFocusChosen.value = {};
      pendingFocusListDetail.value = true;
      forget();
      expect<object | boolean>(pendingFocusChosen.value).toBe(false);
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
