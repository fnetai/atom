// LV6, LV7, LV8 (the-live-updates.md): the shell's WebSocket live-updates client in headless
// Chrome with real password sign-in sessions (no synthetic askedBy). Verifies quiet in-place
// updates, X-Atom-Passive: 1 session `used` preservation, focus recovery, Inspector source/selection
// preservation, ⌘K freeze, coalescing, Home/Atoms/Sites/AppView/Consent live behavior, history
// cleanup on removal/revocation, 4401 & 1006+401 sign-out, reconnect catch-up, 30 s hidden-tab
// pause, and the 30 s calm paused banner. In CI Chrome must exist; elsewhere skipped if absent.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { Id } from "../../contract/model";
import { SHELL_BUILD } from "./shell/files";
import { Coalescer } from "../shell/coalesce";
import { parse4429WaitMs, WatchBudget } from "../shell/watch-budget";
import { appGone, LIVE_PAUSED, SAID, VIEW_GONE } from "../shell/words";
import { archive } from "./registry/files/testing";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { start, type Started } from "./start";
import { chromeOf, clickWhen, expectFocus, nextFrames, openChrome, requireChromeInCi, resize as chromeResize, shellReady, showPasswordSignIn, typeInFrame, withoutLiveNews, type Page } from "./testing/chrome";
import { keepPrefs } from "./yours/prefs";

const chrome = chromeOf();
requireChromeInCi(chrome, "LV6: CI has no Chrome to check live updates with");

const lines: string[] = [];
const log: Log = { info: line => lines.push(line), error: line => lines.push(line) };
const ADMIN = { name: "admin@atom.test", password: "the administrator's own password" };
const ENTRY = "dist/app/esm/index.js";
const MODULE = `export function createApp({ container }) {
  return {
    run(props) {
      window.__appRuns = (window.__appRuns || 0) + 1;
      container.textContent = "app:" + props.atom.id + ":runs=" + window.__appRuns;
      return { dispose() { window.__appDisposed = true; } };
    },
  };
}\n`;

let atom: Started | undefined;
let origin: string;
let adminCookie = "";
let adminGuard = "";
let rootDir: Id;

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 6000, label = "condition"): Promise<T> {
  const deadline = Date.now() + ms;
  let last: T;
  for (;;) {
    last = await fn();
    if (pred(last)) return last;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}; last=${JSON.stringify(last)}`);
    await Bun.sleep(40);
  }
}

async function adminAsk(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const raw = body instanceof Uint8Array;
  const headers: Record<string, string> = { host: `localhost:${atom!.port}`, origin, cookie: adminCookie };
  if (method !== "GET") headers["x-atom-guard"] = adminGuard;
  if (body !== undefined && !raw) headers["content-type"] = "application/json";
  const res = await fetch(`http://127.0.0.1:${atom!.port}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : raw ? (body as never) : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text) };
}

async function publishApp(
  name: string,
  grants: string[] = ["atom.get"],
  opens: string[] = ["atom", "atom.folder"],
  asks: string[] = grants,
): Promise<void> {
  const sent = archive([{ path: `package/${ENTRY}`, content: MODULE }]);
  expect((await adminAsk("PUT", `/api/v1/registry/@live/${name}/files/${sent.digest}`, sent.bytes)).status).toBeLessThan(202);
  expect(
    (
      await adminAsk("PUT", `/api/v1/registry/@live/${name}/1.0.0`, {
        kind: "fnet.flow",
        doc: { app: { entry: ENTRY, opens, asks } },
        files: { build: sent.digest },
      })
    ).status,
  ).toBe(201);
  expect(
    (
      await adminAsk("PUT", `/api/v1/registry/@live/${name}/1.0.0/app`, {
        app: true,
        opens,
        grants,
        current: ADMIN.password,
      })
    ).status,
  ).toBe(200);
}

async function resize(p: Page, width: number, height: number, mobile: boolean): Promise<void> {
  await chromeResize(
    p,
    { width, height, mobile },
    shellReady(height),
  );
}

/** Returns all session atoms belonging to `userId` (stored under `sessions/<userId>`, A6). */
async function userSessions(userId: Id) {
  const parent = await atom!.kernel.child((await atom!.kernel.byUrn("sessions"))!.id, userId);
  return parent ? (await atom!.kernel.children(parent.id, { limit: 100 })).atoms : [];
}

/** Navigates to `url` and waits for the new page's WebSocket to complete its initial `watch` handshake. */
async function goLive(p: Page, url: string): Promise<void> {
  const before = atom!.watch.watchCount;
  const openBefore = atom!.watch.openCount;
  await p.go(url);
  try {
    await waitFor(async () => atom!.watch.watchCount, n => n > before, 5000, `live watch ready after ${url}`);
  } catch (err) {
    const diag = await p
      .evaluate<unknown>(`({
        href: location.href,
        visibilityState: document.visibilityState,
        wsEvents: window.__wsEvents || null,
        wsList: (window.__wsList || []).map(w => ({ url: w.url, readyState: w.readyState, closeCode: w.__closeCode ?? null, closeReason: w.__closeReason ?? null, err: w.__err ?? null })),
      })`)
      .catch(e => ({ evalError: String(e) }));
    const logTail = lines.slice(-15);
    throw new Error(
      `${(err as Error).message}; watchBefore=${before}; watchAfter=${atom!.watch.watchCount}; openBefore=${openBefore}; openAfter=${atom!.watch.openCount}; diag=${JSON.stringify(diag)}; logTail=${JSON.stringify(logTail)}`,
    );
  }
}

/** Creates an isolated user with its own My Atoms directory and LV10 watch budget. */
async function makeTestUser(slug: string, admin = true): Promise<{ creds: { name: string; password: string }; id: Id; dir: Id }> {
  const creds = { name: `${slug}@atom.test`, password: `${slug}'s own live updates password` };
  const kernel = atom!.kernel;
  const created = await adminAsk("POST", "/api/v1/atoms", {
    parent_id: (await kernel.byUrn("users"))!.id,
    doc: { name: creds.name, type: "atom.user" },
  });
  expect(created.status).toBe(201);
  const id = created.body.id as Id;
  const dir = (await kernel.child((await kernel.byUrn("userdirs"))!.id, id))!.id;
  expect((await adminAsk("PUT", `/api/v1/users/${id}/password`, { password: creds.password, current: ADMIN.password })).status).toBe(200);
  if (admin) {
    const adminsMembers = (await kernel.child((await kernel.byUrn("group/administrators"))!.id, "members"))!;
    await kernel.create({ parent_id: adminsMembers.id, doc: { name: id, type: "atom.group.member" } });
  }
  await keepPrefs(kernel, id, { atoms_view: "columns" });
  return { creds, id, dir };
}

/** Opens a fresh Chrome page with subclassable WebSocket and in-flight fetch diagnostics. */
async function openTrackedPage(): Promise<Page> {
  const p = await openChrome(chrome!);
  await p.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__wsEvents = [];
      window.__wsList = [];
      window.__inFlightFetches = 0;
      const origTrackFetch = window.fetch.bind(window);
      window.fetch = (...args) => {
        window.__inFlightFetches++;
        return origTrackFetch(...args).finally(() => {
          window.__inFlightFetches = Math.max(0, window.__inFlightFetches - 1);
        });
      };
      const push = ev => {
        window.__wsEvents.push(ev);
        if (window.__wsEvents.length > 60) window.__wsEvents.shift();
      };
      const OrigWS = window.WebSocket;
      window.WebSocket = class extends OrigWS {
        constructor(url, protocols) {
          super(url, protocols);
          this.__closeCode = null;
          this.__closeReason = null;
          this.__err = null;
          window.__wsList.push(this);
          push({ dir: "open-call", at: Date.now() });
          const origSend = this.send.bind(this);
          this.send = data => {
            try { push({ dir: "out", at: Date.now(), data: String(data).slice(0, 300) }); } catch {}
            return origSend(data);
          };
          this.addEventListener("open", () => push({ dir: "open", at: Date.now() }));
          this.addEventListener("message", ev => {
            try { push({ dir: "in", at: Date.now(), data: String(ev.data).slice(0, 300) }); } catch {}
          });
          this.addEventListener("error", () => {
            this.__err = true;
            push({ dir: "error", at: Date.now() });
          });
          this.addEventListener("close", ev => {
            this.__closeCode = ev.code;
            this.__closeReason = ev.reason;
            push({ dir: "close", at: Date.now(), code: ev.code, reason: ev.reason });
          });
        }
      };
    })();`,
  });
  return p;
}

/** Signs in inside the browser page via the real SignIn form so cookie + guard + WS are 100% real. */
async function browserSignIn(p: Page, creds: { name: string; password: string }): Promise<void> {
  await p.go(`${origin}/`);
  const alreadyIn = await waitFor(
    () => p.evaluate<string>(`document.querySelector('.sign-in') ? "signin" : document.querySelector('.shell') ? "shell" : ""`),
    s => s !== "",
    5000,
    "sign-in form or shell",
  );
  if (alreadyIn === "shell") await browserSignOut(p);
  await showPasswordSignIn(p);
  const watchBefore = atom!.watch.watchCount;
  await p.evaluate(`(() => {
    const n = document.querySelector('input[name="name"]');
    const pw = document.querySelector('input[name="password"]');
    n.value = ${JSON.stringify(creds.name)};
    pw.value = ${JSON.stringify(creds.password)};
    document.querySelector('form').requestSubmit();
  })()`);
  await waitFor(
    () => p.evaluate<boolean>(`Boolean(document.querySelector('.shell'))`),
    Boolean,
    5000,
    "signed-in shell",
  );
  await waitFor(async () => atom!.watch.watchCount, n => n > watchBefore, 5000, "live watch handshake");
  await nextFrames(p);
}

/** Signs out inside the browser page by clearing the session cookie and reloading `/`. */
async function browserSignOut(p: Page): Promise<void> {
  await p.send("Network.clearBrowserCookies");
  await p.go(`${origin}/`);
  await waitFor(
    () => p.evaluate<boolean>(`Boolean(document.querySelector('.sign-in'))`),
    Boolean,
    5000,
    "signed-out form",
  );
  await showPasswordSignIn(p);
}

beforeAll(async () => {
  if (chrome === null) return;
  atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), log, {
    watch: { batchMs: 30, lookMs: 200 },
  });
  origin = `http://localhost:${atom.port}`;
  const kernel = atom.kernel;

  // Real admin setup + password sign-in.
  const code = lines.findLast(line => line.startsWith("the setup code: "))!.slice("the setup code: ".length);
  expect(
    (
      await fetch(`${origin}/api/v1/setup`, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ code, ...ADMIN }),
      })
    ).status,
  ).toBe(201);
  const signedIn = await fetch(`${origin}/api/v1/sign-in/password`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify(ADMIN),
  });
  expect(signedIn.status).toBe(200);
  adminGuard = ((await signedIn.json()) as { guard: string }).guard;
  adminCookie = signedIn.headers.get("set-cookie")!.split(";")[0]!;
  const meRes = await adminAsk("GET", "/api/v1/me");
  rootDir = meRes.body.directory;

  // Publish an initial app `@live/note-pad`.
  await publishApp("note-pad");

  // Publish a web archive for Sites live tests.
  const web1 = archive([{ path: "package/dist/index.html", content: "<!doctype html><title>v1</title>" }]);
  expect((await adminAsk("PUT", `/api/v1/registry/@live/site/files/${web1.digest}`, web1.bytes)).status).toBeLessThan(202);
  expect((await adminAsk("PUT", "/api/v1/registry/@live/site/1.0.0", { kind: "fnet.flow", files: { build: web1.digest } })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await atom?.stop();
});

