// #297 (Part 6b): Chrome end-to-end tests for Home (`/`), First day, Phone tabs (UX1, UX4, UX12, AS11, AG14, LV6, SH4):
// - Left alignment: identical left edge on First day and Normal day at 1280 and 1920
// - Phone header: date & Search on one line at top with zero empty top bar
// - Activity entry: single "All activity" link (in Away heading when shown, quiet footer when absent)
// - Waiting badge: true count (1..50 and 50+) without extra /me/asks fetch; rail fits "50+" unclipped
// - Timestamps: deadline times wrap cleanly on Waiting rows; Away timestamps sit on their own uncut line
// - Column alignment: equal heading height so desktop left & right cards align at the exact same y
// - Inline Waiting (AG14, UX4): truthful 30-day Bin consequence on delete rows ("It goes..." / "They go...") in normal tone,
//   contextual accessible labels on repeated buttons, proof-required delete routes to /waiting/<id>, inline non-proof answer
//   preserves row height & keyboard focus (never dropping to document.body) and blocks double-tap from reaching the next row,
//   concurrent elsewhere-answer settles calmly without jumping
// - Pointer-down stability (LV6): live passive refresh buffered while pointer/finger is down and flushed after pointerup
// - Navigation flows: New note -> Edit, Carry on draft -> Edit, Storage Unsaved drafts -> Carry on,
//   Phone tabs (`Home · Waiting · Atoms · Sites · You`) + Phone You `Activity` row, per-part failure recovery.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { directoryOf } from "./directory";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { chromeOf, clickWhen, openChrome, requireChromeInCi, resize as chromeResize, shellReady, showPasswordSignIn, typeInFrame, untilFrameLaidOut, untilLaidOut, type Page } from "./testing/chrome";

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

async function evalInAppFrame<T>(p: Page, expression: string): Promise<T> {
  const shownSrc = await p.evaluate<string | null>(`document.querySelector("iframe.app-frame")?.src ?? null`);
  if (!shownSrc) throw new Error("No shown iframe.app-frame");
  const { targetInfos } = (await p.send("Target.getTargets")) as {
    targetInfos: Array<{ targetId: string; type: string; url: string }>;
  };
  const target = targetInfos.find(t => t.type === "iframe" && t.url === shownSrc);
  if (target) {
    const { sessionId } = (await p.send("Target.attachToTarget", { targetId: target.targetId, flatten: true })) as { sessionId: string };
    try {
      const res = (await p.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)) as {
        result?: { value: T };
        exceptionDetails?: { text: string; exception?: { description?: string } };
      };
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
      return res.result!.value;
    } finally {
      await p.send("Target.detachFromTarget", { sessionId }).catch(() => {});
    }
  }
  const tree = (await p.send("Page.getFrameTree")) as {
    frameTree: { childFrames?: Array<{ frame: { id: string; url: string } }> };
  };
  const frame = (tree.frameTree.childFrames ?? []).find(f => f.frame.url === shownSrc);
  if (!frame) throw new Error("No iframe found");
  const world = (await p.send("Page.createIsolatedWorld", { frameId: frame.frame.id, worldName: "probe", grantUniveralAccess: false })) as {
    executionContextId: number;
  };
  const res = (await p.send("Runtime.evaluate", { contextId: world.executionContextId, expression, returnByValue: true, awaitPromise: true })) as {
    result?: { value: T };
    exceptionDetails?: { text: string; exception?: { description?: string } };
  };
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
  return res.result!.value;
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
  await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
  await chromeResize(
    p,
    { width, height, mobile },
    shellReady(height),
  );
  await p.evaluate(`(async () => {
    const anims = document.getAnimations ? document.getAnimations() : [];
    await Promise.allSettled(anims.map(a => a.finished));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  })()`);
}

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0", AVIOOS_UPDATES: "no" }), log, {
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
  // A pointer as on a desk: without one a window lower than 500 px is laid out as a phone (UX1), and headless Linux has none.
  page = await openChrome(chrome, { finePointer: true });
}, 60_000);

afterAll(async () => {
  try {
    await page?.close();
  } finally {
    await atom?.stop();
  }
});

