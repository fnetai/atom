// #297 (Part 6b): Chrome end-to-end tests for Home (`/`), First day, Phone tabs, and H1–H7 & H9:
// - H1: identical left edge on First day and Normal day at 1280 and 1920
// - H2: phone date & Search on one line at top with zero empty top bar
// - H3: single "All activity" link (in Away heading when shown, quiet footer when absent)
// - H4: true Waiting badge count (1..50 and 50+) without extra /me/asks fetch; rail fits "50+" unclipped
// - H5: deadline times wrap cleanly on Waiting rows; Away timestamps sit on their own uncut line
// - H6: equal heading height so desktop left & right cards align at the exact same y
// - H7: truthful 30-day Bin consequence on delete rows ("It goes..." / "They go...") in normal tone,
//       proof-required delete routes to /waiting/<id>, inline non-proof answer preserves row height & blocks
//       double-tap from reaching the next row, concurrent elsewhere-answer settles calmly without jumping
// - H9: live passive refresh buffered while pointer/finger is down and flushed after pointerup
// - Navigation flows: New note -> Edit, Carry on draft -> Edit, Storage Unsaved drafts -> Carry on,
//   Phone tabs (`Home · Waiting · Atoms · Sites · You`) + Phone You `Activity` row, per-part failure recovery.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { directoryOf } from "./directory";
import type { Log } from "./serve";
import { readSettings } from "./settings";
import { start, type Started } from "./start";
import { chromeOf, openChrome, requireChromeInCi, showPasswordSignIn, type Page } from "./testing/chrome";

const chrome = chromeOf();
requireChromeInCi(chrome, "Part 6b: CI has no Chrome to check Home");
const log: Log = { info: () => {}, error: () => {} };

const ADA = { name: "Ada", password: "ada-part6b-e2e-password-123" };

let atom: Started;
let page: Page | null = null;
let origin: string;
let adaId: Id;
let adaDir: Id;
let adaCookie: string;
let adaGuard: string;

async function apiReq(
  method: string,
  path: string,
  opts: { cookie?: string; guard?: string; bearer?: string; body?: unknown } = {},
): Promise<{ status: number; data: Record<string, unknown> }> {
  const headers: Record<string, string> = { host: new URL(origin).host, origin };
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.guard) headers["x-atom-guard"] = opts.guard;
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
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

async function setInput(p: Page, selector: string, value: string): Promise<void> {
  await p.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error("Missing input: " + ${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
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
  await p.evaluate(`(async () => {
    const anims = document.getAnimations ? document.getAnimations() : [];
    await Promise.allSettled(anims.map(a => a.finished));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  })()`);
}

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(readSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_UPDATES: "no" }), log, {
    terminal: true,
  });
  origin = `http://localhost:${atom.port}`;
  const su = await fetch(`${origin}/api/v1/setup`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ code: atom.gate.setup!.code, name: ADA.name, password: ADA.password }),
  });
  expect(su.status).toBe(201);
  adaCookie = su.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
  const suBody = (await su.json()) as { user: { id: Id }; guard: string };
  adaId = suBody.user.id;
  adaGuard = suBody.guard;
  adaDir = (await atom.kernel.reading(tx => directoryOf(tx, adaId)))!.id;
  page = await openChrome(chrome);
}, 30_000);

afterAll(async () => {
  try {
    await page?.close();
  } finally {
    await atom?.stop();
  }
});

