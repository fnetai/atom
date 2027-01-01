// SM5b, SC7, SR9, SR11, UX9, MK13: unit and real-Chrome E2E tests for ⌘K "Close in meaning".

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import {
  MEANING_DEBOUNCE_MS,
  MEANING_MAX_ROWS,
  MEANING_TIMEOUT_MS,
  MEANING_WAITING_TEXT,
  meaningAnnouncement,
  pickMeaningHits,
  singleLinePassage,
  type QueryPassageHit,
} from "../shell/find-meaning";
import type { Asker } from "./asker";
import type { Log } from "./serve";
import { askerOf } from "./signin/who";
import { start, type Started } from "./start";
import { standingAskers } from "./testing/askers";
import { chromeOf, openChrome, pressFindKey, requireChromeInCi, type Page } from "./testing/chrome";
import { testSettings } from "./testing/settings";

function hit(overrides: Partial<QueryPassageHit> & { id: string }): QueryPassageHit {
  return {
    path: ["u", overrides.id],
    names: ["My Atoms", overrides.name ?? overrides.id],
    name: overrides.name ?? `${overrides.id}.md`,
    type: "atom.file.markdown",
    heading: "",
    text: "Sample passage text.",
    sure: "high",
    found_by: "meaning",
    ...overrides,
  };
}

describe("find-meaning pure helpers (SM5b)", () => {
  test("pickMeaningHits enforces status, certainty, found_by, dedupe, and 5-row cap", () => {
    const wordIds = new Set(["w1", "w2"]);
    const raw = [
      hit({ id: "w1", sure: "high", found_by: "both" }),
      hit({ id: "wOnly", sure: "high", found_by: "words" }),
      hit({ id: "low1", sure: "low", found_by: "meaning" }),
      hit({ id: "m1", sure: "high", found_by: "meaning", text: "first m1" }),
      hit({ id: "m1", sure: "middling", found_by: "meaning", text: "second m1" }),
      hit({ id: "m2", sure: "middling", found_by: "question" }),
      hit({ id: "m3", sure: "middling", found_by: "both" }),
      hit({ id: "m4", sure: "high", found_by: "meaning" }),
      hit({ id: "m5", sure: "middling", found_by: "meaning" }),
      hit({ id: "m6", sure: "high", found_by: "meaning" }),
    ];

    expect(pickMeaningHits({ meaning: "off", calibrated: true, passages: raw }, wordIds)).toEqual([]);
    expect(pickMeaningHits({ meaning: "unavailable", calibrated: true, passages: raw }, wordIds)).toEqual([]);
    expect(pickMeaningHits({ meaning: "on", calibrated: false, passages: raw }, wordIds)).toEqual([]);
    expect(pickMeaningHits({ meaning: "on", passages: raw }, wordIds)).toEqual([]);
    expect(pickMeaningHits(null, wordIds)).toEqual([]);

    const picked = pickMeaningHits({ meaning: "on", calibrated: true, passages: raw }, wordIds);
    expect(picked.map(p => p.id)).toEqual(["m1", "m2", "m3", "m4", "m5"]);
    expect(picked[0]?.text).toBe("first m1");
    expect(picked.length).toBe(MEANING_MAX_ROWS);

    const catching = pickMeaningHits({ meaning: "catching_up", calibrated: true, passages: raw }, wordIds);
    expect(catching.map(p => p.id)).toEqual(["m1", "m2", "m3", "m4", "m5"]);
  });

  test("singleLinePassage, meaningAnnouncement, and timing constants match SM5b", () => {
    expect(singleLinePassage("  first line\n\tsecond   line\r\nthird  ")).toBe("first line second line third");
    expect(meaningAnnouncement(3)).toBe("3 more, close in meaning.");
    expect(MEANING_DEBOUNCE_MS).toBe(500);
    expect(MEANING_TIMEOUT_MS).toBe(5_000);
  });
});

const chrome = chromeOf();
requireChromeInCi(chrome, "SM5b: CI has no Chrome to check ⌘K Close in meaning with");
const log: Log = { info: () => {}, error: () => {} };

