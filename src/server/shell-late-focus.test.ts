// MK9, PA7: real-Chrome forced-order tests for the single late-focus rule in `takeFocusWish()`.
// Covers the core behaviors:
// 1. Pressing into Find during an active focus wish keeps focus in Find.
// 2. Closing Rename returns focus to its opener before the wish runs -> row (desktop) / dots (phone) still gets it.
// 3. Non-modifier key press with focus lost to `body` -> row still gets focus.
// 4. Pointer press onto another real control (!= startEl) -> wish gives up and keeps focus there.
// 5. Bare modifier key (Shift) during a wish does not cancel it -> row still gets focus.
// 6. Focus moved into an iframe without shell events cancels the wish.
// 7. Releasing the wish while its own dialog is still open waits until the dialog closes, then focuses the row.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import type { Log } from "./serve";
import { digestOf, guardOf } from "./secrets";
import { start, type Started } from "./start";
import { makeSession } from "./store/sessions";
import {
  chromeOf,
  clickWhen,
  expectFocus,
  nextFrames,
  openChrome,
  pressFindKey,
  pressMouse,
  requireChromeInCi,
  resize,
  showPasswordSignIn,
  typeInPage,
  type Page,
} from "./testing/chrome";
import { testSettings } from "./testing/settings";

const chrome = chromeOf();
const ADMIN_PASS = "pass-late-focus-chrome-2026";
const silentLog: Log = { info() {}, error() {} };
const shellReady = (h: number) => `document.documentElement.clientHeight === ${h}`;

interface SessionCred {
  cookie: string;
  guard: string;
  userId: Id;
}