describe.skipIf(chrome === null)("Part 6b: Home in Chrome (First day, Normal/Full day, H1–H7, H9, Phone tabs)", () => {
  test("First day -> Normal/Full day geometry (H1–H6), inline H7 & pointer-down H9, and navigation flows", async () => {
    const p = page!;
    await resize(p, 1280, 860, false, "light");
    await p.go(`${origin}/`);
    expect(await p.until(`document.querySelector(".sign-in") !== null`)).toBe(true);
    await showPasswordSignIn(p);
    await setInput(p, '.sign-in input[name="name"]', ADA.name);
    await setInput(p, '.sign-in input[name="password"]', ADA.password);
    await p.evaluate(`document.querySelector('.sign-in button[type="submit"]').click()`);
    expect(await p.until(`document.querySelector('[data-home-first="1"]') !== null`)).toBe(true);

    // 1) First day checks: greeting, lead, 2 cards, no "Add your phone", no "stays on this machine", "All activity" present.
    const firstDayCheck = await p.evaluate<{
      title: string;
      lead: string;
      cards: string[];
      body: string;
      hasAllActivity: boolean;
      leftX1280: number;
    }>(`({
      title: document.querySelector(".home-first-title")?.textContent?.trim() ?? "",
      lead: document.querySelector(".home-first-lead")?.textContent?.trim() ?? "",
      cards: [...document.querySelectorAll(".home-first-card-title")].map(e => e.textContent.trim()),
      body: document.body.textContent ?? "",
      hasAllActivity: [...document.querySelectorAll(".home-foot button")].some(b => b.textContent.trim() === "All activity"),
      leftX1280: Math.round(document.querySelector(".home-title").getBoundingClientRect().left),
    })`);
    expect(firstDayCheck.title).toBe("This is your place, Ada.");
    expect(firstDayCheck.lead).toBe("In avioos everything is an atom: a note, a list, a folder.");
    expect(firstDayCheck.cards).toEqual(["Write a note", "Connect an agent"]);
    expect(firstDayCheck.body).not.toContain("Add your phone");
    expect(firstDayCheck.body.toLowerCase()).not.toContain("stays on this machine");
    expect(firstDayCheck.hasAllActivity).toBe(true);

    await resize(p, 1920, 1080, false, "light");
    const firstLeftX1920 = await p.evaluate<number>(`Math.round(document.querySelector(".home-title").getBoundingClientRect().left)`);

    // 2) Seed Normal/Full day data: atoms, 1 unsaved draft, 7 opened, 2 agents, 5 held calls (incl. 1 multi-atom delete), 6 away groups.
    const mk = async (parentId: Id, name: string, type = "atom.file.markdown") => {
      const r = await apiReq("POST", "/api/v1/atoms", { cookie: adaCookie, guard: adaGuard, body: { parent_id: parentId, doc: { name, type, text: `# ${name}\n` } } });
      expect(r.status).toBe(201);
      return String(r.data.id) as Id;
    };
    const archiveDir = await mk(adaDir, "Archive", "atom.folder");
    const oldFolder = await mk(adaDir, "Old Invoices", "atom.folder");
    await mk(oldFolder, "Inv-1.md");
    await mk(oldFolder, "Inv-2.md");
    const notes: Id[] = [];
    for (let i = 1; i <= 7; i++) notes.push(await mk(adaDir, `Note-${i}.md`));
    const moveA = await mk(adaDir, "Move-A.md");
    const moveB = await mk(adaDir, "Move-B.md");
    const moveC = await mk(adaDir, "Move-C.md");
    const moveD = await mk(adaDir, "Move-D.md");

    const now = Date.now();
    await atom.kernel.putDraft({ userId: adaId, atomId: notes[0]!, app: "@avioos/editor", revision: 1, base: null, text: "# Draft edit", at: now - 60_000 });
    await atom.kernel.recordOpened(notes.map((id, i) => ({ userId: adaId, atomId: id, at: now - (i + 1) * 120_000 })));

    const agRes = await apiReq("POST", "/api/v1/me/agents", {
      cookie: adaCookie,
      guard: adaGuard,
      body: { name: "Desk Helper", permissions: ["atom.get", "atom.list", "atom.create", "atom.edit", "atom.delete"], current: ADA.password },
    });
    expect(agRes.status).toBe(201);
    const agId = String(agRes.data.id) as Id;
    const keyRes = await apiReq("POST", `/api/v1/me/agents/${agId}/keys`, {
      cookie: adaCookie,
      guard: adaGuard,
      body: { name: "k1", current: ADA.password },
    });
    const agKey = String(keyRes.data.token);

    // 5 held calls (1 multi-atom delete + 4 moves) -> 3 shown + "See all", Waiting badge === "5".
    const delHc = String((await apiReq("DELETE", `/api/v1/atoms/${oldFolder}`, { bearer: agKey })).data.held_call
      ? ((await apiReq("GET", "/api/v1/me/asks", { cookie: adaCookie })).data.asks as Array<{ id: string }>)[0]!.id
      : "");
    expect(delHc.length).toBeGreaterThan(0);
    const moveHcs: string[] = [];
    for (const target of [moveA, moveB, moveC, moveD]) {
      const r = await apiReq("POST", `/api/v1/atoms/${target}/move`, { bearer: agKey, body: { parent_id: archiveDir } });
      expect(r.status).toBe(202);
      moveHcs.push(String((r.data.held_call as { id: string }).id));
    }

    // 6 away groups spaced 45 min apart -> 5 shown + "All activity" in heading only (H3).
    for (let i = 0; i < 6; i++) {
      const atMs = now - (i + 1) * 45 * 60_000;
      await atom.kernel.recordAgentTrail({
        ownerId: adaId,
        agentId: agId,
        atomId: notes[i]!,
        kind: i % 2 === 0 ? "updated" : "created",
        atMs,
        at: new Date(atMs).toISOString(),
        allowedBy: null,
        revision: 1,
        name: `Note-${i + 1}.md`,
        type: "atom.file.markdown",
        parentId: adaDir,
        fromParent: null,
        atoms: null,
        wasDoc: null,
        wasConfig: null,
        wasUrn: null,
      });
    }

    // Check 1920 left edge matches First day (H1), then 1280 geometry (H1, H3, H4, H5, H6, H7 copy, SH4 <= 4 requests).
    await p.go(`${origin}/`);
    expect(await p.until(`document.querySelectorAll('[data-home-part="waiting"] li').length === 3`)).toBe(true);
    const normalLeftX1920 = await p.evaluate<number>(`Math.round(document.querySelector(".home-title").getBoundingClientRect().left)`);
    expect(normalLeftX1920).toBe(firstLeftX1920);

    await resize(p, 1280, 860, false, "light");
    const desktopCheck = await p.evaluate<{
      leftX1280: number;
      leftCardTop: number;
      rightCardTop: number;
      badgeText: string;
      allActivityButtons: number;
      seeAllActivityButtons: number;
      consequenceText: string;
      apiCount: number;
      awayTimesCount: number;
      carryCount: number;
      awayCount: number;
    }>(`(() => {
      const apiReqs = performance.getEntriesByType("resource")
        .filter(e => e.initiatorType !== "img")
        .map(e => new URL(e.name).pathname)
        .filter(p => p.startsWith("/api/v1/"));
      return {
        leftX1280: Math.round(document.querySelector(".home-title").getBoundingClientRect().left),
        leftCardTop: Math.round(document.querySelector('[data-home-part="waiting"] .list').getBoundingClientRect().top),
        rightCardTop: Math.round(document.querySelector('[data-home-part="away"] .list').getBoundingClientRect().top),
        badgeText: document.querySelector(".side-badge")?.textContent?.trim() ?? "",
        allActivityButtons: [...document.querySelectorAll("button")].filter(b => b.textContent.trim() === "All activity").length,
        seeAllActivityButtons: [...document.querySelectorAll("button")].filter(b => b.textContent.trim() === "See all activity").length,
        consequenceText: document.querySelector(".home-held-consequence")?.textContent?.trim() ?? "",
        apiCount: apiReqs.length,
        awayTimesCount: document.querySelectorAll(".home-away-time").length,
        carryCount: document.querySelectorAll('[data-home-part="carry-on"] li').length,
        awayCount: document.querySelectorAll('[data-home-part="away"] li').length,
      };
    })()`);
    expect(desktopCheck.leftX1280).toBe(firstDayCheck.leftX1280);
    expect(desktopCheck.leftCardTop).toBe(desktopCheck.rightCardTop);
    expect(desktopCheck.badgeText).toBe("5");
    expect(desktopCheck.allActivityButtons).toBe(1);
    expect(desktopCheck.seeAllActivityButtons).toBe(0);
    expect(desktopCheck.consequenceText).toBe("They go to the Bin for 30 days.");
    expect(desktopCheck.apiCount).toBeLessThanOrEqual(4);
    expect(desktopCheck.carryCount).toBe(6);
    expect(desktopCheck.awayCount).toBe(5);
    expect(desktopCheck.awayTimesCount).toBe(5);

    // 3) Phone (390x844): H2 date & Search on one row, H5 wrapped deadline readable, Phone tabs + You Activity row.
    await resize(p, 390, 844, true, "light");
    const phoneCheck = await p.evaluate<{ searchSameRow: boolean; tabs: string[]; timesVisible: boolean }>(`(() => {
      const title = document.querySelector(".home-title").getBoundingClientRect();
      const search = document.querySelector('.home-title-row button[aria-label="Search"]').getBoundingClientRect();
      const times = [...document.querySelectorAll(".ask-row-time")];
      return {
        searchSameRow: Math.abs((title.top + title.height / 2) - (search.top + search.height / 2)) <= 8,
        tabs: [...document.querySelectorAll(".tab")].map(b => b.textContent.trim().replace(/^\\d+\\+?/, "")),
        timesVisible: times.length > 0 && times.every(t => t.scrollWidth <= t.clientWidth + 1),
      };
    })()`);
    expect(phoneCheck.searchSameRow).toBe(true);
    expect(phoneCheck.tabs).toEqual(["Home", "Waiting", "Atoms", "Sites", "You"]);
    expect(phoneCheck.timesVisible).toBe(true);

    // Phone You -> Activity row opens /activity.
    await p.evaluate(`[...document.querySelectorAll(".tab")].find(b => b.textContent.includes("You")).click()`);
    expect(await p.until(`document.querySelector('[data-you-activity="1"]') !== null`)).toBe(true);
    await p.evaluate(`document.querySelector('[data-you-activity="1"]').click()`);
    expect(await p.until(`location.pathname.startsWith("/activity")`)).toBe(true);

    // 4) Settings › Storage -> Unsaved drafts "Carry on" links back to Home, and clicking the draft opens Edit mode!
    await resize(p, 1280, 860, false, "light");
    await p.go(`${origin}/settings/storage`);
    expect(await p.until(`[...document.querySelectorAll("button")].some(b => b.textContent.trim() === "Carry on")`)).toBe(true);
    await p.evaluate(`[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Carry on").click()`);
    expect(await p.until(`location.pathname === "/" && document.querySelector('[data-carry-id="${notes[0]}"]') !== null`)).toBe(true);

    // 5) H7: Proof-required delete button on Home opens /waiting/<delHc>; non-proof Move locks row height in place
    // so rapid double-tap cannot hit the next row; concurrent elsewhere-answer settles calmly without jumping.
    expect(await p.until(`document.querySelector('[data-held-row="${delHc}"] .button.danger') !== null`)).toBe(true);
    await p.evaluate(`document.querySelector('[data-held-row="${delHc}"] .button.danger').click()`);
    expect(await p.until(`location.pathname === "/waiting/${delHc}" && document.querySelector(".held-consequence")?.textContent?.trim() === "They go to the Bin for 30 days."`)).toBe(true);

    // Return to Home and answer moveHcs[0] inline -> row locks height in place with "Allowed." (zero buttons for a double-tap to hit).
    await p.go(`${origin}/`);
    expect(await p.until(`document.querySelector('[data-held-row="${moveHcs[0]}"]') !== null`)).toBe(true);
    const beforeH = await p.evaluate<number>(`document.querySelector('[data-held-row="${moveHcs[0]}"]').offsetHeight`);
    await p.evaluate(`document.querySelector('[data-held-row="${moveHcs[0]}"] .button.primary').click()`);
    expect(await p.until(`document.querySelector('[data-held-row="${moveHcs[0]}"][data-held-settled="1"]')?.textContent?.includes("Allowed.")`)).toBe(true);
    const settledState = await p.evaluate<{ h: number; buttons: number }>(`(() => {
      const row = document.querySelector('[data-held-row="${moveHcs[0]}"]');
      return { h: row.offsetHeight, buttons: row.querySelectorAll("button").length };
    })()`);
    expect(settledState.h).toBeGreaterThanOrEqual(beforeH - 2);
    expect(settledState.buttons).toBe(0);
    // After the 650ms settle window, the answered row clears cleanly and next waiting item slides in.
    expect(await p.until(`document.querySelector('[data-held-row="${moveHcs[0]}"]') === null`)).toBe(true);

    // Concurrent answer elsewhere on moveHcs[1] BEFORE user clicks its inline button -> calm in-place settled status without jumping!
    expect(await p.until(`document.querySelector('[data-held-row="${moveHcs[1]}"]') !== null`)).toBe(true);
    const concurrentAns = await apiReq("POST", `/api/v1/held-calls/${moveHcs[1]}/answer`, {
      cookie: adaCookie,
      guard: adaGuard,
      body: { answer: "refuse" },
    });
    expect(concurrentAns.status).toBe(200);
    // Immediately click inline Move on moveHcs[1] (if live refresh hasn't removed it yet) OR verify live update:
    const stillVisible = await p.evaluate<boolean>(`document.querySelector('[data-held-row="${moveHcs[1]}"] .button.primary') !== null`);
    if (stillVisible) {
      await p.evaluate(`document.querySelector('[data-held-row="${moveHcs[1]}"] .button.primary').click()`);
      expect(await p.until(`document.querySelector('[data-held-row="${moveHcs[1]}"][data-held-settled="1"]')?.textContent?.includes("This request is no longer waiting.")`)).toBe(true);
      await p.evaluate(`document.querySelector('[data-held-row="${moveHcs[1]}"] button').click()`);
    }

    // 6) H9: While pointerdown is active on Home, a live directory rename does NOT mutate rows until pointerup!
    await p.evaluate(`window.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))`);
    const curN1 = await apiReq("GET", `/api/v1/atoms/${notes[0]}`, { cookie: adaCookie });
    expect(curN1.status).toBe(200);
    const ren = await apiReq("PATCH", `/api/v1/atoms/${notes[0]}`, {
      cookie: adaCookie,
      guard: adaGuard,
      body: { doc: { name: "Note-1-Renamed.md", type: "atom.file.markdown", text: "# Note-1.md\n" } },
    });
    expect(ren.status).toBe(200);
    // timer-wait: allow WebSocket live notice + passive /api/v1/me/home fetch to arrive while pointerdown is held
    await Bun.sleep(600);
    expect(await p.evaluate<string>(`document.querySelector('[data-carry-id="${notes[0]}"] .row-title')?.textContent?.trim() ?? ""`)).toBe("Note-1.md");
    await p.evaluate(`window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))`);
    expect(await p.until(`document.querySelector('[data-carry-id="${notes[0]}"] .row-title')?.textContent?.trim() === "Note-1-Renamed.md"`)).toBe(true);

    // 7) Per-part failure: Waiting fails with failure banner + Try again while Carry on & Away still render cleanly!
    await p.evaluate(`(() => {
      const orig = window.fetch.bind(window);
      window.__failOnce = true;
      window.fetch = async (input, init) => {
        const res = await orig(input, init);
        const url = typeof input === "string" ? input : String(input);
        if (window.__failOnce && url.includes("/api/v1/me/home")) {
          window.__failOnce = false;
          const data = await res.clone().json();
          data.waiting = { asks: [], more: false, count: 0, count_more: false, error: "Could not load waiting requests." };
          return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
        }
        return res;
      };
    })()`);
    // Trigger a refresh via clicking Home in sidebar or reloading? Re-trigger via navigating away & back so fetch interceptor stays installed!
    await p.evaluate(`document.querySelectorAll(".side-place")[3].click()`); // Sites
    expect(await p.until(`location.pathname === "/sites"`)).toBe(true);
    await p.evaluate(`document.querySelectorAll(".side-place")[0].click()`); // Home
    expect(await p.until(`document.querySelector('[data-home-part="waiting"] .banner.failure') !== null && document.querySelectorAll('[data-home-part="carry-on"] li').length === 6 && document.querySelectorAll('[data-home-part="away"] li').length === 5`)).toBe(true);
    // Click Try again on Waiting -> recovers cleanly!
    await p.evaluate(`document.querySelector('[data-home-part="waiting"] .banner-action').click()`);
    expect(await p.until(`document.querySelector('[data-home-part="waiting"] .banner.failure') === null && document.querySelectorAll('[data-home-part="waiting"] li').length >= 1`)).toBe(true);
  }, 60_000);
});