describe("live updates in the shell (LV6, LV7, LV8)", () => {
  test("LV6 Coalescer: at most one refresh in flight per resource, combining bursts into one follow-up with >= 250 ms spacing", async () => {
    const c = new Coalescer();
    const starts: number[] = [];
    let releaseFirst!: () => void;
    let firstRunning = false;

    c.schedule("res", async () => {
      starts.push(Date.now());
      firstRunning = true;
      await new Promise<void>(r => {
        releaseFirst = r;
      });
      firstRunning = false;
    });
    await Promise.resolve();
    expect(starts.length).toBe(1);
    expect(firstRunning).toBe(true);

    // Three notices while first is in flight collapse into one follow-up.
    let calls = 0;
    const follow = async () => {
      starts.push(Date.now());
      calls++;
    };
    c.schedule("res", follow);
    c.schedule("res", follow);
    c.schedule("res", follow);
    expect(starts.length).toBe(1);

    releaseFirst();
    await waitFor(async () => calls, n => n === 1, 5000, "coalesced follow-up");
    expect(calls).toBe(1);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(230);
    c.clear();
  });

  test("LV10 WatchBudget: burst 8 immediate sends, ~1/s refill, rolling 10 s cap <= 18, zero timers", () => {
    const budget = new WatchBudget();
    let t = 1_000;
    // Burst 8 immediate sends (opening frame + 7 updates).
    for (let i = 0; i < 8; i++) {
      expect(budget.delayUntilSend(t)).toBe(0);
      budget.recordSend(t);
    }
    // 9th send must wait ~1 s.
    expect(budget.delayUntilSend(t)).toBeGreaterThanOrEqual(999);
    // Simulate continuous aggressive churn for 30 s: never exceeds 18 sends in any 10 s window.
    const sent: number[] = [];
    for (let i = 0; i < 8; i++) sent.push(1_000);
    for (let step = 0; step < 300; step++) {
      t += 100;
      if (budget.delayUntilSend(t) === 0) {
        budget.recordSend(t);
        sent.push(t);
        const inWindow = sent.filter(x => t - x <= 10_000).length;
        expect(inWindow).toBeLessThanOrEqual(18);
      }
    }
    expect(budget.localWindowWaitMs(t)).toBeGreaterThanOrEqual(1000);
    budget.reset();
    expect(budget.delayUntilSend(t)).toBe(0);
    expect(budget.localWindowWaitMs(t)).toBe(0);
  });

  test("LV8 parse4429WaitMs: strict parsing and clamping of watch-rate wait hint", () => {
    expect(parse4429WaitMs("watch rate limit; wait=1")).toBe(1000);
    expect(parse4429WaitMs("watch rate limit; wait=7")).toBe(7000);
    expect(parse4429WaitMs("watch rate limit; wait=10")).toBe(10_000);
    expect(parse4429WaitMs("watch rate limit; wait=0")).toBeNull();
    expect(parse4429WaitMs("watch rate limit; wait=11")).toBeNull();
    expect(parse4429WaitMs("watch rate limit; wait=999")).toBeNull();
    expect(parse4429WaitMs("watch rate limit; wait=abc")).toBeNull();
    expect(parse4429WaitMs("watch rate limit; wait=5 extra")).toBeNull();
    expect(parse4429WaitMs("watch rate limit")).toBeNull();
    expect(parse4429WaitMs("slow client")).toBeNull();
    expect(parse4429WaitMs("store busy")).toBeNull();
    expect(parse4429WaitMs("")).toBeNull();
  });

  if (chrome === null) return;

  test("LV1 LV2 LV6 quiet in-place updates, passive session used preservation, focus recovery, Inspector Show source & selection, ⌘K freeze, and failed refresh resilience", async () => {
    const user = await makeTestUser("lv6");
    const p = await openTrackedPage();
    try {
    await resize(p, 1280, 800, false);
    await browserSignIn(p, user.creds);

    // Create a workspace folder with three documents under the user's directory.
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "lv6-folder", type: "atom.folder" } })).body.id as Id;
    const docA = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "alpha", type: "atom", note: "keep-me" } })).body.id as Id;
    const docB = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "bravo", type: "atom" } })).body.id as Id;
    const docC = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "charlie", type: "atom" } })).body.id as Id;

    await goLive(p, `${origin}/atoms/${folder}`);
    // Wait for all initial columns (both rootDir and folder), Inspector hydration, and initial fetches to settle
    // before installing the LV6 MutationObserver or backdating session `used` (otherwise an in-flight non-passive
    // initial column/inspector/asks fetch can still own a `.waiting` mark or overwrite `used`).
    await waitFor(
      () =>
        p.evaluate<{ names: string[]; waitings: number; inspector: string; inFlight: number }>(`({
          names: [...document.querySelectorAll('.column .col-row-name')].map(e => e.textContent),
          waitings: document.querySelectorAll('.atoms-columns .waiting').length,
          inspector: document.querySelector('.inspector-name')?.textContent ?? "",
          inFlight: window.__inFlightFetches ?? 0,
        })`),
      s =>
        s.names.includes("lv6-folder") &&
        s.names.includes("alpha") &&
        s.names.includes("bravo") &&
        s.names.includes("charlie") &&
        s.waitings === 0 &&
        s.inspector === "lv6-folder" &&
        s.inFlight === 0,
      5000,
      "initial columns, inspector, and fetches settled",
    );

    // Track fetch calls (proving /api/v1/changes is never called and passive refreshes carry X-Atom-Passive: 1)
    // and any `.waiting` node added inside `.atoms-columns` during live refresh.
    await p.evaluate(`(() => {
      window.__fetches = [];
      window.__waitingFlashes = 0;
      window.__waitingEvents = [];
      const describeWaiting = (el) => {
        const pane = el.closest('[data-pane], .column, .inspector-pane');
        const paneId = pane?.getAttribute('data-pane') || pane?.id || pane?.className || null;
        const folderId = paneId && paneId.startsWith('column:') ? paneId.slice('column:'.length) : null;
        return {
          pane: paneId,
          folderId,
          path: location.pathname,
          colCount: document.querySelectorAll('.atoms-columns .column').length,
          columns: [...document.querySelectorAll('.atoms-columns .column')].map(c => ({
            pane: c.getAttribute('data-pane'),
            rows: c.querySelectorAll('.col-row-name').length,
            waiting: Boolean(c.querySelector('.waiting')),
          })),
        };
      };
      const origFetch = window.fetch;
      window.fetch = (input, init) => {
        const url = typeof input === "string" ? input : input.url;
        const headers = init?.headers || {};
        window.__fetches.push({ url, passive: headers["x-atom-passive"] || null, at: Date.now() });
        return origFetch(input, init);
      };
      const obs = new MutationObserver((records) => {
        const host = document.querySelector('.atoms-columns');
        if (!host) return;
        const addedMarks = [];
        for (const r of records) {
          for (const n of r.addedNodes) {
            if (n.nodeType !== 1) continue;
            if (n.matches?.('.waiting') && host.contains(n)) addedMarks.push(n);
            else if (n.querySelectorAll) {
              for (const w of n.querySelectorAll('.waiting')) {
                if (host.contains(w)) addedMarks.push(w);
              }
            }
          }
        }
        if (addedMarks.length === 0) return;
        window.__waitingFlashes += addedMarks.length;
        for (const el of addedMarks) {
          window.__waitingEvents.push({
            at: Date.now(),
            ...describeWaiting(el),
            fetches: window.__fetches.slice(-6),
          });
        }
      });
      obs.observe(document.body, { childList: true, subtree: true });
      window.__obs = obs;
    })()`);

    // Backdate the browser's session `used` timestamp by 5 minutes so any non-passive GET would overwrite it (A30, LV2).
    const backdated = new Date(Date.now() - 5 * 60_000).toISOString();
    for (const s of await userSessions(user.id)) {
      await atom!.kernel.update(s.id, { doc: { ...s.doc, used: backdated } });
    }

    // Focus row "bravo" and create a new sibling "delta" externally.
    await p.evaluate(`document.querySelector('[data-live-id="${docB}"]')?.focus()`);
    const docD = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "delta", type: "atom" } })).body.id as Id;

    await waitFor(
      () => p.evaluate<string[]>(`[...document.querySelectorAll('.column .col-row-name')].map(e => e.textContent)`),
      list => list.includes("delta"),
      5000,
      "live delta row",
    );

    // No Waiting spinner flashed; focus stayed on bravo; /api/v1/changes never called; passive header sent; session `used` untouched.
    const afterCreate = await p.evaluate<{
      waiting: number;
      waitingEvents: unknown[];
      activeId: string | null;
      fetches: Array<{ url: string; passive: string | null }>;
    }>(`({
      waiting: window.__waitingFlashes,
      waitingEvents: window.__waitingEvents,
      activeId: document.activeElement?.dataset?.liveId ?? null,
      fetches: window.__fetches,
    })`);
    if (afterCreate.waiting !== 0) {
      throw new Error(`LV6 waiting spinner added during live refresh (count=${afterCreate.waiting}): rootDir=${rootDir} folder=${folder} events=${JSON.stringify(afterCreate.waitingEvents)}`);
    }
    expect(afterCreate.waiting).toBe(0);
    expect(afterCreate.activeId).toBe(docB);
    expect(afterCreate.fetches.some(f => f.url.includes("/api/v1/changes"))).toBe(false);
    expect(afterCreate.fetches.some(f => f.url.includes(`/api/v1/atoms/${folder}/children`) && f.passive === "1")).toBe(true);

    // Check browser session `used` did not advance (ignore adminAsk's own session which was updated by non-GET POST).
    const untouchedCount = (await userSessions(user.id)).filter(s => s.doc.used === backdated).length;
    expect(untouchedCount).toBeGreaterThanOrEqual(1);

    // LV6 focus recovery: remove focused "bravo" -> focus moves to next surviving row ("charlie").
    expect((await adminAsk("DELETE", `/api/v1/atoms/${docB}`)).status).toBe(200);
    await waitFor(
      () => p.evaluate<{ id: string | null; tag: string; hasB: boolean; hasC: boolean }>(`({ id: document.activeElement?.dataset?.liveId ?? null, tag: document.activeElement?.tagName ?? "", hasB: Boolean(document.querySelector('[data-live-id="${docB}"]')), hasC: Boolean(document.querySelector('[data-live-id="${docC}"]')) })`),
      s => s.id === docC,
      5000,
      "focus moved to next row charlie",
    );

    // Remove "delta" first so "charlie" is last, then remove "charlie" -> focus moves to previous surviving row ("alpha").
    expect((await adminAsk("DELETE", `/api/v1/atoms/${docD}`)).status).toBe(200);
    await waitFor(() => p.evaluate<boolean>(`!document.querySelector('[data-live-id="${docD}"]')`), Boolean, 5000, "delta gone");
    expect((await adminAsk("DELETE", `/api/v1/atoms/${docC}`)).status).toBe(200);
    await waitFor(() => p.evaluate<string | null>(`document.activeElement?.dataset?.liveId ?? null`), id => id === docA, 5000, "focus moved to prev row alpha");

    // LV6 Inspector Show source & text selection preserved when `doc` did not change.
    await p.evaluate(`document.querySelector('[data-live-id="${docA}"]')?.click()`);
    expect(await p.until(`document.querySelector('.inspector-name')?.textContent === "alpha"`)).toBe(true);
    expect(
      await clickWhen(
        p,
        `[...document.querySelectorAll('.inspector .inspector-more-part button')].find(b => b.textContent?.trim() === "More")`,
      ),
    ).toBe(true);
    expect(
      await clickWhen(
        p,
        `document.querySelector('.inspector-name')?.textContent === "alpha" ? [...document.querySelectorAll('.inspector button')].find(b => b.textContent === "Show source") : null`,
      ),
    ).toBe(true);
    await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.inspector pre.source'))`), Boolean, 3000, "source shown");
    await p.evaluate(`(() => {
      const pre = document.querySelector('.inspector pre.source');
      const range = document.createRange();
      range.setStart(pre.firstChild, 2);
      range.setEnd(pre.firstChild, 10);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    })()`);
    const selectedBefore = await p.evaluate<string>(`window.getSelection()?.toString() ?? ""`);
    expect(selectedBefore.length).toBe(8);

    // Create a sibling under folder while alpha's doc is unchanged -> Show source stays open & selection intact!
    const createdEchoAt = Date.now();
    const docE = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "echo", type: "atom" } })).body.id as Id;
    try {
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="${docE}"]'))`), Boolean, 5000, "echo row appeared");
    } catch (err) {
      const dbg = await p.evaluate(`({
        path: location.pathname,
        rows: [...document.querySelectorAll('.column .col-row')].map(r => ({ id: r.getAttribute('data-live-id'), name: r.querySelector('.col-row-name')?.textContent?.trim() })),
        sourceOpen: Boolean(document.querySelector('.inspector pre.source')),
        livePaused: Boolean(document.querySelector('.live-banner')),
        recentFetches: (window.__fetches || []).slice(-10),
        wsEvents: (window.__wsEvents || []).slice(-12),
        active: document.activeElement ? { tag: document.activeElement.tagName, liveId: document.activeElement.getAttribute('data-live-id') } : null,
      })`);
      throw new Error(`${(err as Error).message}; createdEchoAt=${createdEchoAt}; folder=${folder}; docE=${docE}; watchCount=${atom!.watch.watchCount}; openCount=${atom!.watch.openCount}; diag=${JSON.stringify(dbg)}`);
    }
    const inspectorAfter = await p.evaluate<{ sourceOpen: boolean; selected: string }>(`({
      sourceOpen: Boolean(document.querySelector('.inspector pre.source')),
      selected: window.getSelection()?.toString() ?? "",
    })`);
    expect(inspectorAfter.sourceOpen).toBe(true);
    expect(inspectorAfter.selected).toBe(selectedBefore);

    // LV6: removing last row in a column while focused on it keeps focus off document.body.
    expect((await adminAsk("DELETE", `/api/v1/atoms/${docE}`)).status).toBe(200);
    await waitFor(() => p.evaluate<boolean>(`!document.querySelector('[data-live-id="${docE}"]')`), Boolean, 5000, "echo removed");
    await goLive(p, `${origin}/atoms/${folder}`);
    await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="${docA}"]'))`), Boolean, 5000, "back to folder");
    await p.evaluate(`document.querySelector('[data-live-id="${docA}"]')?.focus()`);
    expect((await adminAsk("DELETE", `/api/v1/atoms/${docA}`)).status).toBe(200);
    await waitFor(() => p.evaluate<boolean>(`!document.querySelector('[data-live-id="${docA}"]')`), Boolean, 5000, "alpha removed");

    // LV6: open ⌘K keeps typed text and freezes apps list until closed.
    await p.evaluate(`document.querySelector('.side-search')?.click()`);
    await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.find-input'))`), Boolean, 3000, "find open");
    await p.evaluate(`(() => {
      const inp = document.querySelector('.find-input');
      inp.value = "note";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await waitFor(() => p.evaluate<string[]>(`[...document.querySelectorAll('.find-results .row-title')].map(e => e.textContent)`), list => list.includes("Note pad"), 3000, "find shows Note pad");
    // Publish a second app while ⌘K is open -> must stay frozen!
    await publishApp("note-book");
    // timer-wait: confirm open ⌘K does not update past live-update coalescing window
    await Bun.sleep(450);
    const frozenFind = await p.evaluate<{ value: string; titles: string[] }>(`({
      value: document.querySelector('.find-input')?.value ?? "",
      titles: [...document.querySelectorAll('.find-results .row-title')].map(e => e.textContent),
    })`);
    expect(frozenFind.value).toBe("note");
    expect(frozenFind.titles).not.toContain("Note book");
    // Close and reopen ⌘K after navigating to Atoms (where `apps` is watched) -> fresh apps appear in Settings › Apps and next ⌘K open.
    await p.evaluate(`([...document.querySelectorAll('.find-bar button')].find(b => b.textContent === "Cancel"))?.click()`);
    await waitFor(() => p.evaluate<boolean>(`!document.querySelector('.find-box')`), Boolean, 3000, "find closed");
    await goLive(p, `${origin}/settings/apps`);
    await waitFor(() => p.evaluate<string[]>(`[...document.querySelectorAll('[data-app-entry] .ld-card-title')].map(e => e.textContent.trim())`), list => list.includes("Note book"), 5000, "Settings Apps shows Note book");

    // LV6: failed background refresh never wipes shown list or raises a failure banner.
    await goLive(p, `${origin}/atoms/${folder}`);
    const keep = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "stays-visible", type: "atom" } })).body.id as Id;
    await waitFor(
      () => p.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="${keep}"]')) && document.querySelectorAll('.atoms-columns .waiting').length === 0 && (window.__inFlightFetches ?? 0) === 0`),
      Boolean,
      5000,
      "stays-visible shown and columns settled",
    );
    await p.send("Network.enable");
    await p.send("Network.setBlockedURLs", { urls: [`*/api/v1/atoms/${folder}/children*`] });
    try {
      await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "blocked-refresh", type: "atom" } });
      // timer-wait: confirm blocked background refresh does not wipe shown list or show failure banner
      await Bun.sleep(500);
      const stillShown = await p.evaluate<{ hasKeep: boolean; failureBanners: number }>(`({
        hasKeep: Boolean(document.querySelector('[data-live-id="${keep}"]')),
        failureBanners: document.querySelectorAll('.banner.failure').length,
      })`);
      expect(stillShown.hasKeep).toBe(true);
      expect(stillShown.failureBanners).toBe(0);
    } finally {
      await p.send("Network.setBlockedURLs", { urls: [] });
      await p.evaluate(`window.__obs?.disconnect()`);
    }
    } finally {
      await p.close();
    }
  }, 30_000);

  test("LV7 Home, Atoms rename/move/remove & clean Back history, mineOnly transition, phone stack document transitions, and Sites live updates", async () => {
    const uAdmin = await makeTestUser("lv7-home");
    const uAlice = await makeTestUser("lv7-alice", false);
    const p = await openTrackedPage();
    try {
    await resize(p, 1280, 800, false);
    await browserSignIn(p, uAdmin.creds);

    // 1. Home live updates ("Carry on" renames live when watched directory changes).
    const homeDoc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: uAdmin.dir, doc: { name: "home-live-doc", type: "atom" } })).body.id as Id;
    await atom!.kernel.recordOpened([{ userId: uAdmin.id, atomId: homeDoc, at: Date.now() }]);
    await goLive(p, `${origin}/`);
    await waitFor(() => p.evaluate<string[]>(`[...document.querySelectorAll('[data-home-part="carry-on"] .row-title')].map(e => e.textContent.trim())`), list => list.includes("home-live-doc"), 5000, "Home Carry on loaded");
    const curHomeDoc = (await adminAsk("GET", `/api/v1/atoms/${homeDoc}`)).body;
    expect((await adminAsk("PATCH", `/api/v1/atoms/${homeDoc}`, { doc: { name: "home-live-renamed", type: "atom" }, version: curHomeDoc.version })).status).toBe(200);
    await waitFor(() => p.evaluate<string[]>(`[...document.querySelectorAll('[data-home-part="carry-on"] .row-title')].map(e => e.textContent.trim())`), list => list.includes("home-live-renamed"), 5000, "Home Carry on live rename");

    // 2. Atoms folder rename -> updates top bar, crumbs, inspector, and document.title.
    const boxA = (await adminAsk("POST", "/api/v1/atoms", { parent_id: uAdmin.dir, doc: { name: "box-a", type: "atom.folder" } })).body.id as Id;
    const boxB = (await adminAsk("POST", "/api/v1/atoms", { parent_id: uAdmin.dir, doc: { name: "box-b", type: "atom.folder" } })).body.id as Id;
    const item = (await adminAsk("POST", "/api/v1/atoms", { parent_id: boxA, doc: { name: "orig-name", type: "atom.folder" } })).body.id as Id;

    // Navigate boxA -> item so Back history has boxA directly before item.
    await goLive(p, `${origin}/atoms/${boxA}`);
    expect(await clickWhen(p, `document.querySelector('[data-live-id="${item}"]')`)).toBe(true);
    await waitFor(() => p.evaluate<string>(`location.pathname`), path => path === `/atoms/${item}`, 5000, "at item");

    const curItem = (await adminAsk("GET", `/api/v1/atoms/${item}`)).body;
    expect((await adminAsk("PATCH", `/api/v1/atoms/${item}`, { doc: { name: "renamed-live", type: "atom.folder" }, version: curItem.version })).status).toBe(200);
    await waitFor(
      () => p.evaluate<{ title: string; inspector: string }>(`({ title: document.title, inspector: document.querySelector('.inspector-name')?.textContent ?? "" })`),
      s => s.title === "renamed-live – avioos" && s.inspector === "renamed-live",
      5000,
      "document.title and inspector renamed",
    );

    // 3. Move viewed atom from boxA to boxB -> crumbs & columns update to boxB while URL stays /atoms/<item>.
    expect((await adminAsk("POST", `/api/v1/atoms/${item}/move`, { parent_id: boxB })).status).toBe(200);
    await waitFor(
      () => p.evaluate<string[]>(`[...document.querySelectorAll('.crumbs .crumb')].map(e => e.textContent)`),
      crumbs => crumbs.includes("box-b") && crumbs.includes("renamed-live") && !crumbs.includes("box-a"),
      5000,
      "crumbs updated to box-b",
    );
    expect(await p.evaluate<string>(`location.pathname`)).toBe(`/atoms/${item}`);
    // Verify the column list itself reflects the moved atom under box-b (LV7).
    await waitFor(
      () => p.evaluate<boolean>(`[...document.querySelectorAll('.columns .column')].some(c => Boolean(c.querySelector('[data-live-id="${item}"]')))`),
      Boolean,
      5000,
      "moved item listed in box-b column",
    );

    // 4. Delete viewed atom -> steps up cleanly to surviving parent (boxB) with VIEW_GONE, focus on title, no dead Back entry.
    await goLive(p, `${origin}/atoms/${boxB}`);
    expect(await clickWhen(p, `document.querySelector('[data-live-id="${item}"]')`)).toBe(true);
    await waitFor(() => p.evaluate<string>(`location.pathname`), path => path === `/atoms/${item}`, 5000, "navigated from boxB to item");

    expect((await adminAsk("DELETE", `/api/v1/atoms/${item}`)).status).toBe(200);
    const afterStepUp = await waitFor(
      () =>
        p.evaluate<{ path: string; banner: string; role: string; focusedClass: string }>(`({
          path: location.pathname,
          banner: document.querySelector('.banner.info .banner-text')?.textContent ?? "",
          role: document.querySelector('.banner.info')?.getAttribute('role') ?? "",
          focusedClass: document.activeElement?.className ?? "",
        })`),
      s => s.path === `/atoms/${boxB}` && s.banner === VIEW_GONE && s.focusedClass.includes("top-bar-title"),
      5000,
      "stepped up to boxB with VIEW_GONE and focus on title",
    );
    expect(afterStepUp.banner).toBe(VIEW_GONE);
    expect(afterStepUp.role).toBe("status");
    expect(afterStepUp.focusedClass).toContain("top-bar-title");
    // LV7: deleted item is NOT one step behind in Back history (and next navigation clears the notice).
    await p.evaluate(`history.back()`);
    await waitFor(() => p.evaluate<string>(`location.pathname`), path => path !== `/atoms/${item}`, 3000, "back does not hit deleted item");
    expect(await p.evaluate<string>(`location.pathname`)).not.toBe(`/atoms/${item}`);

    // 5. Phone (390x844): folder updates live as child is added and removed.
    await resize(p, 390, 844, true);
    const stackDoc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: boxB, doc: { name: "stack-folder", type: "atom.folder" } })).body.id as Id;
    await goLive(p, `${origin}/atoms/${stackDoc}`);
    await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.atoms-phone-list'))`), Boolean, 5000, "phone folder open");
    const firstChild = (await adminAsk("POST", "/api/v1/atoms", { parent_id: stackDoc, doc: { name: "only-child", type: "atom" } })).body.id as Id;
    await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="${firstChild}"]'))`), Boolean, 5000, "only-child appeared live on phone");
    expect((await adminAsk("DELETE", `/api/v1/atoms/${firstChild}`)).status).toBe(200);
    await waitFor(() => p.evaluate<boolean>(`!document.querySelector('[data-live-id="${firstChild}"]')`), Boolean, 5000, "only-child removed live on phone");

    // 6. Sites live updates: host create, address add, host rename, host removal.
    await resize(p, 1280, 800, false);
    const gatewayId = (await atom!.kernel.byUrn("gateway"))!.id;
    await goLive(p, `${origin}/sites`);
    await waitFor(() => p.evaluate<string>(`document.querySelector('.top-bar-title')?.textContent ?? ""`), t => t === "Sites", 5000, "Sites open");
    const hostId = (
      await adminAsk("POST", "/api/v1/atoms", {
        parent_id: gatewayId,
        doc: { name: "live.localhost", type: "gateway.host", serves: { files: { of: "@live/site", version: "^1.0.0", folder: "package/dist" } } },
      })
    ).body.id as Id;
    await waitFor(() => p.evaluate<string[]>(`[...document.querySelectorAll('.sites-list-pane .ld-entry-title')].map(e => e.textContent)`), list => list.includes("live.localhost"), 5000, "live.localhost appeared");

    // Open live.localhost -> add a child address -> appears in tree; rename host -> document.title updates; delete host -> steps up to /sites with VIEW_GONE.
    await p.evaluate(`document.querySelector('[data-live-id="${hostId}"]')?.click()`);
    await waitFor(() => p.evaluate<string>(`location.pathname`), path => path === `/sites/${hostId}`, 5000, "at live.localhost");
    await waitFor(() => p.evaluate<string>(`document.querySelector('.address-live')?.textContent ?? ""`), t => t.includes("Serving version 1.0.0"), 5000, "serving version 1.0.0");

    await adminAsk("POST", "/api/v1/atoms", {
      parent_id: hostId,
      doc: { name: "docs", type: "gateway.address", serves: { redirect: { to: "/v1/", status: 302 } } },
    });
    await waitFor(() => p.evaluate<string[]>(`[...document.querySelectorAll('.address-name')].map(e => e.textContent)`), list => list.includes("docs"), 5000, "docs address live");

    // Publish a newer matching version (`1.1.0`) while the host is open -> live `served` updates from `Serving version 1.0.0` to `Serving version 1.1.0`!
    const web2 = archive([{ path: "package/dist/index.html", content: "<!doctype html><title>v1.1</title>" }]);
    expect((await adminAsk("PUT", `/api/v1/registry/@live/site/files/${web2.digest}`, web2.bytes)).status).toBeLessThan(202);
    expect((await adminAsk("PUT", "/api/v1/registry/@live/site/1.1.0", { kind: "fnet.flow", files: { build: web2.digest } })).status).toBe(201);
    await waitFor(() => p.evaluate<string>(`document.querySelector('.address-live')?.textContent ?? ""`), t => t.includes("Serving version 1.1.0"), 5000, "served updated live to 1.1.0");

    const hostAtom = (await adminAsk("GET", `/api/v1/atoms/${hostId}`)).body;
    expect(
      (
        await adminAsk("PATCH", `/api/v1/atoms/${hostId}`, {
          doc: { ...hostAtom.doc, name: "renamed.localhost" },
          version: hostAtom.version,
        })
      ).status,
    ).toBe(200);
    await waitFor(() => p.evaluate<string>(`document.title`), t => t === "renamed.localhost – avioos", 5000, "site host title updated");

    expect((await adminAsk("DELETE", `/api/v1/atoms/${hostId}`)).status).toBe(200);
    await waitFor(
      () => p.evaluate<{ path: string; banner: string }>(`({ path: location.pathname, banner: document.querySelector('.banner.info .banner-text')?.textContent ?? "" })`),
      s => s.path === "/sites" && s.banner === VIEW_GONE,
      5000,
      "stepped up to /sites with VIEW_GONE",
    );

    // 7. `mineOnly` transition (non-admin viewing My Atoms alone at `/atoms` gains another root -> stays in My Atoms at `/atoms/<dir>`).
    await browserSignOut(p);
    await browserSignIn(p, uAlice.creds);
    await goLive(p, `${origin}/atoms`);
    await waitFor(() => p.evaluate<string>(`document.title`), t => t === "My Atoms – avioos", 5000, "Alice at My Atoms");
    expect(await p.evaluate<string>(`location.pathname`)).toBe("/atoms");

    // Grant Alice read/list on a new shared root.
    const sharedRoot = (await adminAsk("POST", "/api/v1/atoms", { parent_id: null, doc: { name: "shared-root", type: "atom.folder" } })).body.id as Id;
    const readerRole = await atom!.kernel.create({ parent_id: (await atom!.kernel.byUrn("roles"))!.id, doc: { name: "live-reader", type: "atom.role" } });
    await atom!.kernel.create({ parent_id: readerRole.id, doc: { name: (await atom!.kernel.byUrn("permission/atom.get"))!.id, type: "atom.role.permission" } });
    await atom!.kernel.create({ parent_id: readerRole.id, doc: { name: (await atom!.kernel.byUrn("permission/atom.list"))!.id, type: "atom.role.permission" } });
    const list = await atom!.kernel.create({ parent_id: (await atom!.kernel.byUrn("rbac"))!.id, doc: { name: sharedRoot, type: "atom.rbac" } });
    await atom!.kernel.create({ parent_id: list.id, doc: { name: uAlice.id, type: "atom.rbac.user", role_id: readerRole.id } });

    await waitFor(() => p.evaluate<string>(`location.pathname`), path => path === `/atoms/${uAlice.dir}`, 5000, "mineOnly replaced URL to /atoms/<aliceDir>");
    await waitFor(
      () => p.evaluate<string[]>(`[...document.querySelectorAll('.first-level .col-row-name')].map(e => e.textContent)`),
      list => list.includes("shared-root"),
      5000,
      "shared-root listed in first-level",
    );

    // 8. Move viewed folder under an unreadable ancestor -> SC2/LV7 treats as unavailable and steps up cleanly with VIEW_GONE!
    const aliceDoc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: uAlice.dir, doc: { name: "moving-away", type: "atom.folder" } })).body.id as Id;
    const secretBox = (await adminAsk("POST", "/api/v1/atoms", { parent_id: rootDir, doc: { name: "admin-only-box", type: "atom.folder" } })).body.id as Id;
    await goLive(p, `${origin}/atoms/${aliceDoc}`);
    await waitFor(() => p.evaluate<string>(`document.querySelector('.inspector-name')?.textContent ?? ""`), t => t === "moving-away", 5000, "Alice viewing moving-away");
    expect((await adminAsk("POST", `/api/v1/atoms/${aliceDoc}/move`, { parent_id: secretBox })).status).toBe(200);
    await waitFor(() => p.evaluate<string>(`location.pathname`), path => path === `/atoms/${uAlice.dir}`, 5000, "stepped up after move under unreadable ancestor");
    expect(await p.evaluate<string>(`document.querySelector('.banner.info .banner-text')?.textContent ?? ""`)).toBe(VIEW_GONE);

    await adminAsk("DELETE", `/api/v1/atoms/${homeDoc}`);
    } finally {
      await p.close();
    }
  }, 35_000);

  test("LV7 SH11 SH13 SH16 open app frame updates in place without reloading, closes on revocation or atom removal, and Consent sheet updates in place on grant expansion", async () => {
    const user = await makeTestUser("lv7-apps");
    const p = await openTrackedPage();
    try {
    await resize(p, 1280, 800, false);
    await browserSignIn(p, user.creds);

    await publishApp("sheet-app", ["atom.get", "atom.edit"], ["atom"], ["atom.get", "atom.edit", "atom.delete"]);
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "app-folder", type: "atom.folder" } })).body.id as Id;
    const doc = (await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "app-doc", type: "atom" } })).body.id as Id;

    await goLive(p, `${origin}/atoms/${folder}`);
    expect(await clickWhen(p, `document.querySelector('[data-live-id="${doc}"]')`)).toBe(true);
    await waitFor(
      () => p.evaluate<boolean>(`Boolean([...document.querySelectorAll('.inspector button')].find(b => b.textContent?.includes("Open with") || b.textContent?.includes("Open in")))`),
      Boolean,
      5000,
      "Open button",
    );

    // Open Consent sheet for `sheet-app` (either primary or via Open with…).
    const clickedPrimary = await p.evaluate<boolean>(`(() => {
      const btn = [...document.querySelectorAll('.inspector button')].find(b => b.textContent === "Open in Sheet app");
      if (btn) { btn.click(); return true; }
      const more = [...document.querySelectorAll('.inspector button')].find(b => b.textContent === "Open with…");
      more?.click();
      return false;
    })()`);
    if (!clickedPrimary) {
      await waitFor(() => p.evaluate<boolean>(`Boolean([...document.querySelectorAll('.sheet .row-title')].find(e => e.textContent === "Sheet app"))`), Boolean, 3000, "Sheet app in Open with");
      await p.evaluate(`([...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes("Sheet app")))?.click()`);
    }
    await waitFor(() => p.evaluate<string>(`document.querySelector('.consent-title')?.textContent ?? ""`), t => t.includes("app-doc"), 5000, "consent sheet open");

    // 1. Rename atom while Consent sheet is open -> consent wording updates in place!
    let cur = (await adminAsk("GET", `/api/v1/atoms/${doc}`)).body;
    expect((await adminAsk("PATCH", `/api/v1/atoms/${doc}`, { doc: { name: "app-doc-2", type: "atom" }, version: cur.version })).status).toBe(200);
    await waitFor(() => p.evaluate<string>(`document.querySelector('.consent-title')?.textContent ?? ""`), t => t.includes("app-doc-2"), 5000, "consent title updated live");

    // 2. Expand app grants while Consent sheet is open -> stays open in place, says "It now also asks to remove things in it.", and guards Allow for 500 ms!
    expect(
      (
        await adminAsk("PUT", "/api/v1/registry/@live/sheet-app/1.0.0/app", {
          app: true,
          opens: ["atom"],
          grants: ["atom.get", "atom.edit", "atom.delete"],
          current: ADMIN.password,
        })
      ).status,
    ).toBe(200);
    await waitFor(
      () => p.evaluate<boolean>(`Boolean(document.querySelector('.consent-title') && document.body.textContent.includes("It now also asks to remove things in it."))`),
      Boolean,
      5000,
      "consent updated in place on grant expansion",
    );
    expect(await p.evaluate<boolean>(`Boolean(([...document.querySelectorAll('dialog[open] .sheet-actions button')].find(b => b.textContent === "Allow"))?.disabled)`)).toBe(true);

    // 3. Once the 500 ms guard lifts, grant consent -> app opens in sandboxed iframe!
    await waitFor(
      () => p.evaluate<boolean>(`Boolean(([...document.querySelectorAll('dialog[open] .sheet-actions button')].find(b => b.textContent === "Allow")) && !([...document.querySelectorAll('dialog[open] .sheet-actions button')].find(b => b.textContent === "Allow")).disabled)`),
      Boolean,
      3000,
      "Allow button enabled after 500 ms guard",
    );
    // Attach listeners before clicking Allow so we ignore the initial about:blank load (AppView sets iframe.src in an effect)
    // and wait until the actual frame page has both loaded and sent its ready handshake before counting reloads.
    await p.evaluate(`(() => {
      window.__iframeLoads = 0;
      window.__iframeFrameLoads = 0;
      window.__iframeReady = false;
      if (window.__iframeLoadListener) document.removeEventListener('load', window.__iframeLoadListener, true);
      if (window.__iframeMsgListener) window.removeEventListener('message', window.__iframeMsgListener);
      window.__iframeLoadListener = ev => {
        if (!ev.target?.matches?.('iframe.app-frame')) return;
        window.__iframeLoads++;
        if (ev.target.src && !ev.target.src.startsWith('about:')) window.__iframeFrameLoads++;
      };
      window.__iframeMsgListener = ev => {
        if (ev.origin === 'null' && ev.data?.atom === 'frame') window.__iframeReady = true;
      };
      document.addEventListener('load', window.__iframeLoadListener, true);
      window.addEventListener('message', window.__iframeMsgListener);
    })()`);
    await p.evaluate(`([...document.querySelectorAll('dialog[open] .sheet-actions button')].find(b => b.textContent === "Allow"))?.click()`);
    await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame'))`), Boolean, 5000, "app frame open");
    await waitFor(() => p.evaluate<boolean>(`window.__iframeFrameLoads >= 1 && window.__iframeReady`), Boolean, 5000, "app frame page loaded and ready");

    // Reset counters and snapshot the iframe element now that initial frame load and handshake are complete.
    await p.evaluate(`(() => {
      window.__iframeLoads = 0;
      window.__iframeReady = false;
      window.__iframeEl = document.querySelector('iframe.app-frame');
    })()`);

    // 4. Rename atom while app frame is open -> band note & iframe title update WITHOUT reloading iframe!
    cur = (await adminAsk("GET", `/api/v1/atoms/${doc}`)).body;
    expect((await adminAsk("PATCH", `/api/v1/atoms/${doc}`, { doc: { name: "app-doc-3", type: "atom" }, version: cur.version })).status).toBe(200);
    await waitFor(() => p.evaluate<string>(`document.querySelector('.band-note')?.textContent ?? ""`), t => t.includes("app-doc-3"), 5000, "band updated to app-doc-3");
    expect(await p.evaluate<string>(`document.querySelector('iframe.app-frame')?.getAttribute('title') ?? ""`)).toBe("Sheet app: app-doc-3");
    expect(await p.evaluate<boolean>(`document.querySelector('iframe.app-frame') === window.__iframeEl`)).toBe(true);
    expect(await p.evaluate<number>(`window.__iframeLoads`)).toBe(0);
    expect(await p.evaluate<boolean>(`window.__iframeReady`)).toBe(false);

    // 5. Revoke app while open -> disposes & closes frame, returns to `/atoms/<doc>` with polite notice, no app step in Back history!
    expect((await adminAsk("PUT", "/api/v1/registry/@live/sheet-app/1.0.0/app", { app: false })).status).toBe(200);
    await waitFor(
      () =>
        p.evaluate<{ hasFrame: boolean; path: string; banner: string }>(`({
          hasFrame: Boolean(document.querySelector('iframe.app-frame')),
          path: location.pathname,
          banner: document.querySelector('.banner.info .banner-text')?.textContent ?? "",
        })`),
      s => !s.hasFrame && s.path === `/atoms/${doc}` && s.banner === appGone("Sheet app"),
      5000,
      "app frame closed on revocation with polite notice",
    );

    // 6. Re-allow app, open again (new mark atom id asks consent again per SH16), then DELETE atom -> closes frame & steps up with VIEW_GONE!
    expect(
      (
        await adminAsk("PUT", "/api/v1/registry/@live/sheet-app/1.0.0/app", {
          app: true,
          opens: ["atom"],
          grants: ["atom.get", "atom.edit", "atom.delete"],
          current: ADMIN.password,
        })
      ).status,
    ).toBe(200);
    await waitFor(
      () => p.evaluate<boolean>(`Boolean(document.querySelector('.explorer-unconsented button') || [...document.querySelectorAll('.inspector button')].find(b => b.textContent?.includes("Open in") || b.textContent?.includes("Open with")))`),
      Boolean,
      5000,
      "Open in restored",
    );
    await p.evaluate(`(() => {
      const un = document.querySelector('.explorer-unconsented button');
      if (un) { un.click(); return; }
      const btn = [...document.querySelectorAll('.inspector button')].find(b => b.textContent === "Open in Sheet app");
      if (btn) { btn.click(); return; }
      const more = [...document.querySelectorAll('.inspector button')].find(b => b.textContent === "Open with…");
      more?.click();
    })()`);
    await waitFor(
      () => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame') || document.querySelector('.consent-title') || [...document.querySelectorAll('.sheet .row-title')].find(e => e.textContent === "Sheet app"))`),
      Boolean,
      4000,
      "re-open frame, consent, or Open with",
    );
    const needSheet = await p.evaluate<boolean>(`!document.querySelector('iframe.app-frame') && !document.querySelector('.consent-title')`);
    if (needSheet) {
      expect(await clickWhen(p, `[...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes("Sheet app"))`)).toBe(true);
    }
    await waitFor(
      () => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame') || document.querySelector('.consent-title'))`),
      Boolean,
      4000,
      "re-open frame or consent sheet",
    );
    const needConsent = await p.evaluate<boolean>(`Boolean(document.querySelector('.consent-title'))`);
    if (needConsent) {
      expect(await clickWhen(p, `[...document.querySelectorAll('dialog[open] .sheet-actions button')].find(b => b.textContent === "Allow" && !b.disabled)`, { timeoutMs: 3000 })).toBe(true);
    }
    await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('iframe.app-frame'))`), Boolean, 5000, "app frame reopened");

    expect((await adminAsk("DELETE", `/api/v1/atoms/${doc}`)).status).toBe(200);
    await waitFor(
      () =>
        p.evaluate<{ hasFrame: boolean; path: string; banner: string }>(`({
          hasFrame: Boolean(document.querySelector('iframe.app-frame')),
          path: location.pathname,
          banner: document.querySelector('.banner.info .banner-text')?.textContent ?? "",
        })`),
      s => !s.hasFrame && s.path === `/atoms/${folder}` && s.banner === VIEW_GONE,
      5000,
      "app frame closed on atom delete and stepped up with VIEW_GONE",
    );
    // LV7: deleted atom (even when arrived at directly and then opened in an app overlay) is NOT one step behind in Back history!
    const histLenBeforeBack = await p.evaluate<number>(`history.length`);
    if (histLenBeforeBack > 1) {
      await p.evaluate(`window.__beforeBack = true; window.__backPop = false; window.addEventListener("popstate", () => { window.__backPop = true; }, { once: true }); history.back()`);
      expect(await p.until(`!window.__beforeBack || window.__backPop`)).toBe(true);
      await nextFrames(p);
      expect(await p.evaluate<string>(`location.pathname`)).not.toBe(`/atoms/${doc}`);
    }
    } finally {
      await p.close();
    }
  }, 35_000);

  test("LV7 LV8 4401 remote sign-out, reconnect cursor catch-up, 30 s hidden-tab pause, 30 s disconnect banner, permanent 4403 stop, and 1006 + 401 sign-out", async () => {
    // Use a fresh Chrome tab for clean CDP script injection on timer & visibility/WebSocket controls.
    const u = await makeTestUser("lv8-auth", false);
    const p2 = await openChrome(chrome!);
    try {
      await resize(p2, 1280, 800, false);

      // 1. Real 4401 remote sign-out: sign in as u, then end all of u's sessions from outside!
      await browserSignIn(p2, u.creds);
      await goLive(p2, `${origin}/atoms`);
      await waitFor(() => p2.evaluate<boolean>(`Boolean(document.querySelector('.shell'))`), Boolean, 5000, "user shell open");

      for (const s of await userSessions(u.id)) await atom!.kernel.remove(s.id);
      await waitFor(() => p2.evaluate<boolean>(`Boolean(document.querySelector('main.sign-in'))`), Boolean, 5000, "4401 signed out user");
      expect(await p2.evaluate<string>(`location.pathname`)).toBe("/");
      expect(await p2.evaluate<string>(`document.querySelector('.sign-in .banner-text')?.textContent ?? ""`)).toBe(SAID["session.ended"]!);

      // 2. Hidden-tab 30 s pause, reconnect catch-up with `after`, 30 s paused banner, permanent 4403, and 1006+401 sign-out.
      // Inject a clean CDP test harness (no hooks in production shell code!) that accelerates >= 1000 ms timers by 100x
      // and allows toggling simulated visibilityState / forced close codes.
      await p2.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          const origSetTimeout = window.setTimeout.bind(window);
          window.__speed = 40;
          window.setTimeout = (fn, ms, ...args) => {
            const delay = typeof ms === "number" && ms >= 1000 ? Math.max(25, Math.round(ms / window.__speed)) : ms;
            return origSetTimeout(fn, delay, ...args);
          };
          const origNow = Date.now.bind(Date);
          const origPerfNow = performance.now.bind(performance);
          window.__nowOffset = 0;
          Date.now = () => origNow() + window.__nowOffset;
          performance.now = () => origPerfNow() + window.__nowOffset;

          let vis = "visible";
          Object.defineProperty(document, "visibilityState", { configurable: true, get: () => vis });
          window.__setVis = v => { vis = v; document.dispatchEvent(new Event("visibilitychange")); };

          const RealWS = window.WebSocket;
          window.__wsLog = [];
          window.__readyCount = 0;
          window.__blockWS = false;
          window.__forceCloseCode = null;
          window.__lastWS = null;
          window.WebSocket = class extends RealWS {
            constructor(url, protocols) {
              if (window.__blockWS) {
                super(url, protocols);
                const code = window.__forceCloseCode ?? 1006;
                origSetTimeout(() => {
                  try { super.close(); } catch {}
                  this.onclose?.(new CloseEvent("close", { code }));
                }, 10);
                window.__lastWS = this;
                return;
              }
              super(url, protocols);
              window.__lastWS = this;
              this.addEventListener("message", ev => {
                try {
                  const m = JSON.parse(String(ev.data));
                  if (m && (m.kind === "ready" || m.kind === "changed" || m.kind === "reset") && typeof m.cursor === "string") {
                    window.__readyCount++;
                  }
                } catch {}
              });
              const origSend = this.send.bind(this);
              this.send = data => {
                try { window.__wsLog.push(JSON.parse(String(data))); } catch {}
                return origSend(data);
              };
            }
          };
        })()`,
      });

      await browserSignIn(p2, u.creds);
      await goLive(p2, `${origin}/atoms/${u.dir}`);
      await waitFor(() => p2.evaluate<number>(`window.__readyCount`), n => n >= 1, 5000, "initial ready+cursor received");

      // Hide tab -> after accelerated 30 s (~300 ms), p2's socket closes cleanly (`readyState === CLOSED`).
      await p2.evaluate(`window.__setVis("hidden")`);
      await waitFor(() => p2.evaluate<number>(`window.__lastWS?.readyState ?? -1`), s => s === 3, 5000, "hidden tab closed WS after 30 s");

      // While hidden & closed, create an atom in the user's directory!
      const missed = (await adminAsk("POST", "/api/v1/atoms", { parent_id: u.dir, doc: { name: "caught-up-on-return", type: "atom" } })).body.id as Id;

      // Return visible -> reconnects immediately with `after` cursor and catches up!
      await p2.evaluate(`window.__setVis("visible")`);
      await waitFor(
        () => p2.evaluate<string[]>(`[...document.querySelectorAll('.col-row-name')].map(e => e.textContent)`),
        list => list.includes("caught-up-on-return"),
        5000,
        "caught up on visible return",
      );
      const sentAfter = await p2.evaluate<boolean>(`window.__wsLog.some(f => typeof f.after === "string" && f.after.length === 51)`);
      expect(sentAfter).toBe(true);

      // Permanent stop (4403): shows calm info banner immediately and does NOT auto-retry until "Try again".
      await p2.evaluate(`window.__lastWS.onclose(new CloseEvent("close", { code: 4403 }))`);
      await waitFor(
        () => p2.evaluate<string>(`document.querySelector('.banner.info .banner-text')?.textContent ?? ""`),
        t => t === LIVE_PAUSED,
        3000,
        "4403 paused banner",
      );
      const sendsAfter4403 = await p2.evaluate<number>(`window.__wsLog.length`);
      // timer-wait: confirm 4403 permanent stop does not schedule reconnect under accelerated timers
      await Bun.sleep(250);
      expect(await p2.evaluate<number>(`window.__wsLog.length`)).toBe(sendsAfter4403);

      // Click "Try again" -> reconnects and clears banner automatically!
      await p2.evaluate(`document.querySelector('.banner.info .banner-action')?.click()`);
      await waitFor(() => p2.evaluate<boolean>(`!document.querySelector('.banner.info')`), Boolean, 5000, "banner cleared after Try again");

      // Brief disconnect (< 30 s) stays silent; past 30 s shows LIVE_PAUSED banner; reconnecting clears it.
      await p2.evaluate(`(() => { window.__blockWS = true; window.__forceCloseCode = 1001; window.__lastWS.onclose(new CloseEvent("close", { code: 1001 })); })()`);
      // timer-wait: confirm brief disconnect (<30s) does not show paused banner before simulated clock advances
      await Bun.sleep(60);
      expect(await p2.evaluate<boolean>(`!document.querySelector('.banner.info')`)).toBe(true);
      // After accelerated 30 s (~300 ms + offset), banner appears.
      await p2.evaluate(`window.__nowOffset += 31000`);
      await waitFor(
        () => p2.evaluate<string>(`document.querySelector('.banner.info .banner-text')?.textContent ?? ""`),
        t => t === LIVE_PAUSED,
        3000,
        "30 s disconnect paused banner",
      );
      await p2.evaluate(`window.__blockWS = false; window.__forceCloseCode = null;`);
      await waitFor(() => p2.evaluate<boolean>(`!document.querySelector('.banner.info')`), Boolean, 5000, "banner cleared on reconnect");

      // 1006 close when session actually ended (401 on passive /api/v1/me) -> signs out without retrying!
      for (const s of await userSessions(u.id)) await atom!.kernel.remove(s.id);
      await p2.evaluate(`window.__lastWS.onclose(new CloseEvent("close", { code: 1006 }))`);
      await waitFor(() => p2.evaluate<boolean>(`Boolean(document.querySelector('main.sign-in'))`), Boolean, 5000, "1006 + 401 signed out user");
      expect(await p2.evaluate<string>(`document.querySelector('.sign-in .banner-text')?.textContent ?? ""`)).toBe(SAID["session.ended"]!);

      await adminAsk("DELETE", `/api/v1/atoms/${missed}`);
    } finally {
      await p2.close();
    }
  }, 60_000);

  test("LV8 UX4: LiveBanner Try again shows busy state without losing focus or width, blocks repeat press, and focuses title on recovery", async () => {
    const u = await makeTestUser("lv-banner-kbd");
    const p2 = await openChrome(chrome!, { finePointer: true });
    try {
      await p2.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          const origSetTimeout = window.setTimeout.bind(window);
          const RealWS = window.WebSocket;
          window.__wsAttempts = 0;
          window.__blockWS = false;
          window.__lastWS = null;
          window.WebSocket = class extends RealWS {
            constructor(url, protocols) {
              window.__wsAttempts++;
              if (window.__blockWS) {
                const fake = {
                  url,
                  readyState: 0,
                  onopen: null,
                  onmessage: null,
                  onclose: null,
                  onerror: null,
                  send() {},
                  close(code = 1000) {
                    if (fake.readyState === 3) return;
                    fake.readyState = 3;
                    origSetTimeout(() => fake.onclose?.(new CloseEvent("close", { code })), 0);
                  },
                };
                origSetTimeout(() => {
                  if (fake.readyState !== 3) {
                    fake.readyState = 3;
                    fake.onclose?.(new CloseEvent("close", { code: 4403 }));
                  }
                }, 15);
                window.__lastWS = fake;
                return fake;
              }
              super(url, protocols);
              window.__lastWS = this;
            }
          };
        })()`,
      });

      await browserSignIn(p2, u.creds);
      await p2.go(`${origin}/sites`);
      await waitFor(() => p2.evaluate<boolean>(`Boolean(window.__lastWS && window.__lastWS.readyState === 1)`), Boolean, 5000, "initial WS open");

      // Force permanent stop (4403) while blocking retries so the first Enter press visibly fails again.
      await p2.evaluate(`window.__blockWS = true; window.__lastWS.onclose(new CloseEvent("close", { code: 4403 }));`);
      await waitFor(
        () => p2.evaluate<string>(`document.querySelector('.banner.info .banner-text')?.textContent ?? ""`),
        t => t === LIVE_PAUSED,
        3000,
        "4403 paused banner shown",
      );

      // Focus "Try again" without triggering any Preact re-render of LiveBanner (simulates Tab onto the button).
      const before = await p2.evaluate<{ width: number; attempts: number }>(`(() => {
        const btn = document.querySelector('.banner.info .banner-action');
        btn.focus();
        return { width: btn.getBoundingClientRect().width, attempts: window.__wsAttempts };
      })()`);
      await expectFocus(p2, `Boolean(document.activeElement?.matches('.banner.info .banner-action'))`, { label: "Try again focused before Enter" });

      // Real keyboard Enter press #1: busy state appears, width stays fixed, button not disabled, focus stays on button.
      await p2.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", unmodifiedText: "\r", windowsVirtualKeyCode: 13 });
      await p2.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await waitFor(() => p2.evaluate<boolean>(`document.querySelector('.banner.info .banner-action')?.getAttribute("aria-busy") === "true"`), Boolean, 1000, "Try again aria-busy set");
      // Real keyboard Enter press #2 while busy: ignored (no second WS attempt).
      await p2.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", unmodifiedText: "\r", windowsVirtualKeyCode: 13 });
      await p2.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      // UX5: the ring comes 100 ms after the press.
      await waitFor(() => p2.evaluate<boolean>(`Boolean(document.querySelector('.banner.info .banner-action .spinner'))`), Boolean, 1000, "Try again shows that it waits");

      const during = await p2.evaluate<{ busy: string | null; spinner: boolean; disabled: boolean; width: number; attempts: number }>(`(() => {
        const btn = document.querySelector('.banner.info .banner-action');
        return {
          busy: btn.getAttribute("aria-busy"),
          spinner: Boolean(btn.querySelector(".spinner")),
          disabled: btn.disabled,
          width: btn.getBoundingClientRect().width,
          attempts: window.__wsAttempts,
        };
      })()`);
      expect(during.busy).toBe("true");
      expect(during.spinner).toBe(true);
      expect(during.disabled).toBe(false);
      expect(Math.abs(during.width - before.width)).toBeLessThanOrEqual(0.5);
      expect(during.attempts).toBe(before.attempts + 1);
      await expectFocus(p2, `Boolean(document.activeElement?.matches('.banner.info .banner-action'))`, { label: "Try again keeps focus while busy" });

      expect(await p2.evaluate<number>(`window.__wsAttempts`)).toBe(before.attempts + 1);

      // Wait for the short 400 ms busy window to clear, unblock WS, and press Enter again via real keyboard!
      await waitFor(() => p2.evaluate<boolean>(`document.querySelector('.banner.info .banner-action')?.getAttribute("aria-busy") !== "true"`), Boolean, 2000, "busy cleared");
      await p2.evaluate(`window.__blockWS = false;`);
      await p2.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", unmodifiedText: "\r", windowsVirtualKeyCode: 13 });
      await p2.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });

      await waitFor(() => p2.evaluate<boolean>(`!document.querySelector('.banner.info')`), Boolean, 5000, "banner cleared after keyboard Try again");
      // Focus MUST land on the view's title heading, NOT document.body!
      await expectFocus(p2, `Boolean(document.activeElement?.matches('.top-bar-title'))`, { label: "view title focused after LiveBanner recovery" });
    } finally {
      await p2.close();
    }
  }, 60_000);

  test("LV7: Explorer refreshes collapsed folders on reopen and coalesces concurrent reads", async () => {
    const user = await makeTestUser("lv7-reopen");
    const p3 = await openTrackedPage();
    const topId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "reopen-top", type: "atom.folder" } })).body.id as Id;
    const probeA = (await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: "ProbeA", type: "atom.folder" } })).body.id as Id;
    const probeB = (await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: "ProbeB", type: "atom.folder" } })).body.id as Id;
    const midFolder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: "MidSkip", type: "atom.folder" } })).body.id as Id;
    const midReopen = (await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: "MidReopen", type: "atom.folder" } })).body.id as Id;
    const standFile = (await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: "StandFile.md", type: "atom.file.markdown", text: "hi\n" } })).body.id as Id;
    await adminAsk("POST", "/api/v1/atoms", { parent_id: probeA, doc: { name: "Old.md", type: "atom.file.markdown", text: "old\n" } });
    await adminAsk("POST", "/api/v1/atoms", { parent_id: probeB, doc: { name: "Sibling.md", type: "atom.file.markdown", text: "b\n" } });
    await adminAsk("POST", "/api/v1/atoms", { parent_id: midFolder, doc: { name: "MidOld.md", type: "atom.file.markdown", text: "m\n" } });
    await adminAsk("POST", "/api/v1/atoms", { parent_id: midReopen, doc: { name: "ReOld.md", type: "atom.file.markdown", text: "r\n" } });

    try {
      await p3.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          const OrigWS = window.WebSocket;
          window.__lastWatchAtoms = null;
          window.__changedCount = {};
          window.__resets = 0;
          window.__wsCloses = [];
          window.WebSocket = class extends OrigWS {
            constructor(url, protocols) {
              super(url, protocols);
              const origSend = this.send.bind(this);
              this.send = data => {
                try {
                  const m = JSON.parse(String(data));
                  if (m && m.watch) window.__lastWatchAtoms = Array.isArray(m.watch.atoms) ? m.watch.atoms : [];
                } catch {}
                return origSend(data);
              };
              this.addEventListener("message", ev => {
                try {
                  const m = JSON.parse(String(ev.data));
                  if (m && m.kind === "reset") window.__resets++;
                  if (m && m.kind === "changed" && Array.isArray(m.atoms)) {
                    for (const id of m.atoms) window.__changedCount[id] = (window.__changedCount[id] || 0) + 1;
                  }
                } catch {}
              });
              this.addEventListener("close", ev => {
                window.__wsCloses.push({ code: ev.code, reason: ev.reason });
              });
            }
          };
        })()`,
      });
      await resize(p3, 1280, 800, false);
      await browserSignIn(p3, user.creds);
      await goLive(p3, `${origin}/atoms/${topId}`);
      expect(await clickWhen(p3, `document.querySelector('button[aria-label="Explorer"]')`)).toBe(true);
      await waitFor(
        () => p3.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("ProbeA") === true`),
        Boolean,
        5000,
        "Explorer shows ProbeA",
      );

      // Attach flicker observer to `.main` so it survives navigating to Sites and back.
      await p3.evaluate(`(() => {
        window.__origFetch = window.fetch.bind(window);
        window.__flickers = 0;
        window.__childrenHits = {};
        window.__midHold = false;
        window.__midTarget = null;
        window.__midRelease = null;
        window.__midSeq = 0;
        window.__midInFlightById = {};
        window.__midMaxById = {};
        window.__midLogById = {};
        window.__midStripName = null;
        const obs = new MutationObserver(() => {
          const text = document.querySelector(".explorer-tree")?.textContent ?? "";
          if (text.includes("Loading…") || document.querySelector(".explorer-tree-pane .waiting")) {
            window.__flickers++;
          }
        });
        const main = document.querySelector(".main") || document.body;
        obs.observe(main, { childList: true, subtree: true, characterData: true });
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const m = url.match(/\\/api\\/v1\\/atoms\\/([^/?]+)\\/children/);
          if (m) {
            const id = decodeURIComponent(m[1]);
            window.__childrenHits[id] = (window.__childrenHits[id] || 0) + 1;
            const passive = init && init.headers ? new Headers(init.headers).get("x-atom-passive") === "1" : false;
            const rec = { seq: ++window.__midSeq, id, passive, state: "open" };
            (window.__midLogById[id] || (window.__midLogById[id] = [])).push(rec);
            window.__midInFlightById[id] = (window.__midInFlightById[id] || 0) + 1;
            if (window.__midInFlightById[id] > (window.__midMaxById[id] || 0)) {
              window.__midMaxById[id] = window.__midInFlightById[id];
            }
            try {
              if (id === window.__midTarget) {
                if (window.__midHold) {
                  await new Promise(resolve => { window.__midRelease = resolve; });
                }
                const res = await window.__origFetch(input, init);
                if (window.__midStripName) {
                  const strip = window.__midStripName;
                  window.__midStripName = null;
                  const data = await res.json();
                  data.atoms = (data.atoms || []).filter(a => a.name !== strip);
                  return new Response(JSON.stringify(data), { status: res.status, headers: { "content-type": "application/json" } });
                }
                return res;
              }
              return await window.__origFetch(input, init);
            } finally {
              rec.state = "done";
              window.__midInFlightById[id]--;
            }
          }
          return window.__origFetch(input, init);
        };
      })()`);

      // 1. Click re-expand of collapsed cached ProbeA.
      await p3.evaluate(`[...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("ProbeA")).querySelector(".tree-twisty").click()`);
      await waitFor(() => p3.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("Old.md") === true`), Boolean, 5000, "ProbeA Old.md shown");
      await p3.evaluate(`[...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("ProbeB")).querySelector(".tree-twisty").click()`);
      await waitFor(() => p3.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("Sibling.md") === true`), Boolean, 5000, "ProbeB Sibling.md shown");
      await p3.evaluate(`[...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("ProbeA")).querySelector(".tree-twisty").click()`);
      await waitFor(() => p3.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("Old.md") === false`), Boolean, 5000, "ProbeA collapsed");
      await p3.evaluate(`[...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("ProbeB")).click()`);
      await waitFor(
        () => p3.evaluate<boolean>(`Array.isArray(window.__lastWatchAtoms) && !window.__lastWatchAtoms.includes(${JSON.stringify(probeA)})`),
        Boolean,
        5000,
        "ProbeA dropped from watched atoms",
      );
      await p3.evaluate(`window.__flickers = 0; window.__childrenHits[${JSON.stringify(probeA)}] = 0;`);
      await adminAsk("POST", "/api/v1/atoms", { parent_id: probeA, doc: { name: "New.md", type: "atom.file.markdown", text: "new\n" } });
      await p3.evaluate(`[...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("ProbeA")).querySelector(".tree-twisty").click()`);
      expect(await p3.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("Old.md") === true`)).toBe(true);
      await waitFor(
        () => p3.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("New.md") === true`),
        Boolean,
        5000,
        "New.md appears after click re-expand",
      );
      await Bun.sleep(450); // timer-wait: confirm coalesced refresh does not send extra request past 250 ms
      expect(await p3.evaluate<number>(`window.__flickers`)).toBe(0);
      expect(await p3.evaluate<number>(`window.__childrenHits[${JSON.stringify(probeA)}]`)).toBe(1);

      // 2. ArrowRight re-expand.
      await p3.evaluate(`(() => {
        const row = [...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("ProbeA"));
        row.focus();
        row.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
      })()`);
      await waitFor(() => p3.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("New.md") === false`), Boolean, 5000, "ProbeA collapsed via ArrowLeft");
      await p3.evaluate(`(() => {
        const row = [...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("ProbeA"));
        row.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
      })()`);
      await waitFor(
        () => p3.evaluate<boolean>(`Array.isArray(window.__lastWatchAtoms) && !window.__lastWatchAtoms.includes(${JSON.stringify(probeA)})`),
        Boolean,
        5000,
        "ProbeA dropped after ArrowLeft+ArrowDown",
      );
      await p3.evaluate(`window.__flickers = 0; window.__childrenHits[${JSON.stringify(probeA)}] = 0;`);
      await adminAsk("POST", "/api/v1/atoms", { parent_id: probeA, doc: { name: "KeyNew.md", type: "atom.file.markdown", text: "k\n" } });
      await p3.evaluate(`(() => {
        const row = [...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("ProbeA"));
        row.focus();
        row.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
      })()`);
      await waitFor(
        () => p3.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("KeyNew.md") === true`),
        Boolean,
        5000,
        "KeyNew.md appears after ArrowRight re-expand",
      );
      await Bun.sleep(450); // timer-wait: confirm coalesced refresh does not send extra request past 250 ms
      expect(await p3.evaluate<number>(`window.__flickers`)).toBe(0);
      expect(await p3.evaluate<number>(`window.__childrenHits[${JSON.stringify(probeA)}]`)).toBe(1);

      // 3. Enter into collapsed cached folder.
      await p3.evaluate(`(() => {
        const row = [...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("ProbeA"));
        row.focus();
        row.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
      })()`);
      await waitFor(() => p3.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("KeyNew.md") === false`), Boolean, 5000, "ProbeA collapsed before Enter");
      await p3.evaluate(`[...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("ProbeB")).click()`);
      await waitFor(
        () => p3.evaluate<boolean>(`Array.isArray(window.__lastWatchAtoms) && !window.__lastWatchAtoms.includes(${JSON.stringify(probeA)})`),
        Boolean,
        5000,
        "ProbeA dropped before Enter",
      );
      await p3.evaluate(`window.__flickers = 0; window.__childrenHits[${JSON.stringify(probeA)}] = 0;`);
      await adminAsk("POST", "/api/v1/atoms", { parent_id: probeA, doc: { name: "EnterNew.md", type: "atom.file.markdown", text: "e\n" } });
      await p3.evaluate(`(() => {
        const row = [...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("ProbeA"));
        row.focus();
        row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      })()`);
      await waitFor(
        () => p3.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("EnterNew.md") === true`),
        Boolean,
        5000,
        "EnterNew.md appears after Enter into collapsed cached folder",
      );
      await Bun.sleep(450); // timer-wait: confirm coalesced refresh does not send extra request past 250 ms
      expect(await p3.evaluate<number>(`window.__flickers`)).toBe(0);
      expect(await p3.evaluate<number>(`window.__childrenHits[${JSON.stringify(probeA)}]`)).toBe(1);

      const midMaxDiag = async (id: string) =>
        p3.evaluate<string>(
          `JSON.stringify({ id: ${JSON.stringify(id)}, inFlight: window.__midInFlightById[${JSON.stringify(id)}] || 0, max: window.__midMaxById[${JSON.stringify(id)}] || 0, reads: window.__midLogById[${JSON.stringify(id)}] || [], allInFlight: window.__midInFlightById })`,
        );

      // 4a. Mid-load collapse -> release while collapsed (1 read) -> reopen (2 reads).
      const watchBeforeMid = atom!.watch.watchCount;
      await p3.evaluate(`window.__midTarget = ${JSON.stringify(midFolder)}; window.__midHold = true; window.__midStripName = "MidNew.md"; window.__childrenHits[${JSON.stringify(midFolder)}] = 0; window.__midMaxById[${JSON.stringify(midFolder)}] = 0; window.__midLogById[${JSON.stringify(midFolder)}] = []; window.__changedCount[${JSON.stringify(midFolder)}] = 0;`);
      await p3.evaluate(`[...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("MidSkip")).querySelector(".tree-twisty").click()`);
      await waitFor(() => p3.evaluate<boolean>(`window.__midRelease !== null`), Boolean, 5000, "MidSkip initial fetch held");
      await waitFor(
        () => p3.evaluate<boolean>(`Array.isArray(window.__lastWatchAtoms) && window.__lastWatchAtoms.includes(${JSON.stringify(midFolder)})`),
        Boolean,
        5000,
        "MidSkip in client watch",
      );
      await waitFor(async () => atom!.watch.watchCount, n => n > watchBeforeMid, 5000, "server acked MidSkip watch");
      await adminAsk("POST", "/api/v1/atoms", { parent_id: midFolder, doc: { name: "MidNew.md", type: "atom.file.markdown", text: "mn\n" } });
      await waitFor(() => p3.evaluate<number>(`window.__changedCount[${JSON.stringify(midFolder)}] || 0`), n => n >= 1, 5000, "changed notice for MidNew.md received before collapse");
      await p3.evaluate(`[...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("MidSkip")).querySelector(".tree-twisty").click()`);
      await p3.evaluate(`[...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("ProbeB")).click()`);
      await p3.evaluate(`window.__midHold = false; window.__midRelease(); window.__midRelease = null;`);
      await waitFor(() => p3.evaluate<number>(`window.__midInFlightById[${JSON.stringify(midFolder)}] || 0`), n => n === 0, 5000, "MidSkip initial fetch settled");
      await Bun.sleep(450); // timer-wait: confirm coalesced refresh does not send extra request past 250 ms
      expect(await p3.evaluate<number>(`window.__childrenHits[${JSON.stringify(midFolder)}]`)).toBe(1);
      await p3.evaluate(`[...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("MidSkip")).querySelector(".tree-twisty").click()`);
      await waitFor(
        () => p3.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("MidNew.md") === true`),
        Boolean,
        5000,
        "MidNew.md appears after mid-load skip reopen",
      );
      await Bun.sleep(450); // timer-wait: confirm coalesced refresh does not send extra request past 250 ms
      const midMax4a = await p3.evaluate<number>(`window.__midMaxById[${JSON.stringify(midFolder)}] || 0`);
      if (midMax4a !== 1) throw new Error(`MidSkip concurrent reads expected 1, got ${midMax4a}; diag=${await midMaxDiag(midFolder)}`);
      expect(midMax4a).toBe(1);
      const midHits = await p3.evaluate<number>(`window.__childrenHits[${JSON.stringify(midFolder)}]`);
      if (midHits !== 2) {
        const diag = await p3.evaluate<string>(`JSON.stringify({ changed: window.__changedCount[${JSON.stringify(midFolder)}] || 0, resets: window.__resets, closes: window.__wsCloses, reads: window.__midLogById[${JSON.stringify(midFolder)}] || [] })`);
        throw new Error(`MidSkip expected 2 reads, got ${midHits}; diag=${diag}`);
      }
      expect(midHits).toBe(2);

      // 4b. Reopen DURING a held load, leave it open, then release -> queued follow-up brings ReNew.md, 2 reads total.
      const watchBeforeReopen = atom!.watch.watchCount;
      await p3.evaluate(`window.__midTarget = ${JSON.stringify(midReopen)}; window.__midHold = true; window.__midStripName = "ReNew.md"; window.__childrenHits[${JSON.stringify(midReopen)}] = 0; window.__midMaxById[${JSON.stringify(midReopen)}] = 0; window.__midLogById[${JSON.stringify(midReopen)}] = []; window.__changedCount[${JSON.stringify(midReopen)}] = 0;`);
      await p3.evaluate(`[...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("MidReopen")).querySelector(".tree-twisty").click()`);
      await waitFor(() => p3.evaluate<boolean>(`window.__midRelease !== null`), Boolean, 5000, "MidReopen initial fetch held");
      await waitFor(
        () => p3.evaluate<boolean>(`Array.isArray(window.__lastWatchAtoms) && window.__lastWatchAtoms.includes(${JSON.stringify(midReopen)})`),
        Boolean,
        5000,
        "MidReopen in client watch",
      );
      await waitFor(async () => atom!.watch.watchCount, n => n > watchBeforeReopen, 5000, "server acked MidReopen watch");
      await adminAsk("POST", "/api/v1/atoms", { parent_id: midReopen, doc: { name: "ReNew.md", type: "atom.file.markdown", text: "rn\n" } });
      await waitFor(() => p3.evaluate<number>(`window.__changedCount[${JSON.stringify(midReopen)}] || 0`), n => n >= 1, 5000, "changed notice for ReNew.md received before collapse");
      await p3.evaluate(`[...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("MidReopen")).querySelector(".tree-twisty").click()`);
      await p3.evaluate(`[...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("ProbeB")).click()`);
      await waitFor(
        () => p3.evaluate<boolean>(`Array.isArray(window.__lastWatchAtoms) && !window.__lastWatchAtoms.includes(${JSON.stringify(midReopen)})`),
        Boolean,
        5000,
        "MidReopen dropped while held",
      );
      await p3.evaluate(`[...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("MidReopen")).querySelector(".tree-twisty").click()`);
      const midMax4bBefore = await p3.evaluate<number>(`window.__midMaxById[${JSON.stringify(midReopen)}] || 0`);
      if (midMax4bBefore !== 1) throw new Error(`MidReopen concurrent reads (held) expected 1, got ${midMax4bBefore}; diag=${await midMaxDiag(midReopen)}`);
      expect(midMax4bBefore).toBe(1);
      await p3.evaluate(`window.__midHold = false; window.__midRelease(); window.__midRelease = null;`);
      await waitFor(
        () => p3.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("ReNew.md") === true`),
        Boolean,
        5000,
        "ReNew.md appears via queued follow-up after held load released",
      );
      await Bun.sleep(450); // timer-wait: confirm coalesced refresh does not send extra request past 250 ms
      const midMax4bAfter = await p3.evaluate<number>(`window.__midMaxById[${JSON.stringify(midReopen)}] || 0`);
      if (midMax4bAfter !== 1) throw new Error(`MidReopen concurrent reads (after) expected 1, got ${midMax4bAfter}; diag=${await midMaxDiag(midReopen)}`);
      expect(midMax4bAfter).toBe(1);
      const reopenHits = await p3.evaluate<number>(`window.__childrenHits[${JSON.stringify(midReopen)}]`);
      if (reopenHits !== 2) {
        const diag = await p3.evaluate<string>(`JSON.stringify({ changed: window.__changedCount[${JSON.stringify(midReopen)}] || 0, resets: window.__resets, closes: window.__wsCloses, reads: window.__midLogById[${JSON.stringify(midReopen)}] || [] })`);
        throw new Error(`MidReopen expected 2 reads, got ${reopenHits}; diag=${diag}`);
      }
      expect(reopenHits).toBe(2);
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${topId}`);
      await p3.close();
    }
  }, 90_000);

  test("LV7: Explorer refreshes expanded folders once on return from Sites or standalone app", async () => {
    const user = await makeTestUser("lv7-return");
    const page = await openTrackedPage();
    const topId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "return-top", type: "atom.folder" } })).body.id as Id;
    const probeB = (await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: "ProbeB", type: "atom.folder" } })).body.id as Id;
    await adminAsk("POST", "/api/v1/atoms", { parent_id: probeB, doc: { name: "Sibling.md", type: "atom.file.markdown", text: "b\n" } });

    try {
      await page.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          const OrigWS = window.WebSocket;
          window.__lastWatchAtoms = null;
          window.WebSocket = class extends OrigWS {
            constructor(url, protocols) {
              super(url, protocols);
              const origSend = this.send.bind(this);
              this.send = data => {
                try {
                  const m = JSON.parse(String(data));
                  if (m && m.watch) window.__lastWatchAtoms = Array.isArray(m.watch.atoms) ? m.watch.atoms : [];
                } catch {}
                return origSend(data);
              };
            }
          };
        })()`,
      });
      await resize(page, 1280, 800, false);
      await browserSignIn(page, user.creds);
      await goLive(page, `${origin}/atoms/${topId}`);
      expect(await clickWhen(page, `document.querySelector('button[aria-label="Explorer"]')`)).toBe(true);
      await waitFor(
        () => page.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("ProbeB") === true`),
        Boolean,
        5000,
        "Explorer shows ProbeB",
      );

      // Attach flicker observer to `.main` so it survives navigating to Sites and back.
      await page.evaluate(`(() => {
        window.__origFetch = window.fetch.bind(window);
        window.__flickers = 0;
        window.__childrenHits = {};
        const obs = new MutationObserver(() => {
          const text = document.querySelector(".explorer-tree")?.textContent ?? "";
          if (text.includes("Loading…") || document.querySelector(".explorer-tree-pane .waiting")) {
            window.__flickers++;
          }
        });
        const main = document.querySelector(".main") || document.body;
        obs.observe(main, { childList: true, subtree: true, characterData: true });
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const m = url.match(/\\/api\\/v1\\/atoms\\/([^/?]+)\\/children/);
          if (m) {
            const id = decodeURIComponent(m[1]);
            window.__childrenHits[id] = (window.__childrenHits[id] || 0) + 1;
          }
          return window.__origFetch(input, init);
        };
      })()`);

      await page.evaluate(`[...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("ProbeB")).querySelector(".tree-twisty").click()`);
      await waitFor(() => page.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("Sibling.md") === true`), Boolean, 5000, "ProbeB Sibling.md shown");
      await waitFor(
        () => page.evaluate<boolean>(`Array.isArray(window.__lastWatchAtoms) && window.__lastWatchAtoms.includes(${JSON.stringify(probeB)})`),
        Boolean,
        5000,
        "ProbeB in watched atoms",
      );

      // 1. Return from Sites (flicker observer sits on `.main`, surviving unmount/remount).
      await page.evaluate(`[...document.querySelectorAll("nav a, nav button")].find(el => el.textContent?.trim() === "Sites").click()`);
      await waitFor(() => page.evaluate<boolean>(`Boolean(document.querySelector(".sites, .sites-view, .sites-list-pane"))`), Boolean, 5000, "Sites view opened");
      await adminAsk("POST", "/api/v1/atoms", { parent_id: probeB, doc: { name: "AwaySites.md", type: "atom.file.markdown", text: "away\n" } });
      await page.evaluate(`window.__flickers = 0; window.__childrenHits[${JSON.stringify(probeB)}] = 0; [...document.querySelectorAll("nav a, nav button")].find(el => el.textContent?.trim() === "Atoms").click();`);
      await waitFor(
        () => page.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("AwaySites.md") === true`),
        Boolean,
        5000,
        "AwaySites.md appears after returning from Sites",
      );
      await Bun.sleep(450); // timer-wait: confirm coalesced refresh does not send extra request past 250 ms
      expect(await page.evaluate<number>(`window.__flickers`)).toBe(0);
      expect(await page.evaluate<number>(`window.__childrenHits[${JSON.stringify(probeB)}]`)).toBe(1);

      // 2. Return from a standalone app over Atoms (`place` stays "atoms", expanded ProbeB refreshes quietly on Back).
      await page.evaluate(`[...document.querySelectorAll(".explorer-tree [role='treeitem']")].find(r => r.textContent.includes("return-top"))?.click()`);
      if (!(await page.evaluate<boolean>(`Boolean(document.querySelector(".atoms-info-pane"))`))) {
        expect(await clickWhen(page, `document.querySelector('button[aria-label="Info"]')`)).toBe(true);
      }
      await waitFor(
        () => page.evaluate<boolean>(`Boolean([...document.querySelectorAll('.inspector button')].find(b => b.textContent?.includes("Note pad") || b.textContent?.includes("Open with")))`),
        Boolean,
        5000,
        "Inspector Note pad or Open with button for folder",
      );
      await page.evaluate(`(() => {
        const btns = [...document.querySelectorAll('.inspector button')];
        const exact = btns.find(b => b.textContent?.includes("Note pad"));
        (exact || btns.find(b => b.textContent?.includes("Open with"))).click();
      })()`);
      await waitFor(
        () => page.evaluate<boolean>(`Boolean(document.querySelector('.consent-title') || document.querySelector('.app-view') || [...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes("Note pad")))`),
        Boolean,
        5000,
        "consent, Open with sheet, or standalone app",
      );
      await page.evaluate(`(() => {
        const row = [...document.querySelectorAll('.sheet .row')].find(r => r.textContent?.includes("Note pad"));
        if (row) row.click();
      })()`);
      await waitFor(
        () => page.evaluate<boolean>(`Boolean(document.querySelector('.consent-title') || document.querySelector('.app-view'))`),
        Boolean,
        5000,
        "consent or standalone app view",
      );
      await waitFor(
        () => page.evaluate<boolean>(`Boolean(document.querySelector('.app-view') || [...document.querySelectorAll('dialog[open] .sheet-actions button')].find(b => b.textContent === "Allow" && !b.disabled))`),
        Boolean,
        5000,
        "Allow enabled or standalone app view",
      );
      await page.evaluate(`(() => {
        const allow = [...document.querySelectorAll('dialog[open] .sheet-actions button')].find(b => b.textContent === "Allow");
        if (allow) allow.click();
      })()`);
      await waitFor(() => page.evaluate<boolean>(`Boolean(document.querySelector('.app-view'))`), Boolean, 5000, "standalone app opened over Atoms");
      await waitFor(
        () => page.evaluate<boolean>(`Array.isArray(window.__lastWatchAtoms) && !window.__lastWatchAtoms.includes(${JSON.stringify(probeB)})`),
        Boolean,
        5000,
        "ProbeB dropped from watched atoms while standalone app is open",
      );
      await adminAsk("POST", "/api/v1/atoms", { parent_id: probeB, doc: { name: "AppBack.md", type: "atom.file.markdown", text: "app\n" } });
      await page.evaluate(`window.__flickers = 0; window.__childrenHits[${JSON.stringify(probeB)}] = 0; history.back();`);
      await waitFor(
        () => page.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("AppBack.md") === true`),
        Boolean,
        5000,
        "AppBack.md appears after Back from standalone app",
      );
      await Bun.sleep(450); // timer-wait: confirm coalesced refresh does not send extra request past 250 ms
      expect(await page.evaluate<number>(`window.__childrenHits[${JSON.stringify(probeB)}]`)).toBe(1);
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${topId}`);
      await page.close();
    }
  }, 90_000);

  test("LV7: 33rd folder eviction and Phone single-folder return", async () => {
    const user = await makeTestUser("lv7-evict");
    const p4 = await openTrackedPage();
    const topId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "evict-top", type: "atom.folder" } })).body.id as Id;
    const capIds: Id[] = [];
    for (let i = 0; i < 34; i++) {
      const fid = (await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: `Cap${String(i).padStart(2, "0")}`, type: "atom.folder" } })).body.id as Id;
      capIds.push(fid);
    }
    await adminAsk("POST", "/api/v1/atoms", { parent_id: capIds[0]!, doc: { name: "Cap0Old.md", type: "atom.file.markdown", text: "c0\n" } });

    try {
      await p4.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          const OrigWS = window.WebSocket;
          window.__lastWatchAtoms = null;
          window.WebSocket = class extends OrigWS {
            constructor(url, protocols) {
              super(url, protocols);
              const origSend = this.send.bind(this);
              this.send = data => {
                try {
                  const m = JSON.parse(String(data));
                  if (m && m.watch) window.__lastWatchAtoms = Array.isArray(m.watch.atoms) ? m.watch.atoms : [];
                } catch {}
                return origSend(data);
              };
            }
          };
          window.__origFetch = window.fetch.bind(window);
          window.__childrenHits = {};
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            const m = url.match(/\\/api\\/v1\\/atoms\\/([^/?]+)\\/children/);
            if (m) {
              const id = decodeURIComponent(m[1]);
              window.__childrenHits[id] = (window.__childrenHits[id] || 0) + 1;
            }
            return window.__origFetch(input, init);
          };
        })()`,
      });
      await resize(p4, 1280, 800, false);
      await browserSignIn(p4, user.creds);
      await goLive(p4, `${origin}/atoms/${topId}`);
      expect(await clickWhen(p4, `document.querySelector('button[aria-label="Explorer"]')`)).toBe(true);
      await waitFor(() => p4.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("Cap00") === true`), Boolean, 5000, "Cap00 shown");

      // 1. Expand 34 folders -> Cap00 falls out past the 32-atom cut; entering it refreshes quietly.
      for (let i = 0; i < 34; i++) {
        const fid = capIds[i]!;
        let found = await p4.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${fid}"]'))`);
        if (!found) {
          await p4.evaluate(`(() => {
            const scroller = document.querySelector(".explorer-tree");
            if (scroller) {
              scroller.scrollTop = ${i * 30};
              scroller.dispatchEvent(new Event("scroll"));
            }
          })()`);
          await waitFor(
            () => p4.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${fid}"]'))`),
            Boolean,
            5000,
            `Cap${String(i).padStart(2, "0")} row mounted`,
          );
        }
        await p4.evaluate(`document.querySelector('[data-tree-id="${fid}"] .tree-twisty')?.click();`);
        if (i === 0) {
          await waitFor(() => p4.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("Cap0Old.md") === true`), Boolean, 5000, "Cap0Old loaded");
          await waitFor(
            () => p4.evaluate<boolean>(`Array.isArray(window.__lastWatchAtoms) && window.__lastWatchAtoms.includes(${JSON.stringify(capIds[0])})`),
            Boolean,
            5000,
            "Cap00 initially in watched atoms",
          );
        }
      }
      await waitFor(
        () => p4.evaluate<boolean>(`Array.isArray(window.__lastWatchAtoms) && !window.__lastWatchAtoms.includes(${JSON.stringify(capIds[0])})`),
        Boolean,
        5000,
        "Cap00 evicted past 32-atom watch cap",
      );
      await adminAsk("POST", "/api/v1/atoms", { parent_id: capIds[0]!, doc: { name: "Cap0New.md", type: "atom.file.markdown", text: "n\n" } });
      await p4.evaluate(`(() => {
        window.__childrenHits[${JSON.stringify(capIds[0])}] = 0;
        const scroller = document.querySelector(".explorer-tree");
        if (scroller) { scroller.scrollTop = 0; scroller.dispatchEvent(new Event("scroll")); }
      })()`);
      await waitFor(() => p4.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${capIds[0]}"]'))`), Boolean, 5000, "Cap00 scrolled back into view");
      await p4.evaluate(`(() => {
        const row = document.querySelector('[data-tree-id="${capIds[0]}"]');
        row.focus();
        row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      })()`);
      await waitFor(
        () => p4.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("Cap0New.md") === true`),
        Boolean,
        5000,
        "Cap0New.md appears after entering evicted 33rd+ folder",
      );
      await Bun.sleep(450); // timer-wait: confirm coalesced refresh does not send extra request past 250 ms
      expect(await p4.evaluate<number>(`window.__childrenHits[${JSON.stringify(capIds[0])}]`)).toBe(1);
      await waitFor(
        () => p4.evaluate<boolean>(`Array.isArray(window.__lastWatchAtoms) && window.__lastWatchAtoms.includes(${JSON.stringify(capIds[0])})`),
        Boolean,
        5000,
        "Cap00 re-watched after entering",
      );

      // 2. Phone returning from Sites with 30+ expanded folders refreshes ONLY the 1 visible folder.
      await resize(p4, 390, 844, true);
      await p4.evaluate(`[...document.querySelectorAll("nav a, nav button")].find(el => el.textContent?.trim() === "Sites").click()`);
      await waitFor(
        () => p4.evaluate<boolean>(`Boolean(document.querySelector(".sites, .sites-stack, .sites-list-pane")) && document.querySelectorAll(".sites .waiting, .sites-stack .waiting, .sites-list-pane .waiting").length === 0 && (window.__inFlightFetches ?? 0) === 0`),
        Boolean,
        5000,
        "Phone Sites loaded",
      );
      await p4.evaluate(`window.__childrenHits = {}; history.back();`);
      await waitFor(() => p4.evaluate<boolean>(`Boolean(document.querySelector(".atoms-phone-list"))`), Boolean, 5000, "Phone Atoms returned");
      await Bun.sleep(450); // timer-wait: confirm coalesced refresh does not send extra request past 250 ms
      const refreshedIds = await p4.evaluate<string[]>(`Object.keys(window.__childrenHits).filter(id => window.__childrenHits[id] > 0)`);
      expect(refreshedIds).toEqual([capIds[0]!]);
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${topId}`);
      await p4.close();
    }
  }, 90_000);

  test("LV7: Columns first open (1 read) & revisit, List revisit, and sorted reopen (1 pass)", async () => {
    const user = await makeTestUser("lv7-views");
    const p4 = await openTrackedPage();
    const topId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "views-top", type: "atom.folder" } })).body.id as Id;
    const colFresh = (await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: "ColFresh", type: "atom.folder" } })).body.id as Id;
    await adminAsk("POST", "/api/v1/atoms", { parent_id: colFresh, doc: { name: "ColOld.md", type: "atom.file.markdown", text: "co\n" } });
    const sortedId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: "SortedBox", type: "atom.folder" } })).body.id as Id;
    await adminAsk("POST", "/api/v1/atoms", { parent_id: sortedId, doc: { name: "S1.md", type: "atom.file.markdown", text: "s1\n" } });

    try {
      await p4.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          const OrigWS = window.WebSocket;
          window.__lastWatchAtoms = null;
          window.WebSocket = class extends OrigWS {
            constructor(url, protocols) {
              super(url, protocols);
              const origSend = this.send.bind(this);
              this.send = data => {
                try {
                  const m = JSON.parse(String(data));
                  if (m && m.watch) window.__lastWatchAtoms = Array.isArray(m.watch.atoms) ? m.watch.atoms : [];
                } catch {}
                return origSend(data);
              };
            }
          };
          window.__origFetch = window.fetch.bind(window);
          window.__childrenHits = {};
          window.__sortedMock = false;
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            const m = url.match(/\\/api\\/v1\\/atoms\\/([^/?]+)\\/children/);
            if (m) {
              const id = decodeURIComponent(m[1]);
              window.__childrenHits[id] = (window.__childrenHits[id] || 0) + 1;
              if (window.__sortedMock && id === ${JSON.stringify(sortedId)}) {
                const isPage2 = url.includes("after=p2");
                const body = isPage2
                  ? { atoms: [{ id: "mock-s2", name: "S2.md", type: "atom.file.markdown", updated_at: "2026-01-02T00:00:00Z" }], next: null }
                  : { atoms: [{ id: "mock-s1", name: "S1.md", type: "atom.file.markdown", updated_at: "2026-01-01T00:00:00Z" }], next: "p2" };
                return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
              }
            }
            return window.__origFetch(input, init);
          };
        })()`,
      });
      await resize(p4, 1280, 800, false);
      await browserSignIn(p4, user.creds);
      await goLive(p4, `${origin}/atoms/${topId}`);
      await waitFor(() => p4.evaluate<boolean>(`Boolean(document.querySelector('.columns [data-col-id="${colFresh}"]'))`), Boolean, 5000, "Columns shows ColFresh");
      await p4.evaluate(`window.__childrenHits[${JSON.stringify(colFresh)}] = 0;`);
      expect(await clickWhen(p4, `document.querySelector('.columns [data-col-id="${colFresh}"]')`)).toBe(true);
      await waitFor(() => p4.evaluate<boolean>(`document.querySelector(".columns")?.textContent?.includes("ColOld.md") === true`), Boolean, 5000, "ColOld shown in Columns");
      await Bun.sleep(450); // timer-wait: confirm coalesced refresh does not send extra request past 250 ms
      expect(await p4.evaluate<number>(`window.__childrenHits[${JSON.stringify(colFresh)}]`)).toBe(1);

      // Revisit in Columns after leaving to Sites.
      const watchBeforeColReturn = atom!.watch.watchCount;
      await p4.evaluate(`[...document.querySelectorAll("nav a, nav button")].find(el => el.textContent?.trim() === "Sites").click()`);
      await waitFor(() => p4.evaluate<boolean>(`Boolean(document.querySelector(".sites, .sites-view, .sites-list-pane"))`), Boolean, 5000, "Sites before Columns return");
      await waitFor(
        () => p4.evaluate<boolean>(`Array.isArray(window.__lastWatchAtoms) && !window.__lastWatchAtoms.includes(${JSON.stringify(colFresh)})`),
        Boolean,
        5000,
        "colFresh unwatched while on Sites before Columns return",
      );
      await waitFor(async () => atom!.watch.watchCount, n => n > watchBeforeColReturn, 5000, "server acked watch drop before Columns return");
      await adminAsk("POST", "/api/v1/atoms", { parent_id: colFresh, doc: { name: "ColNew.md", type: "atom.file.markdown", text: "cn\n" } });
      await p4.evaluate(`window.__childrenHits[${JSON.stringify(colFresh)}] = 0; history.back();`);
      await waitFor(() => p4.evaluate<boolean>(`document.querySelector(".columns")?.textContent?.includes("ColNew.md") === true`), Boolean, 5000, "ColNew appears on Columns return");
      await Bun.sleep(450); // timer-wait: confirm coalesced refresh does not send extra request past 250 ms
      expect(await p4.evaluate<number>(`window.__childrenHits[${JSON.stringify(colFresh)}]`)).toBe(1);

      // 4. List revisit: leave to Sites and return -> 1 quiet refresh.
      await p4.evaluate(`document.querySelector('button[aria-label="List"]').click()`);
      await waitFor(() => p4.evaluate<boolean>(`Boolean(document.querySelector(".atoms-list-grid"))`), Boolean, 5000, "List view shown");
      const watchBeforeListReturn = atom!.watch.watchCount;
      await p4.evaluate(`[...document.querySelectorAll("nav a, nav button")].find(el => el.textContent?.trim() === "Sites").click()`);
      await waitFor(() => p4.evaluate<boolean>(`Boolean(document.querySelector(".sites, .sites-view, .sites-list-pane"))`), Boolean, 5000, "Sites before List return");
      await waitFor(
        () => p4.evaluate<boolean>(`Array.isArray(window.__lastWatchAtoms) && !window.__lastWatchAtoms.includes(${JSON.stringify(colFresh)})`),
        Boolean,
        5000,
        "colFresh unwatched while on Sites before List return",
      );
      await waitFor(async () => atom!.watch.watchCount, n => n > watchBeforeListReturn, 5000, "server acked watch drop before List return");
      await adminAsk("POST", "/api/v1/atoms", { parent_id: colFresh, doc: { name: "ListNew.md", type: "atom.file.markdown", text: "ln\n" } });
      await p4.evaluate(`window.__childrenHits[${JSON.stringify(colFresh)}] = 0; history.back();`);
      await waitFor(() => p4.evaluate<boolean>(`document.querySelector(".atoms-list-grid")?.textContent?.includes("ListNew.md") === true`), Boolean, 5000, "ListNew appears on List return");
      await Bun.sleep(450); // timer-wait: confirm coalesced refresh does not send extra request past 250 ms
      expect(await p4.evaluate<number>(`window.__childrenHits[${JSON.stringify(colFresh)}]`)).toBe(1);

      // 5. Sorted reopen of a partly-loaded folder = 1 sorted pass (2 page fetches total: page 1 + p2, no second pass).
      await p4.evaluate(`window.__sortedMock = true; window.__childrenHits[${JSON.stringify(sortedId)}] = 0;`);
      await p4.evaluate(`document.querySelector('button[aria-label="Explorer"]').click()`);
      await waitFor(() => p4.evaluate<boolean>(`Boolean(document.querySelector(".explorer-tree"))`), Boolean, 5000, "Explorer remounted");
      await waitFor(() => p4.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${sortedId}"]'))`), Boolean, 5000, "SortedBox in Explorer");
      await p4.evaluate(`document.querySelector('[data-tree-id="${sortedId}"] .tree-twisty').click()`);
      await waitFor(() => p4.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("S1.md") === true`), Boolean, 5000, "SortedBox page 1 loaded");
      await p4.evaluate(`document.querySelector('[data-tree-id="${sortedId}"] .tree-twisty').click()`);
      await p4.evaluate(`document.querySelector('[data-tree-id="${colFresh}"]').click()`);
      // Switch sort order to Changed via Options sheet.
      await p4.evaluate(`document.querySelector('button[aria-label="More"]').click()`);
      const prefsBeforeSort = await p4.evaluate<number>(`performance.getEntriesByType("resource").length`);
      expect(await clickWhen(p4, `[...document.querySelectorAll('[role="menu"] [aria-label="Order by"] [role="menuitemradio"]')].find(b => b.textContent?.includes("Last changed"))`)).toBe(true);
      await waitFor(
        () =>
          p4.evaluate<boolean>(
            `!document.querySelector('[role="menu"]') && (window.__inFlightFetches ?? 0) === 0 && performance.getEntriesByType("resource").slice(${prefsBeforeSort}).some(e => e.name.includes("/api/v1/me/prefs") && e.responseEnd > 0)`,
          ),
        Boolean,
        5000,
        "sort order prefs PUT settled",
      );
      await Bun.sleep(450); // timer-wait: confirm coalesced refresh does not send extra request past 250 ms
      await p4.evaluate(`window.__childrenHits[${JSON.stringify(sortedId)}] = 0;`);
      await p4.evaluate(`document.querySelector('[data-tree-id="${sortedId}"] .tree-twisty').click()`);
      await waitFor(() => p4.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("S2.md") === true`), Boolean, 5000, "SortedBox page 2 loaded");
      await Bun.sleep(450); // timer-wait: confirm coalesced refresh does not send extra request past 250 ms
      expect(await p4.evaluate<number>(`window.__childrenHits[${JSON.stringify(sortedId)}]`)).toBe(2);
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${topId}`);
      await p4.close();
    }
  }, 90_000);

  test("LV7: refresh 403/404 clears rows with calm status and recovers; returning while standing folder or chosen file is gone", async () => {
    const user = await makeTestUser("lv7-gone");
    const p5 = await openTrackedPage();
    const topId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "gone-top", type: "atom.folder" } })).body.id as Id;
    const errFolder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: "ErrBox", type: "atom.folder" } })).body.id as Id;
    const standFolder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: "StandBox", type: "atom.folder" } })).body.id as Id;
    const openFile = (await adminAsk("POST", "/api/v1/atoms", { parent_id: standFolder, doc: { name: "OpenDoc.md", type: "atom.file.markdown", text: "open\n" } })).body.id as Id;
    const choiceFolder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: "ChoiceBox", type: "atom.folder" } })).body.id as Id;
    const choiceA = (await adminAsk("POST", "/api/v1/atoms", { parent_id: choiceFolder, doc: { name: "ChoiceA.md", type: "atom.file.markdown", text: "a\n" } })).body.id as Id;
    await adminAsk("POST", "/api/v1/atoms", { parent_id: choiceFolder, doc: { name: "ChoiceB.md", type: "atom.file.markdown", text: "b\n" } });
    await adminAsk("POST", "/api/v1/atoms", { parent_id: errFolder, doc: { name: "KeepMe.md", type: "atom.file.markdown", text: "keep\n" } });

    try {
      await p5.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          window.__origFetch = window.fetch.bind(window);
          window.__errStatus = 0;
          window.__holdStand = false;
          window.__heldStandCount = 0;
          window.__openFile404Count = 0;
          window.__standWaiters = [];
          window.__releaseStand = () => {
            window.__holdStand = false;
            for (const fn of window.__standWaiters.splice(0)) fn();
          };
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (window.__errStatus && url.includes("/api/v1/atoms/${errFolder}/children")) {
              const st = window.__errStatus;
              return new Response(JSON.stringify({ error: st === 403 ? "permission.denied" : "atom.missing" }), { status: st, headers: { "content-type": "application/json" } });
            }
            if (window.__holdStand && url.includes("/api/v1/atoms/${standFolder}")) {
              window.__heldStandCount++;
              await new Promise(resolve => window.__standWaiters.push(resolve));
            }
            const res = await window.__origFetch(input, init);
            if (url.includes("/api/v1/atoms/${openFile}") && res.status === 404) {
              window.__openFile404Count++;
            }
            return res;
          };
        })()`,
      });
      await resize(p5, 1280, 800, false);
      await browserSignIn(p5, user.creds);
      await goLive(p5, `${origin}/atoms/${topId}`);
      expect(await clickWhen(p5, `document.querySelector('button[aria-label="Explorer"]')`)).toBe(true);
      await waitFor(() => p5.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("ErrBox") === true`), Boolean, 5000, "ErrBox shown");

      // Expand ErrBox -> KeepMe.md loads.
      await p5.evaluate(`document.querySelector('[data-tree-id="${errFolder}"] .tree-twisty').click()`);
      await waitFor(() => p5.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("KeepMe.md") === true`), Boolean, 5000, "KeepMe loaded");

      // 1. Reopen refresh returning 403 clears KeepMe.md and shows "You can’t see inside".
      await p5.evaluate(`document.querySelector('[data-tree-id="${errFolder}"] .tree-twisty').click()`);
      await p5.evaluate(`document.querySelector('[data-tree-id="${standFolder}"]').click()`);
      await p5.evaluate(`window.__errStatus = 403;`);
      await p5.evaluate(`document.querySelector('[data-tree-id="${errFolder}"] .tree-twisty').click()`);
      await waitFor(
        () => p5.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("You can’t see inside") === true`),
        Boolean,
        5000,
        "403 calm row shown",
      );
      expect(await p5.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("KeepMe.md") === true`)).toBe(false);

      // Recovery: clear __errStatus and collapse + re-expand -> "You can’t see inside" clears and KeepMe.md returns!
      await p5.evaluate(`window.__errStatus = 0;`);
      await p5.evaluate(`document.querySelector('[data-tree-id="${errFolder}"] .tree-twisty').click()`);
      await p5.evaluate(`document.querySelector('[data-tree-id="${standFolder}"]').click()`);
      await p5.evaluate(`document.querySelector('[data-tree-id="${errFolder}"] .tree-twisty').click()`);
      await waitFor(
        () =>
          p5.evaluate<boolean>(
            `document.querySelector(".explorer-tree")?.textContent?.includes("You can’t see inside") === false && document.querySelector(".explorer-tree")?.textContent?.includes("KeepMe.md") === true`,
          ),
        Boolean,
        5000,
        "403 row cleared and KeepMe.md restored on recovery",
      );

      // 2. Reopen refresh returning 404 clears KeepMe.md and shows "No longer here".
      await p5.evaluate(`document.querySelector('[data-tree-id="${errFolder}"] .tree-twisty').click()`);
      await p5.evaluate(`document.querySelector('[data-tree-id="${standFolder}"]').click()`);
      await p5.evaluate(`window.__errStatus = 404;`);
      await p5.evaluate(`document.querySelector('[data-tree-id="${errFolder}"] .tree-twisty').click()`);
      await waitFor(
        () => p5.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("No longer here") === true`),
        Boolean,
        5000,
        "404 calm row shown",
      );
      expect(await p5.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("KeepMe.md") === true`)).toBe(false);
      await p5.evaluate(`window.__errStatus = 0;`);

      // 3. Returning from Sites while the standing folder was deleted (with embedded reading file open):
      //    steps up with VIEW_GONE, no broken "Try again", focus not on document.body.
      await goLive(p5, `${origin}/atoms/${standFolder}`);
      await waitFor(() => p5.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("OpenDoc.md") === true`), Boolean, 5000, "OpenDoc visible");
      await p5.evaluate(`document.querySelector('[data-tree-id="${openFile}"]').click()`);
      await waitFor(() => p5.evaluate<boolean>(`Boolean(document.querySelector(".app-frame"))`), Boolean, 5000, "embedded reading frame open");
      await p5.evaluate(`[...document.querySelectorAll("nav a, nav button")].find(el => el.textContent?.trim() === "Sites").click()`);
      await waitFor(() => p5.evaluate<boolean>(`Boolean(document.querySelector(".sites, .sites-view, .sites-list-pane"))`), Boolean, 5000, "Sites before deleting StandBox");
      expect((await adminAsk("DELETE", `/api/v1/atoms/${standFolder}`)).status).toBe(200);
      await p5.evaluate(`(() => {
        window.__holdStand = true;
        window.__heldStandCount = 0;
        window.__openFile404Count = 0;
        window.__standWaiters = [];
        window.__bannerEl = null;
        window.__bannerRemovals = 0;
        window.__bannerTextChanges = 0;
        window.__bannerObserver?.disconnect();
        const obs = new MutationObserver(() => {
          const cur = document.querySelector(".banner.info");
          if (window.__bannerEl && !window.__bannerEl.isConnected) {
            window.__bannerRemovals++;
            window.__bannerEl = cur;
          } else if (cur && !window.__bannerEl) {
            window.__bannerEl = cur;
            window.__bannerText = cur.querySelector(".banner-text")?.textContent ?? "";
          } else if (cur && cur === window.__bannerEl) {
            const t = cur.querySelector(".banner-text")?.textContent ?? "";
            if (t !== window.__bannerText) {
              window.__bannerTextChanges++;
              window.__bannerText = t;
            }
          }
        });
        obs.observe(document.body, { childList: true, subtree: true, characterData: true });
        window.__bannerObserver = obs;
      })()`);
      await p5.evaluate(`history.back();`);
      await waitFor(
        () => p5.evaluate<boolean>(`window.__openFile404Count >= 1 && window.__heldStandCount >= 1`),
        Boolean,
        5000,
        `openFile 404 completed while standFolder held (topId=${topId}, standFolder=${standFolder}, openFile=${openFile})`,
      );
      await p5.evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
      const midGoneFolder = await p5.evaluate<{ banner: string; activeTag: string; hasRetry: boolean; bannerCount: number }>(`({
        banner: document.querySelector(".banner.info .banner-text")?.textContent ?? "",
        activeTag: document.activeElement?.tagName ?? "",
        hasRetry: [...document.querySelectorAll(".explorer-tree button, .explorer-content-pane button")].some(b => b.textContent?.trim() === "Try again"),
        bannerCount: document.querySelectorAll(".banner.info").length,
      })`);
      expect(midGoneFolder.banner).toBe(VIEW_GONE);
      expect(midGoneFolder.bannerCount).toBe(1);
      expect(midGoneFolder.activeTag).not.toBe("BODY");
      expect(midGoneFolder.hasRetry).toBe(false);
      await p5.evaluate(`window.__releaseStand();`);
      const afterGoneFolder = await waitFor(
        () =>
          p5.evaluate<{ path: string; banner: string; activeTag: string; hasRetry: boolean; removals: number; textChanges: number }>(`({
            path: location.pathname,
            banner: document.querySelector(".banner.info .banner-text")?.textContent ?? "",
            activeTag: document.activeElement?.tagName ?? "",
            hasRetry: [...document.querySelectorAll(".explorer-tree button, .explorer-content-pane button")].some(b => b.textContent?.trim() === "Try again"),
            removals: window.__bannerRemovals,
            textChanges: window.__bannerTextChanges,
          })`),
        s => s.path === `/atoms/${topId}` && s.banner === VIEW_GONE && s.activeTag !== "BODY",
        5000,
        `stepped up from deleted standing folder with VIEW_GONE (topId=${topId}, standFolder=${standFolder}, openFile=${openFile})`,
      );
      expect(afterGoneFolder.activeTag).not.toBe("BODY");
      expect(afterGoneFolder.hasRetry).toBe(false);
      expect(afterGoneFolder.removals).toBe(0);
      expect(afterGoneFolder.textChanges).toBe(0);
      await p5.evaluate(`window.__bannerObserver?.disconnect();`);

      // 4. Returning from Sites while the chosen file was deleted: shows VIEW_GONE notice and moves choice to ChoiceB.md.
      await goLive(p5, `${origin}/atoms/${choiceFolder}`);
      expect(await clickWhen(p5, `document.querySelector('[data-tree-id="${choiceA}"]')`)).toBe(true);
      await waitFor(() => p5.evaluate<boolean>(`document.querySelector('[data-tree-id="${choiceA}"]')?.classList.contains("selected") === true`), Boolean, 5000, "ChoiceA selected");
      await p5.evaluate(`[...document.querySelectorAll("nav a, nav button")].find(el => el.textContent?.trim() === "Sites").click()`);
      await waitFor(() => p5.evaluate<boolean>(`Boolean(document.querySelector(".sites, .sites-view, .sites-list-pane"))`), Boolean, 5000, "Sites before deleting ChoiceA");
      expect((await adminAsk("DELETE", `/api/v1/atoms/${choiceA}`)).status).toBe(200);
      await p5.evaluate(`history.back();`);
      await waitFor(
        () => p5.evaluate<string>(`document.querySelector(".banner.info .banner-text")?.textContent ?? ""`),
        t => t === VIEW_GONE,
        5000,
        "VIEW_GONE notice shown when chosen file deleted while away",
      );
      expect(await p5.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("ChoiceB.md") === true`)).toBe(true);
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${topId}`);
      await p5.close();
    }
  }, 90_000);

  test("LV7: onReopenFailed with VIEW_GONE shows notice at once, re-checks folder across history.go, keeps another file open, and retries when reachable", async () => {
    const user = await makeTestUser("lv7-reopen-gone");
    const p = await openChrome(chrome!);
    const topId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "reopen-top", type: "atom.folder" } })).body.id as Id;
    const midFolder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: "MidGone", type: "atom.folder" } })).body.id as Id;
    const standFolder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: midFolder, doc: { name: "StandGone", type: "atom.folder" } })).body.id as Id;
    const openFile = (await adminAsk("POST", "/api/v1/atoms", { parent_id: standFolder, doc: { name: "OpenDoc.md", type: "atom.file.markdown", text: "open\n" } })).body.id as Id;
    const livingFolder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: "LivingBox", type: "atom.folder" } })).body.id as Id;
    const goneFile = (await adminAsk("POST", "/api/v1/atoms", { parent_id: livingFolder, doc: { name: "GoneDoc.md", type: "atom.file.markdown", text: "gone\n" } })).body.id as Id;
    const aliveFile = (await adminAsk("POST", "/api/v1/atoms", { parent_id: livingFolder, doc: { name: "AliveDoc.md", type: "atom.file.markdown", text: "alive\n" } })).body.id as Id;
    const offlineFolder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: "OfflineBox", type: "atom.folder" } })).body.id as Id;
    const offlineFile = (await adminAsk("POST", "/api/v1/atoms", { parent_id: offlineFolder, doc: { name: "OffDoc.md", type: "atom.file.markdown", text: "off\n" } })).body.id as Id;
    try {
      await withoutLiveNews(p);
      await p.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          const orig = window.fetch.bind(window);
          window.__holdId = null;
          window.__failId = null;
          window.__heldCount = 0;
          window.__failCount = 0;
          window.__waiters = [];
          window.__release = () => {
            window.__holdId = null;
            for (const fn of window.__waiters.splice(0)) fn();
          };
          window.__watchBanner = () => {
            window.__bannerEl = null;
            window.__bannerRemovals = 0;
            window.__bannerTextChanges = 0;
            window.__bannerObs?.disconnect();
            const obs = new MutationObserver(() => {
              const cur = document.querySelector(".banner.info");
              if (window.__bannerEl && !window.__bannerEl.isConnected) {
                window.__bannerRemovals++;
                window.__bannerEl = cur;
              } else if (cur && !window.__bannerEl) {
                window.__bannerEl = cur;
                window.__bannerText = cur.querySelector(".banner-text")?.textContent ?? "";
              } else if (cur && cur === window.__bannerEl) {
                const t = cur.querySelector(".banner-text")?.textContent ?? "";
                if (t !== window.__bannerText) {
                  window.__bannerTextChanges++;
                  window.__bannerText = t;
                }
              }
            });
            obs.observe(document.body, { childList: true, subtree: true, characterData: true });
            window.__bannerObs = obs;
          };
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (window.__failId && url.endsWith("/api/v1/atoms/" + window.__failId)) {
              window.__failCount++;
              return new Response(JSON.stringify({ error: "store.busy" }), { status: 500, headers: { "content-type": "application/json" } });
            }
            if (window.__holdId && url.endsWith("/api/v1/atoms/" + window.__holdId)) {
              window.__heldCount++;
              await new Promise(resolve => window.__waiters.push(resolve));
            }
            return orig(input, init);
          };
        })()`,
      });
      await resize(p, 1280, 800, false);
      await p.go(`${origin}/`);
      await showPasswordSignIn(p);
      await p.evaluate(`(() => {
        const n = document.querySelector('input[name="name"]');
        const pw = document.querySelector('input[name="password"]');
        n.value = ${JSON.stringify(user.creds.name)};
        pw.value = ${JSON.stringify(user.creds.password)};
        document.querySelector('form').requestSubmit();
      })()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.shell'))`), Boolean, 5000, "signed-in shell");

      // 1. Deleted standing folder with no live updates: immediate notice + focus not on BODY + no Try again,
      //    and after releasing the held folder check it steps up cleanly to topId with zero banner blink.
      await p.go(`${origin}/atoms/${standFolder}`);
      expect(await clickWhen(p, `document.querySelector('button[aria-label="Explorer"]')`)).toBe(true);
      await waitFor(
        () => p.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("OpenDoc.md") === true`),
        Boolean,
        5000,
        "OpenDoc visible",
      );
      expect((await adminAsk("DELETE", `/api/v1/atoms/${midFolder}`)).status).toBe(200);
      await p.evaluate(`window.__holdId = ${JSON.stringify(standFolder)}; window.__heldCount = 0; window.__waiters = []; window.__watchBanner();`);
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${openFile}"]')`)).toBe(true);
      await waitFor(() => p.evaluate<number>(`window.__heldCount`), n => n >= 1, 5000, `standing folder check held (standFolder=${standFolder})`);
      const mid1 = await p.evaluate<{ banner: string; activeTag: string; hasRetry: boolean }>(`({
        banner: document.querySelector(".banner.info .banner-text")?.textContent ?? "",
        activeTag: document.activeElement?.tagName ?? "",
        hasRetry: [...document.querySelectorAll(".explorer-tree button, .explorer-content-pane button")].some(b => b.textContent?.trim() === "Try again"),
      })`);
      expect(mid1.banner).toBe(VIEW_GONE);
      expect(mid1.activeTag).not.toBe("BODY");
      expect(mid1.hasRetry).toBe(false);
      await p.evaluate(`window.__release();`);
      const after1 = await waitFor(
        () =>
          p.evaluate<{ path: string; banner: string; activeTag: string; hasRetry: boolean; removals: number; textChanges: number }>(`({
            path: location.pathname,
            banner: document.querySelector(".banner.info .banner-text")?.textContent ?? "",
            activeTag: document.activeElement?.tagName ?? "",
            hasRetry: [...document.querySelectorAll(".explorer-tree button, .explorer-content-pane button")].some(b => b.textContent?.trim() === "Try again"),
            removals: window.__bannerRemovals,
            textChanges: window.__bannerTextChanges,
          })`),
        s => s.path === `/atoms/${topId}` && s.banner === VIEW_GONE && s.activeTag !== "BODY",
        5000,
        `onReopenFailed stepped past two deleted levels to surviving ancestor (topId=${topId}, midFolder=${midFolder}, standFolder=${standFolder}, openFile=${openFile})`,
      );
      expect(after1.hasRetry).toBe(false);
      expect(after1.removals).toBe(0);
      expect(after1.textChanges).toBe(0);
      await p.evaluate(`window.__bannerObs?.disconnect();`);

      // 2. Living folder: pressing AliveDoc.md while GoneDoc.md's folder re-check is held keeps AliveDoc.md open.
      await p.go(`${origin}/atoms/${livingFolder}`);
      await waitFor(
        () => p.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("AliveDoc.md") === true`),
        Boolean,
        5000,
        "LivingBox files visible",
      );
      expect((await adminAsk("DELETE", `/api/v1/atoms/${goneFile}`)).status).toBe(200);
      await p.evaluate(`window.__holdId = ${JSON.stringify(livingFolder)}; window.__heldCount = 0; window.__waiters = [];`);
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${goneFile}"]')`)).toBe(true);
      await waitFor(() => p.evaluate<number>(`window.__heldCount`), n => n >= 1, 5000, `living folder check held (livingFolder=${livingFolder})`);
      expect(await p.evaluate<string>(`document.querySelector(".banner.info .banner-text")?.textContent ?? ""`)).toBe(VIEW_GONE);
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${aliveFile}"]')`)).toBe(true);
      await waitFor(
        () => p.evaluate<boolean>(`Boolean(document.querySelector("iframe.app-frame")) && location.pathname === "/atoms/${livingFolder}"`),
        Boolean,
        5000,
        "AliveDoc opened while livingFolder check held",
      );
      await p.evaluate(`window.__release();`);
      await nextFrames(p, 4);
      // timer-wait: confirm AliveDoc frame does not close after living folder check resolves
      await Bun.sleep(150);
      expect(await p.evaluate<boolean>(`Boolean(document.querySelector("iframe.app-frame")) && document.querySelector('[data-tree-id="${aliveFile}"]')?.classList.contains("selected") === true`)).toBe(true);

      // 3. Unreachable folder check (500): stays in the folder with VIEW_GONE, then steps up when online again.
      await p.go(`${origin}/atoms/${offlineFolder}`);
      await waitFor(
        () => p.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("OffDoc.md") === true`),
        Boolean,
        5000,
        "OfflineBox file visible",
      );
      expect((await adminAsk("DELETE", `/api/v1/atoms/${offlineFolder}`)).status).toBe(200);
      await p.evaluate(`window.__failId = ${JSON.stringify(offlineFolder)}; window.__failCount = 0;`);
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${offlineFile}"]')`)).toBe(true);
      await waitFor(() => p.evaluate<number>(`window.__failCount`), n => n >= 1, 5000, `offline folder check hit 500 (offlineFolder=${offlineFolder})`);
      await nextFrames(p, 4);
      expect(await p.evaluate<string>(`location.pathname`)).toBe(`/atoms/${offlineFolder}`);
      expect(await p.evaluate<string>(`document.querySelector(".banner.info .banner-text")?.textContent ?? ""`)).toBe(VIEW_GONE);
      await p.evaluate(`window.__failId = null; window.dispatchEvent(new Event("online"));`);
      await waitFor(
        () =>
          p.evaluate<{ path: string; banner: string; activeTag: string }>(`({
            path: location.pathname,
            banner: document.querySelector(".banner.info .banner-text")?.textContent ?? "",
            activeTag: document.activeElement?.tagName ?? "",
          })`),
        s => s.path === `/atoms/${topId}` && s.banner === VIEW_GONE && s.activeTag !== "BODY",
        5000,
        `offline folder stepped up once online (topId=${topId}, offlineFolder=${offlineFolder}, offlineFile=${offlineFile})`,
      );
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${topId}`);
      await p.close();
    }
  }, 60_000);

  test("LV7: onReopenFailed with VIEW_GONE on phone (390 px) lands in living folder and Back skips deleted folder", async () => {
    const user = await makeTestUser("lv7-reopen-phone");
    const phone = await openChrome(chrome!);
    const topId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "reopen-phone-top", type: "atom.folder" } })).body.id as Id;
    const phoneTop = (await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: "PhoneTop", type: "atom.folder" } })).body.id as Id;
    const phoneStand = (await adminAsk("POST", "/api/v1/atoms", { parent_id: phoneTop, doc: { name: "PhoneStand", type: "atom.folder" } })).body.id as Id;
    const phoneFile = (await adminAsk("POST", "/api/v1/atoms", { parent_id: phoneStand, doc: { name: "PhoneDoc.md", type: "atom.file.markdown", text: "phone\n" } })).body.id as Id;
    try {
      await withoutLiveNews(phone);
      await phone.go(`${origin}/`);
      await resize(phone, 390, 844, true);
      await showPasswordSignIn(phone);
      await phone.evaluate(`(() => {
        const n = document.querySelector('input[name="name"]');
        const pw = document.querySelector('input[name="password"]');
        n.value = ${JSON.stringify(user.creds.name)};
        pw.value = ${JSON.stringify(user.creds.password)};
        document.querySelector('form').requestSubmit();
      })()`);
      await waitFor(() => phone.evaluate<boolean>(`Boolean(document.querySelector('.shell'))`), Boolean, 5000, "phone signed-in shell");
      await phone.go(`${origin}/atoms/${phoneTop}`);
      await waitFor(
        () => phone.evaluate<boolean>(`Boolean(document.querySelector('[data-live-id="${phoneStand}"]'))`),
        Boolean,
        5000,
        "PhoneStand row visible",
      );
      expect(await clickWhen(phone, `document.querySelector('[data-live-id="${phoneStand}"]')`)).toBe(true);
      await waitFor(
        () => phone.evaluate<boolean>(`location.pathname === "/atoms/${phoneStand}" && Boolean(document.querySelector('[data-live-id="${phoneFile}"]'))`),
        Boolean,
        5000,
        "PhoneDoc row visible in PhoneStand",
      );
      expect((await adminAsk("DELETE", `/api/v1/atoms/${phoneStand}`)).status).toBe(200);
      expect(await clickWhen(phone, `document.querySelector('[data-live-id="${phoneFile}"]')`)).toBe(true);
      await waitFor(
        () =>
          phone.evaluate<{ path: string; banner: string }>(`({
            path: location.pathname,
            banner: document.querySelector(".banner.info .banner-text")?.textContent ?? "",
          })`),
        s => s.path === `/atoms/${phoneTop}` && s.banner === VIEW_GONE,
        5000,
        `phone stepped up to living folder (phoneTop=${phoneTop}, phoneStand=${phoneStand}, phoneFile=${phoneFile})`,
      );
      await phone.evaluate(`history.back();`);
      await nextFrames(phone, 4);
      // timer-wait: confirm Back does not enter the deleted phone folder
      await Bun.sleep(150);
      expect(await phone.evaluate<string>(`location.pathname`)).not.toBe(`/atoms/${phoneStand}`);
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${topId}`);
      await phone.close();
    }
  }, 60_000);

  /** Evaluates an expression inside the shown embedded app iframe. */
  async function evalInEditFrame<T>(p: Page, expression: string): Promise<T> {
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

  async function openEditAndType(p: Page, folderIdToOpen: Id, fileIdToOpen: Id, markerText: string): Promise<void> {
    await goLive(p, `${origin}/atoms/${folderIdToOpen}`);
    expect(await clickWhen(p, `document.querySelector('[data-tree-id="${fileIdToOpen}"]')`)).toBe(true);
    expect(await clickWhen(p, `[...document.querySelectorAll(".explorer-action-btn")].find(b => b.textContent?.trim() === "Edit")`)).toBe(true);
    await waitFor(() => p.evaluate<boolean>(`Boolean([...document.querySelectorAll(".explorer-action-btn")].find(b => b.textContent?.trim() === "Done")) && Boolean(document.querySelector("iframe.app-frame"))`), Boolean, 5000, "Edit frame open");
    await waitFor(
      () =>
        evalInEditFrame<boolean>(p, `Boolean(document.querySelector(".cm-content"))`).catch(err => {
          if (err instanceof Error && (err.message === "No iframe found" || err.message === "No shown iframe.app-frame")) return false;
          throw err;
        }),
      Boolean,
      5000,
      "CodeMirror ready in edit frame",
    );
    await p.evaluate(`document.querySelector("iframe.app-frame")?.focus()`);
    await evalInEditFrame(p, `(() => {
      const content = document.querySelector(".cm-content");
      content.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(content);
      sel.removeAllRanges();
      sel.addRange(range);
    })()`);
    await typeInFrame(p, expr => evalInEditFrame(p, expr), markerText);
  }

  test("LV7: My Atoms refreshes on return from Home", async () => {
    const user = await makeTestUser("lv7-home-return");
    const p = await openTrackedPage();
    const homeAdded = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "HomeSeed.md", type: "atom.file.markdown", text: "seed\n" } })).body.id as Id;
    let addedOnHome: Id | null = null;
    try {
      await resize(p, 1280, 800, false);
      await browserSignIn(p, user.creds);
      await goLive(p, `${origin}/atoms/${user.dir}`);
      expect(await clickWhen(p, `document.querySelector('button[aria-label="Explorer"]')`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("HomeSeed.md") === true`), Boolean, 5000, "HomeSeed shown in My Atoms");
      await p.evaluate(`[...document.querySelectorAll("nav a, nav button")].find(el => el.textContent?.trim() === "Home").click()`);
      await waitFor(() => p.evaluate<boolean>(`location.pathname === "/"`), Boolean, 5000, "Home opened");
      addedOnHome = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "AddedOnHome.md", type: "atom.file.markdown", text: "home\n" } })).body.id as Id;
      // timer-wait: wait past the 100 ms guard
      await Bun.sleep(450);
      await p.evaluate(`history.back();`);
      await waitFor(
        () => p.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("AddedOnHome.md") === true`),
        Boolean,
        5000,
        "AddedOnHome.md appears after Home and back",
      );
    } finally {
      if (addedOnHome !== null) await adminAsk("DELETE", `/api/v1/atoms/${addedOnHome}`);
      await adminAsk("DELETE", `/api/v1/atoms/${homeAdded}`);
      await p.close();
    }
  }, 30_000);

  test("LV7: quiet 403 recovery on return from Sites clears failed row while standing in parent", async () => {
    const user = await makeTestUser("lv7-err-rec");
    const p = await openTrackedPage();
    const caseTop = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "case-err-rec", type: "atom.folder" } })).body.id as Id;
    const stayFile = (await adminAsk("POST", "/api/v1/atoms", { parent_id: caseTop, doc: { name: "StayHere.md", type: "atom.file.markdown", text: "st\n" } })).body.id as Id;
    const errRecFolder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: caseTop, doc: { name: "ErrRecBox", type: "atom.folder" } })).body.id as Id;
    const errRecFile = (await adminAsk("POST", "/api/v1/atoms", { parent_id: errRecFolder, doc: { name: "ReadKeep.md", type: "atom.file.markdown", text: "keep read\n" } })).body.id as Id;
    try {
      await p.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          window.__origFetch = window.fetch.bind(window);
          window.__errRecStatus = 0;
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (window.__errRecStatus && url.includes("/api/v1/atoms/${errRecFolder}/children")) {
              const st = window.__errRecStatus;
              return new Response(JSON.stringify({ error: st === 403 ? "permission.denied" : "atom.missing" }), { status: st, headers: { "content-type": "application/json" } });
            }
            return window.__origFetch(input, init);
          };
        })()`,
      });
      await resize(p, 1280, 800, false);
      await browserSignIn(p, user.creds);
      await goLive(p, `${origin}/atoms/${caseTop}`);
      expect(await clickWhen(p, `document.querySelector('button[aria-label="Explorer"]')`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${errRecFolder}"] .tree-twisty')`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${errRecFile}"]'))`), Boolean, 5000, "ReadKeep.md shown");
      await p.evaluate(`document.querySelector('[data-tree-id="${stayFile}"]').click()`);
      await waitFor(() => p.evaluate<string | null>(`history.state?.chosen ?? null`), id => id === stayFile, 5000, "StayHere.md chosen (standing in caseTop)");
      expect(await p.evaluate<string>(`location.pathname`)).toBe(`/atoms/${caseTop}`);
      await p.evaluate(`[...document.querySelectorAll("nav a, nav button")].find(el => el.textContent?.trim() === "Sites").click()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector(".sites, .sites-view, .sites-list-pane"))`), Boolean, 5000, "Sites before 403 return");
      await p.evaluate(`window.__errRecStatus = 403; history.back();`);
      await waitFor(
        () => p.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("You can’t see inside") === true`),
        Boolean,
        5000,
        "ErrRecBox shows 403 calm row while standing in caseTop",
      );
      expect(await p.evaluate<string>(`location.pathname`)).toBe(`/atoms/${caseTop}`);
      // Recover on return from Sites without collapsing/re-expanding (standing folder is still caseTop).
      await p.evaluate(`[...document.querySelectorAll("nav a, nav button")].find(el => el.textContent?.trim() === "Sites").click()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector(".sites, .sites-view, .sites-list-pane"))`), Boolean, 5000, "Sites before quiet recovery");
      await p.evaluate(`window.__errRecStatus = 0; history.back();`);
      await waitFor(
        () =>
          p.evaluate<boolean>(
            `document.querySelector(".explorer-tree")?.textContent?.includes("You can’t see inside") === false && document.querySelector(".explorer-tree")?.textContent?.includes("ReadKeep.md") === true`,
          ),
        Boolean,
        5000,
        "quiet refresh clears 403 row on return from Sites while standing in caseTop",
      );
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${caseTop}`);
      await p.close();
    }
  }, 30_000);

  test("LV7: 403 on subfolder refresh keeps chosen file and open reading frame", async () => {
    const user = await makeTestUser("lv7-err-frame");
    const p = await openTrackedPage();
    const caseTop = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "case-err-frame", type: "atom.folder" } })).body.id as Id;
    const errRecFolder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: caseTop, doc: { name: "ErrRecBox", type: "atom.folder" } })).body.id as Id;
    const errRecFile = (await adminAsk("POST", "/api/v1/atoms", { parent_id: errRecFolder, doc: { name: "ReadKeep.md", type: "atom.file.markdown", text: "keep read\n" } })).body.id as Id;
    try {
      await p.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          window.__origFetch = window.fetch.bind(window);
          window.__errRecStatus = 0;
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (window.__errRecStatus && url.includes("/api/v1/atoms/${errRecFolder}/children")) {
              const st = window.__errRecStatus;
              return new Response(JSON.stringify({ error: st === 403 ? "permission.denied" : "atom.missing" }), { status: st, headers: { "content-type": "application/json" } });
            }
            return window.__origFetch(input, init);
          };
        })()`,
      });
      await resize(p, 1280, 800, false);
      await browserSignIn(p, user.creds);
      await goLive(p, `${origin}/atoms/${caseTop}`);
      expect(await clickWhen(p, `document.querySelector('button[aria-label="Explorer"]')`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${errRecFolder}"] .tree-twisty')`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${errRecFile}"]')`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector(".app-frame"))`), Boolean, 5000, "ReadKeep reading frame open");
      await p.evaluate(`[...document.querySelectorAll("nav a, nav button")].find(el => el.textContent?.trim() === "Sites").click()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector(".sites, .sites-view, .sites-list-pane"))`), Boolean, 5000, "Sites before 403 with reading frame");
      await p.evaluate(`window.__errRecStatus = 403; history.back();`);
      await waitFor(
        () =>
          p.evaluate<boolean>(
            `document.querySelector(".explorer-tree")?.textContent?.includes("You can’t see inside") === true && Boolean(document.querySelector(".app-frame"))`,
          ),
        Boolean,
        5000,
        "ErrRecBox shows 403 calm row while ReadKeep reading frame stays open",
      );
      expect(await p.evaluate<boolean>(`Boolean(document.querySelector(".app-frame"))`)).toBe(true);
      expect(await p.evaluate<string | null>(`history.state?.chosen ?? null`)).toBe(errRecFile);
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${caseTop}`);
      await p.close();
    }
  }, 30_000);

  test("LV7: chosen file moved while away shows moved notice", async () => {
    const user = await makeTestUser("lv7-moved");
    const p = await openTrackedPage();
    const caseTop = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "case-moved", type: "atom.folder" } })).body.id as Id;
    const moveDst = (await adminAsk("POST", "/api/v1/atoms", { parent_id: caseTop, doc: { name: "MoveDst", type: "atom.folder" } })).body.id as Id;
    const movedFile = (await adminAsk("POST", "/api/v1/atoms", { parent_id: caseTop, doc: { name: "MoveMe.md", type: "atom.file.markdown", text: "mv\n" } })).body.id as Id;
    await adminAsk("POST", "/api/v1/atoms", { parent_id: caseTop, doc: { name: "StayHere.md", type: "atom.file.markdown", text: "st\n" } });
    try {
      await resize(p, 1280, 800, false);
      await browserSignIn(p, user.creds);
      await goLive(p, `${origin}/atoms/${caseTop}`);
      expect(await clickWhen(p, `document.querySelector('button[aria-label="Explorer"]')`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${movedFile}"]')`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`document.querySelector('[data-tree-id="${movedFile}"]')?.classList.contains("selected") === true`), Boolean, 5000, "MoveMe.md selected");
      await p.evaluate(`[...document.querySelectorAll("nav a, nav button")].find(el => el.textContent?.trim() === "Sites").click()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector(".sites, .sites-view, .sites-list-pane"))`), Boolean, 5000, "Sites before moving chosen file");
      expect((await adminAsk("POST", `/api/v1/atoms/${movedFile}/move`, { parent_id: moveDst })).status).toBe(200);
      await p.evaluate(`history.back();`);
      await waitFor(
        () => p.evaluate<string>(`(document.querySelector(".banner.info .banner-text")?.textContent ?? "").replace(/[\\u2068\\u2069]/g, "")`),
        t => t === "“MoveMe.md” is now in another folder.",
        5000,
        "moved notice shown when chosen file moved while away",
      );
      expect(await p.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("StayHere.md") === true`)).toBe(true);
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${caseTop}`);
      await p.close();
    }
  }, 30_000);

  test("LV7: 500 on chosen-file check during stale return leaves choice alone", async () => {
    const user = await makeTestUser("lv7-check-500");
    const p = await openTrackedPage();
    const caseTop = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "case-check-500", type: "atom.folder" } })).body.id as Id;
    const stayFile = (await adminAsk("POST", "/api/v1/atoms", { parent_id: caseTop, doc: { name: "StayHere.md", type: "atom.file.markdown", text: "st\n" } })).body.id as Id;
    try {
      await p.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          window.__origFetch = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (window.__checkStay500 && url.endsWith("/api/v1/atoms/${stayFile}")) {
              return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
            }
            if (window.__stripStayFromChildren && url.includes("/api/v1/atoms/${caseTop}/children")) {
              const res = await window.__origFetch(input, init);
              const data = await res.json();
              data.atoms = (data.atoms || []).filter(a => a.id !== ${JSON.stringify(stayFile)});
              return new Response(JSON.stringify(data), { status: res.status, headers: { "content-type": "application/json" } });
            }
            return window.__origFetch(input, init);
          };
        })()`,
      });
      await resize(p, 1280, 800, false);
      await browserSignIn(p, user.creds);
      await goLive(p, `${origin}/atoms/${caseTop}`);
      expect(await clickWhen(p, `document.querySelector('button[aria-label="Explorer"]')`)).toBe(true);
      expect(await clickWhen(p, `document.querySelector('[data-tree-id="${stayFile}"]')`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`document.querySelector('[data-tree-id="${stayFile}"]')?.classList.contains("selected") === true`), Boolean, 5000, "StayHere.md selected");
      await p.evaluate(`[...document.querySelectorAll("nav a, nav button")].find(el => el.textContent?.trim() === "Sites").click()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector(".sites, .sites-view, .sites-list-pane"))`), Boolean, 5000, "Sites before 500 chosen-file check");
      await p.evaluate(`window.__stripStayFromChildren = true; window.__checkStay500 = true; history.back();`);
      await Bun.sleep(450); // timer-wait: confirm stale refresh or 500 direct check does not drop choice
      expect(await p.evaluate<string | null>(`history.state?.chosen ?? null`)).toBe(stayFile);
      expect(await p.evaluate<string>(`document.querySelector(".banner.info .banner-text")?.textContent ?? ""`)).not.toBe(VIEW_GONE);
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${caseTop}`);
      await p.close();
    }
  }, 30_000);

  test("LV7: live folder removal while editing keeps edit frame, URL, warning banner, and typed text", async () => {
    const user = await makeTestUser("lv7-edit-live");
    const p = await openTrackedPage();
    const caseTop = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "case-edit-live", type: "atom.folder" } })).body.id as Id;
    const editFolder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: caseTop, doc: { name: "EditBox", type: "atom.folder" } })).body.id as Id;
    const editFile = (await adminAsk("POST", "/api/v1/atoms", { parent_id: editFolder, doc: { name: "Typed.md", type: "atom.file.markdown", text: "initial\n" } })).body.id as Id;
    try {
      await resize(p, 1280, 800, false);
      await browserSignIn(p, user.creds);
      await goLive(p, `${origin}/atoms/${caseTop}`);
      expect(await clickWhen(p, `document.querySelector('button[aria-label="Explorer"]')`)).toBe(true);
      await openEditAndType(p, editFolder, editFile, "UNSAVED_KEEP_TEXT_LIVE");
      expect((await adminAsk("DELETE", `/api/v1/atoms/${editFolder}`)).status).toBe(200);
      await waitFor(
        () => p.evaluate<string>(`document.querySelector(".banner.failure .banner-text")?.textContent ?? ""`),
        t => t.includes("Copy your text before leaving"),
        5000,
        "edit warning banner after live folder removal",
      );
      await Bun.sleep(450); // timer-wait: confirm refreshWay does not close edit frame after warning banner
      expect(await p.evaluate<boolean>(`Boolean(document.querySelector(".app-frame"))`)).toBe(true);
      expect(await p.evaluate<string>(`location.pathname`)).toBe(`/atoms/${editFolder}`);
      expect(await evalInEditFrame<string>(p, `document.querySelector(".cm-content")?.textContent ?? ""`)).toContain("UNSAVED_KEEP_TEXT_LIVE");
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${caseTop}`);
      await p.close();
    }
  }, 30_000);

  test("LV7: reconnect reset after folder removal while editing keeps edit frame, URL, warning banner, and typed text", async () => {
    const user = await makeTestUser("lv7-edit-reset");
    const p = await openTrackedPage();
    const caseTop = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "case-edit-reset", type: "atom.folder" } })).body.id as Id;
    const editFolder2 = (await adminAsk("POST", "/api/v1/atoms", { parent_id: caseTop, doc: { name: "EditBox2", type: "atom.folder" } })).body.id as Id;
    const editFile2 = (await adminAsk("POST", "/api/v1/atoms", { parent_id: editFolder2, doc: { name: "Typed2.md", type: "atom.file.markdown", text: "initial2\n" } })).body.id as Id;
    try {
      await resize(p, 1280, 800, false);
      await browserSignIn(p, user.creds);
      await goLive(p, `${origin}/atoms/${caseTop}`);
      expect(await clickWhen(p, `document.querySelector('button[aria-label="Explorer"]')`)).toBe(true);
      await openEditAndType(p, editFolder2, editFile2, "UNSAVED_KEEP_TEXT_RETURN");
      const watchBeforeReconnect = atom!.watch.watchCount;
      await p.evaluate(`window.__wsList.at(-1)?.close();`);
      expect((await adminAsk("DELETE", `/api/v1/atoms/${editFolder2}`)).status).toBe(200);
      await p.evaluate(`window.dispatchEvent(new Event("online"));`);
      await waitFor(async () => atom!.watch.watchCount, n => n > watchBeforeReconnect, 5000, "live watch reconnected after folder deletion");
      await waitFor(
        () => p.evaluate<string>(`document.querySelector(".banner.failure .banner-text")?.textContent ?? ""`),
        t => t.includes("Copy your text before leaving"),
        5000,
        "edit warning banner after reconnect folder removal",
      );
      await Bun.sleep(450); // timer-wait: confirm refreshWay does not close edit frame after warning banner
      expect(await p.evaluate<string>(`location.pathname`)).toBe(`/atoms/${editFolder2}`);
      expect(await p.evaluate<boolean>(`Boolean(document.querySelector(".app-frame"))`)).toBe(true);
      expect(await evalInEditFrame<string>(p, `document.querySelector(".cm-content")?.textContent ?? ""`)).toContain("UNSAVED_KEEP_TEXT_RETURN");
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${caseTop}`);
      await p.close();
    }
  }, 30_000);

  test("LV10 client watch budget: rapid Columns arrow walking stays <= 18/10 s with 0 4429 closes and watches final folder", async () => {
    const user = await makeTestUser("lv10-col-budget");
    const p = await openTrackedPage();
    const topId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "budget-top", type: "atom.folder" } })).body.id as Id;
    const folders: Id[] = [];
    for (let i = 0; i < 26; i++) {
      folders.push((await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: `B${String(i).padStart(2, "0")}`, type: "atom.folder" } })).body.id as Id);
    }
    try {
      await resize(p, 1280, 800, false);
      await browserSignIn(p, user.creds);
      await goLive(p, `${origin}/atoms/${topId}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.columns [data-col-id="${folders[0]}"]'))`), Boolean, 5000, "B00 in Columns");
      await p.evaluate(`(() => {
        const el = document.querySelector('.columns [data-col-id="${folders[0]}"]');
        el.click();
        el.focus();
      })()`);
      await p.evaluate(`(() => {
        window.__wsEvents = [];
        window.__repeatAt = [];
        if (window.__onRepeatKey) window.removeEventListener("keydown", window.__onRepeatKey, true);
        window.__onRepeatKey = e => { if (e.repeat) window.__repeatAt.push(Date.now()); };
        window.addEventListener("keydown", window.__onRepeatKey, true);
      })()`);
      for (let i = 0; i < 24; i++) {
        await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40, autoRepeat: i > 0 });
        await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
        // Each key is given the row the last one chose: that is a walk, not 24 keys at once.
        expect(await p.until(`document.activeElement?.getAttribute("data-col-id") === ${JSON.stringify(folders[i + 1])}`)).toBe(true);
      }
      const finalFolder = await p.evaluate<string>(`location.pathname.split("/").at(-1) ?? ""`);
      expect(finalFolder).toBe(folders[24]!);
      await waitFor(
        () =>
          p.evaluate<boolean>(`(() => {
            const outs = (window.__wsEvents || []).filter(e => e.dir === "out" && String(e.data).includes('"watch"'));
            return outs.some(e => String(e.data).includes(${JSON.stringify(finalFolder)}));
          })()`),
        Boolean,
        5000,
        "final stood-on folder eventually sent in watch",
      );
      const stats = await p.evaluate<{ watches: number; c4429: number; repeats: number; slow: number; gaps: number[] }>(`(() => {
        if (window.__onRepeatKey) window.removeEventListener("keydown", window.__onRepeatKey, true);
        const evs = window.__wsEvents || [];
        const repeats = window.__repeatAt || [];
        const firstRepeat = repeats[0] ?? Infinity;
        const afterRepeatWatches = evs.filter(e => e.dir === "out" && String(e.data).includes('"watch"') && e.at > firstRepeat);
        const gaps = [];
        for (const ev of afterRepeatWatches) {
          let k = -1;
          for (let j = 0; j < repeats.length; j++) {
            if (repeats[j] <= ev.at) k = j;
          }
          const gap = k === -1 ? -1 : ev.at - repeats[k];
          // A slow repeat gap (>= 145 ms) legitimately lets the 150 ms rest timer fire just after the next repeat:
          // only such an early watch is left out, never one that rested its full time after a slow repeat.
          if (k > 0 && gap < 145 && repeats[k] - repeats[k - 1] >= 145) continue;
          gaps.push(gap);
        }
        return {
          watches: evs.filter(e => e.dir === "out" && String(e.data).includes('"watch"')).length,
          c4429: evs.filter(e => e.dir === "close" && e.code === 4429).length,
          repeats: repeats.length,
          slow: repeats.filter((at, i) => i > 0 && at - repeats[i - 1] >= 145).length,
          gaps,
        };
      })()`);
      expect(stats.c4429).toBe(0);
      // Where the walk really rested between two slow keys, one more watch is right.
      expect(stats.watches).toBeLessThanOrEqual(6 + stats.slow);
      expect(stats.repeats).toBeGreaterThan(0);
      expect(stats.gaps.length).toBeGreaterThan(0);
      for (const gap of stats.gaps) {
        expect(gap).toBeGreaterThanOrEqual(145);
      }

      // (b) Rapid non-repeat place switching (25 clicks, waiting for each place to show) exercises WatchBudget directly:
      // > 8 frames sent and frame timestamps respect 8-burst + 1/s refill + 18/10 s cap, with 0 4429.
      await p.evaluate(`window.__wsEvents = [];`);
      const places = ["Atoms", "Sites", "Waiting", "Activity", "Home"];
      for (let i = 0; i < 25; i++) {
        const label = places[i % places.length]!;
        const prevWatches = await p.evaluate<number>(`(window.__wsEvents || []).filter(e => e.dir === "out" && String(e.data).includes('"watch"')).length`);
        await p.evaluate(`[...document.querySelectorAll("nav a, nav button")].find(el => el.textContent?.trim() === ${JSON.stringify(label)})?.click()`);
        await waitFor(
          () => p.evaluate<boolean>(`[...document.querySelectorAll('nav a[aria-current="page"], nav button[aria-current="page"]')].some(el => el.textContent?.trim() === ${JSON.stringify(label)})`),
          Boolean,
          5000,
          `place ${label} shown`,
        );
        if (prevWatches < 9) {
          await waitFor(
            () => p.evaluate<boolean>(`(window.__wsEvents || []).filter(e => e.dir === "out" && String(e.data).includes('"watch"')).length > ${prevWatches}`),
            Boolean,
            5000,
            `watch frame sent after switching to ${label}`,
          );
        }
      }
      await Bun.sleep(250); // timer-wait: confirm trailing watch frame does not exceed token-bucket cap
      const placeStats = await p.evaluate<{ times: number[]; c4429: number }>(`(() => {
        const evs = window.__wsEvents || [];
        return {
          times: evs.filter(e => e.dir === "out" && String(e.data).includes('"watch"')).map(e => e.at),
          c4429: evs.filter(e => e.dir === "close" && e.code === 4429).length,
        };
      })()`);
      expect(placeStats.c4429).toBe(0);
      expect(placeStats.times.length).toBeGreaterThan(8);
      for (let i = 8; i < placeStats.times.length; i++) {
        expect(placeStats.times[i]! - placeStats.times[i - 8]!).toBeGreaterThanOrEqual(950);
      }
      for (let i = 18; i < placeStats.times.length; i++) {
        expect(placeStats.times[i]! - placeStats.times[i - 18]!).toBeGreaterThanOrEqual(9_950);
      }
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${topId}`);
      await p.close();
    }
  }, 40_000);

  test("LV7 sentWatchedAtoms: exact read counts while watch waits (first open, kept reopen, left before send) and fast first open", async () => {
    const user = await makeTestUser("lv7-sent-watch");
    const p = await openTrackedPage();
    const topId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "sw-top", type: "atom.folder" } })).body.id as Id;
    const folders: Id[] = [];
    for (let i = 0; i < 12; i++) {
      folders.push((await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: `SW${String(i).padStart(2, "0")}`, type: "atom.folder" } })).body.id as Id);
    }
    const targetFolder = folders[11]!;
    // The watch budget refills by the page's monotonic clock, one send a second. While that clock is held, a
    // budget that was used up stays used up, however long the machine takes between two clicks.
    const useUpWatchBudget = async () => {
      await p.evaluate("window.__heldClock = window.__clock()");
      for (let i = 1; i <= 10; i++) {
        await p.evaluate(`document.querySelector('.columns [data-col-id="${folders[i]!}"]')?.click()`);
      }
    };
    const letClockGo = () => p.evaluate("window.__heldClock = null");
    const watchSent = (id: Id) =>
      p.evaluate<boolean>(`Array.isArray(window.__lastWatchAtoms) && window.__lastWatchAtoms.includes(${JSON.stringify(id)})`);
    await adminAsk("POST", "/api/v1/atoms", { parent_id: targetFolder, doc: { name: "Initial.md", type: "atom.file.markdown", text: "init\n" } });
    try {
      await p.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          window.__clock = performance.now.bind(performance);
          window.__heldClock = null;
          performance.now = () => window.__heldClock ?? window.__clock();
          const OrigWS = window.WebSocket;
          window.__lastWatchAtoms = null;
          window.__origFetch = window.fetch.bind(window);
          window.__childrenHits = {};
          window.WebSocket = class extends OrigWS {
            constructor(url, protocols) {
              super(url, protocols);
              const origSend = this.send.bind(this);
              this.send = data => {
                try {
                  const m = JSON.parse(String(data));
                  if (m && m.watch) window.__lastWatchAtoms = Array.isArray(m.watch.atoms) ? m.watch.atoms : [];
                } catch {}
                return origSend(data);
              };
            }
          };
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            const m = url.match(/\\/api\\/v1\\/atoms\\/([^/?]+)\\/children/);
            if (m) {
              const id = decodeURIComponent(m[1]);
              window.__childrenHits[id] = (window.__childrenHits[id] || 0) + 1;
            }
            return window.__origFetch(input, init);
          };
        })()`,
      });
      await resize(p, 1280, 800, false);
      await browserSignIn(p, user.creds);
      // Fast first open of SW00 does strictly 1 /children GET (watched set already matches desired).
      await goLive(p, `${origin}/atoms/${folders[0]!}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('.columns'))`), Boolean, 5000, "Columns open");
      await Bun.sleep(350); // timer-wait: confirm duplicate second pass does not fire after first open
      expect(await p.evaluate<number>(`window.__childrenHits[${JSON.stringify(folders[0]!)}] ?? 0`)).toBe(1);

      // (a) Use up the burst of 8 by clicking folders 1..10 in Columns.
      await useUpWatchBudget();
      // Open SW11 while budget has 0 tokens (so watch is deferred).
      await p.evaluate(`window.__childrenHits[${JSON.stringify(targetFolder)}] = 0; document.querySelector('.columns [data-col-id="${targetFolder}"]')?.click()`);
      await waitFor(() => p.evaluate<boolean>(`document.querySelector(".columns")?.textContent?.includes("Initial.md") === true`), Boolean, 5000, "Initial.md shown in SW11");
      expect(await watchSent(targetFolder)).toBe(false);
      // Write a file AFTER SW11's initial GET and while its watch is still deferred.
      await adminAsk("POST", "/api/v1/atoms", { parent_id: targetFolder, doc: { name: "CaughtUpAfterSend.md", type: "atom.file.markdown", text: "hi\n" } });
      // The server tells of a write in batches: a watch sent before this batch is out would be told of it too.
      await Bun.sleep(300); // timer-wait: past the 100 ms guard
      await letClockGo();
      // Once the deferred watch sends, SW11 must quietly refresh EXACTLY once (1 + 1 = 2, never 3).
      await waitFor(
        () => p.evaluate<boolean>(`document.querySelector(".columns")?.textContent?.includes("CaughtUpAfterSend.md") === true`),
        Boolean,
        6000,
        "CaughtUpAfterSend.md appears after deferred watch sends",
      );
      await Bun.sleep(450); // timer-wait: confirm coalesced refresh does not send extra request past 250 ms
      expect(await p.evaluate<number>(`window.__childrenHits[${JSON.stringify(targetFolder)}]`)).toBe(2);

      // (b) Kept, marked folder shown again while watch waits and LEFT before send -> 1 read, no second read.
      await p.evaluate(`document.querySelector('.columns [data-col-id="${folders[9]!}"]')?.click()`);
      await waitFor(() => watchSent(folders[9]!), Boolean, 6000, "SW09 watch sent, SW11 no longer watched");
      await useUpWatchBudget();
      await p.evaluate(`window.__childrenHits[${JSON.stringify(targetFolder)}] = 0; document.querySelector('.columns [data-col-id="${targetFolder}"]')?.click()`);
      await waitFor(() => p.evaluate<boolean>(`document.querySelector(".columns")?.textContent?.includes("CaughtUpAfterSend.md") === true`), Boolean, 5000, "SW11 reopened (left case)");
      expect(await watchSent(targetFolder)).toBe(false);
      // Leave SW11 immediately before its deferred watch sends.
      await p.evaluate(`document.querySelector('.columns [data-col-id="${folders[10]!}"]')?.click()`);
      await letClockGo();
      await waitFor(() => watchSent(folders[10]!), Boolean, 6000, "SW10 watch sent after SW11 was left");
      await Bun.sleep(450); // timer-wait: confirm deferred watch send does not fetch left folder
      expect(await p.evaluate<number>(`window.__childrenHits[${JSON.stringify(targetFolder)}]`)).toBe(1);

      // (c) Kept, marked folder shown again while watch waits and KEPT open -> 1 read at once + 1 more when watch sends = 2.
      await useUpWatchBudget();
      await p.evaluate(`window.__childrenHits[${JSON.stringify(targetFolder)}] = 0; document.querySelector('.columns [data-col-id="${targetFolder}"]')?.click()`);
      await waitFor(() => p.evaluate<boolean>(`window.__childrenHits[${JSON.stringify(targetFolder)}] >= 1`), Boolean, 5000, "SW11 immediate read on reopen");
      expect(await watchSent(targetFolder)).toBe(false);
      await letClockGo();
      await waitFor(() => watchSent(targetFolder), Boolean, 6000, "SW11 watch sent");
      await Bun.sleep(450); // timer-wait: confirm catch-up refresh does not send extra request
      expect(await p.evaluate<number>(`window.__childrenHits[${JSON.stringify(targetFolder)}]`)).toBe(2);
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${topId}`);
      await p.close();
    }
  }, 60_000);

  test("LV7 always-1006 WebSocket fallback: kept folders still refresh on AA -> BB -> AA and Atoms -> Sites -> Back", async () => {
    const user = await makeTestUser("lv7-always-1006");
    const p = await openTrackedPage();
    const topId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "ws-blocked-top", type: "atom.folder" } })).body.id as Id;
    const aa = (await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: "AA", type: "atom.folder" } })).body.id as Id;
    const bb = (await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: "BB", type: "atom.folder" } })).body.id as Id;
    await adminAsk("POST", "/api/v1/atoms", { parent_id: aa, doc: { name: "A0.md", type: "atom.file.markdown", text: "a0\n" } });
    await adminAsk("POST", "/api/v1/atoms", { parent_id: bb, doc: { name: "B0.md", type: "atom.file.markdown", text: "b0\n" } });
    try {
      // Simulate a proxy that always fails WebSocket upgrade with 1006 on /atoms/* so sentWatchedAtoms stays null.
      await p.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          const OrigWS = window.WebSocket;
          window.WebSocket = class extends EventTarget {
            constructor(url, protocols) {
              if (!location.pathname.startsWith("/atoms") && !location.pathname.startsWith("/sites")) {
                const real = new OrigWS(url, protocols);
                return real;
              }
              super();
              this.readyState = 0;
              setTimeout(() => {
                this.readyState = 3;
                this.onclose?.(new CloseEvent("close", { code: 1006, reason: "" }));
              }, 20);
            }
            send() {}
            close() { this.readyState = 3; }
          };
          window.WebSocket.CONNECTING = 0;
          window.WebSocket.OPEN = 1;
          window.WebSocket.CLOSING = 2;
          window.WebSocket.CLOSED = 3;
        })()`,
      });
      await resize(p, 1280, 800, false);
      await browserSignIn(p, user.creds);
      await p.go(`${origin}/atoms/${topId}`);
      expect(await clickWhen(p, `document.querySelector('.columns [data-col-id="${aa}"]')`)).toBe(true);
      await waitFor(() => p.evaluate<boolean>(`document.querySelector(".columns")?.textContent?.includes("A0.md") === true`), Boolean, 5000, "A0.md shown");
      // Go to BB, add A1.md to AA, return to AA -> A1.md must appear even with zero WebSocket frames sent.
      await p.evaluate(`document.querySelector('.columns [data-col-id="${bb}"]').click()`);
      await waitFor(() => p.evaluate<boolean>(`document.querySelector(".columns")?.textContent?.includes("B0.md") === true`), Boolean, 5000, "B0.md shown");
      await adminAsk("POST", "/api/v1/atoms", { parent_id: aa, doc: { name: "A1.md", type: "atom.file.markdown", text: "a1\n" } });
      await p.evaluate(`document.querySelector('.columns [data-col-id="${aa}"]').click()`);
      await waitFor(() => p.evaluate<boolean>(`document.querySelector(".columns")?.textContent?.includes("A1.md") === true`), Boolean, 5000, "A1.md shown on AA reopen");
      // Atoms -> Sites -> add A2.md -> Back -> A2.md must appear.
      await p.evaluate(`[...document.querySelectorAll("nav a, nav button")].find(el => el.textContent?.trim() === "Sites")?.click()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector(".sites, .sites-view, .sites-list-pane"))`), Boolean, 5000, "Sites opened");
      await adminAsk("POST", "/api/v1/atoms", { parent_id: aa, doc: { name: "A2.md", type: "atom.file.markdown", text: "a2\n" } });
      await p.evaluate(`history.back()`);
      await waitFor(() => p.evaluate<boolean>(`document.querySelector(".columns")?.textContent?.includes("A2.md") === true`), Boolean, 5000, "A2.md shown on Back from Sites");
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${topId}`);
      await p.close();
    }
  }, 60_000);

  test("LV7 expanding 38 folders in one tick marks the 8 pushed past the 32-atom cap so they refresh when re-watched", async () => {
    const user = await makeTestUser("lv7-expand-38");
    const topId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "exp38-top", type: "atom.folder" } })).body.id as Id;
    const ids: Id[] = [];
    for (let i = 0; i < 38; i++) {
      const label = `E${String(i).padStart(2, "0")}`;
      const fid = (await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: label, type: "atom.folder" } })).body.id as Id;
      ids.push(fid);
      await adminAsk("POST", "/api/v1/atoms", { parent_id: fid, doc: { name: `${label}Old.md`, type: "atom.file.markdown", text: "old\n" } });
    }
    const p = await openTrackedPage();
    try {
      await p.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          const OrigWS = window.WebSocket;
          window.__childrenHits = {};
          window.__lastWatchAtoms = null;
          window.__releaseOpen = null;
          window.__origFetch = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            const m = url.match(/\\/api\\/v1\\/atoms\\/([^/?]+)\\/children/);
            if (m) {
              const id = decodeURIComponent(m[1]);
              window.__childrenHits[id] = (window.__childrenHits[id] || 0) + 1;
            }
            return window.__origFetch(input, init);
          };
          window.WebSocket = class extends OrigWS {
            constructor(url, protocols) {
              super(url, protocols);
              const origSend = this.send.bind(this);
              this.send = data => {
                try {
                  const m = JSON.parse(String(data));
                  if (m && m.watch) window.__lastWatchAtoms = Array.isArray(m.watch.atoms) ? m.watch.atoms : [];
                } catch {}
                return origSend(data);
              };
              Object.defineProperty(this, "onopen", {
                configurable: true,
                get() { return this.__openHandler; },
                set(fn) {
                  this.__openHandler = fn;
                  this.addEventListener("open", ev => {
                    if (location.pathname.startsWith("/atoms/") && window.__releaseOpen === null) {
                      window.__releaseOpen = () => fn(ev);
                    } else {
                      fn(ev);
                    }
                  });
                },
              });
            }
          };
        })()`,
      });
      await resize(p, 1280, 3200, false);
      await browserSignIn(p, user.creds);
      await p.go(`${origin}/atoms/${topId}`);
      expect(await clickWhen(p, `document.querySelector('button[aria-label="Explorer"]')`)).toBe(true);
      await waitFor(
        () => p.evaluate<number>(`document.querySelectorAll('.explorer-tree [data-tree-id] .tree-twisty').length`),
        n => n >= 38,
        5000,
        "all 38 folder rows mounted",
      );
      // Expand all 38 folders in one synchronous JS tick while initial WS open is still held
      // (so sentWatchedAtoms is null and none of the pushed-out 8 enter unwatchedRead).
      await p.evaluate(`(() => {
        const want = ${JSON.stringify(ids)};
        for (const id of want) {
          document.querySelector('.explorer-tree [data-tree-id="' + id + '"] .tree-twisty')?.click();
        }
      })()`);
      await waitFor(
        () => p.evaluate<boolean>(`${JSON.stringify(ids)}.every(id => (window.__childrenHits[id] ?? 0) >= 1)`),
        Boolean,
        10_000,
        "all 38 folders loaded",
      );
      await waitFor(() => p.evaluate<boolean>(`window.__releaseOpen !== null`), Boolean, 5000, "WS open held");
      await p.evaluate(`window.__releaseOpen?.();`);
      await waitFor(
        () => p.evaluate<boolean>(`Array.isArray(window.__lastWatchAtoms) && window.__lastWatchAtoms.length === 32`),
        Boolean,
        5000,
        "first 32-atom watch sent",
      );
      const evicted = await p.evaluate<string[]>(`${JSON.stringify(ids)}.filter(id => !window.__lastWatchAtoms.includes(id))`);
      expect(evicted.length).toBe(8);

      // Write a new file into each of the 8 evicted folders while they are unwatched.
      for (const fid of evicted) {
        const idx = ids.indexOf(fid as Id);
        const label = `E${String(idx).padStart(2, "0")}`;
        await adminAsk("POST", "/api/v1/atoms", { parent_id: fid, doc: { name: `${label}New.md`, type: "atom.file.markdown", text: "new\n" } });
      }
      // Collapse 9 watched tail folders (the last clicked row stays in chosenId) so all 8 evicted folders enter the 32-atom watch set.
      const collapsedCount = await p.evaluate<number>(`(() => {
        window.__childrenHits = {};
        const tail = ${JSON.stringify(ids.slice(-9))};
        let n = 0;
        for (const id of tail) {
          const btn = document.querySelector('.explorer-tree [data-tree-id="' + id + '"] .tree-twisty');
          if (btn) { btn.click(); n++; }
        }
        return n;
      })()`);
      expect(collapsedCount).toBe(9);
      await waitFor(
        () => p.evaluate<boolean>(`${JSON.stringify(evicted)}.every(id => Array.isArray(window.__lastWatchAtoms) && window.__lastWatchAtoms.includes(id))`),
        Boolean,
        6000,
        "all 8 evicted folders entered watched set",
      );
      await waitFor(
        () => p.evaluate<boolean>(`${JSON.stringify(evicted)}.every(id => (window.__childrenHits[id] ?? 0) >= 1)`),
        Boolean,
        8000,
        "all 8 evicted folders quietly refreshed",
      );
      await Bun.sleep(400); // timer-wait: confirm duplicate refresh does not fire
      for (const fid of evicted) {
        expect(await p.evaluate<number>(`window.__childrenHits[${JSON.stringify(fid)}]`)).toBe(1);
      }
      expect(await p.evaluate<boolean>(`document.querySelector(".explorer-tree")?.textContent?.includes("E00New.md") === true`)).toBe(true);
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${topId}`);
      await p.close();
    }
  }, 60_000);

  test("LV8 4429 cooldown: wait hint, no-hint local window, store busy ordinary backoff, hide/return banner timer, and backward clock step", async () => {
    const user = await makeTestUser("lv8-4429-wait");
    const topId = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "mono-top", type: "atom.folder" } })).body.id as Id;
    const monoIds: Id[] = [];
    for (let i = 0; i < 10; i++) {
      monoIds.push((await adminAsk("POST", "/api/v1/atoms", { parent_id: topId, doc: { name: `M${i}`, type: "atom.folder" } })).body.id as Id);
    }
    const p = await openChrome(chrome!);
    try {
      await p.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          const origSetTimeout = window.setTimeout.bind(window);
          window.__speed = 1;
          window.setTimeout = (fn, ms, ...args) => {
            const delay = typeof ms === "number" && window.__speed > 1 && ms >= 1000 ? Math.max(25, Math.round(ms / window.__speed)) : ms;
            return origSetTimeout(fn, delay, ...args);
          };
          const origDateNow = Date.now.bind(Date);
          const origPerfNow = performance.now.bind(performance);
          window.__origPerfNow = origPerfNow;
          window.__dateOffset = 0;
          window.__perfOffset = 0;
          window.__heldPerf = null;
          Date.now = () => origDateNow() + window.__dateOffset;
          performance.now = () => window.__heldPerf ?? origPerfNow() + window.__perfOffset;
          let vis = "visible";
          Object.defineProperty(document, "visibilityState", { configurable: true, get: () => vis });
          window.__setVis = v => { vis = v; document.dispatchEvent(new Event("visibilitychange")); };

          const OrigWS = window.WebSocket;
          window.__wsOpens = [];
          window.__lastWS = null;
          window.__lastWatchAtoms = null;
          window.__holdWS = false;
          window.WebSocket = class extends EventTarget {
            constructor(url, protocols) {
              if (window.__holdWS) {
                super();
                this.readyState = 0;
                this.send = () => {};
                this.close = () => { this.readyState = 3; };
                window.__lastWS = this;
                window.__wsOpens.push(origPerfNow());
                return;
              }
              const real = new OrigWS(url, protocols);
              const origSend = real.send.bind(real);
              real.send = data => {
                try {
                  const m = JSON.parse(String(data));
                  if (m && m.watch) window.__lastWatchAtoms = Array.isArray(m.watch.atoms) ? m.watch.atoms : [];
                } catch {}
                return origSend(data);
              };
              window.__lastWS = real;
              window.__wsOpens.push(origPerfNow());
              return real;
            }
          };
          window.WebSocket.CONNECTING = 0;
          window.WebSocket.OPEN = 1;
          window.WebSocket.CLOSING = 2;
          window.WebSocket.CLOSED = 3;
        })()`,
      });
      await resize(p, 1280, 800, false);
      await browserSignIn(p, user.creds);
      await goLive(p, `${origin}/atoms/${topId}`);

      // (a) Plain 4429 "watch rate limit" (no hint) with a freshly sent local window waits several seconds
      // (well above a blind 750..1250 ms retry).
      await waitFor(() => p.evaluate<boolean>(`Array.isArray(window.__lastWatchAtoms)`), Boolean, 5000, "opening watch sent");
      await p.evaluate(`window.__wsOpens = [];`);
      const noHintClosed = await p.evaluate<number>(`window.__origPerfNow()`);
      await p.evaluate(`window.__lastWS.onclose(new CloseEvent("close", { code: 4429, reason: "watch rate limit" }))`);
      await Bun.sleep(2000); // timer-wait: confirm blind 1s retry does not fire during fresh local 10s window
      expect(await p.evaluate<number>(`window.__wsOpens.length`)).toBe(0);
      await waitFor(() => p.evaluate<number>(`window.__wsOpens.length`), n => n >= 1, 14_000, "reconnect after no-hint localWindowWaitMs");
      expect((await p.evaluate<number>(`window.__wsOpens[0]`)) - noHintClosed).toBeGreaterThanOrEqual(5000);
      await waitFor(() => p.evaluate<boolean>(`window.__lastWS?.readyState === 1`), Boolean, 5000, "WS open after no-hint reconnect");

      // (b) Monotonic clock: exhaust the burst FIRST, THEN step Date.now() back -1 hour.
      // WatchBudget must still refill via performance.now() and send the next folder watch. That clock is held
      // meanwhile, so the budget stays used up however long the clicks take.
      await p.evaluate("window.__heldPerf = performance.now()");
      for (let i = 0; i < 9; i++) {
        await p.evaluate(`document.querySelector('.columns [data-col-id="${monoIds[i]!}"]')?.click()`);
      }
      await p.evaluate(`window.__dateOffset = -3600_000;`);
      await p.evaluate(`document.querySelector('.columns [data-col-id="${monoIds[9]!}"]')?.click()`);
      expect(await p.evaluate<boolean>(`Array.isArray(window.__lastWatchAtoms) && !window.__lastWatchAtoms.includes(${JSON.stringify(monoIds[9]!)})`)).toBe(true);
      await p.evaluate("window.__heldPerf = null");
      await waitFor(
        () => p.evaluate<boolean>(`Array.isArray(window.__lastWatchAtoms) && window.__lastWatchAtoms.includes(${JSON.stringify(monoIds[9]!)})`),
        Boolean,
        4000,
        "watch refills after burst despite -1h Date.now step",
      );

      // (c) 4429 with wait=4 hint honors cooldown across online/visibilitychange even after clock step.
      await p.evaluate(`window.__wsOpens = [];`);
      const closedAt = await p.evaluate<number>(`window.__origPerfNow()`);
      await p.evaluate(`window.__lastWS.onclose(new CloseEvent("close", { code: 4429, reason: "watch rate limit; wait=4" }))`);
      await Bun.sleep(500); // timer-wait: confirm premature retry does not fire after online event
      await p.evaluate(`window.dispatchEvent(new Event("online")); document.dispatchEvent(new Event("visibilitychange"));`);
      await Bun.sleep(2000); // timer-wait: confirm blind 1s/2s retry does not fire during 4s wait
      const mid = await p.evaluate<{ opens: number; pausedBanner: boolean }>(`({
        opens: window.__wsOpens.length,
        pausedBanner: (document.querySelector('.banner.info .banner-text')?.textContent ?? "") === ${JSON.stringify(LIVE_PAUSED)},
      })`);
      expect(mid.opens).toBe(0);
      expect(mid.pausedBanner).toBe(false);
      await waitFor(() => p.evaluate<number>(`window.__wsOpens.length`), n => n >= 1, 5000, "reconnect after 4s wait hint");
      expect((await p.evaluate<number>(`window.__wsOpens[0]`)) - closedAt).toBeGreaterThanOrEqual(3800);
      expect(await p.evaluate<boolean>(`(document.querySelector('.banner.info .banner-text')?.textContent ?? "") === ${JSON.stringify(LIVE_PAUSED)}`)).toBe(false);

      // (d) 4429 "store busy" takes ordinary backoff (~1s, NOT 10s watch-rate window).
      await waitFor(() => p.evaluate<boolean>(`window.__lastWS?.readyState === 1`), Boolean, 5000, "WS open before store busy");
      await p.evaluate(`window.__wsOpens = [];`);
      const busyClosed = await p.evaluate<number>(`window.__origPerfNow()`);
      await p.evaluate(`window.__lastWS.onclose(new CloseEvent("close", { code: 4429, reason: "store busy" }))`);
      await waitFor(() => p.evaluate<number>(`window.__wsOpens.length`), n => n >= 1, 3000, "store busy reconnects on ordinary 1s backoff");
      expect((await p.evaluate<number>(`window.__wsOpens[0]`)) - busyClosed).toBeLessThan(2500);

      // (e) Sustained 4429 with NO hide/return arms the paused banner timer right on the 4429 close.
      await waitFor(() => p.evaluate<boolean>(`window.__lastWS?.readyState === 1`), Boolean, 5000, "WS open before 4429 banner");
      const d1Start = await p.evaluate<number>(`window.__origPerfNow()`);
      await p.evaluate(`window.__speed = 40; window.__holdWS = true; window.__lastWS.onclose(new CloseEvent("close", { code: 4429, reason: "watch rate limit; wait=10" }));`);
      await waitFor(
        () => p.evaluate<string>(`document.querySelector('.banner.info .banner-text')?.textContent ?? ""`),
        t => t === LIVE_PAUSED,
        3000,
        "paused banner armed on 4429 close (no hide/return)",
      );
      const d1Elapsed = (await p.evaluate<number>(`window.__origPerfNow()`)) - d1Start;
      expect(d1Elapsed).toBeGreaterThanOrEqual(500);
      expect(d1Elapsed).toBeLessThan(2500);

      // (f) Hide tab during 4429 cooldown and return -> re-arms disconnectedAt & banner timer on return.
      // Reconnect opens a held stub socket (never firing another 4429), so only visibilitychange can arm it.
      await p.evaluate(`window.__holdWS = false; window.__speed = 1; document.querySelector('.banner.info button')?.click();`);
      await waitFor(
        () =>
          p.evaluate<boolean>(
            `window.__lastWS?.readyState === 1 && (document.querySelector('.banner.info .banner-text')?.textContent ?? "") !== ${JSON.stringify(LIVE_PAUSED)}`,
          ),
        Boolean,
        5000,
        "WS recovered and paused banner cleared via Try again",
      );
      const d2Start = await p.evaluate<number>(`window.__origPerfNow()`);
      await p.evaluate(`window.__speed = 40; window.__holdWS = true; window.__lastWS.onclose(new CloseEvent("close", { code: 4429, reason: "watch rate limit; wait=10" })); window.__setVis("hidden"); window.__setVis("visible");`);
      await waitFor(
        () => p.evaluate<string>(`document.querySelector('.banner.info .banner-text')?.textContent ?? ""`),
        t => t === LIVE_PAUSED,
        3000,
        "paused banner re-armed on return during 4429 cooldown",
      );
      const d2Elapsed = (await p.evaluate<number>(`window.__origPerfNow()`)) - d2Start;
      expect(d2Elapsed).toBeGreaterThanOrEqual(500);
      expect(d2Elapsed).toBeLessThan(2500);
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${topId}`);
      await p.close();
    }
  }, 60_000);

  test("LV8 late first ready (> 1 s after first read) triggers exactly one quiet refresh; fast first ready does not", async () => {
    const user = await makeTestUser("lv8-late-ready");
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "late-box", type: "atom.folder" } })).body.id as Id;
    await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Seed.md", type: "atom.file.markdown", text: "s\n" } });
    const p = await openChrome(chrome!);
    try {
      await p.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          window.__childrenHits = 0;
          window.__origFetch = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (url.includes("/api/v1/atoms/${folder}/children")) window.__childrenHits++;
            return window.__origFetch(input, init);
          };
        })()`,
      });
      await resize(p, 1280, 800, false);
      await browserSignIn(p, user.creds);
      // Case 1: fast first ready (< 1 s) -> strictly 1 /children fetch.
      await p.evaluate(`window.__childrenHits = 0;`);
      await goLive(p, `${origin}/atoms/${folder}`);
      await waitFor(() => p.evaluate<boolean>(`document.body.textContent.includes("Seed.md")`), Boolean, 5000, "Seed shown (fast)");
      await Bun.sleep(400); // timer-wait: confirm synthetic reset does not fire on fast ready
      expect(await p.evaluate<number>(`window.__childrenHits`)).toBe(1);

      // Case 2: hold opening > 1.2 s BEFORE first { watch } frame is sent; write MissedDuringBoot.md
      // while server is NOT watching yet so server sends only `ready` (no `changed`).
      const pLate = await openTrackedPage();
      try {
        await pLate.send("Page.addScriptToEvaluateOnNewDocument", {
          source: `(() => {
            const OrigWS = window.WebSocket;
            window.__childrenHits = 0;
            window.__watchSentCount = 0;
            window.__releaseOpen = null;
            window.__origFetch = window.fetch.bind(window);
            window.fetch = async (input, init) => {
              const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
              if (url.includes("/api/v1/atoms/${folder}/children")) window.__childrenHits++;
              return window.__origFetch(input, init);
            };
            window.WebSocket = class extends OrigWS {
              constructor(url, protocols) {
                super(url, protocols);
                const origSend = this.send.bind(this);
                this.send = data => {
                  try {
                    const m = JSON.parse(String(data));
                    if (m && m.watch) window.__watchSentCount++;
                  } catch {}
                  return origSend(data);
                };
                Object.defineProperty(this, "onopen", {
                  configurable: true,
                  get() { return this.__openHandler; },
                  set(fn) {
                    this.__openHandler = fn;
                    this.addEventListener("open", ev => {
                      if (location.pathname.startsWith("/atoms/") && window.__releaseOpen === null) {
                        window.__releaseOpen = () => fn(ev);
                      } else {
                        fn(ev);
                      }
                    });
                  },
                });
              }
            };
          })()`,
        });
        await resize(pLate, 1280, 800, false);
        await browserSignIn(pLate, user.creds);
        await pLate.go(`${origin}/atoms/${folder}`);
        await waitFor(() => pLate.evaluate<boolean>(`document.body.textContent.includes("Seed.md")`), Boolean, 5000, "Seed shown (late)");
        expect(await pLate.evaluate<number>(`window.__childrenHits`)).toBe(1);
        expect(await pLate.evaluate<number>(`window.__watchSentCount`)).toBe(0);
        // Write file BEFORE the first watch message is ever sent, and hold past 1.2 s so first `ready` is late.
        await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "MissedDuringBoot.md", type: "atom.file.markdown", text: "missed\n" } });
        await Bun.sleep(1200); // timer-wait: wait past the 1000 ms guard
        await pLate.evaluate(`window.__releaseOpen?.();`);
        await waitFor(
          () => pLate.evaluate<boolean>(`document.body.textContent.includes("MissedDuringBoot.md")`),
          Boolean,
          5000,
          "MissedDuringBoot.md shown after late first ready",
        );
        await Bun.sleep(450); // timer-wait: confirm extra read does not happen beyond the single reset
        expect(await pLate.evaluate<number>(`window.__childrenHits`)).toBe(2);
      } finally {
        await pLate.close();
      }
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
      await p.close();
    }
  }, 60_000);

  test("LV7: live notice during a folder's first load and next page triggers a follow-up refresh", async () => {
    const user = await makeTestUser("live-inflight");
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "InflightFolder", type: "atom.folder" } })).body.id as Id;
    for (let i = 0; i < 105; i++) {
      await adminAsk("POST", "/api/v1/atoms", {
        parent_id: folder,
        doc: { name: `f-${String(i).padStart(3, "0")}.md`, type: "atom.file.markdown", text: "x\n" },
      });
    }
    const p = await openChrome(chrome!);
    try {
      await resize(p, 1280, 800, false);
      await browserSignIn(p, user.creds);
      await p.evaluate(`(async () => {
        const me = await (await fetch("/api/v1/me")).json();
        await fetch("/api/v1/me/prefs", { method: "PUT", headers: { "content-type": "application/json", "x-atom-guard": me.guard }, body: JSON.stringify({ atoms_view: "list", atoms_order: { by: "name", dir: "asc" } }) });
      })()`);

      await p.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          window.__releaseFirst = null;
          window.__releaseMore = null;
          window.__firstHits = 0;
          window.__moreHits = 0;
          const origFetch = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (url.includes(${JSON.stringify(`/api/v1/atoms/${folder}/children`)}) && !url.includes("after=")) {
              window.__firstHits++;
              if (window.__firstHits === 1) {
                const res = await origFetch(input, init);
                await new Promise(resolve => { window.__releaseFirst = resolve; });
                return res;
              }
            }
            if (url.includes(${JSON.stringify(`/api/v1/atoms/${folder}/children`)}) && url.includes("after=")) {
              window.__moreHits++;
              if (window.__moreHits === 1) {
                const res = await origFetch(input, init);
                await new Promise(resolve => { window.__releaseMore = resolve; });
                return res;
              }
            }
            return origFetch(input, init);
          };
        })()`,
      });

      const watchBefore = atom!.watch.watchCount;
      await p.go(`${origin}/atoms/${folder}`);
      await waitFor(async () => atom!.watch.watchCount, n => n > watchBefore, 5000, "live watch ready");
      await waitFor(() => p.evaluate<boolean>(`window.__releaseFirst !== null`), Boolean, 5000, "first load held");
      await adminAsk("POST", "/api/v1/atoms", {
        parent_id: folder,
        doc: { name: "000-during-first.md", type: "atom.file.markdown", text: "new\n" },
      });
      await Bun.sleep(300); // timer-wait: wait past the 100 ms guard
      await p.evaluate(`window.__releaseFirst(); window.__releaseFirst = null;`);
      await waitFor(
        () => p.evaluate<boolean>(`document.body.textContent.includes("000-during-first.md")`),
        Boolean,
        6000,
        "000-during-first.md shown after follow-up refresh",
      );

      await clickWhen(p, `[...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "Load more")`);
      await waitFor(() => p.evaluate<boolean>(`window.__releaseMore !== null`), Boolean, 5000, "next page held");
      await adminAsk("POST", "/api/v1/atoms", {
        parent_id: folder,
        doc: { name: "000-during-more.md", type: "atom.file.markdown", text: "more\n" },
      });
      await Bun.sleep(300); // timer-wait: wait past the 100 ms guard
      await p.evaluate(`window.__releaseMore(); window.__releaseMore = null;`);
      await waitFor(
        () => p.evaluate<boolean>(`document.body.textContent.includes("000-during-more.md")`),
        Boolean,
        6000,
        "000-during-more.md shown after follow-up refresh",
      );
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
      await p.close();
    }
  }, 60_000);

  test("LV7: notice kept across seeking pause drains when navigation finishes", async () => {
    const user = await makeTestUser("live-seeking-drain");
    const folderX = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "SeekX", type: "atom.folder" } })).body.id as Id;
    const folderY = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "SeekY", type: "atom.folder" } })).body.id as Id;
    await adminAsk("POST", "/api/v1/atoms", { parent_id: folderY, doc: { name: "y-initial.md", type: "atom.file.markdown", text: "y\n" } });
    await adminAsk("POST", "/api/v1/atoms", { parent_id: folderX, doc: { name: "x-initial.md", type: "atom.file.markdown", text: "x\n" } });
    const p = await openChrome(chrome!);
    try {
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await browserSignIn(p, user.creds);
      await p.evaluate(`(async () => {
        const me = await (await fetch("/api/v1/me")).json();
        await fetch("/api/v1/me/prefs", { method: "PUT", headers: { "content-type": "application/json", "x-atom-guard": me.guard }, body: JSON.stringify({ atoms_view: "explorer", atoms_order: { by: "name", dir: "asc" } }) });
      })()`);
      await p.go(`${origin}/atoms/${user.dir}`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${folderY}"]'))`), Boolean, 5000, "SeekY visible in tree");

      // Navigate into X via SPA (click + Enter), Back to user dir (creates a real SPA history entry for X), THEN install the fetch gate.
      await clickWhen(p, `document.querySelector('[data-tree-id="${folderX}"]')`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${folderX}"]'))`), Boolean, 5000, "SeekX visible");
      await p.evaluate(`document.querySelector('[data-tree-id="${folderX}"]').focus();`);
      await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r", unmodifiedText: "\r" });
      await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await waitFor(() => p.evaluate<boolean>(`location.pathname === "/atoms/${folderX}"`), Boolean, 5000, "navigated into SeekX");
      await p.evaluate(`history.back()`);
      await waitFor(() => p.evaluate<boolean>(`location.pathname === "/atoms/${user.dir}" || location.pathname === "/atoms"`), Boolean, 5000, "returned to user dir");
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector('[data-tree-id="${folderY}"]'))`), Boolean, 5000, "SeekY visible after Back");

      await p.evaluate(`(() => {
        window.__releaseY = null;
        window.__releaseX = null;
        window.__holdX = false;
        window.__yHits = 0;
        const orig = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes(${JSON.stringify(`/api/v1/atoms/${folderY}/children`)}) && ++window.__yHits === 1) {
            const res = await orig(input, init);
            await new Promise(resolve => { window.__releaseY = resolve; });
            return res;
          }
          if (window.__holdX && url.includes(${JSON.stringify(`/api/v1/atoms/${folderX}`)}) && !url.includes("/children")) {
            window.__holdX = false;
            const res = await orig(input, init);
            await new Promise(resolve => { window.__releaseX = resolve; });
            return res;
          }
          return orig(input, init);
        };
      })()`);

      // Expand Y (first load held), create a file inside Y while held.
      await clickWhen(p, `document.querySelector('[data-tree-id="${folderY}"] .tree-toggle, [data-tree-id="${folderY}"]')`);
      await waitFor(() => p.evaluate<boolean>(`typeof window.__releaseY === "function"`), Boolean, 5000, "Y load held");
      await adminAsk("POST", "/api/v1/atoms", { parent_id: folderY, doc: { name: "y-during-seek.md", type: "atom.file.markdown", text: "new\n" } });
      await Bun.sleep(250); // timer-wait: wait past the 100 ms guard

      // history.forward() to X (held X read keeps seeking true), release Y while seeking, then release X.
      await p.evaluate(`window.__holdX = true; history.forward();`);
      await waitFor(() => p.evaluate<boolean>(`typeof window.__releaseX === "function"`), Boolean, 5000, "X read held during history.forward (seeking)");
      await p.evaluate(`window.__releaseY(); window.__releaseY = null;`);
      await Bun.sleep(100); // timer-wait: confirm Y does not drain while seeking is still true
      await p.evaluate(`window.__releaseX(); window.__releaseX = null;`);

      // Y stays expanded in Explorer's tree and drains its kept notice once seeking ends (no extra click).
      await waitFor(() => p.evaluate<boolean>(`document.body.textContent.includes("y-during-seek.md")`), Boolean, 6000, "y-during-seek.md shown after seeking drain");
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${folderX}`);
      await adminAsk("DELETE", `/api/v1/atoms/${folderY}`);
      await p.close();
    }
  }, 60_000);

  test("SH4: when lazy live-sync chunk fails to load, returning to Atoms stays quiet and refreshes folder rows", async () => {
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, "../shell/index.html")],
      ...SHELL_BUILD,
      metafile: true,
    });
    expect(built.success).toBe(true);
    const liveSyncChunk = Object.entries(built.metafile!.outputs).find(
      ([k, v]) => k.endsWith(".js") && Object.keys(v.inputs ?? {}).some(i => i.endsWith("src/shell/live-sync.ts")),
    )?.[0];
    expect(liveSyncChunk).toBeDefined();
    const blockedUrl = `${origin}/${liveSyncChunk!.replace(/^\.\//, "")}`;

    const user = await makeTestUser("lv-lazy-fail");
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "LazyBox", type: "atom.folder" } })).body.id as Id;
    await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Before.md", type: "atom.file.markdown", text: "before\n" } });

    const p = await openTrackedPage();
    try {
      await p.send("Network.enable");
      await p.send("Network.setBlockedURLs", { urls: [blockedUrl] });
      await p.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          window.__consoleErrors = [];
          window.__pageErrors = [];
          window.__unhandledRejections = [];
          const origErr = console.error.bind(console);
          console.error = (...args) => { window.__consoleErrors.push(args.map(String).join(" ")); origErr(...args); };
          window.addEventListener("error", ev => window.__pageErrors.push(String(ev.message || ev.error)));
          window.addEventListener("unhandledrejection", ev => window.__unhandledRejections.push(String(ev.reason)));
        })()`,
      });
      await resize(p, 1280, 800, false);
      await browserSignIn(p, user.creds);
      await goLive(p, `${origin}/atoms/${folder}`);
      await waitFor(() => p.evaluate<boolean>(`document.body.textContent?.includes("Before.md") === true`), Boolean, 5000, "Before.md loaded");

      // Leave Atoms to Sites, mutate the folder, and return to Atoms.
      await p.evaluate(`[...document.querySelectorAll("nav a, nav button")].find(el => el.textContent?.trim() === "Sites")?.click()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector(".sites, .sites-view, .sites-list-pane"))`), Boolean, 5000, "Sites view shown");
      await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "AfterChunkFail.md", type: "atom.file.markdown", text: "after\n" } });
      await p.evaluate(`history.back()`);

      await waitFor(
        () => p.evaluate<boolean>(`document.body.textContent?.includes("AfterChunkFail.md") === true`),
        Boolean,
        6000,
        "folder rows refreshed while live-sync chunk blocked",
      );
      const check = await p.evaluate<{
        failureBanner: string | null;
        consoleErrors: string[];
        pageErrors: string[];
        unhandledRejections: string[];
        importBlocked: boolean;
      }>(`(async () => ({
        failureBanner: document.querySelector(".banner.failure")?.textContent ?? null,
        consoleErrors: window.__consoleErrors,
        pageErrors: window.__pageErrors,
        unhandledRejections: window.__unhandledRejections,
        importBlocked: await import(${JSON.stringify(blockedUrl)}).then(() => false, () => true),
      }))()`);
      expect(check).toEqual({
        failureBanner: null,
        consoleErrors: [],
        pageErrors: [],
        unhandledRejections: [],
        importBlocked: true,
      });
    } finally {
      await p.send("Network.setBlockedURLs", { urls: [] }).catch(() => {});
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
      await p.close();
    }
  }, 60_000);

  test("SH4: when lazy live-sync chunk loads normally, a parent renamed while away updates the crumb on return to Atoms", async () => {
    const user = await makeTestUser("lv-lazy-ok");
    const parent = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "ParentOld", type: "atom.folder" } })).body.id as Id;
    const child = (await adminAsk("POST", "/api/v1/atoms", { parent_id: parent, doc: { name: "Child", type: "atom.folder" } })).body.id as Id;
    await adminAsk("POST", "/api/v1/atoms", { parent_id: child, doc: { name: "Inside.md", type: "atom.file.markdown", text: "hi\n" } });

    const p = await openTrackedPage();
    try {
      await resize(p, 1280, 800, false);
      await browserSignIn(p, user.creds);
      await goLive(p, `${origin}/atoms/${child}`);
      await waitFor(() => p.evaluate<boolean>(`document.body.textContent?.includes("ParentOld") === true && document.body.textContent?.includes("Inside.md") === true`), Boolean, 5000, "Child open with ParentOld crumb");

      // Leave Atoms to Sites, rename Parent while away, and return to Atoms.
      await p.evaluate(`[...document.querySelectorAll("nav a, nav button")].find(el => el.textContent?.trim() === "Sites")?.click()`);
      await waitFor(() => p.evaluate<boolean>(`Boolean(document.querySelector(".sites, .sites-view, .sites-list-pane"))`), Boolean, 5000, "Sites view shown");
      const gotParent = await adminAsk("GET", `/api/v1/atoms/${parent}`);
      expect(gotParent.status).toBe(200);
      const renamed = await adminAsk("PATCH", `/api/v1/atoms/${parent}`, { doc: { ...gotParent.body.doc, name: "Parent Renamed" }, revision: gotParent.body.revision });
      expect(renamed.status).toBe(200);

      await p.evaluate(`history.back()`);
      await waitFor(
        () => p.evaluate<boolean>(`document.querySelector(".top-bar")?.textContent?.includes("Parent Renamed") === true`),
        Boolean,
        6000,
        "parent crumb refreshed to Parent Renamed on return to Atoms",
      );
    } finally {
      await adminAsk("DELETE", `/api/v1/atoms/${parent}`);
      await p.close();
    }
  }, 60_000);

  test("SH4 LV8: stale build on lazy live-transport chunk shows SH22 Reload banner and never .live-banner", async () => {
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, "../shell/index.html")],
      ...SHELL_BUILD,
      metafile: true,
    });
    expect(built.success).toBe(true);
    const transportChunk = Object.entries(built.metafile!.outputs).find(
      ([k, v]) => k.endsWith(".js") && Object.keys(v.inputs ?? {}).some(i => i.endsWith("src/shell/live-transport.ts")),
    )?.[0];
    expect(transportChunk).toBeDefined();
    const transportUrl = `${origin}/${transportChunk!.replace(/^\.\//, "")}`;

    const user = await makeTestUser("lv-transport-stale");
    const p = await openTrackedPage();
    try {
      await resize(p, 1280, 800, false);
      await browserSignIn(p, user.creds);
      await p.send("Network.enable");
      await p.send("Network.setCacheDisabled", { cacheDisabled: true });
      await p.send("Network.setBlockedURLs", { urls: [transportUrl] });
      await p.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          const origFetch = window.fetch.bind(window);
          window.fetch = (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (url === "/" || url === location.origin + "/") {
              return Promise.resolve(new Response('<!doctype html><html><head><script type="module" src="/chunk-newbuild.js"></script></head><body></body></html>', {
                status: 200,
                headers: { "content-type": "text/html; charset=utf-8" },
              }));
            }
            return origFetch(input, init);
          };
        })()`,
      });
      await p.go(`${origin}/`);
      await waitFor(
        () => p.evaluate<boolean>(`Boolean(document.querySelector(".shell-update-banner"))`),
        Boolean,
        6000,
        "SH22 Reload banner shown on stale live-transport chunk",
      );
      const check = await p.evaluate<{ banner: string; reloadBtn: boolean; liveBanner: boolean }>(`({
        banner: document.querySelector(".shell-update-banner")?.textContent ?? "",
        reloadBtn: [...document.querySelectorAll(".shell-update-banner button")].some(b => b.textContent?.trim() === "Reload"),
        liveBanner: Boolean(document.querySelector(".live-banner")),
      })`);
      expect(check.banner).toContain("avioos was updated. Reload to go on.");
      expect(check.reloadBtn).toBe(true);
      expect(check.liveBanner).toBe(false);
    } finally {
      await p.send("Network.setBlockedURLs", { urls: [] }).catch(() => {});
      await p.close();
    }
  }, 60_000);

  test("SH4 LV8: blocked live-transport chunk recovers when unblocked and online fires, delivering live updates", async () => {
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, "../shell/index.html")],
      ...SHELL_BUILD,
      metafile: true,
    });
    expect(built.success).toBe(true);
    const transportChunk = Object.entries(built.metafile!.outputs).find(
      ([k, v]) => k.endsWith(".js") && Object.keys(v.inputs ?? {}).some(i => i.endsWith("src/shell/live-transport.ts")),
    )?.[0];
    expect(transportChunk).toBeDefined();
    const transportUrl = `${origin}/${transportChunk!.replace(/^\.\//, "")}`;

    const user = await makeTestUser("lv-transport-recover");
    const folder = (await adminAsk("POST", "/api/v1/atoms", { parent_id: user.dir, doc: { name: "RecoverBox", type: "atom.folder" } })).body.id as Id;
    await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "Initial.md", type: "atom.file.markdown", text: "hi\n" } });

    const p = await openTrackedPage();
    try {
      await resize(p, 1280, 800, false);
      await browserSignIn(p, user.creds);
      await p.send("Network.enable");
      await p.send("Network.setCacheDisabled", { cacheDisabled: true });
      await p.send("Network.setBlockedURLs", { urls: [transportUrl] });

      const watchBefore = atom!.watch.watchCount;
      await p.go(`${origin}/atoms/${folder}`);
      await waitFor(() => p.evaluate<boolean>(`document.body.textContent?.includes("Initial.md") === true`), Boolean, 5000, "Initial.md rendered");
      expect(atom!.watch.watchCount).toBe(watchBefore);

      // Unblock chunk and fire `online` -> transport loads, connects, and delivers live rename.
      await p.send("Network.setBlockedURLs", { urls: [] });
      await p.evaluate(`window.dispatchEvent(new Event("online"))`);
      await waitFor(async () => atom!.watch.watchCount, n => n > watchBefore, 5000, "live transport connected after unblock");

      await adminAsk("POST", "/api/v1/atoms", { parent_id: folder, doc: { name: "AfterRecover.md", type: "atom.file.markdown", text: "ok\n" } });
      await waitFor(
        () => p.evaluate<boolean>(`document.body.textContent?.includes("AfterRecover.md") === true`),
        Boolean,
        6000,
        "AfterRecover.md delivered live after recovery",
      );
    } finally {
      await p.send("Network.setBlockedURLs", { urls: [] }).catch(() => {});
      await adminAsk("DELETE", `/api/v1/atoms/${folder}`);
      await p.close();
    }
  }, 60_000);
});