async function req(
  atom: Started,
  method: string,
  path: string,
  opts: { session?: SessionCred; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { host: `localhost:${atom.port}`, ...(opts.headers ?? {}) };
  if (opts.session) {
    headers.cookie = opts.session.cookie;
    if (method !== "GET" && method !== "HEAD") {
      headers["x-atom-guard"] = opts.session.guard;
      headers.origin ??= atom.origin;
    }
  }
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`http://127.0.0.1:${atom.port}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {}
  return { status: res.status, body };
}

async function signIn(p: Page, origin: string): Promise<void> {
  await p.go(origin);
  if (await p.evaluate<boolean>(`Boolean(document.querySelector(".home-title"))`)) return;
  await showPasswordSignIn(p);
  await p.evaluate(`(() => {
    const inputs = document.querySelectorAll(".sign-in form input");
    const set = (el, val) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, val);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };
    set(inputs[0], "admin@atom.test");
    set(inputs[1], ${JSON.stringify(ADMIN_PASS)});
  })()`);
  expect(await p.press("Sign in")).toBe(true);
  expect(await p.until(`Boolean(document.querySelector(".home-title"))`)).toBe(true);
}

/** Installs a deterministic hold gate for `focusRow` / `focusPhoneRowDots` `setTimeout` callbacks. */
async function installFocusTimerHold(p: Page): Promise<void> {
  await p.evaluate(`(() => {
    const orig = window.setTimeout.bind(window);
    const held = [];
    window.__focusHold = {
      held,
      active: true,
      count: () => held.length,
      release: () => {
        window.__focusHold.active = false;
        const batch = held.splice(0);
        for (const fn of batch) fn();
      },
      restore: () => {
        window.__focusHold.active = false;
        const batch = held.splice(0);
        for (const fn of batch) fn();
        window.setTimeout = orig;
        delete window.__focusHold;
      },
    };
    window.setTimeout = (fn, ms, ...args) => {
      const src = typeof fn === "function" ? Function.prototype.toString.call(fn) : "";
      if (window.__focusHold.active && (src.includes("data-live-id") || src.includes("phone-row-dots"))) {
        held.push(() => fn(...args));
        return -1;
      }
      return orig(fn, ms, ...args);
    };
  })()`);
}

async function restoreFocusTimerHold(p: Page): Promise<void> {
  await p.evaluate(`window.__focusHold?.restore()`).catch(() => {});
}

async function openRenameFromDots(p: Page, targetName: string): Promise<void> {
  expect(
    await clickWhen(
      p,
      `(() => {
        const rows = [...document.querySelectorAll(".phone-row-wrap, [data-live-id]")];
        const row = rows.find(r => r.textContent?.includes(${JSON.stringify(targetName)}));
        if (!row) return null;
        const wrap = row.closest(".phone-row-wrap") ?? row.closest(".atoms-list-row, .list-row, .col-row, .explorer-row, tr, li");
        return wrap?.querySelector(".phone-row-dots, button[aria-label^='More actions for '], button[aria-label^='Actions'], button[aria-label='More']") ?? null;
      })()`,
    ),
  ).toBe(true);
  expect(
    await clickWhen(
      p,
      `[...document.querySelectorAll(".atom-menu button, dialog.atom-phone-sheet[open] button")].find(b => b.textContent?.trim().startsWith("Rename"))`,
    ),
  ).toBe(true);
  expect(await p.until(`Boolean(document.querySelector("dialog[open] input"))`)).toBe(true);
}

async function submitRename(p: Page, nextName: string): Promise<void> {
  await p.evaluate(`(() => {
    const input = document.querySelector("dialog[open] input");
    input.focus();
    input.select();
  })()`);
  await typeInPage(p, nextName);
  expect(
    await clickWhen(p, `[...document.querySelectorAll("dialog[open] button")].find(b => b.textContent?.trim() === "Rename")`),
  ).toBe(true);
}

describe("Chrome availability (late focus wish)", () => {
  test("Chrome is present in CI", () => {
    requireChromeInCi(chrome, "Chrome is required for late focus wish browser tests in CI");
  });
});

describe.skipIf(chrome === null)("takeFocusWish single late-focus rule (MK9, PA7)", () => {
  let atom: Started;
  let admin: SessionCred;
  let adminDirId: Id;
  let fileAId: Id;
  let fileBId: Id;

  beforeAll(async () => {
    atom = await start(testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_PORT: "0" }), silentLog, { terminal: false });
    const setupRes = await req(atom, "POST", "/api/v1/setup", {
      body: { code: atom.gate.setup!.code, name: "admin@atom.test", password: ADMIN_PASS },
      headers: { origin: atom.origin },
    });
    expect(setupRes.status).toBe(201);
    const adminUserId = setupRes.body.user.id as Id;
    const sess = await atom.kernel.transaction(tx => makeSession(tx, adminUserId, "password"));
    admin = { cookie: `${atom.gate.cookie}=${sess.token}`, guard: guardOf(atom.gate.key, digestOf(sess.token)), userId: adminUserId };
    adminDirId = (await req(atom, "GET", "/api/v1/me", { session: admin })).body.directory as Id;

    fileAId = (
      await req(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: adminDirId, doc: { name: "alpha.txt", type: "atom.file.text", text: "alpha" } },
      })
    ).body.id as Id;
    fileBId = (
      await req(atom, "POST", "/api/v1/atoms", {
        session: admin,
        body: { parent_id: adminDirId, doc: { name: "beta.txt", type: "atom.file.text", text: "beta" } },
      })
    ).body.id as Id;
  });

  afterAll(async () => {
    await atom?.stop();
  });

  async function resetNames(): Promise<void> {
    for (const [id, name] of [[fileAId, "alpha.txt"], [fileBId, "beta.txt"]] as const) {
      const cur = (await req(atom, "GET", `/api/v1/atoms/${id}`, { session: admin })).body;
      if (cur.doc.name !== name) {
        await req(atom, "PATCH", `/api/v1/atoms/${id}`, {
          session: admin,
          body: { doc: { ...cur.doc, name }, version: cur.version },
        });
      }
    }
  }

  async function withPage(
    view: "list" | "explorer",
    viewport: { width: number; height: number; mobile: boolean },
    fn: (p: Page) => Promise<void>,
  ): Promise<void> {
    await resetNames();
    await req(atom, "PUT", "/api/v1/me/prefs", { session: admin, body: { atoms_view: view } });
    const p = await openChrome(chrome!);
    try {
      await signIn(p, atom.origin);
      await resize(p, viewport, shellReady(viewport.height));
      await p.go(`${atom.origin}/atoms/${adminDirId}`);
      expect(await p.until(`Boolean(document.querySelector('[data-live-id="${fileAId}"]'))`)).toBe(true);
      await fn(p);
    } finally {
      await restoreFocusTimerHold(p);
      await p.close();
    }
  }

  test("desktop: pressing into Find during an active focus wish keeps focus in Find", async () => {
    await withPage("list", { width: 1280, height: 800, mobile: false }, async p => {
      await openRenameFromDots(p, "alpha.txt");
      await installFocusTimerHold(p);
      await submitRename(p, "alpha-find.txt");
      expect(await p.until(`window.__focusHold.count() >= 1`)).toBe(true);
      expect(await p.until(`!document.querySelector("dialog[open]")`)).toBe(true);

      await pressFindKey(p);
      expect(await p.until(`Boolean(document.querySelector(".find-input"))`)).toBe(true);
      await expectFocus(p, `document.activeElement?.classList.contains("find-input") === true`, { label: "focus in Find" });

      await p.evaluate(`window.__focusHold.release()`);
      await nextFrames(p, 3);
      await expectFocus(p, `document.activeElement?.classList.contains("find-input") === true`, { label: "focus stayed in Find" });
    });
  }, 60_000);

  test("desktop: Rename closing and restoring opener button still moves focus to renamed row", async () => {
    await withPage("list", { width: 1280, height: 800, mobile: false }, async p => {
      await openRenameFromDots(p, "alpha.txt");
      await installFocusTimerHold(p);
      await submitRename(p, "alpha-renamed.txt");
      expect(await p.until(`window.__focusHold.count() >= 1`)).toBe(true);
      expect(await p.until(`!document.querySelector("dialog[open]")`)).toBe(true);
      await nextFrames(p, 2);

      // Zero user presses after submit: restoreSheetOpener returned focus to the opener button; the row still gets focus.
      await expectFocus(p, `document.activeElement?.classList.contains("row-dots-btn") === true`, { label: "opener restored before wish fires" });
      await p.evaluate(`window.__focusHold.release()`);
      await expectFocus(p, `document.activeElement?.getAttribute("data-live-id") === "${fileAId}"`, { label: "renamed row focused" });
    });
  }, 60_000);

  test("phone: Rename closing and restoring opener button still moves focus to phone row dots", async () => {
    await withPage("list", { width: 390, height: 844, mobile: true }, async p => {
      await openRenameFromDots(p, "alpha.txt");
      await installFocusTimerHold(p);
      await submitRename(p, "alpha-phone.txt");
      expect(await p.until(`window.__focusHold.count() >= 1`)).toBe(true);
      expect(await p.until(`!document.querySelector("dialog[open]")`)).toBe(true);
      await nextFrames(p, 2);

      await p.evaluate(`window.__focusHold.release()`);
      await expectFocus(
        p,
        `Boolean(document.activeElement?.classList.contains("phone-row-dots") && document.activeElement.closest(".phone-row-wrap")?.querySelector('[data-live-id="${fileAId}"]'))`,
        { label: "phone row dots focused" },
      );
    });
  }, 60_000);

  test("desktop: non-modifier key press with focus lost to body still moves focus to the row", async () => {
    await withPage("list", { width: 1280, height: 800, mobile: false }, async p => {
      await openRenameFromDots(p, "alpha.txt");
      await installFocusTimerHold(p);
      await submitRename(p, "alpha-body.txt");
      expect(await p.until(`window.__focusHold.count() >= 1`)).toBe(true);
      expect(await p.until(`!document.querySelector("dialog[open]")`)).toBe(true);

      await p.evaluate(`(() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      })()`);
      await p.evaluate(`window.__focusHold.release()`);
      await expectFocus(p, `document.activeElement?.getAttribute("data-live-id") === "${fileAId}"`, { label: "row focused despite key press on body" });
    });
  }, 60_000);

  test("desktop: pressing another row during a wish cancels it and keeps focus on the pressed row", async () => {
    await withPage("list", { width: 1280, height: 800, mobile: false }, async p => {
      await openRenameFromDots(p, "alpha.txt");
      await installFocusTimerHold(p);
      await submitRename(p, "alpha-cancel.txt");
      expect(await p.until(`window.__focusHold.count() >= 1`)).toBe(true);
      expect(await p.until(`!document.querySelector("dialog[open]")`)).toBe(true);

      await pressMouse(p, `document.querySelector('[data-list-id="${fileBId}"]')`);
      await expectFocus(
        p,
        `Boolean(document.activeElement?.closest('[data-list-id="${fileBId}"]'))`,
        { label: "beta row focused before release" },
      );

      await p.evaluate(`window.__focusHold.release()`);
      await nextFrames(p, 3);
      await expectFocus(
        p,
        `Boolean(document.activeElement?.closest('[data-list-id="${fileBId}"]'))`,
        { label: "beta row kept focus after release" },
      );
    });
  }, 60_000);

  test("desktop: bare modifier key (Shift) during a wish does not cancel it", async () => {
    await withPage("list", { width: 1280, height: 800, mobile: false }, async p => {
      await openRenameFromDots(p, "alpha.txt");
      await installFocusTimerHold(p);
      await submitRename(p, "alpha-shift.txt");
      expect(await p.until(`window.__focusHold.count() >= 1`)).toBe(true);
      expect(await p.until(`!document.querySelector("dialog[open]")`)).toBe(true);

      await p.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", bubbles: true }))`);
      await p.evaluate(`window.__focusHold.release()`);
      await expectFocus(p, `document.activeElement?.getAttribute("data-live-id") === "${fileAId}"`, { label: "renamed row focused after bare Shift" });
    });
  }, 60_000);

  test("desktop: focus moved into an iframe without shell events cancels the wish", async () => {
    await withPage("list", { width: 1280, height: 800, mobile: false }, async p => {
      await openRenameFromDots(p, "alpha.txt");
      await installFocusTimerHold(p);
      await submitRename(p, "alpha-iframe.txt");
      expect(await p.until(`window.__focusHold.count() >= 1`)).toBe(true);
      expect(await p.until(`!document.querySelector("dialog[open]")`)).toBe(true);

      // Focus moves into an iframe with zero shell pointerdown/keydown events (as happens when typing inside an app frame).
      await p.evaluate(`(() => {
        const frame = document.createElement("iframe");
        frame.className = "test-late-focus-frame";
        frame.src = "about:blank";
        document.body.appendChild(frame);
        frame.focus();
      })()`);
      await expectFocus(p, `document.activeElement?.tagName === "IFRAME"`, { label: "iframe focused before release" });

      await p.evaluate(`window.__focusHold.release()`);
      await nextFrames(p, 3);
      await expectFocus(p, `document.activeElement?.tagName === "IFRAME"`, { label: "iframe kept focus after release" });
      await p.evaluate(`document.querySelector(".test-late-focus-frame")?.remove()`);
    });
  }, 60_000);

  test("desktop: releasing the timer while Rename dialog is still open waits until close, then focuses the row", async () => {
    await withPage("list", { width: 1280, height: 800, mobile: false }, async p => {
      await openRenameFromDots(p, "alpha.txt");
      // Keep the Rename dialog open and connected in the DOM briefly after the timer fires.
      await p.evaluate(`(() => {
        const dlg = document.querySelector("dialog[open]");
        if (!dlg || !dlg.parentNode) throw new Error("expected open dialog");
        const parent = dlg.parentNode;
        const origClose = dlg.close.bind(dlg);
        const origRemove = dlg.remove.bind(dlg);
        const origRemoveChild = parent.removeChild.bind(parent);
        window.__heldDlgClose = null;
        dlg.remove = () => {};
        parent.removeChild = node => (node === dlg ? node : origRemoveChild(node));
        dlg.close = (...args) => {
          window.__heldDlgClose = () => {
            parent.removeChild = origRemoveChild;
            dlg.remove = origRemove;
            origClose(...args);
            if (dlg.isConnected) origRemove();
          };
        };
      })()`);
      await installFocusTimerHold(p);
      await submitRename(p, "alpha-waits-dlg.txt");
      expect(await p.until(`window.__focusHold.count() >= 1`)).toBe(true);
      expect(await p.until(`typeof window.__heldDlgClose === "function"`)).toBe(true);
      // Dialog is still open when the focus wish timer is released: wish must WAIT (not STOP).
      expect(await p.evaluate<boolean>(`Boolean(document.querySelector("dialog[open]"))`)).toBe(true);
      await p.evaluate(`window.__focusHold.release()`);
      await nextFrames(p, 2);
      // Now close the dialog; the waiting wish must complete and focus the renamed row.
      await p.evaluate(`(() => { const fn = window.__heldDlgClose; delete window.__heldDlgClose; fn?.(); })()`);
      expect(await p.until(`!document.querySelector("dialog[open]")`)).toBe(true);
      await expectFocus(p, `document.activeElement?.getAttribute("data-live-id") === "${fileAId}"`, {
        label: "renamed row focused after dialog closed",
      });
    });
  }, 60_000);
});
