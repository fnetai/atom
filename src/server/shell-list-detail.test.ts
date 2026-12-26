// Focused browser test for shared ListDetail additions: `sections`, `listBar`, and `renderHead`.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { chromeOf, openChrome, requireChromeInCi, type Page } from "./testing/chrome";

const chrome = chromeOf();
requireChromeInCi(chrome, "ListDetail: CI has no Chrome to check shared UI behavior with");

let server: ReturnType<typeof Bun.serve> | null = null;
let page: Page | null = null;
let bundleJs = "";
let origin = "";

describe("shared ListDetail extensions (sections, listBar, renderHead)", () => {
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
        { id: "a1", icon: <span>A</span>, title: "Alpha One", stateLine: "Ready", renderDetail: () => <p class="custom-body">Body A1</p> },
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

  test("desktop renders listBar, sections, renderHead, and navigates cleanly across section boundaries", async () => {
    if (page === null) return;
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await page.go(`${origin}/?mode=custom`);
    expect(await page.until(`document.querySelector(".demo-list-bar") !== null && document.querySelectorAll(".ld-list-section").length === 2`)).toBe(true);

    const initial = await page.evaluate<{
      barText: string;
      headings: string[];
      headText: string | null;
      defaultHeadPresent: boolean;
    }>(`({
      barText: document.querySelector(".demo-list-bar")?.textContent?.trim() ?? "",
      headings: [...document.querySelectorAll(".ld-list-section-title")].map(h => h.textContent?.trim() ?? ""),
      headText: document.querySelector(".custom-head")?.textContent?.trim() ?? null,
      defaultHeadPresent: document.querySelector(".ld-detail-head") !== null,
    })`);
    expect(initial).toEqual({
      barText: "Filter bar",
      headings: ["First group", "Second group"],
      headText: "Custom: Alpha One",
      defaultHeadPresent: false,
    });

    // Move from Alpha One -> Alpha Two -> Beta One across section boundary via ArrowDown
    await page.evaluate(`document.querySelector('[data-entry-id="a1"]').focus()`);
    await page.evaluate(`document.querySelector('[data-entry-id="a1"]').dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }))`);
    expect(await page.until(`document.querySelector(".custom-head")?.getAttribute("data-head-for") === "a2"`)).toBe(true);
    await page.evaluate(`document.querySelector('[data-entry-id="a2"]').dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }))`);
    expect(await page.until(`document.querySelector(".custom-head")?.getAttribute("data-head-for") === "b1"`)).toBe(true);
    // ArrowUp crosses back into section 1
    await page.evaluate(`document.querySelector('[data-entry-id="b1"]').dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }))`);
    expect(await page.until(`document.querySelector(".custom-head")?.getAttribute("data-head-for") === "a2"`)).toBe(true);
    // Home jumps to first item across sections, End jumps to last
    await page.evaluate(`document.querySelector('[data-entry-id="a2"]').dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }))`);
    expect(await page.until(`document.querySelector(".custom-head")?.getAttribute("data-head-for") === "b1"`)).toBe(true);
    await page.evaluate(`document.querySelector('[data-entry-id="b1"]').dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }))`);
    expect(await page.until(`document.querySelector(".custom-head")?.getAttribute("data-head-for") === "a1"`)).toBe(true);

    // Default head with omitted sentence renders title and no empty sentence element
    await page.go(`${origin}/?mode=default`);
    expect(await page.until(`document.querySelector(".ld-detail-title")?.textContent?.trim() === "Alpha One"`)).toBe(true);
    expect(await page.evaluate<boolean>(`document.querySelector(".ld-detail-sentence") === null`)).toBe(true);
  });

  test("phone renders listBar, sections, and custom renderHead in detail step", async () => {
    if (page === null) return;
    await page.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await page.go(`${origin}/?mode=custom`);
    expect(await page.until(`document.querySelector(".ld-phone-list-pane .demo-list-bar") !== null && document.querySelectorAll(".ld-list-section").length === 2`)).toBe(true);
    await page.evaluate(`document.querySelector('[data-entry-id="b1"]').click()`);
    expect(await page.until(`document.querySelector(".ld-phone-detail-pane .custom-head")?.textContent?.trim() === "Custom: Beta One"`)).toBe(true);
    expect(await page.evaluate<boolean>(`document.querySelector(".ld-detail-sentence") === null`)).toBe(true);
  });
});