describe.skipIf(chrome === null)("⌘K Close in meaning (real Chrome, SM5b, SC7, MK13)", () => {
  let atom: Started | undefined;
  let page: Page | undefined;
  let origin = "";
  const ids: Record<string, Id> = {};

  const tested = async (req: Request): Promise<Asker> => {
    if (req.headers.get("authorization") !== null) return askerOf(atom!.gate, req);
    return { user: (await atom!.kernel.byUrn("user/root"))!.id, how: "session", session: "fm-session" };
  };

  beforeAll(async () => {
    if (chrome === null) return;
    atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, {
      askedBy: standingAskers(() => atom!.kernel, tested),
      askedOnHost: tested as unknown as (req: Request) => Asker,
    });
    origin = `http://localhost:${atom.port}`;
    const kernel = atom.kernel;
    const rootId = (await kernel.byUrn("user/root"))!.id;
    const mine = (await kernel.child((await kernel.byUrn("userdirs"))!.id, rootId))!.id;
    ids.mine = mine;

    await kernel.transaction(async tx => {
      ids.ops = (await tx.create({ parent_id: mine, doc: { name: "Ops", type: "atom.folder" } })).id;
      ids.handbook = (await tx.create({ parent_id: mine, doc: { name: "Handbook", type: "atom.folder" } })).id;
      ids.drills = (
        await tx.create({
          parent_id: ids.ops,
          doc: { name: "Backup drills.md", type: "atom.file.markdown", text: "Quarterly restore check." },
        })
      ).id;
      ids.schedule = (
        await tx.create({
          parent_id: ids.ops,
          doc: { name: "Backup schedule.md", type: "atom.file.markdown", text: "Every Sunday at 02:00 UTC." },
        })
      ).id;
      ids.other = (
        await tx.create({
          parent_id: ids.handbook,
          doc: { name: "Backup handbook.md", type: "atom.file.markdown", text: "Backup notes for new hires." },
        })
      ).id;
      ids.dr = (
        await tx.create({
          parent_id: ids.ops,
          doc: { name: "Disaster recovery.md", type: "atom.file.markdown", text: "If the primary machine dies, spin up a fresh host." },
        })
      ).id;
    });

    page = await openChrome(chrome);
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  }, 60_000);

  afterAll(async () => {
    try {
      await page?.close();
    } finally {
      await atom?.stop();
    }
  });

  async function installAskSpy(p: Page): Promise<void> {
    await p.evaluate(`(() => {
      const real = window.fetch.bind(window);
      window.__askSpy = {
        calls: [],
        statusCalls: 0,
        statusOk: true,
        enabled: true,
        disclosure: "local_ollama",
        mode: "off",
        hold: false,
        release: null,
        status: 200,
        payloads: null,
        hang: false,
      };
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/api/v1/system/meaning")) {
          window.__askSpy.statusCalls++;
          if (!window.__askSpy.statusOk) {
            return new Response(JSON.stringify({ error: "store.failed" }), { status: 500, headers: { "content-type": "application/json" } });
          }
          return new Response(
            JSON.stringify({ enabled: window.__askSpy.enabled, disclosure: window.__askSpy.disclosure, notice_pending: false }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/api/v1/query")) {
          const entry = { at: performance.now(), body: init?.body ? JSON.parse(init.body) : null, aborted: false };
          window.__askSpy.calls.push(entry);
          const signal = init?.signal;
          signal?.addEventListener("abort", () => { entry.aborted = true; }, { once: true });
          const cfg = window.__askSpy;
          if (cfg.hang) {
            return new Promise((_, reject) => {
              signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
            });
          }
          if (cfg.hold) {
            await new Promise((resolve, reject) => {
              cfg.release = resolve;
              signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
            });
            cfg.release = null;
          }
          if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
          if (cfg.status !== 200) {
            return new Response(JSON.stringify({ error: "search.too_many" }), { status: cfg.status, headers: { "content-type": "application/json" } });
          }
          const body = cfg.payloads ?? { passages: [], meaning: cfg.mode, calibrated: true, more: false, nothing_sure: true };
          return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
        }
        return real(input, init);
      };
    })()`);
  }

  async function openFind(p: Page): Promise<void> {
    await p.evaluate(`document.querySelector(".side-search").click()`);
    expect(await p.until(`document.querySelector(".find-input") !== null`)).toBe(true);
  }

  async function closeFind(p: Page): Promise<void> {
    await p.evaluate(`document.querySelector(".find-bar .button.quiet").click()`);
    expect(await p.until(`document.querySelector(".find-box") === null`)).toBe(true);
  }

  async function setInput(p: Page, value: string): Promise<void> {
    await p.evaluate(`(() => {
      const el = document.querySelector(".find-input");
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
  }

  test("State 1: rapid typing sends 0 ask calls; word hits stay focused & unmoved; dedupe, 5-row cap, plain single-line text, announcement once", async () => {
    await page!.go(origin);
    expect(await page!.until(`document.querySelector(".side-search") !== null`)).toBe(true);
    await installAskSpy(page!);

    await openFind(page!);
    // Type rapidly across 3 keys inside the 500 ms debounce window and verify zero /api/v1/query calls fire.
    await setInput(page!, "b");
    // timer-wait: confirm rapid keystroke inside 500 ms debounce does not fire /api/v1/query
    await Bun.sleep(150);
    await setInput(page!, "ba");
    // timer-wait: confirm rapid keystroke inside 500 ms debounce does not fire /api/v1/query
    await Bun.sleep(150);
    await setInput(page!, "back");
    // timer-wait: confirm rapid keystroke inside 500 ms debounce does not fire /api/v1/query
    await Bun.sleep(150);
    expect(await page!.evaluate<number>(`window.__askSpy.calls.length`)).toBe(0);

    await page!.evaluate(`(() => {
      window.__askSpy.hold = true;
      window.__askSpy.payloads = {
        meaning: "on",
        calibrated: true,
        more: false,
        nothing_sure: false,
        passages: [
          { id: ${JSON.stringify(ids.drills)}, path: [${JSON.stringify(ids.mine)}, ${JSON.stringify(ids.ops)}, ${JSON.stringify(ids.drills)}], names: ["My Atoms", "Ops", "Backup drills.md"], name: "Backup drills.md", type: "atom.file.markdown", heading: "", text: "Dup should vanish.", score: 0.99, sure: "high", found_by: "both" },
          { id: "w-only", path: [${JSON.stringify(ids.mine)}, ${JSON.stringify(ids.ops)}, "w-only"], names: ["My Atoms", "Ops", "Words only.md"], name: "Words only.md", type: "atom.file.markdown", heading: "", text: "Words only should vanish.", score: null, sure: "high", found_by: "words" },
          { id: "m-1", path: [${JSON.stringify(ids.mine)}, ${JSON.stringify(ids.ops)}, "m-1"], names: ["My Atoms", "Ops", "Disaster recovery.md"], name: "Disaster recovery.md", type: "atom.file.markdown", heading: "", text: "If the primary machine dies,\\nspin up a fresh host <b>no html</b> \\u202eoverride.", score: 0.88, sure: "high", found_by: "meaning" },
          { id: "m-1", path: [${JSON.stringify(ids.mine)}, ${JSON.stringify(ids.ops)}, "m-1"], names: ["My Atoms", "Ops", "Disaster recovery.md"], name: "Disaster recovery.md", type: "atom.file.markdown", heading: "", text: "Second passage of same atom.", score: 0.81, sure: "middling", found_by: "meaning" },
          { id: "m-2", path: [${JSON.stringify(ids.mine)}, ${JSON.stringify(ids.ops)}, "m-2"], names: ["My Atoms", "Ops", "Server migration notes.md"], name: "Server migration notes.md", type: "atom.file.markdown", heading: "", text: "Export the store archive and verify every checksum.", score: 0.77, sure: "middling", found_by: "question" },
          { id: "m-3", path: [${JSON.stringify(ids.mine)}, ${JSON.stringify(ids.ops)}, "m-3"], names: ["My Atoms", "Ops", "Laptop replacement checklist.md"], name: "Laptop replacement checklist.md", type: "atom.file.markdown", heading: "", text: "Save local keys and recovery codes before wiping.", score: 0.72, sure: "middling", found_by: "meaning" },
          { id: "m-4", path: [${JSON.stringify(ids.mine)}, ${JSON.stringify(ids.ops)}, "m-4"], names: ["My Atoms", "Ops", "Offsite tape vault.md"], name: "Offsite tape vault.md", type: "atom.file.markdown", heading: "", text: "Rotated weekly to a locked shelf.", score: 0.70, sure: "middling", found_by: "meaning" },
          { id: "m-5", path: [${JSON.stringify(ids.mine)}, ${JSON.stringify(ids.ops)}, "m-5"], names: ["My Atoms", "Ops", "Runbook failover.md"], name: "Runbook failover.md", type: "atom.file.markdown", heading: "", text: "DNS switch steps and rollback checks.", score: 0.69, sure: "middling", found_by: "meaning" },
          { id: "m-6", path: [${JSON.stringify(ids.mine)}, ${JSON.stringify(ids.ops)}, "m-6"], names: ["My Atoms", "Ops", "Over cap.md"], name: "Over cap.md", type: "atom.file.markdown", heading: "", text: "Must not show.", score: 0.65, sure: "middling", found_by: "meaning" },
          { id: "m-low", path: [${JSON.stringify(ids.mine)}, ${JSON.stringify(ids.ops)}, "m-low"], names: ["My Atoms", "Ops", "Weak hit.md"], name: "Weak hit.md", type: "atom.file.markdown", heading: "", text: "Too weak.", score: 0.21, sure: "low", found_by: "meaning" }
        ]
      };
    })()`);

    await setInput(page!, "backup");
    expect(await page!.until(`document.querySelectorAll('[aria-labelledby="find-group-atoms"] .row.option').length === 3`)).toBe(true);

    // Move selection with ArrowDown onto the second word hit and capture scrollTop before meaning arrives.
    await page!.evaluate(`document.querySelector(".find-input").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }))`);
    const before = await page!.evaluate<{ active: string; top: number }>(`({
      active: document.querySelector(".find-input").getAttribute("aria-activedescendant"),
      top: document.querySelector(".find-body").scrollTop,
    })`);

    // Wait until /api/v1/query arrives (held), verify no waiting spinner while word hits exist, then release.
    expect(await page!.until(`window.__askSpy.release !== null`)).toBe(true);
    expect(await page!.evaluate<boolean>(`document.querySelector(".find-box .waiting") === null`)).toBe(true);
    await page!.evaluate(`window.__askSpy.hold = false; window.__askSpy.release?.();`);

    expect(await page!.until(`document.querySelector('[aria-labelledby="find-group-meaning"]') !== null`)).toBe(true);
    const state = await page!.evaluate<any>(`(() => {
      const meaningItems = [...document.querySelectorAll('[aria-labelledby="find-group-meaning"] .row-item[role="option"]')];
      const statuses = [...document.querySelectorAll('[role="status"]')].map(e => e.textContent);
      const firstPassage = meaningItems[0]?.querySelector('.find-meaning-passage');
      return {
        heading: document.querySelector('#find-group-meaning')?.textContent?.trim(),
        count: meaningItems.length,
        ids: meaningItems.map(r => r.id),
        marks: document.querySelectorAll('[aria-labelledby="find-group-meaning"] mark').length,
        htmlB: document.querySelectorAll('[aria-labelledby="find-group-meaning"] b').length,
        text0: firstPassage?.textContent ?? "",
        whiteSpace: firstPassage ? getComputedStyle(firstPassage).whiteSpace : "",
        active: document.querySelector(".find-input").getAttribute("aria-activedescendant"),
        top: document.querySelector(".find-body").scrollTop,
        statuses,
        hasWaiting: document.querySelector(".find-box .waiting") !== null,
      };
    })()`);

    expect(state.heading).toBe("Close in meaning");
    expect(state.count).toBe(5);
    expect(state.ids).toEqual([
      "find-opt-atom:m-1",
      "find-opt-atom:m-2",
      "find-opt-atom:m-3",
      "find-opt-atom:m-4",
      "find-opt-atom:m-5",
    ]);
    expect(state.marks).toBe(0);
    expect(state.htmlB).toBe(0);
    expect(state.text0).toContain("<b>no html</b>");
    expect(state.text0).not.toContain("\n");
    expect(state.text0).not.toContain("\u202e");
    expect(state.whiteSpace).toBe("nowrap");
    expect(state.active).toBe(before.active);
    expect(state.top).toBe(before.top);
    expect(state.hasWaiting).toBe(false);
    expect(await page!.until(`[...document.querySelectorAll('[role="status"]')].some(e => e.textContent === "5 more, close in meaning.")`)).toBe(true);
    await closeFind(page!);
  }, 30_000);

  test("State 2 & 3: waiting text, auto-select, off cache, '>', catching_up, uncalibrated, 429, and 5 s timeout", async () => {
    await page!.go(origin);
    expect(await page!.until(`document.querySelector(".side-search") !== null`)).toBe(true);
    await installAskSpy(page!);

    await openFind(page!);
    await page!.evaluate(`(() => {
      window.__askSpy.hold = true;
      window.__askSpy.payloads = {
        meaning: "on",
        calibrated: true,
        more: false,
        nothing_sure: false,
        passages: [
          { id: "rm-1", path: [${JSON.stringify(ids.mine)}, ${JSON.stringify(ids.ops)}, "rm-1"], names: ["My Atoms", "Ops", "Work from home policy.md"], name: "Work from home policy.md", type: "atom.file.markdown", heading: "", text: "Employees may spend up to six weeks overseas each year.", score: 0.85, sure: "high", found_by: "meaning" }
        ]
      };
    })()`);

    // Words find nothing -> quiet waiting line while meaning is coming.
    await setInput(page!, "working remotely from abroad");
    expect(await page!.until(`document.querySelector(".empty")?.textContent === ${JSON.stringify(MEANING_WAITING_TEXT)}`)).toBe(true);
    expect(await page!.until(`window.__askSpy.release !== null`)).toBe(true);
    expect(await page!.evaluate<string>(`document.querySelector(".empty")?.textContent ?? ""`)).toBe(MEANING_WAITING_TEXT);
    await page!.evaluate(`window.__askSpy.hold = false; window.__askSpy.release?.();`);

    // Meaning arrives -> first meaning row selected and My Atoms › Ops rendered via `names`.
    expect(await page!.until(`document.querySelector('[aria-labelledby="find-group-meaning"] .row.option') !== null`)).toBe(true);
    const chosen = await page!.evaluate<{ active: string; detail: string }>(`({
      active: document.querySelector(".find-input").getAttribute("aria-activedescendant"),
      detail: document.querySelector('[aria-labelledby="find-group-meaning"] .row.option .row-detail')?.textContent ?? "",
    })`);
    expect(chosen.active).toBe("find-opt-atom:rm-1");
    expect(chosen.detail).toContain("My Atoms › Ops");

    // catching_up shows no banner or status text while still rendering valid high/middling meaning hits.
    await page!.evaluate(`window.__askSpy.payloads = {
      meaning: "catching_up",
      calibrated: true,
      more: false,
      nothing_sure: false,
      passages: [
        { id: "cu-1", path: [${JSON.stringify(ids.mine)}, ${JSON.stringify(ids.ops)}, "cu-1"], names: ["My Atoms", "Ops", "Index note.md"], name: "Index note.md", type: "atom.file.markdown", heading: "", text: "Available while other notes finish.", score: 0.82, sure: "middling", found_by: "meaning" }
      ]
    }`);
    await setInput(page!, "zzzzcatchingupquery");
    expect(await page!.until(`document.querySelector('#find-opt-atom\\\\:cu-1') !== null`)).toBe(true);
    const catchingText = await page!.evaluate<string>(`document.querySelector(".find-box").textContent ?? ""`);
    expect(catchingText.toLowerCase()).not.toContain("catching");
    expect(await page!.evaluate<boolean>(`document.querySelector(".banner") === null`)).toBe(true);

    // Uncalibrated model (`calibrated: false`) hides "Close in meaning" even if a meaning hit claims middling.
    await page!.evaluate(`(() => {
      window.__askSpy.hold = false;
      window.__askSpy.payloads = {
        meaning: "on",
        calibrated: false,
        more: false,
        nothing_sure: false,
        passages: [
          { id: "uc-w", path: [${JSON.stringify(ids.mine)}, ${JSON.stringify(ids.ops)}, "uc-w"], names: ["My Atoms", "Ops", "Exact.md"], name: "Exact.md", type: "atom.file.markdown", heading: "", text: "Words only.", score: null, sure: "high", found_by: "words" },
          { id: "uc-m", path: [${JSON.stringify(ids.mine)}, ${JSON.stringify(ids.ops)}, "uc-m"], names: ["My Atoms", "Ops", "Uncalibrated.md"], name: "Uncalibrated.md", type: "atom.file.markdown", heading: "", text: "Uncalibrated meaning hit.", score: 0.91, sure: "middling", found_by: "meaning" }
        ]
      };
    })()`);
    await setInput(page!, "zzzzuncalibrated");
    expect(await page!.until(`document.querySelector(".empty")?.textContent?.includes("Nothing matches")`)).toBe(true);
    expect(await page!.evaluate<boolean>(`document.querySelector('#find-group-meaning') === null`)).toBe(true);

    // Command mode `>` sends zero ask requests.
    const askBeforeCmd = await page!.evaluate<number>(`window.__askSpy.calls.length`);
    await setInput(page!, ">new");
    // timer-wait: past the 500 ms guard
    await Bun.sleep(650);
    expect(await page!.evaluate<number>(`window.__askSpy.calls.length`)).toBe(askBeforeCmd);

    // 429 stays silent and falls back to Nothing matches.
    await page!.evaluate(`(() => { window.__askSpy.status = 429; window.__askSpy.payloads = null; })()`);
    await setInput(page!, "zzzzratelimited");
    expect(await page!.until(`document.querySelector(".empty")?.textContent?.includes("Nothing matches")`)).toBe(true);
    expect(await page!.evaluate<boolean>(`document.querySelector(".banner") === null`)).toBe(true);

    // 5 s timeout aborts slow /api/v1/query silently and switches waiting line to Nothing matches.
    await page!.evaluate(`(() => { window.__askSpy.status = 200; window.__askSpy.hang = true; window.__askSpy.payloads = null; })()`);
    await setInput(page!, "zzzzslowtimeout");
    expect(await page!.until(`document.querySelector(".empty")?.textContent === ${JSON.stringify(MEANING_WAITING_TEXT)}`)).toBe(true);
    expect(await page!.until(`document.querySelector(".empty")?.textContent?.includes("Nothing matches")`, 7500)).toBe(true);
    expect(await page!.evaluate<boolean>(`window.__askSpy.calls.at(-1)?.aborted === true`)).toBe(true);
    expect(await page!.evaluate<boolean>(`document.querySelector(".banner") === null`)).toBe(true);

    // Meaning `off` returned mid-dialog suppresses further /ask calls until reopened (on -> off).
    const beforeOff = await page!.evaluate<number>(`window.__askSpy.calls.length`);
    await page!.evaluate(`(() => { window.__askSpy.hang = false; window.__askSpy.mode = "off"; window.__askSpy.payloads = null; })()`);
    await setInput(page!, "zzzzofffirst");
    expect(await page!.until(`window.__askSpy.calls.length === ${beforeOff + 1} && document.querySelector(".empty")?.textContent?.includes("Nothing matches")`)).toBe(true);
    const afterFirstOff = await page!.evaluate<number>(`window.__askSpy.calls.length`);
    await setInput(page!, "zzzzoffsecond");
    // timer-wait: past the 500 ms guard
    await Bun.sleep(650);
    expect(await page!.evaluate<number>(`window.__askSpy.calls.length`)).toBe(afterFirstOff);

    // Closing and reopening ⌘K refreshes meaningStatus passively (picks up enabled: true again).
    await closeFind(page!);
    await openFind(page!);
    expect(await page!.until(`window.__askSpy.statusCalls >= 2`)).toBe(true);
    await setInput(page!, "zzzzoffreopened");
    expect(await page!.until(`window.__askSpy.calls.length > ${afterFirstOff}`)).toBe(true);
    await closeFind(page!);
  }, 30_000);

  test("meaningStatus off sends 0 ask calls with no waiting sentence; off -> on refresh works; status failed asks silently", async () => {
    await page!.go(origin);
    expect(await page!.until(`document.querySelector(".side-search") !== null`)).toBe(true);
    await installAskSpy(page!);

    // 1. Known off + no word hit -> 0 /api/v1/query calls and waiting sentence never appears.
    await page!.evaluate(`(() => { window.__askSpy.enabled = false; window.__askSpy.disclosure = "off"; window.__askSpy.statusOk = true; })()`);
    const statusBefore1 = await page!.evaluate<number>(`window.__askSpy.statusCalls`);
    await openFind(page!);
    expect(await page!.until(`window.__askSpy.statusCalls > ${statusBefore1}`)).toBe(true);
    await page!.evaluate(`(() => {
      window.__sawMeaningWait = false;
      window.__waitObs = new MutationObserver(() => {
        if (document.body.textContent?.includes(${JSON.stringify(MEANING_WAITING_TEXT)})) window.__sawMeaningWait = true;
      });
      window.__waitObs.observe(document.body, { childList: true, subtree: true, characterData: true });
    })()`);
    await setInput(page!, "zzzzknownoffquery");
    expect(await page!.until(`document.querySelector(".empty")?.textContent?.includes("Nothing matches")`)).toBe(true);
    // timer-wait: past the 500 ms guard
    await Bun.sleep(650);
    expect(await page!.evaluate<number>(`window.__askSpy.calls.length`)).toBe(0);
    expect(await page!.evaluate<boolean>(`window.__sawMeaningWait`)).toBe(false);
    await page!.evaluate(`window.__waitObs.disconnect()`);
    await closeFind(page!);

    // 2. Turned on elsewhere (off -> on): reopening ⌘K refreshes status passively and shows waiting sentence then rows.
    await page!.evaluate(`(() => {
      window.__askSpy.enabled = true;
      window.__askSpy.disclosure = "local_ollama";
      window.__askSpy.hold = true;
      window.__askSpy.payloads = {
        meaning: "on",
        calibrated: true,
        more: false,
        nothing_sure: false,
        passages: [
          { id: "oo-1", path: [${JSON.stringify(ids.mine)}, ${JSON.stringify(ids.ops)}, "oo-1"], names: ["My Atoms", "Ops", "On again.md"], name: "On again.md", type: "atom.file.markdown", heading: "", text: "Freshly enabled meaning hit.", score: 0.88, sure: "high", found_by: "meaning" }
        ]
      };
    })()`);
    const statusBefore2 = await page!.evaluate<number>(`window.__askSpy.statusCalls`);
    await openFind(page!);
    expect(await page!.until(`window.__askSpy.statusCalls > ${statusBefore2}`)).toBe(true);
    await setInput(page!, "zzzzbackonquery");
    expect(await page!.until(`document.querySelector(".empty")?.textContent === ${JSON.stringify(MEANING_WAITING_TEXT)}`)).toBe(true);
    expect(await page!.until(`window.__askSpy.release !== null`)).toBe(true);
    await page!.evaluate(`window.__askSpy.hold = false; window.__askSpy.release?.();`);
    expect(await page!.until(`document.querySelector('[aria-labelledby="find-group-meaning"] .row-item[role="option"]')?.id === "find-opt-atom:oo-1"`)).toBe(true);
    await closeFind(page!);

    // 3. Fresh page where /api/v1/system/meaning fails (500): asks silently (Nothing matches stays, rows still arrive).
    await page!.go(origin);
    expect(await page!.until(`document.querySelector(".side-search") !== null`)).toBe(true);
    await installAskSpy(page!);
    await page!.evaluate(`(() => {
      window.__askSpy.statusOk = false;
      window.__askSpy.hold = true;
      window.__askSpy.payloads = {
        meaning: "on",
        calibrated: true,
        more: false,
        nothing_sure: false,
        passages: [
          { id: "sf-1", path: [${JSON.stringify(ids.mine)}, ${JSON.stringify(ids.ops)}, "sf-1"], names: ["My Atoms", "Ops", "Silent hit.md"], name: "Silent hit.md", type: "atom.file.markdown", heading: "", text: "Arrives even if status failed.", score: 0.86, sure: "high", found_by: "meaning" }
        ]
      };
    })()`);
    const statusBefore3 = await page!.evaluate<number>(`window.__askSpy.statusCalls`);
    await openFind(page!);
    expect(await page!.until(`window.__askSpy.statusCalls > ${statusBefore3}`)).toBe(true);
    await page!.evaluate(`(() => {
      window.__sawMeaningWait = false;
      window.__waitObs = new MutationObserver(() => {
        if (document.body.textContent?.includes(${JSON.stringify(MEANING_WAITING_TEXT)})) window.__sawMeaningWait = true;
      });
      window.__waitObs.observe(document.body, { childList: true, subtree: true, characterData: true });
    })()`);
    await setInput(page!, "zzzzstatusfailedquery");
    expect(await page!.until(`document.querySelector(".empty")?.textContent?.includes("Nothing matches")`)).toBe(true);
    expect(await page!.until(`window.__askSpy.release !== null`)).toBe(true);
    expect(await page!.evaluate<boolean>(`window.__sawMeaningWait`)).toBe(false);
    await page!.evaluate(`window.__askSpy.hold = false; window.__askSpy.release?.();`);
    expect(await page!.until(`document.querySelector('[aria-labelledby="find-group-meaning"] .row-item[role="option"]')?.id === "find-opt-atom:sf-1"`)).toBe(true);
    await page!.evaluate(`window.__waitObs.disconnect()`);
    await closeFind(page!);
  }, 30_000);

  test("Focus mode: Close in meaning renders after Everywhere else and dedupes both groups", async () => {
    const rootId = (await atom!.kernel.byUrn("user/root"))!.id;
    await page!.evaluate(`sessionStorage.setItem("atom.focus", JSON.stringify([${JSON.stringify(ids.ops)}, ${JSON.stringify(rootId)}]))`);
    await page!.go(`${origin}/atoms/${ids.ops}`);
    const gotFocus = await page!.until(`document.querySelector(".focus-desk.focus-on") !== null`);
    if (!gotFocus) {
      throw new Error("Focus did not engage: " + await page!.evaluate<string>(`JSON.stringify({ url: location.href, ss: sessionStorage.getItem("atom.focus"), cls: document.querySelector(".focus-desk")?.className, body: document.body.innerText.slice(0, 200) })`));
    }
    await installAskSpy(page!);

    await pressFindKey(page!);
    expect(await page!.until(`document.querySelector(".find-input") !== null`)).toBe(true);
    await page!.evaluate(`(() => {
      window.__askSpy.hold = false;
      window.__askSpy.payloads = {
        meaning: "on",
        calibrated: true,
        more: false,
        nothing_sure: false,
        passages: [
          { id: ${JSON.stringify(ids.drills)}, path: [${JSON.stringify(ids.mine)}, ${JSON.stringify(ids.ops)}, ${JSON.stringify(ids.drills)}], names: ["My Atoms", "Ops", "Backup drills.md"], name: "Backup drills.md", type: "atom.file.markdown", heading: "", text: "Inside dup.", score: 0.95, sure: "high", found_by: "both" },
          { id: ${JSON.stringify(ids.other)}, path: [${JSON.stringify(ids.mine)}, ${JSON.stringify(ids.handbook)}, ${JSON.stringify(ids.other)}], names: ["My Atoms", "Handbook", "Backup handbook.md"], name: "Backup handbook.md", type: "atom.file.markdown", heading: "", text: "Outside dup.", score: 0.92, sure: "high", found_by: "both" },
          { id: "fm-1", path: [${JSON.stringify(ids.mine)}, ${JSON.stringify(ids.ops)}, "fm-1"], names: ["My Atoms", "Ops", "Failover drill.md"], name: "Failover drill.md", type: "atom.file.markdown", heading: "", text: "Switch primary host and verify replication.", score: 0.84, sure: "middling", found_by: "meaning" }
        ]
      };
    })()`);

    await setInput(page!, "backup");
    expect(await page!.until(`document.querySelector('#find-group-inside') !== null && document.querySelector('#find-group-everywhere') !== null && document.querySelector('#find-group-meaning') !== null`)).toBe(true);
    const order = await page!.evaluate<{ groups: string[]; meaningIds: string[] }>(`({
      groups: [...document.querySelectorAll('#find-listbox > .section')].map(el => el.getAttribute("aria-labelledby")),
      meaningIds: [...document.querySelectorAll('[aria-labelledby="find-group-meaning"] .row-item[role="option"]')].map(el => el.id),
    })`);
    expect(order.groups.slice(-3)).toEqual(["find-group-inside", "find-group-everywhere", "find-group-meaning"]);
    expect(order.meaningIds).toEqual(["find-opt-atom:fm-1"]);
    await closeFind(page!);
  }, 30_000);
});