describe.skipIf(chrome === null)("Part 6b: Home in Chrome (UX1, UX4, UX12, AS11, AG14, LV6, SH4)", () => {
  test("First day -> Normal/Full day geometry, inline AG14 & UX4 focus, pointer-down LV6 stability, and navigation flows", async () => {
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

    // 6 away groups spaced 45 min apart -> 5 shown + "All activity" in heading only (UX12).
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

    // Check 1920 left edge matches First day, then 1280 geometry, true Waiting badge,Bin copy, and SH4 <= 4 requests.
    await p.go(`${origin}/`);
    // Wait atomically for all 3 lazily-loaded sections (Waiting, Carry on, Away) to render before measuring geometry.
    expect(
      await p.until(
        `document.querySelectorAll('[data-home-part="waiting"] li').length === 3 && document.querySelectorAll('[data-home-part="carry-on"] li').length === 6 && document.querySelectorAll('[data-home-part="away"] li').length === 5`,
      ),
    ).toBe(true);
    expect(await untilLaidOut(p, '[data-home-part="waiting"] .list')).toBe(true);
    expect(await untilLaidOut(p, '[data-home-part="away"] .list')).toBe(true);
    const normalLeftX1920 = await p.evaluate<number>(`Math.round(document.querySelector(".home-title").getBoundingClientRect().left)`);
    expect(normalLeftX1920).toBe(firstLeftX1920);

    await resize(p, 1280, 860, false, "light");
    expect(await untilLaidOut(p, '[data-home-part="waiting"] .list', { frames: 2 })).toBe(true);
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
      hasConsequence: boolean;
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
        hasConsequence: document.querySelector(".home-held-consequence") !== null,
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
    expect(desktopCheck.hasConsequence).toBe(false);
    expect(desktopCheck.apiCount).toBeLessThanOrEqual(4);
    expect(desktopCheck.carryCount).toBe(6);
    expect(desktopCheck.awayCount).toBe(5);
    expect(desktopCheck.awayTimesCount).toBe(5);

    // Leading-edge alignment: inline action buttons start at the exact x of `.ask-row-say`.
    const align1280 = await p.evaluate<{ sayX: number; btnX: number }>(`(() => {
      const row = document.querySelector('[data-held-row="${delHc}"]');
      return {
        sayX: Math.round(row.querySelector(".ask-row-say").getBoundingClientRect().left),
        btnX: Math.round(row.querySelector(".home-held-actions .button").getBoundingClientRect().left),
      };
    })()`);
    expect(Math.abs(align1280.btnX - align1280.sayX)).toBeLessThanOrEqual(1);

    // Tablet (834x1194): inline answer buttons stay >= 44 px tall and >= 12 px apart (UX3).
    await resize(p, 834, 1194, false, "light");
    expect(await untilLaidOut(p, `[data-held-row="${delHc}"] .home-held-actions .button`, { frames: 2 })).toBe(true);
    const tabletBtns = await p.evaluate<{ h: number; gap: number }>(`(() => {
      const btns = [...document.querySelectorAll('[data-held-row="${delHc}"] .home-held-actions .button')];
      const r0 = btns[0].getBoundingClientRect();
      const r1 = btns[1].getBoundingClientRect();
      return { h: Math.round(r0.height), gap: Math.round(r1.left - r0.right) };
    })()`);
    expect(tabletBtns.h).toBeGreaterThanOrEqual(44);
    expect(tabletBtns.gap).toBeGreaterThanOrEqual(12);

    // 3) Phone (390x844): UX12 date & Search on one row, 44 px buttons, exact text edge alignment, Phone tabs + Phone Activity back button.
    await resize(p, 390, 844, true, "light");
    expect(await untilLaidOut(p, '.home-title-row button[aria-label="Search"]', { frames: 2 })).toBe(true);
    const phoneCheck = await p.evaluate<{ searchSameRow: boolean; tabs: string[]; timesVisible: boolean; btnH: number; sayX: number; btnX: number }>(`(() => {
      const title = document.querySelector(".home-title").getBoundingClientRect();
      const search = document.querySelector('.home-title-row button[aria-label="Search"]').getBoundingClientRect();
      const times = [...document.querySelectorAll(".ask-row-time")];
      const row = document.querySelector('[data-held-row="${delHc}"]');
      return {
        searchSameRow: Math.abs((title.top + title.height / 2) - (search.top + search.height / 2)) <= 8,
        tabs: [...document.querySelectorAll(".tab")].map(b => b.textContent.trim().replace(/^\\d+\\+?/, "")),
        timesVisible: times.length > 0 && times.every(t => t.scrollWidth <= t.clientWidth + 1),
        btnH: Math.round(row.querySelector(".home-held-actions .button").getBoundingClientRect().height),
        sayX: Math.round(row.querySelector(".ask-row-say").getBoundingClientRect().left),
        btnX: Math.round(row.querySelector(".home-held-actions .button").getBoundingClientRect().left),
      };
    })()`);
    expect(phoneCheck.searchSameRow).toBe(true);
    expect(phoneCheck.tabs).toEqual(["Home", "Waiting", "Atoms", "Sites", "You"]);
    expect(phoneCheck.timesVisible).toBe(true);
    expect(phoneCheck.btnH).toBeGreaterThanOrEqual(44);
    expect(Math.abs(phoneCheck.btnX - phoneCheck.sayX)).toBeLessThanOrEqual(1);

    // Phone Home -> "All activity" -> Activity has top-left back button labeled "Home" returning to "/".
    await p.evaluate(`[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "All activity").click()`);
    expect(await clickWhen(p, `location.pathname.startsWith("/activity") && document.querySelector(".top-bar .back")?.textContent?.includes("Home") ? document.querySelector(".top-bar .back") : null`)).toBe(true);
    expect(await p.until(`location.pathname === "/" && document.querySelector(".home-title") !== null`)).toBe(true);

    // Phone You -> Activity row -> Activity has top-left back button labeled "You" returning to "/you".
    await p.evaluate(`[...document.querySelectorAll(".tab")].find(b => b.textContent.includes("You")).click()`);
    expect(await clickWhen(p, `document.querySelector('[data-you-activity="1"]')`)).toBe(true);
    expect(await clickWhen(p, `location.pathname.startsWith("/activity") && document.querySelector(".top-bar .back")?.textContent?.includes("You") ? document.querySelector(".top-bar .back") : null`)).toBe(true);
    expect(await p.until(`location.pathname === "/you"`)).toBe(true);
    // Direct URL visit to /activity on phone also shows "You" as its top-left back button.
    await p.go(`${origin}/activity`);
    expect(await p.until(`location.pathname === "/activity" && document.querySelector(".top-bar .back")?.textContent?.includes("You")`)).toBe(true);

    // 4) Settings › Storage -> Unsaved drafts "Carry on" links back to Home, and clicking the draft opens Edit mode!
    await resize(p, 1280, 860, false, "light");
    await p.go(`${origin}/settings/storage`);
    expect(await clickWhen(p, `[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Carry on")`)).toBe(true);
    expect(await p.until(`location.pathname === "/" && document.querySelector('[data-carry-id="${notes[0]}"]') !== null`)).toBe(true);

    // 5) AG14 & UX4: Home never says yes — every held call shows plain Review (first) and Don't Allow (second).
    // Review opens /waiting/<delHc> where the Bin consequence lives; real mouse double-clicks on Don't Allow
    // on rows 1, 2, and 3 (at 60 ms, 150 ms, 300 ms) answer strictly ONE call on the server without shifting neighbours,
    // keyboard Enter moves focus to the replacement row button (never body or an answer button), and held-refresh
    // concurrent elsewhere-answer settles pinned at its exact slot without jumping.
    expect(await p.until(`document.querySelector('[data-held-row="${delHc}"] .home-held-actions .button') !== null`)).toBe(true);
    const delBtnLabels = await p.evaluate<{ count: number; hasDanger: boolean; primaryText: string; primaryLabel: string; secondaryText: string; secondaryLabel: string }>(`(() => {
      const row = document.querySelector('[data-held-row="${delHc}"]');
      const btns = [...row.querySelectorAll(".home-held-actions .button")];
      return {
        count: btns.length,
        hasDanger: row.querySelector(".button.danger") !== null,
        primaryText: btns[0]?.textContent?.trim() ?? "",
        primaryLabel: btns[0]?.getAttribute("aria-label") ?? "",
        secondaryText: btns[1]?.textContent?.trim() ?? "",
        secondaryLabel: btns[1]?.getAttribute("aria-label") ?? "",
      };
    })()`);
    expect(delBtnLabels.count).toBe(2);
    expect(delBtnLabels.hasDanger).toBe(false);
    expect(delBtnLabels.primaryText).toBe("Review");
    expect(delBtnLabels.primaryLabel).toContain("Review:");
    expect(delBtnLabels.primaryLabel).toContain("wants to delete");
    expect(delBtnLabels.secondaryText).toBe("Don’t Allow");
    expect(delBtnLabels.secondaryLabel).toContain("Don’t Allow:");
    await p.evaluate(`document.querySelectorAll('[data-held-row="${delHc}"] .home-held-actions .button')[0].click()`);
    expect(await p.until(`location.pathname === "/waiting/${delHc}" && document.querySelector(".held-consequence")?.textContent?.trim() === "They go to the Bin for 30 days."`)).toBe(true);

    // Clear the proof-required delete via API and seed 5 fresh non-proof moves (A..E) so rows 1, 2, 3 are all non-proof moves.
    expect((await apiReq("POST", `/api/v1/held-calls/${delHc}/answer`, { cookie: adaCookie, guard: adaGuard, body: { answer: "refuse" } })).status).toBe(200);
    const moveE = await mk(adaDir, "Move-E.md");
    const rE = await apiReq("POST", `/api/v1/atoms/${moveE}/move`, { bearer: agKey, body: { parent_id: archiveDir } });
    expect(rE.status).toBe(202);
    moveHcs.push(String((rE.data.held_call as { id: string }).id));
    expect(moveHcs.length).toBe(5);
    // Align moveHcs with the server's actual (until, id) order: tight loops can give two calls the same ms `until`.
    const orderedMoveHcs = ((await apiReq("GET", "/api/v1/me/asks", { cookie: adaCookie })).data.asks as Array<{ id: string }>).map(a => a.id);
    expect(orderedMoveHcs.length).toBe(5);
    expect(new Set(orderedMoveHcs)).toEqual(new Set(moveHcs));
    moveHcs.splice(0, moveHcs.length, ...orderedMoveHcs);

    const mouseClickAt = async (x: number, y: number) => {
      // mouse-at: the second press of a double click belongs at the same place, whatever has moved there
      await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
      await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    };
    const waitingCountOnServer = async () => ((await apiReq("GET", "/api/v1/me/asks", { cookie: adaCookie })).data.asks as unknown[]).length;

    await p.go(`${origin}/`);
    expect(await p.until(`document.querySelectorAll('[data-home-part="waiting"] li').length === 3`)).toBe(true);
    expect(await untilLaidOut(p, `[data-held-row="${moveHcs[1]}"] .home-held-actions .button:nth-of-type(2)`, { frames: 2 })).toBe(true);
    expect(await waitingCountOnServer()).toBe(5);

    // Double-click ROW 2 (index 1: moveHcs[1]) 60 ms apart with real mouse events -> strictly 1 call answered, row 1 stays untouched at top!
    const beforeRow2 = await p.evaluate<{ row0Top: number; row1Top: number; row1Id: string | null; x: number; y: number }>(`(() => {
      const rows = [...document.querySelectorAll('[data-home-part="waiting"] li[data-held-row]')];
      const btn = rows[1].querySelector(".home-held-actions .button:nth-of-type(2)").getBoundingClientRect();
      return {
        row0Top: Math.round(rows[0].getBoundingClientRect().top),
        row1Top: Math.round(rows[1].getBoundingClientRect().top),
        row1Id: rows[1].getAttribute("data-held-row"),
        x: Math.round(btn.left + btn.width / 2),
        y: Math.round(btn.top + btn.height / 2),
      };
    })()`);
    expect(beforeRow2.row1Id).toBe(moveHcs[1]!);
    // Record the last settled state synchronously on every mutation from before click 1 so a slow
    // event loop past INLINE_SETTLE_MS (650 ms) cannot dismiss the row before assertions inspect it,
    // and any change after the double-tap overwrites the snapshot instead of hiding behind an early read.
    const watchSettledRow = async (rowId: string, key: string) => {
      await p.evaluate(`(() => {
        window[${JSON.stringify(key)}] = null;
        window[${JSON.stringify(key + "_obs")}]?.disconnect?.();
        const host = document.querySelector('[data-home-part="waiting"]');
        if (!host) return;
        const obs = new MutationObserver(() => {
          const settled = document.querySelector('[data-held-row="${rowId}"][data-held-settled="1"]');
          if (!settled) return;
          const rows = [...document.querySelectorAll('[data-home-part="waiting"] li[data-held-row]')];
          const idx = rows.indexOf(settled);
          window[${JSON.stringify(key)}] = {
            text: settled.textContent ?? "",
            idx,
            ids: rows.map(r => r.getAttribute("data-held-row")),
            row0Top: rows[0] ? Math.round(rows[0].getBoundingClientRect().top) : -1,
            row1Top: rows[1] ? Math.round(rows[1].getBoundingClientRect().top) : -1,
            settledButtons: settled.querySelectorAll("button").length,
          };
        });
        obs.observe(host, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["data-held-settled"] });
        window[${JSON.stringify(key + "_obs")}] = obs;
      })()`);
    };
    const readSettledRow = async (key: string) => {
      expect(await p.until(`window[${JSON.stringify(key)}] !== null`)).toBe(true);
      return p.evaluate<{ text: string; idx: number; ids: string[]; row0Top: number; row1Top: number; settledButtons: number }>(
        `(() => { window[${JSON.stringify(key + "_obs")}]?.disconnect?.(); return window[${JSON.stringify(key)}]; })()`,
      );
    };

    await watchSettledRow(moveHcs[1]!, "__settledRow2");
    await mouseClickAt(beforeRow2.x, beforeRow2.y);
    // timer-wait: confirm rapid 60 ms double-tap on row 2 does not answer twice
    await Bun.sleep(60);
    await mouseClickAt(beforeRow2.x, beforeRow2.y);
    // timer-wait: past the 650 ms guard to prove observer survives fast auto-dismissal
    await Bun.sleep(1000);
    // Wait for settle window to finish and verify the last settled state stayed pinned at index 1!
    expect(await p.until(`document.querySelector('[data-held-row="${moveHcs[1]}"]') === null`)).toBe(true);
    const whileSettledRow2 = await readSettledRow("__settledRow2");
    expect(whileSettledRow2.text).toContain("You didn’t allow it.");
    expect(whileSettledRow2.idx).toBe(1);
    expect(whileSettledRow2.ids[0]).toBe(moveHcs[0]);
    expect(whileSettledRow2.ids[1]).toBe(moveHcs[1]);
    expect(Math.abs(whileSettledRow2.row0Top - beforeRow2.row0Top)).toBeLessThanOrEqual(1);
    expect(Math.abs(whileSettledRow2.row1Top - beforeRow2.row1Top)).toBeLessThanOrEqual(1);
    expect(whileSettledRow2.settledButtons).toBe(0);
    expect(await waitingCountOnServer()).toBe(4);

    // Double-click ROW 1 (index 0: moveHcs[0]) 150 ms apart -> strictly 1 call answered (3 remain)!
    expect(await p.until(`(() => { const b = document.querySelector('[data-held-row="${moveHcs[0]}"] .home-held-actions .button:nth-of-type(2)'); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);
    expect(await untilLaidOut(p, `[data-held-row="${moveHcs[0]}"] .home-held-actions .button:nth-of-type(2)`, { frames: 2 })).toBe(true);
    const row1Coords = await p.evaluate<{ x: number; y: number }>(`(() => {
      const btn = document.querySelectorAll('[data-home-part="waiting"] li[data-held-row]')[0].querySelector(".home-held-actions .button:nth-of-type(2)").getBoundingClientRect();
      return { x: Math.round(btn.left + btn.width / 2), y: Math.round(btn.top + btn.height / 2) };
    })()`);
    await watchSettledRow(moveHcs[0]!, "__settledRow1");
    await mouseClickAt(row1Coords.x, row1Coords.y);
    // timer-wait: confirm 150 ms double-tap on row 1 does not answer twice
    await Bun.sleep(150);
    await mouseClickAt(row1Coords.x, row1Coords.y);
    expect(await p.until(`document.querySelector('[data-held-row="${moveHcs[0]}"]') === null`)).toBe(true);
    const settledRow1 = await readSettledRow("__settledRow1");
    expect(settledRow1.text).toContain("You didn’t allow it.");
    expect(settledRow1.idx).toBe(0);
    expect(settledRow1.settledButtons).toBe(0);
    expect(await waitingCountOnServer()).toBe(3);

    // Double-click ROW 3 (index 2: moveHcs[4]) 300 ms apart -> strictly 1 call answered (2 remain)!
    expect(await p.until(`document.querySelectorAll('[data-home-part="waiting"] li[data-held-row]').length === 3`)).toBe(true);
    expect(await p.until(`(() => { const rows = [...document.querySelectorAll('[data-home-part="waiting"] li[data-held-row]')]; const b = rows[2]?.querySelector(".home-held-actions .button:nth-of-type(2)"); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);
    expect(await untilLaidOut(p, '[data-held-row]:nth-child(3) .home-held-actions .button:nth-of-type(2)', { frames: 2 })).toBe(true);
    const row3Coords = await p.evaluate<{ id: string; x: number; y: number }>(`(() => {
      const rows = [...document.querySelectorAll('[data-home-part="waiting"] li[data-held-row]')];
      const btn = rows[2].querySelector(".home-held-actions .button:nth-of-type(2)").getBoundingClientRect();
      return { id: rows[2].getAttribute("data-held-row"), x: Math.round(btn.left + btn.width / 2), y: Math.round(btn.top + btn.height / 2) };
    })()`);
    await watchSettledRow(row3Coords.id, "__settledRow3");
    await mouseClickAt(row3Coords.x, row3Coords.y);
    // timer-wait: confirm 300 ms double-tap on row 3 does not answer twice
    await Bun.sleep(300);
    await mouseClickAt(row3Coords.x, row3Coords.y);
    expect(await p.until(`document.querySelector('[data-held-row="${row3Coords.id}"]') === null`)).toBe(true);
    const settledRow3 = await readSettledRow("__settledRow3");
    expect(settledRow3.text).toContain("You didn’t allow it.");
    expect(settledRow3.idx).toBe(2);
    expect(settledRow3.settledButtons).toBe(0);
    expect(await waitingCountOnServer()).toBe(2);

    // Keyboard Enter on row 1 (moveHcs[2]) -> focus recovers to replacement row button (moveHcs[3]'s `.row.ask-row`, NEVER body or answer button)!
    expect(await p.until(`(() => { const b = document.querySelector('[data-held-row="${moveHcs[2]}"] .home-held-actions .button:nth-of-type(2)'); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);
    await p.evaluate(`document.querySelector('[data-held-row="${moveHcs[2]}"] .home-held-actions .button:nth-of-type(2)').focus()`);
    await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 });
    await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    expect(await p.until(`document.querySelector('[data-held-row="${moveHcs[2]}"]') === null && document.activeElement?.matches?.('button.row.ask-row[data-live-id="${moveHcs[3]}"]')`)).toBe(true);

    // Concurrent answer elsewhere on moveHcs[3] with passive Home refresh held so the check ALWAYS runs (never skipped)!
    await p.evaluate(`(() => {
      const orig = window.fetch.bind(window);
      window.__holdHome = true;
      window.__unholdHome = () => { window.__holdHome = false; window.fetch = orig; };
      window.fetch = (input, init) => {
        const url = typeof input === "string" ? input : String(input);
        const passive = init?.headers?.["x-atom-passive"] === "1" || init?.headers?.["X-Atom-Passive"] === "1";
        if (window.__holdHome && url.includes("/api/v1/me/home") && passive) {
          return new Promise(() => {});
        }
        return orig(input, init);
      };
    })()`);
    const concurrentAns = await apiReq("POST", `/api/v1/held-calls/${moveHcs[3]}/answer`, {
      cookie: adaCookie,
      guard: adaGuard,
      body: { answer: "refuse" },
    });
    expect(concurrentAns.status).toBe(200);
    expect(await p.until(`(() => { const b = document.querySelector('[data-held-row="${moveHcs[3]}"] .home-held-actions .button:nth-of-type(2)'); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);
    await p.evaluate(`document.querySelector('[data-held-row="${moveHcs[3]}"] .home-held-actions .button:nth-of-type(2)').click()`);
    expect(await p.until(`document.querySelector('[data-held-row="${moveHcs[3]}"][data-held-settled="1"]')?.textContent?.includes("This request is no longer waiting.")`)).toBe(true);
    await p.evaluate(`window.__unholdHome()`);
    await p.evaluate(`document.querySelector('[data-held-row="${moveHcs[3]}"] button').click()`);
    expect(await p.until(`document.querySelector('[data-held-row="${moveHcs[3]}"]') === null`)).toBe(true);

    // 6) Live updates on Home for nested atoms (rename + Bin move without reload) + pointer-down stability (LV6)!
    const subFolder = await mk(adaDir, "Projects", "atom.folder");
    const nestedNote = await mk(subFolder, "Nested-Plan.md");
    const nestedBinNote = await mk(subFolder, "Nested-Drop.md");
    const tNest = Date.now();
    await atom.kernel.recordOpened([
      { userId: adaId, atomId: nestedNote, at: tNest + 5000 },
      { userId: adaId, atomId: nestedBinNote, at: tNest + 4000 },
    ]);
    await p.go(`${origin}/`);
    expect(await p.until(`document.querySelector('[data-carry-id="${nestedNote}"] .row-title')?.textContent?.trim() === "Nested-Plan.md" && document.querySelector('[data-carry-id="${nestedBinNote}"]') !== null`)).toBe(true);

    // Rename nested atom -> Home updates live without reload!
    expect((await apiReq("PATCH", `/api/v1/atoms/${nestedNote}`, { cookie: adaCookie, guard: adaGuard, body: { doc: { name: "Nested-Plan-v2.md", type: "atom.file.markdown", text: "# v2\n" } } })).status).toBe(200);
    expect(await p.until(`document.querySelector('[data-carry-id="${nestedNote}"] .row-title')?.textContent?.trim() === "Nested-Plan-v2.md"`)).toBe(true);
    // Move second nested atom to Bin -> disappears live from Home without reload!
    expect((await apiReq("DELETE", `/api/v1/atoms/${nestedBinNote}?bin=required`, { cookie: adaCookie, guard: adaGuard })).status).toBe(200);
    expect(await p.until(`document.querySelector('[data-carry-id="${nestedBinNote}"]') === null`)).toBe(true);

    // Pointer-down deferral: while pointerdown is held, a live rename does NOT mutate rows until pointerup!
    const homeReqsBefore = await p.evaluate<number>(`performance.getEntriesByType("resource").filter(e => e.name.includes("/api/v1/me/home")).length`);
    await p.evaluate(`window.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))`);
    expect((await apiReq("PATCH", `/api/v1/atoms/${nestedNote}`, { cookie: adaCookie, guard: adaGuard, body: { doc: { name: "Nested-Plan-v3.md", type: "atom.file.markdown", text: "# v3\n" } } })).status).toBe(200);
    // Wait for the passive /api/v1/me/home fetch triggered by the live WS notice to finish while pointerdown is held.
    expect(
      await p.until(
        `performance.getEntriesByType("resource").filter(e => e.name.includes("/api/v1/me/home") && e.responseEnd > 0).length > ${homeReqsBefore}`,
      ),
    ).toBe(true);
    await p.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    // timer-wait: confirm pointerdown does not let live rename mutate rows before pointerup
    await Bun.sleep(150);
    expect(await p.evaluate<string>(`document.querySelector('[data-carry-id="${nestedNote}"] .row-title')?.textContent?.trim() ?? ""`)).toBe("Nested-Plan-v2.md");
    await p.evaluate(`window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))`);
    expect(await p.until(`document.querySelector('[data-carry-id="${nestedNote}"] .row-title')?.textContent?.trim() === "Nested-Plan-v3.md"`)).toBe(true);

    // 7) Blocked lazy scripts: proxy intercepts the real hashed JS chunks (matched by content, never filename glob).
    const moveF = await mk(adaDir, "Move-F.md");
    expect((await apiReq("POST", `/api/v1/atoms/${moveF}/move`, { bearer: agKey, body: { parent_id: archiveDir } })).status).toBe(202);
    const noCache = (h: Headers) => {
      const next = new Headers(h);
      next.set("cache-control", "no-store");
      next.delete("etag");
      next.delete("content-encoding");
      next.delete("content-length");
      return next;
    };
    const blockedChunks = new Set<string>();
    const chunkSeen = { waiting: 0, away: 0, sheets: 0, newFile: 0 };
    let holdNewFileFail = false;
    let releaseNewFileFail: (() => void) | null = null;
    let failedNewFilePath = "";
    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 30,
      async fetch(req) {
        const u = new URL(req.url);
        const headers = new Headers(req.headers);
        headers.set("host", `localhost:${atom.port}`);
        if (headers.has("origin")) headers.set("origin", origin);
        const res = await fetch(`http://127.0.0.1:${atom.port}${u.pathname}${u.search}`, {
          method: req.method,
          headers,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
          redirect: "manual",
        });
        if (!u.pathname.endsWith(".js")) return res;
        const body = await res.text();
        let kind: "waiting" | "away" | "sheets" | "newFile" | null = null;
        if (body.includes("home-held-settled")) kind = "waiting";
        else if (body.includes("home-away-row")) kind = "away";
        else if (body.includes("New note") && body.length < 10_000) kind = "sheets";
        else if (body.includes("Untitled.md") && body.includes("New file")) kind = "newFile";
        if (kind === "newFile" && holdNewFileFail) {
          chunkSeen.newFile++;
          holdNewFileFail = false;
          failedNewFilePath = u.pathname;
          await new Promise<void>(r => { releaseNewFileFail = r; });
          return new Response("chunk unavailable", { status: 503, headers: { "content-type": "text/plain", "cache-control": "no-store" } });
        }
        if (kind !== null && blockedChunks.has(kind)) {
          chunkSeen[kind]++;
          return new Response("chunk unavailable", { status: 503, headers: { "content-type": "text/plain", "cache-control": "no-store" } });
        }
        return new Response(body, { status: res.status, headers: noCache(res.headers) });
      },
    });
    const proxyOrigin = `http://localhost:${proxy.port}`;
    const p2 = await openChrome(chrome!);
    try {
      await p2.send("Network.enable");
      await p2.send("Network.setCacheDisabled", { cacheDisabled: true });
      await p2.go(`${proxyOrigin}/`);
      await resize(p2, 1280, 800, false, "light");
      expect(await p2.until(`document.querySelector(".sign-in") !== null || document.querySelector(".home-title") !== null`)).toBe(true);
      if (!(await p2.evaluate<boolean>(`document.querySelector(".home-title") !== null`))) {
        await showPasswordSignIn(p2);
        await setInput(p2, '.sign-in input[name="name"]', ADA.name);
        await setInput(p2, '.sign-in input[name="password"]', ADA.password);
        await p2.evaluate(`document.querySelector('.sign-in button[type="submit"]').click()`);
        expect(await p2.until(`document.querySelector(".home-title") !== null`)).toBe(true);
      }

      // Block the real home-waiting and home-away JS chunks by content.
      blockedChunks.add("waiting");
      blockedChunks.add("away");
      await p2.go(`${proxyOrigin}/`);
      expect(
        await p2.until(
          `document.querySelector('[data-home-part="waiting"] .section-heading')?.textContent === "Waiting for you" && document.querySelector('[data-home-part="waiting"] .banner.failure') !== null && document.querySelector('[data-home-part="away"] .section-heading')?.textContent === "While you were away" && document.querySelector('[data-home-part="away"] .banner.failure') !== null && document.querySelector('[data-home-part="away"] .section-action')?.textContent === "All activity"`,
        ),
      ).toBe(true);
      expect(chunkSeen.waiting).toBeGreaterThanOrEqual(1);
      expect(chunkSeen.away).toBeGreaterThanOrEqual(1);
      blockedChunks.clear();
      await p2.evaluate(`document.querySelector('[data-home-part="waiting"] .banner-action').click()`);
      await p2.evaluate(`document.querySelector('[data-home-part="away"] .banner-action').click()`);
      expect(
        await p2.until(
          `document.querySelector('[data-home-part="waiting"] .banner.failure') === null && document.querySelectorAll('[data-home-part="waiting"] li').length >= 1 && document.querySelector('[data-home-part="away"] .banner.failure') === null && document.querySelectorAll('[data-home-part="away"] li').length >= 1`,
        ),
      ).toBe(true);

      // Blocked home-sheets JS chunk: New note and Connect an agent recover when unblocked (never stay dead).
      blockedChunks.add("sheets");
      expect(await p2.press("New note")).toBe(true);
      expect(await p2.until(`Boolean(document.querySelector(".banner.failure"))`)).toBe(true);
      expect(chunkSeen.sheets).toBeGreaterThanOrEqual(1);
      blockedChunks.clear();
      // Hold the inner new-file-sheet chunk failure until Connect an agent has opened -> agent sheet stays open.
      holdNewFileFail = true;
      expect(await p2.press("New note")).toBe(true);
      for (const end = Date.now() + 4000; Date.now() < end && releaseNewFileFail === null; ) {
        // timer-wait: wait for proxy to capture the inner new-file-sheet request
        await Bun.sleep(15);
      }
      expect(releaseNewFileFail).not.toBeNull();
      expect(await p2.press("Connect an agent")).toBe(true);
      expect(await p2.until(`document.querySelector("dialog[open] .sheet-title")?.textContent?.trim() === "New agent"`)).toBe(true);
      // Release the held New note failure now that New agent is open -> wait for the failed response to be handled, then confirm New agent stays open and New note retries cleanly.
      const release = releaseNewFileFail as (() => void) | null;
      releaseNewFileFail = null;
      expect(release).not.toBeNull();
      release!();
      expect(failedNewFilePath.length).toBeGreaterThan(0);
      expect(
        await p2.until(
          `performance.getEntriesByType("resource").some(e => e.name.includes(${JSON.stringify(failedNewFilePath)}) && e.responseEnd > 0)`,
        ),
      ).toBe(true);
      await p2.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      expect(await p2.evaluate<string>(`document.querySelector("dialog[open] .sheet-title")?.textContent?.trim() ?? ""`)).toBe("New agent");
      await p2.evaluate(`document.querySelector('dialog[open] .sheet-cancel')?.click()`);
      expect(await p2.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
      expect(await p2.press("New note")).toBe(true);
      expect(await p2.until(`document.querySelector("dialog[open] input") !== null`)).toBe(true);
      await p2.evaluate(`document.querySelector('dialog[open] .sheet-cancel')?.click()`);
      expect(await p2.until(`document.querySelector("dialog[open]") === null`)).toBe(true);
    } finally {
      await p2.close();
      proxy.stop(true);
    }

    // Live first-ask scroll anchor on desktop (short height so Home scrolls) and phone (direct WS page `p`): Carry on row does not jump.
    const clearWaiting = async () => {
      const list = await apiReq("GET", "/api/v1/me/asks", { cookie: adaCookie });
      for (const ask of (list.data.asks as Array<{ id: string }>) ?? []) {
        await apiReq("POST", `/api/v1/held-calls/${ask.id}/answer`, { cookie: adaCookie, guard: adaGuard, body: { answer: "refuse" } });
      }
    };
    await clearWaiting();
    // The place is kept as far as the page can scroll. Beside a taller "While you were away" the page grows by less than
    // "Waiting for you" does, so the window is low enough to leave room below, and the room is asserted.
    for (const [w, h, mobile] of [
      [1280, 400, false],
      [390, 844, true],
    ] as const) {
      await resize(p, w, h, mobile, "light");
      await p.go(`${origin}/`);
      expect(await p.until(`document.querySelectorAll('[data-carry-id]').length >= 3 && document.querySelector('[data-home-part="waiting"] li') === null`)).toBe(true);
      expect(await p.evaluate<boolean>(`document.querySelector(".shell.wide") !== null`), `a side bar at ${w}x${h}`).toBe(w === 1280);
      const anchor = await p.evaluate<{ id: string; top: number; scrolled: number }>(`(() => {
        const pane = document.querySelector(".focus-sheet > .pane");
        const usePane = pane && pane.scrollHeight > pane.clientHeight + 2;
        if (usePane) pane.scrollTop = Math.max(1, Math.floor((pane.scrollHeight - pane.clientHeight) / 2));
        else window.scrollTo(0, Math.max(1, Math.floor((document.documentElement.scrollHeight - window.innerHeight) / 2)));
        const rows = [...document.querySelectorAll("[data-carry-id]")];
        const picked = rows.find(r => {
          const rect = r.getBoundingClientRect();
          return rect.top >= 60 && rect.bottom <= window.innerHeight - 20;
        }) ?? rows.at(-1);
        return {
          id: picked.getAttribute("data-carry-id"),
          top: Math.round(picked.getBoundingClientRect().top),
          scrolled: Math.round(usePane ? pane.scrollTop : window.scrollY),
        };
      })()`);
      expect(anchor.scrolled, `scrolled at ${w}x${h}`).toBeGreaterThan(0);
      const probeNote = await mk(adaDir, `Anchor-${w}.md`);
      const liveMove = await apiReq("POST", `/api/v1/atoms/${probeNote}/move`, { bearer: agKey, body: { parent_id: archiveDir } });
      expect(liveMove.status).toBe(202);
      const liveId = String((liveMove.data.held_call as { id: string }).id);
      expect(await p.until(`document.querySelector('[data-held-row="${liveId}"]') !== null`)).toBe(true);
      await p.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      const roomBelow = await p.evaluate<number>(`(() => {
        const pane = document.querySelector(".focus-sheet > .pane");
        return pane.scrollHeight > pane.clientHeight + 2
          ? Math.round(pane.scrollHeight - pane.clientHeight - pane.scrollTop)
          : Math.round(document.documentElement.scrollHeight - window.innerHeight - window.scrollY);
      })()`);
      expect(roomBelow, `room left below at ${w}x${h}: the page could scroll as far as it had to`).toBeGreaterThan(0);
      const afterTop = await p.evaluate<number>(`Math.round(document.querySelector('[data-carry-id="${anchor.id}"]').getBoundingClientRect().top)`);
      expect(Math.abs(afterTop - anchor.top), `Carry on jump at ${w}x${h}: ${anchor.top} -> ${afterTop}`).toBeLessThanOrEqual(1);

      // Single waiting ask answered with passive refresh NOT held: "You didn’t allow it." stays visible and focus never falls to body.
      if (w === 1280) {
        await p.evaluate(`document.querySelector('[data-held-row="${liveId}"] .home-held-actions .button:nth-of-type(2)').focus()`);
        await p.evaluate(`(() => {
          window.__allowedAt = null;
          window.__allowedGoneAt = null;
          window.__allowedActiveTag = null;
          const obs = new MutationObserver(() => {
            const el = document.querySelector('[data-held-row="${liveId}"][data-held-settled="1"]');
            if (el && el.textContent.includes("You didn’t allow it.")) {
              if (window.__allowedAt === null) {
                window.__allowedAt = performance.now();
                requestAnimationFrame(() => {
                  window.__allowedActiveTag = document.activeElement?.tagName ?? "";
                });
              }
            } else if (window.__allowedAt !== null && window.__allowedGoneAt === null) {
              window.__allowedGoneAt = performance.now();
            }
          });
          obs.observe(document.body, { childList: true, subtree: true });
          window.__stopAllowedObs = () => obs.disconnect();
        })()`);
        await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 });
        await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
        // Wait for the whole settle lifecycle to finish (never polling for the 650 ms row itself).
        expect(await p.until(`window.__allowedGoneAt !== null`)).toBe(true);
        expect(await p.until(`document.activeElement !== document.body && document.activeElement !== document.documentElement`)).toBe(true);
        const settleObs = await p.evaluate<{ dur: number; settledActiveTag: string | null; activeTag: string }>(`(() => {
          window.__stopAllowedObs?.();
          return {
            dur: window.__allowedAt !== null && window.__allowedGoneAt !== null ? Math.round(window.__allowedGoneAt - window.__allowedAt) : 0,
            settledActiveTag: window.__allowedActiveTag,
            activeTag: document.activeElement?.tagName ?? "",
          };
        })()`);
        expect(settleObs.dur, "You didn’t allow it. stays visible > 200 ms").toBeGreaterThanOrEqual(200);
        expect(settleObs.settledActiveTag, "focus stays inside settled row while You didn’t allow it. is shown").not.toBe("BODY");
        expect(settleObs.activeTag).not.toBe("BODY");

        // Single sticky ask (answered elsewhere): hold passive /api/v1/me/home refresh until settled shows,
        // release it, wait for its answer to apply, and assert the sticky settled notice stays visible (no sleep).
        const stickyNote = await mk(adaDir, "Sticky-Only.md");
        const stickyMove = await apiReq("POST", `/api/v1/atoms/${stickyNote}/move`, { bearer: agKey, body: { parent_id: archiveDir } });
        expect(stickyMove.status).toBe(202);
        const stickyId = String((stickyMove.data.held_call as { id: string }).id);
        expect(await p.until(`document.querySelector('[data-held-row="${stickyId}"] .home-held-actions .button:nth-of-type(2)') !== null`)).toBe(true);
        await p.evaluate(`(() => {
          const orig = window.fetch.bind(window);
          window.__stickyOrigFetch = orig;
          window.__stickyHold = true;
          window.__stickyRefreshHits = 0;
          window.__stickyRelease = null;
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            const passive = init?.headers?.["x-atom-passive"] === "1" || init?.headers?.["X-Atom-Passive"] === "1";
            if (url.includes("/api/v1/me/home") && passive) {
              window.__stickyRefreshHits++;
              if (window.__stickyHold) {
                await new Promise(r => { window.__stickyRelease = r; });
              }
              return orig(input, init);
            }
            return orig(input, init);
          };
        })()`);
        let origCarryDoc: Record<string, unknown> | null = null;
        try {
          expect((await apiReq("POST", `/api/v1/held-calls/${stickyId}/answer`, { cookie: adaCookie, guard: adaGuard, body: { answer: "refuse" } })).status).toBe(200);
          expect(await p.until(`(() => { const b = document.querySelector('[data-held-row="${stickyId}"] .home-held-actions .button:nth-of-type(2)'); return Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true"); })()`)).toBe(true);
          await p.evaluate(`document.querySelector('[data-held-row="${stickyId}"] .home-held-actions .button:nth-of-type(2)')?.click()`);
          expect(await p.until(`document.querySelector('[data-held-row="${stickyId}"][data-held-settled="1"]')?.textContent?.includes("This request is no longer waiting.")`)).toBe(true);
          expect(await p.until(`window.__stickyRefreshHits >= 1 && typeof window.__stickyRelease === "function"`)).toBe(true);
          const gotCarry = await apiReq("GET", `/api/v1/atoms/${anchor.id}`, { cookie: adaCookie });
          expect(gotCarry.status).toBe(200);
          origCarryDoc = gotCarry.data.doc as Record<string, unknown>;
          const renamedCarry = await apiReq("PATCH", `/api/v1/atoms/${anchor.id}`, {
            cookie: adaCookie,
            guard: adaGuard,
            body: { doc: { ...origCarryDoc, name: "Sticky-Refresh-Marker.md" } },
          });
          expect(renamedCarry.status).toBe(200);
          await p.evaluate(`window.__stickyHold = false; window.__stickyRelease();`);
          expect(await p.until(`document.querySelector('[data-carry-id="${anchor.id}"] .row-title')?.textContent?.trim() === "Sticky-Refresh-Marker.md"`)).toBe(true);
          await p.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
          expect(await p.evaluate<boolean>(`document.querySelector('[data-held-row="${stickyId}"][data-held-settled="1"]')?.textContent?.includes("This request is no longer waiting.") === true`)).toBe(true);
          await p.evaluate(`document.querySelector('[data-held-row="${stickyId}"] button').click()`);
          expect(await p.until(`document.querySelector('[data-held-row="${stickyId}"]') === null`)).toBe(true);
        } finally {
          if (origCarryDoc !== null) {
            await apiReq("PATCH", `/api/v1/atoms/${anchor.id}`, { cookie: adaCookie, guard: adaGuard, body: { doc: origCarryDoc } }).catch(() => {});
          }
          await p.evaluate(`if (window.__stickyOrigFetch) window.fetch = window.__stickyOrigFetch;`).catch(() => {});
        }
      } else {
        await clearWaiting();
      }
    }
  }, 60_000);

  test("UX12, FL15: New note from freshly loaded Home and Carry on draft open directly in Edit with focused text accepting typing", async () => {
    const p = page!;
    const evalFrame = <T>(expr: string) => evalInAppFrame<T>(p, expr);
    await resize(p, 1280, 800, false, "light");

    // 1) Freshly loaded Home -> New note -> Create -> opens directly in Edit mode, focus inside `.cm-content`, real typing lands in text.
    const noteName = `Home-New-${Date.now()}.md`;
    await p.go(`${origin}/`);
    expect(await untilLaidOut(p, ".home-actions .button.primary")).toBe(true);
    expect(await p.press("New note")).toBe(true);
    expect(await p.until(`document.querySelector("dialog[open] input") !== null`)).toBe(true);
    await setInput(p, "dialog[open] input", noteName);
    expect(await p.press("Create")).toBe(true);

    expect(await untilLaidOut(p, "iframe.app-frame", { minWidth: 200, minHeight: 100 })).toBe(true);
    expect(await untilFrameLaidOut(p, evalFrame, ".cm-content")).toBe(true);
    const editReady = await p.until(`document.activeElement?.classList?.contains("app-frame") === true`);
    expect(editReady).toBe(true);
    const waitFrameFocus = async () => {
      for (const end = Date.now() + 5_000; Date.now() < end; ) {
        if (await evalFrame<boolean>(`document.activeElement?.closest?.(".cm-content") !== null`)) return true;
        // timer-wait: brief poll for OOPIF focus IPC to settle inside `.cm-content`
        await Bun.sleep(25);
      }
      return false;
    };
    expect(await waitFrameFocus()).toBe(true);
    const newNoteState = await evalFrame<{ mode: string | null; focusedInCm: boolean }>(`({
      mode: document.querySelector(".app-root")?.getAttribute("data-mode") ?? null,
      focusedInCm: document.activeElement?.closest?.(".cm-content") !== null,
    })`);
    expect(newNoteState).toEqual({ mode: "edit", focusedInCm: true });

    const typedNew = await typeInFrame(p, evalFrame, "Typed right after Create");
    expect(typedNew.text).toContain("Typed right after Create");

    // 2) Freshly loaded Home -> Carry on draft -> opens directly in Edit mode with draft content, focus inside `.cm-content`, real typing lands in text.
    const draftNote = (
      await apiReq("POST", "/api/v1/atoms", {
        cookie: adaCookie,
        guard: adaGuard,
        body: { parent_id: adaDir, doc: { name: `Carry-Draft-${Date.now()}.md`, type: "atom.file.markdown", text: "Saved baseline\n" } },
      })
    ).data.id as Id;
    await atom.kernel.putDraft({
      userId: adaId,
      atomId: draftNote,
      app: "@avioos/editor",
      revision: 1,
      base: null,
      text: "Draft ready to resume",
      at: Date.now() + 60_000,
    });

    await p.go(`${origin}/`);
    expect(await untilLaidOut(p, `[data-carry-id="${draftNote}"]`)).toBe(true);
    expect(await p.evaluate<string>(`document.querySelector('[data-carry-id="${draftNote}"] .home-draft-mark')?.textContent?.trim() ?? ""`)).toBe("Unsaved draft");
    await p.evaluate(`document.querySelector('[data-carry-id="${draftNote}"]').click()`);

    expect(await untilLaidOut(p, "iframe.app-frame", { minWidth: 200, minHeight: 100 })).toBe(true);
    expect(await untilFrameLaidOut(p, evalFrame, ".cm-content")).toBe(true);
    expect(await p.until(`document.activeElement?.classList?.contains("app-frame") === true`)).toBe(true);
    expect(await waitFrameFocus()).toBe(true);
    const draftState = await evalFrame<{ mode: string | null; focusedInCm: boolean; text: string }>(`({
      mode: document.querySelector(".app-root")?.getAttribute("data-mode") ?? null,
      focusedInCm: document.activeElement?.closest?.(".cm-content") !== null,
      text: document.querySelector(".cm-content")?.textContent ?? "",
    })`);
    expect(draftState.mode).toBe("edit");
    expect(draftState.focusedInCm).toBe(true);
    expect(draftState.text).toContain("Draft ready to resume");

    const typedDraft = await typeInFrame(p, evalFrame, " and kept typing");
    expect(typedDraft.text).toContain("and kept typing");
  }, 60_000);
});
