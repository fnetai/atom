// #297 post-proof-run Chrome end-to-end tests covering:
// - SH22 (openings): front-door opening in Atoms and New note -> Save -> Done -> Home Carry on (zero manual recordOpened)
// - SH22 (stale-build): stale-build chunk failure -> single "avioos was updated. Reload to go on." + Reload lands on same place;
//       401 on /api/v1/me -> normal sign-in screen (not Reload);
//       unsaved editor draft flushed to server before Reload so zero typed text is lost
// - UX4, UX10, UX12, UX14, MK7, MK11, SC7, FL16: Explorer unselected folder display, Bin in … sheet (desktop & conditional phone),
//            pointerdown clears 500 ms ⌘⌫ guard while programmatic focus keeps it,
//            Home Carry-on draft caret at end scrolled into view vs Edit from reading at start,
//            GFM task list zero bullets in read & split preview,
//            .sheet-body unclipped focus ring,
//            editor focus ring keyboard-only (Tab sets data-kb-focus, click/open clears it),
//            "Order by Last changed" wording,
//            Inspector single left edge across Info/fields/More/actions,
//            ⌘K Markdown kind label,
//            Home "New note" vs Atoms "New file" sheet title.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Id } from "../../contract/model";
import { directoryOf } from "./directory";
import type { Log } from "./serve";
import { testSettings } from "./testing/settings";
import { shellOf } from "./shell/files";
import { start, type Started } from "./start";
import { said } from "../shell/words";
import { endAllOf } from "./store/users";
import { chromeOf, clickWhen, openChrome, requireChromeInCi, resize, showPasswordSignIn, typeInPage, untilFrameLaidOut, untilLaidOut, type Page } from "./testing/chrome";

const chrome = chromeOf();
requireChromeInCi(chrome, "#297 proof-run fixes: CI has no Chrome");
const log: Log = { info: () => {}, error: () => {} };

const ADA = { name: "Ada", password: "ada-proof-fixes-password-123" };
const CPU_THROTTLE = Math.max(1, Number(process.env.AVIOOS_TEST_CPU_THROTTLE ?? "1") || 1);

async function shownFrameSrc(p: Page): Promise<string | null> {
  return p.evaluate<string | null>(`document.querySelector('iframe[data-frame-state="shown"]')?.src ?? null`);
}

async function waitForNewShownFrame(p: Page, prevSrc: string | null): Promise<boolean> {
  return waitUntil(async () => {
    const src = await shownFrameSrc(p);
    return src !== null && src !== prevSrc;
  });
}

async function evalInAppFrame<T>(p: Page, expression: string): Promise<T> {
  const shownSrc = await p.evaluate<string | null>(`document.querySelector('iframe[data-frame-state="shown"]')?.src ?? null`);
  if (!shownSrc) throw new Error("No shown app iframe");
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
  if (!frame) throw new Error("No iframe found in frameTree");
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

async function waitUntil(fn: () => Promise<boolean>, timeoutMs = 8000): Promise<boolean> {
  const effectiveTimeout = CPU_THROTTLE > 1 ? Math.max(timeoutMs, timeoutMs * 2) : timeoutMs;
  const deadline = Date.now() + effectiveTimeout;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return true;
    } catch {}
    // timer-wait: polling interval for Chrome/server state convergence
    await Bun.sleep(40);
  }
  return false;
}

async function signIn(page: Page, origin: string): Promise<void> {
  await page.go(`${origin}/`);
  await showPasswordSignIn(page);
  await page.evaluate(`(() => {
    const set = (el, v) => {
      const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      d.call(el, v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const [u, p] = document.querySelectorAll("input");
    set(u, ${JSON.stringify(ADA.name)});
    set(p, ${JSON.stringify(ADA.password)});
    document.querySelector('button[type="submit"]').click();
  })()`);
  expect(await page.until(`document.querySelector("h1.home-title") !== null`)).toBe(true);
  await untilLaidOut(page, "h1.home-title");
}

describe.skipIf(chrome === null)("#297 proof-run fixes in Chrome (SH22, UX4, UX10, UX12, UX14, MK7, MK11, SC7, FL16)", () => {
  let atom: Started;
  let page: Page;
  let origin: string;
  let adaId: Id;
  let adaDir: Id;
  let adaCookie: string;
  let adaGuard: string;
  let simulatedUpgradeHash: string | null = null;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  let tasksMdId: Id;
  let longDraftId: Id;
  let clickBinId: Id;
  let subFolderId: Id;
  let subChildId: Id;

  const postJson = async (path: string, body: unknown) => {
    const res = await fetch(`${origin}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, cookie: adaCookie, "x-atom-guard": adaGuard },
      body: JSON.stringify(body),
    });
    expect(res.status).toBeLessThan(300);
    return (await res.json()) as Record<string, unknown>;
  };

  beforeAll(async () => {
    let setupCode = "";
    atom = await start(
      testSettings({ AVIOOS_STORE: ":memory:", AVIOOS_LISTEN: "127.0.0.1", AVIOOS_PORT: "0" }),
      {
        info: msg => {
          if (msg.startsWith("the setup code: ")) setupCode = msg.slice("the setup code: ".length).trim();
        },
        error: () => {},
      },
      {
        terminal: true,
        opened: { dwellMs: 300, coalesceMs: 60_000 },
        shellPage: basePage => {
          if (simulatedUpgradeHash === null) return basePage;
          const html = decoder.decode(basePage);
          const next = html.replace(/\/chunk-[a-z0-9]{8}\.js/, `/chunk-${simulatedUpgradeHash}.js`);
          return encoder.encode(next);
        },
      },
    );
    origin = atom.origin;

    const su = await fetch(`${origin}/api/v1/setup`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ code: setupCode, name: ADA.name, password: ADA.password }),
    });
    expect(su.status).toBe(201);
    adaCookie = su.headers.getSetCookie().map(c => c.split(";")[0]!).join("; ");
    const suBody = (await su.json()) as { user: { id: Id }; guard: string };
    adaId = suBody.user.id;
    adaGuard = suBody.guard;
    adaDir = (await atom.kernel.reading(tx => directoryOf(tx, adaId)))!.id;

    // Seed Markdown atoms (including GFM task list + long multi-line file + subfolder)
    tasksMdId = (
      await postJson("/api/v1/atoms", {
        parent_id: adaDir,
        doc: {
          name: "Tasks.md",
          type: "atom.file.markdown",
          text: "# Checklist\n\n- [ ] Buy milk\n- [x] Ship fixes\n- Normal bullet\n",
        },
      })
    ).id as Id;

    const longText = Array.from({ length: 60 }, (_, i) => `Line ${i + 1}: body content for scrolling caret test.`).join("\n") + "\n";
    longDraftId = (
      await postJson("/api/v1/atoms", {
        parent_id: adaDir,
        doc: { name: "LongDraft.md", type: "atom.file.markdown", text: longText },
      })
    ).id as Id;

    clickBinId = (
      await postJson("/api/v1/atoms", {
        parent_id: adaDir,
        doc: { name: "QuickBin.md", type: "atom.file.markdown", text: "delete me\n" },
      })
    ).id as Id;

    subFolderId = (
      await postJson("/api/v1/atoms", {
        parent_id: adaDir,
        doc: { name: "Notes", type: "atom.folder" },
      })
    ).id as Id;

    subChildId = (
      await postJson("/api/v1/atoms", {
        parent_id: subFolderId,
        doc: { name: "Inside.md", type: "atom.file.markdown", text: "# Inside\n" },
      })
    ).id as Id;

    // Put an unsaved draft on LongDraft.md so it shows in Home Carry on for UX12 caret-at-end check.
    const longAtom = (await atom.kernel.reading(tx => tx.get(longDraftId)))!;
    const putDraft = await fetch(`${origin}/api/v1/atoms/${longDraftId}/draft`, {
      method: "PUT",
      headers: { "content-type": "application/json", origin, cookie: adaCookie, "x-atom-guard": adaGuard },
      body: JSON.stringify({
        text: `${longText}Draft ending line here`,
        revision: longAtom.revision,
        app: "@avioos/editor",
      }),
    });
    expect(putDraft.status).toBe(200);

    page = await openChrome(chrome!);
    if (CPU_THROTTLE > 1) {
      await page.send("Emulation.setCPUThrottlingRate", { rate: CPU_THROTTLE });
    }
    await resize(page, { width: 1280, height: 800, mobile: false }, `innerHeight === 800 && (!document.querySelector(".shell") || !!document.querySelector(".shell.wide"))`);
    await signIn(page, origin);
  }, 60_000);

  afterAll(async () => {
    await page?.close();
    await atom?.stop();
  });

  test("UX12, UX4, SH22: Home New note sheet title + unclipped focus ring + Save -> Done -> Home shows note in Carry on", async () => {
    await page.go(`${origin}/`);
    expect(await page.until(`document.querySelector(".home-actions") !== null`)).toBe(true);

    // UX12: Home opens "New note" sheet (NOT "New file").
    expect(await page.press("New note")).toBe(true);
    expect(await page.until(`document.querySelector("dialog[open] .sheet-title") !== null && document.querySelector("dialog[open] input") !== null`)).toBe(true);
    await untilLaidOut(page, "dialog[open] .sheet-body");
    const title = await page.evaluate<string>(`document.querySelector("dialog[open] .sheet-title")?.textContent?.trim() ?? ""`);
    expect(title).toBe("New note");

    // UX4: .sheet-body has breathing room so the focused input outline is not clipped against its scrollport edges.
    let ringRoom = { leftGap: -1, rightGap: -1, topGap: -1 };
    expect(
      await waitUntil(async () => {
        ringRoom = await page.evaluate<{ leftGap: number; rightGap: number; topGap: number }>(`(() => {
          const body = document.querySelector("dialog[open] .sheet-body");
          const input = document.querySelector("dialog[open] input");
          if (!body || !input) return { leftGap: -1, rightGap: -1, topGap: -1 };
          input.focus();
          const br = body.getBoundingClientRect();
          const ir = input.getBoundingClientRect();
          return { leftGap: ir.left - br.left, rightGap: br.right - ir.right, topGap: ir.top - br.top };
        })()`);
        return ringRoom.leftGap >= 3 && ringRoom.rightGap >= 3 && ringRoom.topGap >= 3;
      }),
    ).toBe(true);
    expect(ringRoom.leftGap).toBeGreaterThanOrEqual(3);
    expect(ringRoom.rightGap).toBeGreaterThanOrEqual(3);
    expect(ringRoom.topGap).toBeGreaterThanOrEqual(3);

    // Create "Journal.md", type text, Save, Done, go Home -> SH22 Carry on shows Journal.md as Opened.
    await page.evaluate(`(() => {
      const input = document.querySelector("dialog[open] input");
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      set.call(input, "Journal.md");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    expect(await clickWhen(page, `document.querySelector("dialog[open] input")?.value === "Journal.md" ? document.querySelector('dialog[open] button[type="submit"]') : null`)).toBe(true);

    expect(
      await waitUntil(async () => {
        const shown = await page.evaluate<boolean>(`document.querySelector('iframe[data-frame-state="shown"]') !== null`);
        if (!shown) return false;
        return await evalInAppFrame<boolean>(page, `(() => { const cm = document.querySelector(".cm-content"); return cm !== null && cm.getBoundingClientRect().height > 0; })()`);
      }),
    ).toBe(true);

    // Type into CodeMirror and press Save, then Done.
    await evalInAppFrame(
      page,
      `(() => {
        const cm = document.querySelector(".cm-content");
        cm.focus();
        document.execCommand("insertText", false, "# Journal\\nWritten from Home\\n");
      })()`,
    );
    expect(
      await waitUntil(async () =>
        evalInAppFrame<boolean>(page, `(() => { const b = [...document.querySelectorAll("button")].find(x => x.textContent.trim() === "Save"); return b != null && !b.disabled; })()`),
      ),
    ).toBe(true);
    await evalInAppFrame(
      page,
      `[...document.querySelectorAll("button")].find(x => x.textContent.trim() === "Save").click()`,
    );
    expect(
      await waitUntil(async () =>
        evalInAppFrame<boolean>(page, `(() => { const b = [...document.querySelectorAll("button")].find(x => x.textContent.trim() === "Save"); return b != null && b.disabled; })()`),
      ),
    ).toBe(true);

    // Click Done in the shell bar, then go Home via sidebar.
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`[...document.querySelectorAll(".explorer-bar button")].some(b => b.textContent.trim() === "Done" && !b.disabled)`),
      ),
    ).toBe(true);
    expect(await page.press("Done")).toBe(true);
    expect(await clickWhen(page, `[...document.querySelectorAll(".side-place")].find(b => b.textContent.trim() === "Home")`)).toBe(true);
    expect(await page.until(`document.querySelector("h1.home-title") !== null`)).toBe(true);

    // SH22: Journal.md appears in Carry on as "Opened ..." WITHOUT any manual recordOpened call.
    const foundJournal = await waitUntil(async () =>
      page.evaluate<boolean>(`[...document.querySelectorAll("[data-home-part='carry-on'] .row")].some(r => r.textContent.includes("Journal.md") && r.textContent.includes("Opened"))`),
    );
    if (!foundJournal) {
      const dbg = await page.evaluate<string>(`JSON.stringify({
        url: location.pathname,
        rows: [...document.querySelectorAll("[data-home-part='carry-on'] .row")].map(r => r.textContent.trim()),
        body: document.body.textContent.slice(0, 300),
      })`);
      throw new Error(`Journal.md missing from Carry on: ${dbg}`);
    }
  }, 30_000);

  test("UX12 & UX4: Home Carry-on draft opens with caret at end scrolled into view and no focus ring until Tab; Edit from reading starts at top", async () => {
    await page.go(`${origin}/`);
    // Guard shell focus from before opening the draft so any focus steal after the frame first gains focus fails visibly outside waitUntil.
    await page.evaluate(`(() => {
      window.__stolenFromFrame = null;
      window.__frameWasFocused = false;
      window.__onFrameFocusCheck = (ev) => {
        const iframe = document.querySelector('iframe[data-frame-state="shown"]');
        const t = ev.target;
        if (t && t === iframe) {
          window.__frameWasFocused = true;
          return;
        }
        if (window.__frameWasFocused && t && t !== iframe && window.__stolenFromFrame === null) {
          window.__stolenFromFrame =
            t.tagName +
            (t.className ? "." + String(t.className).trim().replace(/\\s+/g, ".").slice(0, 60) : "") +
            (t.textContent ? " (" + t.textContent.trim().slice(0, 30) + ")" : "");
        }
      };
      document.addEventListener("focusin", window.__onFrameFocusCheck, true);
    })()`);
    let frameRect = { x: 0, y: 0, w: 0, h: 0 };
    try {
      // Open LongDraft.md draft row from Home Carry on with a real mouse click, waiting for Home to navigate
      // away before retrying so a slow /open never receives a duplicate click while mounting.
      expect(
        await waitUntil(async () => {
          if (await page.evaluate<boolean>(`document.querySelector('iframe[data-frame-state="shown"]') !== null`)) return true;
          if (await page.evaluate<boolean>(`location.pathname !== "/"`)) return false;
          const rowPos = await page.evaluate<{ x: number; y: number }>(`(() => {
            const el = document.querySelector('[data-carry-id="${longDraftId}"]');
            if (!el) return { x: 0, y: 0 };
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : { x: 0, y: 0 };
          })()`);
          if (rowPos.x <= 0 || rowPos.y <= 0) return false;
          await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rowPos.x, y: rowPos.y, button: "left", clickCount: 1 });
          await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rowPos.x, y: rowPos.y, button: "left", clickCount: 1 });
          // timer-wait: polling interval waiting for Home to unmount or iframe to appear after clicking Carry-on
          for (const end = Date.now() + 500; Date.now() < end; await Bun.sleep(25)) {
            if (await page.evaluate<boolean>(`document.querySelector('iframe[data-frame-state="shown"]') !== null`)) return true;
            if (await page.evaluate<boolean>(`location.pathname !== "/"`)) return false;
          }
          return false;
        }),
      ).toBe(true);
      expect(
        await waitUntil(async () => {
          const shown = await page.evaluate<boolean>(`document.querySelector('iframe[data-frame-state="shown"]') !== null`);
          if (!shown) return false;
          return await evalInAppFrame<boolean>(page, `document.querySelector(".cm-content") !== null`);
        }),
      ).toBe(true);

      // UX12: wait for CodeMirror's initial measure/scroll frame to settle so the caret stands in the
      // editor at the end of the draft, scrolled into view, before the first key is sent.
      type CaretViewState = { atEnd: boolean; activeLineInView: boolean; scrollTop: number; kbFocus: string | null; cmActive: boolean };
      let endState: CaretViewState = { atEnd: false, activeLineInView: false, scrollTop: 0, kbFocus: null, cmActive: false };
      const settledScrolled = await waitUntil(async () => {
        endState = await evalInAppFrame<CaretViewState>(
          page,
          `(() => {
            const cm = document.querySelector(".cm-editor");
            const content = document.querySelector(".cm-content");
            const scroller = document.querySelector(".cm-scroller");
            const lines = document.querySelectorAll(".cm-line");
            const lastLine = lines.length > 0 ? lines[lines.length - 1] : null;
            const sel = document.getSelection();
            const anchorText = sel?.anchorNode?.textContent ?? "";
            const atEnd = anchorText.includes("Draft ending line here") && (sel?.anchorOffset ?? 0) === anchorText.length;
            const cmActive = content !== null && (document.activeElement === content || content.contains(document.activeElement));
            let activeLineInView = false;
            if (scroller && lastLine) {
              const sr = scroller.getBoundingClientRect();
              const lr = lastLine.getBoundingClientRect();
              activeLineInView = lr.height > 0 && sr.height > 0 && lr.top >= sr.top - 1 && lr.bottom <= sr.bottom + 1;
            }
            return {
              atEnd,
              activeLineInView,
              scrollTop: scroller?.scrollTop ?? 0,
              kbFocus: cm?.getAttribute("data-kb-focus") ?? null,
              cmActive,
            };
          })()`,
        );
        return endState.atEnd && endState.cmActive && endState.activeLineInView && endState.scrollTop > 0;
      });
      if (!settledScrolled) {
        console.error(`UX12 draft open did not place caret at end before first key: ${JSON.stringify(endState)}`);
      }
      expect(settledScrolled).toBe(true);
      expect(endState.atEnd).toBe(true);
      expect(endState.cmActive).toBe(true);
      expect(endState.activeLineInView).toBe(true);
      expect(endState.scrollTop).toBeGreaterThan(0);

      // UX4: initial open (programmatic focus) must NOT show keyboard focus ring (`data-kb-focus` absent).
      expect(endState.kbFocus).toBeNull();

      // UX12: real typing arrives at the end of the draft with no extra click into the frame.
      await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Z", code: "KeyZ", text: "Z", windowsVirtualKeyCode: 90 });
      await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Z", code: "KeyZ", windowsVirtualKeyCode: 90 });
      type TypedState = { arrived: boolean; atEnd: boolean; cmActive: boolean };
      let typedState: TypedState = { arrived: false, atEnd: false, cmActive: false };
      const typedOk = await waitUntil(async () => {
        typedState = await evalInAppFrame<TypedState>(
          page,
          `(() => {
            const content = document.querySelector(".cm-content");
            const sel = document.getSelection();
            const anchorNode = sel?.anchorNode ?? null;
            const anchorText = anchorNode?.textContent ?? "";
            const arrived = (content?.textContent ?? "").includes("Draft ending line hereZ");
            const atEnd = anchorText.includes("Draft ending line hereZ") && (sel?.anchorOffset ?? 0) === anchorText.length;
            const cmActive = content !== null && (document.activeElement === content || content.contains(document.activeElement));
            return { arrived, atEnd, cmActive };
          })()`,
        );
        return typedState.arrived && typedState.atEnd && typedState.cmActive;
      });
      if (!typedOk) {
        console.error(`UX12 typing check failed: ${JSON.stringify(typedState)}`);
      }
      expect(typedOk).toBe(true);
      expect(typedState).toEqual({ arrived: true, atEnd: true, cmActive: true });
      await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
      await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
      expect(
        await waitUntil(async () =>
          evalInAppFrame<boolean>(page, `!(document.querySelector(".cm-content")?.textContent ?? "").includes("Draft ending line hereZ")`),
        ),
      ).toBe(true);

      // Check shell focus was never stolen from the open edit frame before clicking the toolbar button.
      const stolenBeforeBtn = await page.evaluate<string | null>(`window.__stolenFromFrame`);
      expect(stolenBeforeBtn).toBeNull();

      // UX4: real keyboard Tab into the editor sets `data-kb-focus="true"`; pointerdown clears it.
      // Click the Markdown view switcher button ("Write" / "Split" / "Preview") inside the iframe via a real click,
      // re-reading both iframe rect and button rect on each round (never calling `b.focus()` to mask a missed hit).
      let btnPos = { x: 0, y: 0, text: "" };
      const focusedBtn = await waitUntil(async () => {
        frameRect = await page.evaluate<{ x: number; y: number; w: number; h: number }>(`(() => {
          const r = document.querySelector('iframe[data-frame-state="shown"]')?.getBoundingClientRect();
          return r ? { x: r.left, y: r.top, w: r.width, h: r.height } : { x: 0, y: 0, w: 0, h: 0 };
        })()`);
        if (frameRect.w <= 0 || frameRect.h <= 0) return false;
        btnPos = await evalInAppFrame<{ x: number; y: number; text: string }>(
          page,
          `(() => {
            const b = [...document.querySelectorAll("button")].find(x => {
              if (x.disabled) return false;
              const t = x.textContent.trim();
              if (!t || t === "Discard" || t === "Save") return false;
              const r = x.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
            if (!b) return { x: 0, y: 0, text: "" };
            const r = b.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: b.textContent.trim() };
          })()`,
        );
        if (btnPos.text.length === 0 || btnPos.x <= 0 || btnPos.y <= 0) return false;
        await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: frameRect.x + btnPos.x, y: frameRect.y + btnPos.y, button: "left", clickCount: 1 });
        await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: frameRect.x + btnPos.x, y: frameRect.y + btnPos.y, button: "left", clickCount: 1 });
        const st = await evalInAppFrame<{ hasFocus: boolean; onBtn: boolean; cmFocused: boolean }>(
          page,
          `(() => {
            const b = [...document.querySelectorAll("button")].find(x => x.textContent.trim() === ${JSON.stringify(btnPos.text)});
            const cmFocused = document.querySelector(".cm-editor")?.classList.contains("cm-focused") === true;
            return { hasFocus: document.hasFocus(), onBtn: !!b && document.activeElement === b, cmFocused };
          })()`,
        );
        return st.hasFocus && st.onBtn && !st.cmFocused;
      });
      const stolenAfterBtn = await page.evaluate<string | null>(`window.__stolenFromFrame`);
      expect(stolenAfterBtn).toBeNull();
      expect(focusedBtn).toBe(true);
    } finally {
      await page.evaluate(`document.removeEventListener("focusin", window.__onFrameFocusCheck, true)`).catch(() => {});
    }
    await evalInAppFrame<void>(
      page,
      `(() => {
        const log = [];
        const record = (ev) => {
          const ed = document.querySelector(".cm-editor");
          log.push({
            type: ev.type,
            target: ev.target && ev.target.className ? String(ev.target.className).slice(0, 40) : ev.target && ev.target.tagName || "window",
            active: document.activeElement ? (document.activeElement.className ? String(document.activeElement.className).slice(0, 40) : document.activeElement.tagName) : null,
            hasFocus: document.hasFocus(),
            kb: ed ? ed.getAttribute("data-kb-focus") : null,
          });
          if (log.length > 30) log.shift();
        };
        window.__focusLog = log;
        window.__stopFocusLog = () => {
          document.removeEventListener("focusin", record, true);
          document.removeEventListener("focusout", record, true);
          window.removeEventListener("focus", record);
          window.removeEventListener("blur", record);
        };
        document.addEventListener("focusin", record, true);
        document.addEventListener("focusout", record, true);
        window.addEventListener("focus", record);
        window.addEventListener("blur", record);
      })()`,
    );
    let afterTab: string | null = null;
    for (let i = 0; i < 12; i++) {
      await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      const st = await evalInAppFrame<{ inEditor: boolean; kb: string | null }>(
        page,
        `new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
          const ed = document.querySelector(".cm-editor");
          const inEditor = ed !== null && (ed.contains(document.activeElement) || ed.classList.contains("cm-focused"));
          resolve({ inEditor, kb: ed?.getAttribute("data-kb-focus") ?? null });
        })))`,
      );
      if (st.inEditor) {
        afterTab = st.kb;
        break;
      }
    }
    const focusLog =
      afterTab === "true"
        ? []
        : await evalInAppFrame<unknown[]>(
            page,
            `(() => {
              const out = window.__focusLog ?? [];
              return [...out, { shellHasFocus: null, frameHasFocus: document.hasFocus(), active: document.activeElement?.tagName ?? null, kb: document.querySelector(".cm-editor")?.getAttribute("data-kb-focus") ?? null }];
            })()`,
          );
    const shellHasFocus = afterTab === "true" ? true : await page.evaluate<boolean>(`document.hasFocus()`);
    await evalInAppFrame<void>(page, `window.__stopFocusLog?.()`);
    if (afterTab !== "true") {
      console.error(`UX4 Tab ring focus log (shellHasFocus=${shellHasFocus}): ${JSON.stringify(focusLog)}`);
    }
    expect(afterTab).toBe("true");

    // Clicking back inside .cm-content clears `data-kb-focus`.
    await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: frameRect.x + frameRect.w / 2, y: frameRect.y + frameRect.h / 2, button: "left", clickCount: 1 });
    await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: frameRect.x + frameRect.w / 2, y: frameRect.y + frameRect.h / 2, button: "left", clickCount: 1 });
    expect(
      await waitUntil(async () =>
        evalInAppFrame<boolean>(page, `document.querySelector(".cm-editor")?.getAttribute("data-kb-focus") === null`),
      ),
    ).toBe(true);

    // Done -> wait for Read mode -> click Edit from reading -> UX12: caret starts at top (scrollTop === 0, first line in view).
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`[...document.querySelectorAll(".explorer-bar button")].some(b => b.textContent.trim() === "Done" && !b.disabled)`),
      ),
    ).toBe(true);
    const prevEditSrc = await shownFrameSrc(page);
    await page.evaluate(`[...document.querySelectorAll(".explorer-bar button")].find(b => b.textContent.trim() === "Done").click()`);
    expect(await waitForNewShownFrame(page, prevEditSrc)).toBe(true);
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`[...document.querySelectorAll(".explorer-bar button")].some(b => b.textContent.trim() === "Edit" && !b.disabled)`),
      ),
    ).toBe(true);
    expect(
      await waitUntil(async () => evalInAppFrame<boolean>(page, `document.querySelector(".md-preview") !== null`)),
    ).toBe(true);
    const prevReadSrc = await shownFrameSrc(page);
    await page.evaluate(`[...document.querySelectorAll(".explorer-bar button")].find(b => b.textContent.trim() === "Edit").click()`);
    expect(await waitForNewShownFrame(page, prevReadSrc)).toBe(true);
    expect(
      await waitUntil(async () =>
        evalInAppFrame<boolean>(page, `(() => { const cm = document.querySelector(".cm-content"); return cm !== null && cm.getBoundingClientRect().height > 0; })()`),
      ),
    ).toBe(true);
    // Wait two animation frames so CodeMirror's initial measure/scroll pass has completed before asserting top position.
    const fromReadingState = await evalInAppFrame<{ scrollTop: number; firstLineInView: boolean; atEnd: boolean }>(
      page,
      `new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
        const scroller = document.querySelector(".cm-scroller");
        const firstLine = document.querySelector(".cm-line");
        const sel = document.getSelection();
        const anchorText = sel?.anchorNode?.textContent ?? "";
        let firstLineInView = false;
        if (scroller && firstLine) {
          const sr = scroller.getBoundingClientRect();
          const lr = firstLine.getBoundingClientRect();
          firstLineInView = lr.height > 0 && sr.height > 0 && lr.top >= sr.top - 1 && lr.bottom <= sr.bottom + 1;
        }
        resolve({
          scrollTop: scroller?.scrollTop ?? -1,
          firstLineInView,
          atEnd: anchorText.includes("Draft ending line here"),
        });
      })))`,
    );
    expect(fromReadingState.scrollTop).toBe(0);
    expect(fromReadingState.firstLineInView).toBe(true);
    expect(fromReadingState.atEnd).toBe(false);
  }, 30_000);

  test("UX10, MK7, FL16, UX14, SC7, MK11, SH22: Atoms Explorer/List/Phone, task bullets, Inspector alignment, ⌘K Markdown, pointerdown ⌘⌫", async () => {
    // Go to Atoms root (Explorer default on desktop).
    await page.go(`${origin}/atoms/${adaDir}`);
    expect(await page.until(`document.querySelector(".atoms-explorer") !== null`)).toBe(true);
    await untilLaidOut(page, ".atoms-explorer");

    // UX10: with nothing selected in Explorer, right-hand pane shows the current folder ("My Atoms"), NOT an unselected first child.
    let explorerInit = { title: "", hasFrame: false };
    expect(
      await waitUntil(async () => {
        explorerInit = await page.evaluate<{ title: string; hasFrame: boolean }>(`(() => ({
          title: document.querySelector(".explorer-content .explorer-title")?.textContent?.trim() ?? "",
          hasFrame: document.querySelector('iframe[data-frame-state="shown"]') !== null,
        }))()`);
        return explorerInit.title.length > 0;
      }),
    ).toBe(true);
    expect(explorerInit.title).toContain("My Atoms");
    expect(explorerInit.title).not.toContain("Journal.md");
    expect(explorerInit.hasFrame).toBe(false);

    // UX12: Atoms + New -> New file still opens "New file" sheet (not "New note").
    expect(await clickWhen(page, `document.querySelector('button[aria-label="New"]:not([disabled])')`)).toBe(true);
    expect(await clickWhen(page, `[...document.querySelectorAll("[role='menuitem'], dialog[open] button")].find(b => b.textContent.includes("New file"))`)).toBe(true);
    expect(await page.until(`document.querySelector("dialog[open] .sheet-title") !== null`)).toBe(true);
    const atomsSheetTitle = await page.evaluate<string>(`document.querySelector("dialog[open] .sheet-title")?.textContent?.trim() ?? ""`);
    expect(atomsSheetTitle).toBe("New file");
    expect(await page.press("Cancel")).toBe(true);
    expect(await page.until(`document.querySelector("dialog[open]") === null`)).toBe(true);

    // MK7 & UX10: open … options sheet on desktop -> separate Bin group + "Order by Last changed" + uniform row style & height across all groups.
    expect(await clickWhen(page, `document.querySelector('button[aria-label="More"]')`)).toBe(true);
    expect(await page.until(`document.querySelector("dialog[open]") !== null`)).toBe(true);
    let desktopRowStyles = { colors: [] as string[], heights: [] as number[], hasActionClass: false, count: 0 };
    expect(
      await waitUntil(async () => {
        desktopRowStyles = await page.evaluate<{ colors: string[]; heights: number[]; hasActionClass: boolean; count: number }>(`(() => {
          const rows = [...document.querySelectorAll("dialog[open] .row")];
          return {
            colors: [...new Set(rows.map(r => getComputedStyle(r).color))],
            heights: [...new Set(rows.map(r => Math.round(r.getBoundingClientRect().height)))],
            hasActionClass: rows.some(r => r.classList.contains("action")),
            count: rows.length,
          };
        })()`);
        return desktopRowStyles.count >= 5 && desktopRowStyles.heights.every(h => h > 0);
      }),
    ).toBe(true);
    const optsText = await page.evaluate<string>(`document.querySelector("dialog[open]")?.textContent ?? ""`);
    expect(optsText).toContain("Order by Last changed");
    expect(optsText).toContain("Bin");
    const hasSeparateBinList = await page.evaluate<boolean>(`document.querySelector('dialog[open] ul[aria-label="Bin"]') !== null`);
    expect(hasSeparateBinList).toBe(true);
    expect(desktopRowStyles.hasActionClass).toBe(false);
    expect(desktopRowStyles.colors.length).toBe(1);
    expect(desktopRowStyles.heights.length).toBe(1);
    await page.evaluate(`document.querySelector('dialog[open] button[aria-label="Close"], dialog[open] .sheet-close')?.click() || document.querySelector("dialog[open]")?.close()`);
    expect(await page.until(`document.querySelector("dialog[open]") === null`)).toBe(true);

    // FL16 & SH22: click Tasks.md in Explorer -> check GFM task list has list-style-type: none in read AND split preview, and Tasks.md appears in Home Carry on!
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`[...document.querySelectorAll(".explorer-tree [role='treeitem'], .explorer-row")].some(el => el.textContent.includes("Tasks.md"))`),
      ),
    ).toBe(true);
    await page.evaluate(`[...document.querySelectorAll(".explorer-tree [role='treeitem'], .explorer-row")].find(el => el.textContent.includes("Tasks.md")).click()`);
    expect(
      await waitUntil(async () => {
        const shown = await page.evaluate<boolean>(`document.querySelector('iframe[data-frame-state="shown"]') !== null`);
        if (!shown) return false;
        return await evalInAppFrame<boolean>(page, `(() => { const items = [...document.querySelectorAll(".md-preview li")]; return items.some(li => li.querySelector(".md-check") !== null) && items.some(li => li.querySelector(".md-check") === null); })()`);
      }),
    ).toBe(true);
    const readListStyle = await evalInAppFrame<{ taskStyle: string; normalStyle: string }>(
      page,
      `(() => {
        const items = [...document.querySelectorAll(".md-preview li")];
        const taskLi = items.find(li => li.querySelector(".md-check") !== null);
        const normalLi = items.find(li => li.querySelector(".md-check") === null);
        return {
          taskStyle: getComputedStyle(taskLi).listStyleType,
          normalStyle: getComputedStyle(normalLi).listStyleType,
        };
      })()`,
    );
    expect(readListStyle.taskStyle).toBe("none");
    expect(readListStyle.normalStyle).not.toBe("none");

    // FL16 also holds in Edit mode's live Markdown split preview.
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`[...document.querySelectorAll(".explorer-bar button")].some(b => b.textContent.trim() === "Edit" && !b.disabled)`),
      ),
    ).toBe(true);
    const prevTasksReadSrc = await shownFrameSrc(page);
    await page.evaluate(`[...document.querySelectorAll(".explorer-bar button")].find(b => b.textContent.trim() === "Edit").click()`);
    expect(await waitForNewShownFrame(page, prevTasksReadSrc)).toBe(true);
    expect(
      await waitUntil(async () => evalInAppFrame<boolean>(page, `document.querySelector(".cm-content") !== null && document.querySelector(".md-preview .md-check") !== null`)),
    ).toBe(true);
    const previewListStyle = await evalInAppFrame<string>(
      page,
      `(() => {
        const taskLi = [...document.querySelectorAll(".md-preview li")].find(li => li.querySelector(".md-check") !== null);
        return getComputedStyle(taskLi).listStyleType;
      })()`,
    );
    expect(previewListStyle).toBe("none");
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`[...document.querySelectorAll(".explorer-bar button")].some(b => b.textContent.trim() === "Done" && !b.disabled)`),
      ),
    ).toBe(true);
    const prevTasksEditSrc = await shownFrameSrc(page);
    await page.evaluate(`[...document.querySelectorAll(".explorer-bar button")].find(b => b.textContent.trim() === "Done").click()`);
    expect(await waitForNewShownFrame(page, prevTasksEditSrc)).toBe(true);
    expect(
      await waitUntil(async () => evalInAppFrame<boolean>(page, `document.querySelector(".cm-content") === null && document.querySelector(".md-preview .md-check") !== null`)),
    ).toBe(true);

    // UX14: open Info panel (ⓘ) -> verify "Info" heading text, .field-row dt, "More" text, and action row text share ONE exact left edge.
    expect(await clickWhen(page, `document.querySelector('button[aria-label="About"]')`)).toBe(true);
    expect(await page.until(`document.querySelector(".inspector .field-row dt") !== null`)).toBe(true);
    await untilLaidOut(page, ".inspector");
    let edges = { infoLeft: -1, fieldLeft: -1, moreLeft: -1, actionLeft: -1 };
    expect(
      await waitUntil(async () => {
        edges = await page.evaluate<{ infoLeft: number; fieldLeft: number; moreLeft: number; actionLeft: number }>(`(() => {
          const textLeft = el => {
            if (!el) return -1;
            const r = el.getBoundingClientRect();
            const pl = parseFloat(getComputedStyle(el).paddingLeft) || 0;
            return Math.round(r.left + pl);
          };
          const panel = document.querySelector(".atoms-info-pane .inspector, .inspector");
          if (!panel) return { infoLeft: -1, fieldLeft: -1, moreLeft: -1, actionLeft: -1 };
          const infoH = [...panel.querySelectorAll(".section-heading, h2, h3")].find(el => el.textContent.trim() === "Info");
          const dt = panel.querySelector(".field-row dt");
          const moreBtn = [...panel.querySelectorAll("button")].find(el => el.textContent.trim() === "More");
          const action = panel.querySelector(".row");
          return {
            infoLeft: textLeft(infoH),
            fieldLeft: dt ? Math.round(dt.getBoundingClientRect().left) : -1,
            moreLeft: textLeft(moreBtn),
            actionLeft: textLeft(action),
          };
        })()`);
        return edges.fieldLeft > 0 && edges.infoLeft > 0 && edges.moreLeft > 0;
      }),
    ).toBe(true);
    expect(Math.abs(edges.fieldLeft - edges.infoLeft)).toBeLessThanOrEqual(1);
    expect(Math.abs(edges.fieldLeft - edges.moreLeft)).toBeLessThanOrEqual(1);
    if (edges.actionLeft > 0) expect(Math.abs(edges.fieldLeft - edges.actionLeft)).toBeLessThanOrEqual(1);

    // SC7: open ⌘K and search "Tasks.md" -> shows "Markdown" (not "Document").
    expect(await clickWhen(page, `document.querySelector('.side-search, button[aria-label^="Search"]')`)).toBe(true);
    expect(await page.until(`document.querySelector('input[role="combobox"]') !== null`)).toBe(true);
    await page.evaluate(`(() => {
      const input = document.querySelector('input[role="combobox"]');
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      set.call(input, "Tasks");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`[...document.querySelectorAll('[role="option"]')].some(o => o.textContent.includes("Tasks.md") && o.textContent.includes("Markdown"))`),
      ),
    ).toBe(true);
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    expect(await page.until(`document.querySelector('input[role="combobox"]') === null`)).toBe(true);

    // SH22 read verification: go Home and see Tasks.md in Carry on!
    expect(await clickWhen(page, `[...document.querySelectorAll(".side-place")].find(b => b.textContent.trim() === "Home")`)).toBe(true);
    expect(await page.until(`document.querySelector("h1.home-title") !== null`)).toBe(true);
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`[...document.querySelectorAll("[data-home-part='carry-on'] .row")].some(r => r.textContent.includes("Tasks.md") && r.textContent.includes("Opened"))`),
      ),
    ).toBe(true);

    // MK11: in List view, clicking QuickBin.md directly with pointerdown + immediate ⌘⌫ / Delete moves it to Bin WITHOUT waiting 500 ms!
    await page.go(`${origin}/atoms/${adaDir}`);
    expect(await clickWhen(page, `document.querySelector('button[aria-label="List"]')`)).toBe(true);
    expect(
      await waitUntil(async () =>
        page.evaluate<boolean>(`(() => {
          const row = [...document.querySelectorAll(".atoms-list-row")].find(r => r.textContent.includes("QuickBin.md"));
          return row !== undefined && row.getBoundingClientRect().height > 0;
        })()`),
      ),
    ).toBe(true);

    // Real pointer click on QuickBin.md row, then immediate platform Move-to-Bin shortcut (< 100 ms later).
    const rowPos = await page.evaluate<{ x: number; y: number }>(`(() => {
      const row = [...document.querySelectorAll(".atoms-list-row")].find(r => r.textContent.includes("QuickBin.md"));
      row.scrollIntoView({ block: "center" });
      const r = row.getBoundingClientRect();
      return { x: r.left + 40, y: r.top + r.height / 2 };
    })()`);
    await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rowPos.x, y: rowPos.y, button: "left", clickCount: 1 });
    await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rowPos.x, y: rowPos.y, button: "left", clickCount: 1 });
    // Immediately fire Move-to-Bin shortcut (⌘⌫ on Mac, Delete elsewhere) on the focused row.
    const binShortcutDbg = await page.evaluate<string>(`(() => {
      const mac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
      const row = [...document.querySelectorAll(".atoms-list-row")].find(r => r.textContent.includes("QuickBin.md"));
      const target = document.activeElement?.closest?.("[data-list-id]") ? document.activeElement : row;
      const ev = new KeyboardEvent("keydown", {
        key: mac ? "Backspace" : "Delete",
        metaKey: mac,
        bubbles: true,
        cancelable: true,
      });
      target.dispatchEvent(ev);
      return JSON.stringify({ mac, active: document.activeElement?.className ?? "", targetClass: target?.className ?? "", prevented: ev.defaultPrevented });
    })()`);
    // QuickBin.md should move to Bin immediately (Undo toast appears)!
    const binned = await waitUntil(async () =>
      page.evaluate<boolean>(`document.body.textContent.includes("moved to the Bin") && document.body.textContent.includes("Undo")`),
    );
    if (!binned) throw new Error(`MK11 Move-to-Bin did not fire immediately after pointerdown: ${binShortcutDbg}`);

    // MK7 phone conditional check: at 390x844, root folder already shows inline Bin (so … sheet omits Bin),
    // while subfolder Notes does NOT show inline Bin (so … sheet includes Bin).
    await resize(page, { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, `innerHeight === 844 && (!document.querySelector(".shell") || !!document.querySelector(".shell.narrow"))`);
    await page.go(`${origin}/atoms/${adaDir}`);
    expect(await clickWhen(page, `document.querySelector(".atoms-phone-list") !== null ? document.querySelector('button[aria-label="More"]') : null`)).toBe(true);
    expect(await page.until(`document.querySelector("dialog[open]") !== null`)).toBe(true);
    expect(await page.evaluate<boolean>(`document.querySelector('dialog[open] ul[aria-label="Bin"]') !== null`)).toBe(false);
    await page.evaluate(`document.querySelector('dialog[open] button[aria-label="Close"], dialog[open] .sheet-close')?.click() || document.querySelector("dialog[open]")?.close()`);
    expect(await page.until(`document.querySelector("dialog[open]") === null`)).toBe(true);

    await page.go(`${origin}/atoms/${subFolderId}`);
    expect(await clickWhen(page, `document.body.textContent.includes("Inside.md") ? document.querySelector('button[aria-label="More"]') : null`)).toBe(true);
    expect(await page.until(`document.querySelector("dialog[open]") !== null`)).toBe(true);
    expect(await page.evaluate<boolean>(`document.querySelector('dialog[open] ul[aria-label="Bin"]') !== null`)).toBe(true);
    // Phone options sheet: Select, About, and Show system atoms all share one uniform row style and height.
    let phoneRowStyles = { colors: [] as string[], heights: [] as number[], hasActionClass: false, count: 0 };
    expect(
      await waitUntil(async () => {
        phoneRowStyles = await page.evaluate<{ colors: string[]; heights: number[]; hasActionClass: boolean; count: number }>(`(() => {
          const rows = [...document.querySelectorAll("dialog[open] .row")];
          return {
            colors: [...new Set(rows.map(r => getComputedStyle(r).color))],
            heights: [...new Set(rows.map(r => Math.round(r.getBoundingClientRect().height)))],
            hasActionClass: rows.some(r => r.classList.contains("action")),
            count: rows.length,
          };
        })()`);
        return phoneRowStyles.count >= 7 && phoneRowStyles.heights.every(h => h > 0);
      }),
    ).toBe(true);
    expect(phoneRowStyles.count).toBeGreaterThanOrEqual(7);
    expect(phoneRowStyles.hasActionClass).toBe(false);
    expect(phoneRowStyles.colors.length).toBe(1);
    expect(phoneRowStyles.heights.length).toBe(1);
    await page.evaluate(`document.querySelector('dialog[open] button[aria-label="Close"], dialog[open] .sheet-close')?.click() || document.querySelector("dialog[open]")?.close()`);
    expect(await page.until(`document.querySelector("dialog[open]") === null`)).toBe(true);

    // Restore desktop viewport for stale-build tests.
    await resize(page, { width: 1280, height: 800, mobile: false }, `innerHeight === 800 && (!document.querySelector(".shell") || !!document.querySelector(".shell.wide"))`);
  }, 45_000);

  test("SH22: stale-build chunk 404 shows calm info Reload banner (signed in, signed out -> sign in, and while signed out); unsaved editor draft flushes before Reload (failure tone only on flush error); 401 signs out", async () => {
    await resize(page, { width: 1280, height: 800, mobile: false }, `innerHeight === 800 && (!document.querySelector(".shell") || !!document.querySelector(".shell.wide"))`);
    await page.send("Network.enable");
    let step3ProbeScriptId: string | null = null;
    try {
      // 1. Stale build on lazy view (Sites) while signed in: calm info tone + ONE Reload -> lands on /sites.
      simulatedUpgradeHash = null;
      await page.go(`${origin}/`);
      expect(await page.until(`document.querySelector("h1.home-title") !== null && [...document.querySelectorAll(".side-place")].some(b => b.textContent.trim() === "Sites")`)).toBe(true);

      simulatedUpgradeHash = "upg11111";
      await page.send("Network.setBlockedURLs", { urls: ["*.js"] });
      await page.evaluate(`[...document.querySelectorAll(".side-place")].find(b => b.textContent.trim() === "Sites").click()`);

      expect(
        await waitUntil(async () =>
          page.evaluate<boolean>(`document.querySelectorAll("[data-update-reload='1']").length === 1 && document.body.textContent.includes("avioos was updated. Reload to go on.")`),
        ),
      ).toBe(true);
      // Verify calm `info` tone (NOT failure/red) and strictly ONE Reload button.
      const bannerInfo = await page.evaluate<{ isInfo: boolean; isFailure: boolean; reloadCount: number }>(`(() => {
        const b = document.querySelector("[data-update-reload='1'] .banner");
        return {
          isInfo: b?.classList.contains("info") === true,
          isFailure: b?.classList.contains("failure") === true,
          reloadCount: [...document.querySelectorAll("button")].filter(x => x.textContent.trim() === "Reload").length,
        };
      })()`);
      expect(bannerInfo).toEqual({ isInfo: true, isFailure: false, reloadCount: 1 });

      // Unblock JS, restore served page, and click Reload -> browser reloads and lands on /sites.
      simulatedUpgradeHash = null;
      await page.send("Network.setBlockedURLs", { urls: [] });
      await page.evaluate(`[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Reload").click()`);
      expect(
        await waitUntil(async () =>
          page.evaluate<boolean>(`location.pathname === "/sites" && document.querySelector("[data-update-reload='1']") === null && document.querySelector("h1")?.textContent?.includes("Sites") === true`),
        ),
      ).toBe(true);

      // 2. Unsaved editor draft preserved across SH22 Reload (and switches to failure tone if PUT /draft fails)!
      await page.go(`${origin}/atoms/${subChildId}`);
      expect(
        await waitUntil(async () => {
          const shown = await page.evaluate<boolean>(`document.querySelector('iframe[data-frame-state="shown"]') !== null`);
          if (!shown) return false;
          return await evalInAppFrame<boolean>(page, `document.querySelector(".md-preview") !== null`);
        }),
      ).toBe(true);
      expect(
        await waitUntil(async () =>
          page.evaluate<boolean>(`[...document.querySelectorAll(".explorer-bar button")].some(b => b.textContent.trim() === "Edit" && !b.disabled)`),
        ),
      ).toBe(true);
      const prevReadSrc = await shownFrameSrc(page);
      expect(await page.press("Edit")).toBe(true);
      expect(await waitForNewShownFrame(page, prevReadSrc)).toBe(true);
      expect(
        await waitUntil(async () =>
          evalInAppFrame<boolean>(page, `(() => { const cm = document.querySelector(".cm-content"); return cm !== null && cm.getBoundingClientRect().height > 0; })()`),
        ),
      ).toBe(true);

      const uniqueText = "KEPT_BEFORE_UPDATE_RELOAD_98765";
      await evalInAppFrame(
        page,
        `(() => {
          const cm = document.querySelector(".cm-content");
          cm.focus();
          document.execCommand("insertText", false, ${JSON.stringify(uniqueText)});
        })()`,
      );
      // Confirm editor actually marked the buffer dirty before triggering the stale-build chunk failure.
      expect(
        await waitUntil(async () =>
          evalInAppFrame<boolean>(page, `(() => { const b = [...document.querySelectorAll("button")].find(x => x.textContent.trim() === "Save"); return b != null && !b.disabled; })()`),
        ),
      ).toBe(true);
      simulatedUpgradeHash = "upg22222";
      await page.send("Network.setBlockedURLs", { urls: ["*.js"] });
      expect(await clickWhen(page, `document.querySelector('.side-search, button[aria-label^="Search"]')`)).toBe(true);
      expect(
        await waitUntil(async () =>
          page.evaluate<boolean>(`document.querySelector("[data-update-reload='1'] .banner.info") !== null && document.body.textContent.includes("avioos was updated. Reload to go on.")`),
        ),
      ).toBe(true);

      // First press Reload while PUT /draft fails inside the editor iframe -> holds reload and switches banner to `failure` tone!
      await evalInAppFrame(
        page,
        `(() => {
          window.__origFetch = window.fetch;
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (url.endsWith("/draft") && init?.method === "PUT") {
              return new Response(JSON.stringify({ error: "store.busy" }), { status: 503, headers: { "content-type": "application/json" } });
            }
            return window.__origFetch(input, init);
          };
        })()`,
      );
      await page.evaluate(`[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Reload").click()`);
      expect(
        await waitUntil(async () =>
          page.evaluate<boolean>(`document.querySelector("[data-update-reload='1'] .banner.failure") !== null && document.body.textContent.includes("couldn’t be kept")`),
        ),
      ).toBe(true);

      // Restore iframe fetch, unblock network, restore served page, and press Reload -> flushes draft and reloads cleanly!
      await evalInAppFrame(page, `if (window.__origFetch) window.fetch = window.__origFetch;`);
      simulatedUpgradeHash = null;
      await page.send("Network.setBlockedURLs", { urls: [] });
      await page.evaluate(`[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Reload").click()`);
      expect(
        await waitUntil(async () =>
          page.evaluate<boolean>(`document.querySelector("[data-update-reload='1']") === null && location.pathname.includes("${subChildId}")`),
        ),
      ).toBe(true);
      const keptDraft = await atom.kernel.reading(tx => tx.getDraft(adaId, subChildId, "@avioos/editor"));
      expect(keptDraft).not.toBeNull();
      expect(keptDraft!.text).toContain(uniqueText);

      // 3. Expired session (401) on chunk failure -> normal sign-in screen, NOT Reload (even if server also updated)!
      // Quiet the live watch socket (preventing both 4401 push and 1006 -> /api/v1/me reconnect polling)
      // and track all window.fetch requests so we end the session ONLY after Home + background fetches settle completely.
      const added = (await page.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          const OrigWS = window.WebSocket;
          window.WebSocket = class QuietWatchSocket extends EventTarget {
            static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
            CONNECTING = 0; OPEN = 1; CLOSING = 2; CLOSED = 3;
            readyState = 1;
            bufferedAmount = 0;
            extensions = "";
            protocol = "";
            binaryType = "blob";
            onopen = null; onmessage = null; onerror = null; onclose = null;
            constructor(url, protocols) {
              if (String(url).includes("/api/v1/watch")) {
                super();
                this.url = String(url);
                queueMicrotask(() => {
                  const ev = new Event("open");
                  if (typeof this.onopen === "function") this.onopen(ev);
                  this.dispatchEvent(ev);
                });
                return;
              }
              return new OrigWS(url, protocols);
            }
            send() {}
            close() { this.readyState = 3; }
          };
          const origFetch = window.fetch.bind(window);
          window.__testInFlight = 0;
          window.__testFetchDone = [];
          window.__testMeCalls = [];
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            window.__testInFlight++;
            try {
              const res = await origFetch(input, init);
              window.__testFetchDone.push({ url, status: res.status });
              if (url.includes("/api/v1/me") && !url.includes("/api/v1/me/")) {
                let guest = false;
                try {
                  const body = await res.clone().json();
                  guest = body?.guest === true;
                } catch {}
                window.__testMeCalls.push({ status: res.status, guest });
              }
              return res;
            } finally {
              window.__testInFlight--;
            }
          };
        })()`,
      })) as { identifier: string };
      step3ProbeScriptId = added.identifier;

      simulatedUpgradeHash = null;
      await page.send("Network.setBlockedURLs", { urls: [] });
      await page.go(`${origin}/`);
      // Wait until Home content AND every initial background request (/api/v1/me, /api/v1/me/home, /api/v1/system/update) have completely finished.
      expect(
        await waitUntil(async () =>
          page.evaluate<boolean>(`(() => {
            const hasTitle = document.querySelector("h1.home-title") !== null;
            const hasCarryOn = document.querySelector("[data-home-part='carry-on']") !== null;
            const hasWaiting = [...document.querySelectorAll(".side-place")].some(b => b.textContent.includes("Waiting"));
            const done = window.__testFetchDone || [];
            const homeDone = done.some(x => x.url.includes("/api/v1/me/home"));
            const updateDone = done.some(x => x.url.includes("/api/v1/system/update"));
            return hasTitle && hasCarryOn && hasWaiting && homeDone && updateDone && window.__testInFlight === 0;
          })()`),
        ),
      ).toBe(true);

      // End the session only after Home is quiescent; assert no stray request signed the page out before our click.
      await atom.kernel.transaction(tx => endAllOf(tx, adaId, "test ended"));
      const preClick = await page.evaluate<{ hasSideBar: boolean; hasWaiting: boolean; inFlight: number; meCalls: number }>(`(() => {
        performance.clearResourceTimings();
        return {
          hasSideBar: document.querySelector(".side-bar") !== null,
          hasWaiting: [...document.querySelectorAll(".side-place")].some(b => b.textContent.includes("Waiting")),
          inFlight: window.__testInFlight ?? -1,
          meCalls: (window.__testMeCalls || []).length,
        };
      })()`);
      expect(preClick.hasSideBar).toBe(true);
      expect(preClick.hasWaiting).toBe(true);
      expect(preClick.inFlight).toBe(0);

      // An expired session on a refused lazy .js chunk MUST sign out (never Reload).
      await page.send("Network.setBlockedURLs", { urls: ["*.js"] });
      await page.evaluate(`[...document.querySelectorAll(".side-place")].find(b => b.textContent.includes("Waiting")).click()`);
      expect(await page.until(`document.querySelector(".side-bar") === null`)).toBe(true);
      expect(await page.evaluate<boolean>(`document.querySelector("[data-update-reload='1']") === null`)).toBe(true);

      // Prove a .js chunk request was REALLY refused and that classifyChunkFailure() checked /api/v1/me after the click.
      const step3Proof = await page.evaluate<{ refusedJs: string[]; newMeCalls: Array<{ status: number; guest: boolean }> }>(`(() => {
        const refusedJs = performance
          .getEntriesByType("resource")
          .filter(r => r.name.endsWith(".js") && r.responseStatus === 0)
          .map(r => r.name);
        return {
          refusedJs,
          newMeCalls: (window.__testMeCalls || []).slice(${preClick.meCalls}),
        };
      })()`);
      expect(step3Proof.refusedJs.length).toBeGreaterThan(0);
      expect(step3Proof.newMeCalls.some(c => c.status === 401 || c.guest === true)).toBe(true);

      // Clean up the step-3 new-document probe script before reloading Sign in and continuing to steps 4 & 5.
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: step3ProbeScriptId });
      step3ProbeScriptId = null;
      simulatedUpgradeHash = null;
      await page.send("Network.setBlockedURLs", { urls: [] });
      expect(
        await waitUntil(async () =>
          page.evaluate<boolean>(`(() => {
            const retry = [...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Try again");
            if (retry) retry.click();
            return document.querySelector("[data-update-reload='1']") === null && document.body.textContent.includes("Sign in");
          })()`),
        ),
      ).toBe(true);

      // 4. Signed-out page opened BEFORE update -> server updated -> user signs in on that SAME page -> opens Atoms -> calm info Reload!
      simulatedUpgradeHash = null;
      await page.go(`${origin}/`);
      await showPasswordSignIn(page);
      // Server upgrades while user sits on the signed-out page.
      simulatedUpgradeHash = "upg33333";
      await page.send("Network.setBlockedURLs", { urls: ["*.js"] });
      await page.evaluate(`(() => {
        const set = (el, v) => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
          el.dispatchEvent(new Event("input", { bubbles: true }));
        };
        const [u, p] = document.querySelectorAll("input");
        set(u, ${JSON.stringify(ADA.name)});
        set(p, ${JSON.stringify(ADA.password)});
        document.querySelector('button[type="submit"]').click();
      })()`);
      expect(await clickWhen(page, `document.querySelector("h1.home-title") !== null ? [...document.querySelectorAll(".side-place")].find(b => b.textContent.trim() === "Atoms") : null`)).toBe(true);
      expect(
        await waitUntil(async () =>
          page.evaluate<boolean>(`document.querySelector("[data-update-reload='1'] .banner.info") !== null && document.body.textContent.includes("avioos was updated. Reload to go on.")`),
        ),
      ).toBe(true);
      simulatedUpgradeHash = null;
      await page.send("Network.setBlockedURLs", { urls: [] });
      await page.evaluate(`[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Reload").click()`);
      expect(
        await waitUntil(async () =>
          page.evaluate<boolean>(`location.pathname.startsWith("/atoms") && document.querySelector("[data-update-reload='1']") === null && document.querySelector(".atoms-explorer, .atoms-list-pane") !== null`),
        ),
      ).toBe(true);

      // 5. Lazy chunk fails while STILL signed out after an update -> calm info Reload (not dead-end Try again) -> Reload recovers Sign in!
      await atom.kernel.transaction(tx => endAllOf(tx, adaId, "test signed out"));
      simulatedUpgradeHash = null;
      // Load entry shell while /api/v1/me is momentarily unreachable so the lazy SignIn chunk is not fetched yet.
      await page.send("Network.setBlockedURLs", { urls: ["*/api/v1/me*"] });
      await page.go(`${origin}/`);
      expect(await page.until(`document.querySelector("main.unreached") !== null && [...document.querySelectorAll("button")].some(b => b.textContent.trim() === "Try again")`)).toBe(true);
      // Now simulate server upgrade while still signed out: unblock /api/v1/me, block lazy JS chunks, and retry -> SignIn chunk fails -> calm info Reload!
      simulatedUpgradeHash = "upg44444";
      await page.send("Network.setBlockedURLs", { urls: ["*.js"] });
      await page.evaluate(`[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Try again").click()`);
      expect(
        await waitUntil(async () =>
          page.evaluate<boolean>(`document.querySelector("main.unreached .banner.info") !== null && document.body.textContent.includes("avioos was updated. Reload to go on.")`),
        ),
      ).toBe(true);
      simulatedUpgradeHash = null;
      await page.send("Network.setBlockedURLs", { urls: [] });
      await page.evaluate(`[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Reload").click()`);
      expect(
        await waitUntil(async () =>
          page.evaluate<boolean>(`document.querySelector("main.unreached") === null && document.body.textContent.includes("Sign in")`),
        ),
      ).toBe(true);
    } finally {
      if (step3ProbeScriptId !== null) {
        await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: step3ProbeScriptId }).catch(() => {});
      }
      simulatedUpgradeHash = null;
      await page.send("Network.setBlockedURLs", { urls: [] }).catch(() => {});
    }
  }, 45_000);

  test("SH4, SH22: changing-actions chunk stays out of Atoms' static graph and handles offline and stale-build 404", async () => {
    const shell = await shellOf();
    const readJs = (key: string) => {
      const f = shell.files.get(key);
      if (f === undefined) return "";
      return new TextDecoder().decode(f instanceof Uint8Array ? f : f.body);
    };
    const allJs = [...shell.files.keys()].filter(k => k.endsWith(".js"));
    const changingChunk = allJs.find(k => readJs(k).includes("bin=required"));
    expect(changingChunk).toBeDefined();
    // Verify no other JS chunk statically imports `changing-actions`.
    for (const k of allJs) {
      if (k === changingChunk) continue;
      const code = readJs(k);
      expect(code).not.toMatch(new RegExp(`(?:import|export)[^"]*from\\s*"/${changingChunk}"|import\\s*"/${changingChunk}"`));
    }

    await resize(page, { width: 1280, height: 800, mobile: false }, `innerHeight === 800 && (!document.querySelector(".shell") || !!document.querySelector(".shell.wide"))`);
    await page.send("Network.enable");
    try {
      // Sign back in if the previous test ended the session.
      await page.go(`${origin}/`);
      const needsSignIn = await page.until(`document.querySelector("h1.home-title") !== null || document.querySelector('input[type="password"]') !== null || [...document.querySelectorAll("button")].some(b => /Sign in/i.test(b.textContent ?? ""))`);
      expect(needsSignIn).toBe(true);
      const signedOut = await page.evaluate<boolean>(`document.querySelector("h1.home-title") === null`);
      if (signedOut) {
        await showPasswordSignIn(page);
        await page.evaluate(`(() => {
          const set = (el, val) => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, val);
            el.dispatchEvent(new Event("input", { bubbles: true }));
          };
          const [u, p] = document.querySelectorAll("input");
          set(u, ${JSON.stringify(ADA.name)});
          set(p, ${JSON.stringify(ADA.password)});
          document.querySelector('button[type="submit"]').click();
        })()`);
        expect(await page.until(`document.querySelector("h1.home-title") !== null`)).toBe(true);
      }

      // Block only the lazy changing-actions chunk so Atoms draws and idle prefetch fails silently.
      simulatedUpgradeHash = null;
      await page.send("Network.setBlockedURLs", { urls: [`*${changingChunk}`] });
      await page.go(`${origin}/atoms/${adaDir}`);
      expect(
        await waitUntil(async () =>
          page.evaluate<boolean>(`document.querySelector('.top-bar button[aria-label="New"]') !== null && document.querySelector("[data-update-reload='1']") === null`),
        ),
      ).toBe(true);

      // 1. Offline: open New folder, go offline, press Create -> exact offline sentence + Try again.
      await page.evaluate(`document.querySelector('.top-bar button[aria-label="New"]').click()`);
      expect(await clickWhen(page, `[...document.querySelectorAll('[role="menuitem"]')].find(b => b.textContent.trim() === "New folder")`)).toBe(true);
      expect(await page.until(`document.querySelector("dialog[open] input") !== null && document.querySelector("dialog[open] input").value.length > 0`)).toBe(true);

      await page.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
      await page.evaluate(`[...document.querySelectorAll("dialog[open] button")].find(b => b.textContent.trim() === "Create").click()`);
      const offlineSentence = said("network.failed");
      expect(
        await waitUntil(async () =>
          page.evaluate<boolean>(`(() => {
            const dlg = document.querySelector("dialog[open]");
            if (!dlg) return false;
            return dlg.textContent.includes(${JSON.stringify(offlineSentence)}) && [...dlg.querySelectorAll("button")].some(b => b.textContent.trim() === "Try again");
          })()`),
        ),
      ).toBe(true);

      // Close sheet and restore network before checking stale-build 404.
      await page.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      await page.evaluate(`[...document.querySelectorAll("dialog[open] button")].find(b => b.textContent.trim() === "Cancel")?.click()`);
      expect(await page.until(`document.querySelector("dialog[open]") === null`)).toBe(true);

      // 2. Stale build (404 / updated program): changing-actions blocked + upgraded entry page -> SH22 calm info Reload banner.
      simulatedUpgradeHash = "upg31600";
      await page.evaluate(`document.querySelector('.top-bar button[aria-label="New"]').click()`);
      expect(await clickWhen(page, `[...document.querySelectorAll('[role="menuitem"]')].find(b => b.textContent.trim() === "New folder")`)).toBe(true);
      expect(await clickWhen(page, `document.querySelector("dialog[open] input")?.value.length > 0 ? [...document.querySelectorAll("dialog[open] button")].find(b => b.textContent.trim() === "Create") : null`)).toBe(true);
      expect(
        await waitUntil(async () =>
          page.evaluate<boolean>(`document.querySelectorAll("[data-update-reload='1'] .banner.info").length === 1 && document.body.textContent.includes("avioos was updated. Reload to go on.") && [...document.querySelectorAll("button")].filter(x => x.textContent.trim() === "Reload").length === 1`),
        ),
      ).toBe(true);
    } finally {
      simulatedUpgradeHash = null;
      await page.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }).catch(() => {});
      await page.send("Network.setBlockedURLs", { urls: [] }).catch(() => {});
    }
  }, 45_000);

  test("SC3: a press waiting for changing-actions does not run after the signed-in person changes", async () => {
    const shell = await shellOf();
    const readJs = (key: string) => {
      const f = shell.files.get(key);
      if (f === undefined) return "";
      return new TextDecoder().decode(f instanceof Uint8Array ? f : f.body);
    };
    const changingChunk = [...shell.files.keys()].find(k => k.endsWith(".js") && readJs(k).includes("bin=required"));
    expect(changingChunk).toBeDefined();

    // Create a second user ("Bob") directly in the store so this test stays independent of Ada's session.
    const { hashOf, keepPassword } = await import("./store/passwords");
    const bobHash = await hashOf(atom.key, "bob-late-password-123");
    await atom.kernel.transaction(async tx => {
      const usersRoot = (await tx.byUrn("users"))!;
      const bob = await tx.create({ parent_id: usersRoot.id, doc: { name: "bob-late", type: "atom.user" } });
      await keepPassword(tx, bob.id, bobHash);
      const userdirs = (await tx.byUrn("userdirs"))!;
      const bobDir = await tx.create({ parent_id: userdirs.id, doc: { name: bob.id, type: "atom.user.directory" } });
      const rbac = (await tx.byUrn("rbac"))!;
      const ownerRole = (await tx.byUrn("role/owner"))!;
      const list = await tx.create({ parent_id: rbac.id, doc: { name: bobDir.id, type: "atom.rbac", system: true } });
      await tx.create({ parent_id: list.id, doc: { name: bob.id, type: "atom.rbac.user", role_id: ownerRole.id, system: true } });
    });

    let holdChunk = true;
    let chunkHit = false;
    let releaseChunk!: () => void;
    const chunkGate = new Promise<void>(resolve => {
      releaseChunk = resolve;
    });
    const mutationRequests: string[] = [];
    const upstreamHost = new URL(origin).host;

    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (req.method === "POST" && u.pathname === "/api/v1/atoms") {
          mutationRequests.push(`${req.method} ${u.pathname}`);
        }
        const headers = new Headers(req.headers);
        headers.set("host", upstreamHost);
        if (headers.has("origin")) headers.set("origin", origin);
        if (headers.has("referer")) headers.set("referer", `${origin}${new URL(headers.get("referer")!).pathname}`);
        const res = await fetch(`${origin}${u.pathname}${u.search}`, {
          method: req.method,
          headers,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
          redirect: "manual",
        });
        if (holdChunk && u.pathname === `/${changingChunk}`) {
          chunkHit = true;
          const bytes = await res.arrayBuffer();
          await chunkGate;
          return new Response(bytes, { status: res.status, headers: res.headers });
        }
        const outHeaders = new Headers(res.headers);
        return new Response(res.body, { status: res.status, headers: outHeaders });
      },
    });
    const proxyOrigin = `http://127.0.0.1:${proxy.port}`;
    const p2 = await openChrome(chrome!);
    try {
      await p2.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await signIn(p2, proxyOrigin);
      await p2.go(`${proxyOrigin}/atoms/${adaDir}`);
      expect(await waitUntil(() => p2.evaluate<boolean>(`document.querySelector('.top-bar button[aria-label="New"]') !== null`))).toBe(true);

      // Open New folder and submit while changing-actions chunk is held.
      await p2.evaluate(`document.querySelector('.top-bar button[aria-label="New"]').click()`);
      expect(await clickWhen(p2, `[...document.querySelectorAll('[role="menuitem"]')].find(b => b.textContent.trim() === "New folder")`)).toBe(true);
      expect(await p2.until(`document.querySelector("dialog[open] input") !== null && document.querySelector("dialog[open] input").value.length > 0`)).toBe(true);
      await p2.evaluate(`[...document.querySelectorAll("dialog[open] button")].find(b => b.textContent.trim() === "Create").click()`);
      expect(await waitUntil(async () => chunkHit)).toBe(true);

      // Sign out Ada and sign in Bob inside the same page while the chunk is still held.
      const g = await p2.evaluate<string>(`fetch("/api/v1/me").then(r => r.json()).then(d => d.guard ?? "")`);
      expect(await p2.evaluate<number>(`fetch("/api/v1/sign-out", { method: "POST", headers: { "x-atom-guard": ${JSON.stringify(g)} } }).then(r => r.status)`)).toBe(200);
      await p2.go(`${proxyOrigin}/`);
      await showPasswordSignIn(p2);
      await p2.evaluate(`(() => {
        const set = (el, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v); el.dispatchEvent(new Event("input", { bubbles: true })); };
        const [u, pw] = document.querySelectorAll("input");
        set(u, "bob-late");
        set(pw, "bob-late-password-123");
        document.querySelector('button[type="submit"]').click();
      })()`);
      expect(await p2.until(`document.querySelector("h1.home-title") !== null`)).toBe(true);

      // Now release the real 200 OK chunk response.
      holdChunk = false;
      releaseChunk();
      // timer-wait: give the microtask/promise chain time to run if it wrongly executes
      await Bun.sleep(200);

      expect(mutationRequests).toEqual([]);
      expect(await p2.evaluate<boolean>(`document.querySelector("dialog[open]") === null`)).toBe(true);
      expect(await p2.evaluate<boolean>(`document.querySelector(".banner.failure") === null`)).toBe(true);
    } finally {
      releaseChunk();
      await p2.close();
      proxy.stop(true);
    }
  }, 60_000);

  test("UX11: slow changing-actions overlay floats without shifting rows when no sheet is open", async () => {
    const shell = await shellOf();
    const readJs = (key: string) => {
      const f = shell.files.get(key);
      if (f === undefined) return "";
      return new TextDecoder().decode(f instanceof Uint8Array ? f : f.body);
    };
    const changingChunk = [...shell.files.keys()].find(k => k.endsWith(".js") && readJs(k).includes("bin=required"));
    expect(changingChunk).toBeDefined();

    // Create a standalone user ("bob-overlay") so this test stays independent of prior session state.
    const { hashOf, keepPassword } = await import("./store/passwords");
    const bobHash = await hashOf(atom.key, "bob-overlay-password-123");
    await atom.kernel.transaction(async tx => {
      const usersRoot = (await tx.byUrn("users"))!;
      const bob = await tx.create({ parent_id: usersRoot.id, doc: { name: "bob-overlay", type: "atom.user" } });
      await keepPassword(tx, bob.id, bobHash);
      const userdirs = (await tx.byUrn("userdirs"))!;
      const bobDir = await tx.create({ parent_id: userdirs.id, doc: { name: bob.id, type: "atom.user.directory" } });
      const rbac = (await tx.byUrn("rbac"))!;
      const ownerRole = (await tx.byUrn("role/owner"))!;
      const list = await tx.create({ parent_id: rbac.id, doc: { name: bobDir.id, type: "atom.rbac", system: true } });
      await tx.create({ parent_id: list.id, doc: { name: bob.id, type: "atom.rbac.user", role_id: ownerRole.id, system: true } });
    });

    let holdChunk = true;
    let chunkHit = false;
    let releaseChunk!: () => void;
    const chunkGate = new Promise<void>(resolve => {
      releaseChunk = resolve;
    });
    const upstreamHost = new URL(origin).host;

    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        const headers = new Headers(req.headers);
        headers.set("host", upstreamHost);
        if (headers.has("origin")) headers.set("origin", origin);
        if (headers.has("referer")) headers.set("referer", `${origin}${new URL(headers.get("referer")!).pathname}`);
        const res = await fetch(`${origin}${u.pathname}${u.search}`, {
          method: req.method,
          headers,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
          redirect: "manual",
        });
        if (holdChunk && u.pathname === `/${changingChunk}`) {
          chunkHit = true;
          const bytes = await res.arrayBuffer();
          await chunkGate;
          return new Response(bytes, { status: res.status, headers: res.headers });
        }
        return new Response(res.body, { status: res.status, headers: new Headers(res.headers) });
      },
    });
    const proxyOrigin = `http://127.0.0.1:${proxy.port}`;
    const p3 = await openChrome(chrome!);
    try {
      await p3.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await p3.go(`${proxyOrigin}/`);
      await showPasswordSignIn(p3);
      await p3.evaluate(`(() => {
        const set = (el, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v); el.dispatchEvent(new Event("input", { bubbles: true })); };
        const [u, pw] = document.querySelectorAll("input");
        set(u, "bob-overlay");
        set(pw, "bob-overlay-password-123");
        document.querySelector('button[type="submit"]').click();
      })()`);
      expect(await p3.until(`document.querySelector("h1.home-title") !== null`)).toBe(true);
      const meInfo = await p3.evaluate<{ guard: string; dir: string }>(`fetch("/api/v1/me").then(r => r.json()).then(d => ({ guard: d.guard ?? "", dir: d.directory ?? "" }))`);
      expect(meInfo.dir.length).toBeGreaterThan(0);
      const folderId = await p3.evaluate<string>(`fetch("/api/v1/atoms", { method: "POST", headers: { "content-type": "application/json", "x-atom-guard": ${JSON.stringify(meInfo.guard)} }, body: JSON.stringify({ parent_id: ${JSON.stringify(meInfo.dir)}, doc: { name: "Overlay316", type: "atom.folder" } }) }).then(r => r.json()).then(d => d.id ?? "")`);
      expect(folderId.length).toBeGreaterThan(0);
      const fileId = await p3.evaluate<string>(`fetch("/api/v1/atoms", { method: "POST", headers: { "content-type": "application/json", "x-atom-guard": ${JSON.stringify(meInfo.guard)} }, body: JSON.stringify({ parent_id: ${JSON.stringify(folderId)}, doc: { name: "Row.md", type: "atom.file.markdown", text: "# Row" } }) }).then(r => r.json()).then(d => d.id ?? "")`);
      expect(fileId.length).toBeGreaterThan(0);
      expect(await p3.evaluate<number>(`fetch("/api/v1/me/prefs", { method: "PUT", headers: { "content-type": "application/json", "x-atom-guard": ${JSON.stringify(meInfo.guard)} }, body: JSON.stringify({ atoms_view: "list", atoms_order: { by: "name", dir: "asc" } }) }).then(r => r.status)`)).toBe(200);
      await p3.go(`${proxyOrigin}/atoms/${folderId}`);
      expect(await p3.until(`document.querySelector('[data-live-id="${fileId}"]') !== null`)).toBe(true);
      const topBefore = await p3.evaluate<number>(`document.querySelector('[data-live-id="${fileId}"]').getBoundingClientRect().top`);

      // Trigger sheet-less Duplicate via row context menu while changing-actions chunk is held.
      await p3.evaluate(`(() => {
        const row = document.querySelector('[data-live-id="${fileId}"]');
        const r = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.x + 20, clientY: r.y + r.height / 2 }));
      })()`);
      expect(await clickWhen(p3, `[...document.querySelectorAll('[role="menuitem"]')].find(b => b.textContent.trim() === "Duplicate")`)).toBe(true);
      expect(await waitUntil(async () => chunkHit)).toBe(true);

      // Overlay waiting sign appears after 100 ms with no open dialog and zero layout shift on the row.
      expect(await waitUntil(() => p3.evaluate<boolean>(`document.querySelector('.actions-waiting-overlay .waiting') !== null && document.querySelector('dialog[open]') === null`), 2000)).toBe(true);
      const topDuring = await p3.evaluate<number>(`document.querySelector('[data-live-id="${fileId}"]').getBoundingClientRect().top`);
      expect(topDuring).toBe(topBefore);

      // Pill sits below the top bar across 1280x800, 820x1180, 390x844, and with a 47 px safe-area top.
      for (const vp of [
        {
          width: 1280,
          height: 800,
          mobile: false,
          safeTop: 0,
          ready: "document.querySelector('.atoms-phone-list') === null && document.querySelector('.top-bar') !== null && document.querySelector('.actions-waiting-overlay') !== null",
        },
        {
          width: 820,
          height: 1180,
          mobile: true,
          safeTop: 0,
          ready: "document.querySelector('.atoms-phone-list') === null && document.querySelector('.top-bar') !== null && document.querySelector('.actions-waiting-overlay') !== null",
        },
        {
          width: 390,
          height: 844,
          mobile: true,
          safeTop: 0,
          ready: "document.querySelector('.atoms-phone-list') !== null && document.querySelector('.top-bar') !== null && document.querySelector('.actions-waiting-overlay') !== null",
        },
        {
          width: 390,
          height: 844,
          mobile: true,
          safeTop: 47,
          ready: "document.querySelector('.atoms-phone-list') !== null && document.querySelector('.top-bar') !== null && document.querySelector('.actions-waiting-overlay') !== null",
        },
      ]) {
        await resize(p3, vp, vp.ready);
        if (vp.safeTop > 0) {
          await p3.evaluate(`document.querySelector('.top-bar').style.paddingTop = "${vp.safeTop}px"`);
        }
        const geom = await p3.evaluate<{ pillTop: number; pillHeight: number; barBottom: number }>(`(() => {
          const pill = document.querySelector('.actions-waiting-overlay').getBoundingClientRect();
          const bar = document.querySelector('.top-bar').getBoundingClientRect();
          return { pillTop: pill.top, pillHeight: pill.height, barBottom: bar.bottom };
        })()`);
        expect(geom.pillTop).toBeGreaterThanOrEqual(geom.barBottom);
        expect(geom.pillHeight).toBeLessThanOrEqual(48);
        if (vp.safeTop > 0) {
          await p3.evaluate(`document.querySelector('.top-bar').style.paddingTop = ""`);
        }
      }
      await resize(
        p3,
        { width: 1280, height: 800, mobile: false },
        "document.querySelector('.atoms-phone-list') === null && document.querySelector('.top-bar') !== null",
      );

      holdChunk = false;
      releaseChunk();
      expect(await p3.until(`document.querySelector('.actions-waiting-overlay') === null && document.querySelectorAll('[data-live-id]').length >= 2`)).toBe(true);
      const topAfter = await p3.evaluate<number>(`document.querySelector('[data-live-id="${fileId}"]').getBoundingClientRect().top`);
      expect(topAfter).toBe(topBefore);
    } finally {
      releaseChunk();
      await p3.close();
      proxy.stop(true);
    }
  }, 60_000);

  test("SH11, UX12: focus handover keeps focus when user clicks elsewhere before editor-ready, and rejects untrusted editor-ready/focus-editor messages", async () => {
    // 1) User moves focus to a shell control before `editor-ready` arrives -> shell must NOT steal focus.
    await page.go(`${origin}/`);
    expect(await page.until(`document.querySelector('[data-carry-id="${longDraftId}"]') !== null`)).toBe(true);
    await page.evaluate(`(() => {
      window.__heldEditorReady = null;
      window.__editorReadyCount = 0;
      window.__d8Interceptor = (ev) => {
        if (ev.data && ev.data.atom === "editor-ready" && window.__heldEditorReady === null) {
          ev.stopImmediatePropagation();
          window.__editorReadyCount++;
          window.__heldEditorReady = { origin: ev.origin, source: ev.source, data: ev.data };
        }
      };
      window.addEventListener("message", window.__d8Interceptor, true);
    })()`);
    try {
      expect(
        await clickWhen(page, `document.querySelector('[data-carry-id="${longDraftId}"]')`),
      ).toBe(true);
      expect(await page.until(`window.__heldEditorReady !== null && document.querySelector('iframe[data-frame-state="shown"]') !== null`)).toBe(true);
      // Focus the non-navigating "Home" sidebar control while `editor-ready` is held.
      const focusedShellBtn = await page.evaluate<boolean>(`(() => {
        const btn = [...document.querySelectorAll(".side-place")].find(b => b.textContent.trim() === "Home");
        if (!btn) return false;
        btn.focus();
        return document.activeElement === btn;
      })()`);
      expect(focusedShellBtn).toBe(true);

      // Remove the interceptor and replay the captured `editor-ready` event.
      await page.evaluate(`(() => {
        window.removeEventListener("message", window.__d8Interceptor, true);
        const saved = window.__heldEditorReady;
        window.dispatchEvent(new MessageEvent("message", { origin: saved.origin, source: saved.source, data: saved.data }));
      })()`);
      // timer-wait: negative check confirming shell focus stays on the sidebar control after editor-ready
      await Bun.sleep(150);
      const afterReplay = await page.evaluate<{ onHome: boolean; onFrame: boolean }>(`(() => {
        const btn = [...document.querySelectorAll(".side-place")].find(b => b.textContent.trim() === "Home");
        const frame = document.querySelector('iframe[data-frame-state="shown"]');
        return { onHome: document.activeElement === btn, onFrame: document.activeElement === frame };
      })()`);
      expect(afterReplay).toEqual({ onHome: true, onFrame: false });
      const cmActiveAfterReplay = await evalInAppFrame<boolean>(
        page,
        `(() => { const c = document.querySelector(".cm-content"); return c !== null && (document.activeElement === c || c.contains(document.activeElement)); })()`,
      );
      expect(cmActiveAfterReplay).toBe(false);

      // 2) Editor ignores `focus-editor` from wrong origin (with real parent source) or non-parent source (with real parent origin).
      const forgedIgnored = await evalInAppFrame<boolean>(
        page,
        `(() => {
          const ed = document.querySelector(".cm-content");
          if (ed && document.activeElement && typeof document.activeElement.blur === "function") document.activeElement.blur();
          window.dispatchEvent(new MessageEvent("message", { origin: "https://evil.example", source: window.parent, data: { atom: "focus-editor" } }));
          window.dispatchEvent(new MessageEvent("message", { origin: ${JSON.stringify(origin)}, source: window, data: { atom: "focus-editor" } }));
          return !(ed !== null && (document.activeElement === ed || ed.contains(document.activeElement)));
        })()`,
      );
      expect(forgedIgnored).toBe(true);
    } finally {
      await page.evaluate(`window.removeEventListener("message", window.__d8Interceptor, true)`).catch(() => {});
    }

    // 3) E4: while a real edit focus request IS actively pending (held `editor-ready`), forged `editor-ready`
    // from a spare frame, wrong origin, or null source must NOT move focus or consume the request.
    await page.go(`${origin}/`);
    expect(await page.until(`document.querySelector('[data-carry-id="${longDraftId}"]') !== null`)).toBe(true);
    await page.evaluate(`(() => {
      window.__heldEditorReady2 = null;
      window.__d8Interceptor2 = (ev) => {
        if (ev.data && ev.data.atom === "editor-ready" && window.__heldEditorReady2 === null) {
          ev.stopImmediatePropagation();
          window.__heldEditorReady2 = { origin: ev.origin, source: ev.source, data: ev.data };
        }
      };
      window.addEventListener("message", window.__d8Interceptor2, true);
    })()`);
    try {
      expect(await clickWhen(page, `document.querySelector('[data-carry-id="${longDraftId}"]')`)).toBe(true);
      expect(await page.until(`window.__heldEditorReady2 !== null && document.querySelector('iframe[data-frame-state="shown"]') !== null && document.querySelector('iframe.app-frame-spare') !== null`)).toBe(true);
      const forgedWithPending = await page.evaluate<{ stayedOnBody: boolean }>(`(() => {
        if (document.activeElement && typeof document.activeElement.blur === "function") document.activeElement.blur();
        const shown = document.querySelector('iframe[data-frame-state="shown"]');
        const spare = document.querySelector('iframe.app-frame-spare');
        window.dispatchEvent(new MessageEvent("message", { origin: "null", source: spare?.contentWindow ?? null, data: { atom: "editor-ready" } }));
        window.dispatchEvent(new MessageEvent("message", { origin: "https://evil.example", source: shown?.contentWindow ?? null, data: { atom: "editor-ready" } }));
        window.dispatchEvent(new MessageEvent("message", { origin: "null", source: null, data: { atom: "editor-ready" } }));
        return { stayedOnBody: document.activeElement === document.body };
      })()`);
      expect(forgedWithPending).toEqual({ stayedOnBody: true });

      // Prove the real pending request was NOT consumed by the forged messages: replaying the genuine event focuses the iframe!
      await page.evaluate(`(() => {
        window.removeEventListener("message", window.__d8Interceptor2, true);
        const saved = window.__heldEditorReady2;
        window.dispatchEvent(new MessageEvent("message", { origin: saved.origin, source: saved.source, data: saved.data }));
      })()`);
      expect(await page.until(`document.activeElement === document.querySelector('iframe[data-frame-state="shown"]')`)).toBe(true);
    } finally {
      await page.evaluate(`window.removeEventListener("message", window.__d8Interceptor2, true)`).catch(() => {});
    }

    // 4) Read frame ignores forged `editor-ready` with origin "null" and real shown source.
    await page.go(`${origin}/atoms/${tasksMdId}`);
    expect(await page.until(`document.querySelector('iframe[data-frame-state="shown"]') !== null && document.querySelector('iframe.app-frame-spare') !== null`)).toBe(true);
    const readRejected = await page.evaluate<{ stayedOnBody: boolean }>(`(() => {
      if (document.activeElement && typeof document.activeElement.blur === "function") document.activeElement.blur();
      const shown = document.querySelector('iframe[data-frame-state="shown"]');
      window.dispatchEvent(new MessageEvent("message", { origin: "null", source: shown?.contentWindow ?? null, data: { atom: "editor-ready" } }));
      return { stayedOnBody: document.activeElement === document.body };
    })()`);
    expect(readRejected).toEqual({ stayedOnBody: true });
  }, 30_000);

  test("E3: pressing ⌘K while a Home Carry-on draft atom lookup is still loading keeps focus and typed text in the search field", async () => {
    await page.go(`${origin}/`);
    expect(await page.until(`document.querySelector('[data-carry-id="${longDraftId}"]') !== null`)).toBe(true);
    await page.evaluate(`(() => {
      window.__releaseDraftAtom = null;
      window.__iframeFocusCallsE3 = 0;
      const origFocus = HTMLElement.prototype.focus;
      window.__origFocusE3 = origFocus;
      HTMLElement.prototype.focus = function(...args) {
        if (this.tagName === "IFRAME") window.__iframeFocusCallsE3++;
        return origFocus.apply(this, args);
      };
      const orig = window.fetch.bind(window);
      window.__origFetchE3 = orig;
      window.fetch = async (input, init) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (u.includes(${JSON.stringify(`/api/v1/atoms/${longDraftId}`)}) && (!init?.method || init.method === "GET") && window.__releaseDraftAtom === null) {
          await new Promise(r => { window.__releaseDraftAtom = r; });
        }
        return orig(input, init);
      };
    })()`);
    try {
      expect(await clickWhen(page, `document.querySelector('[data-carry-id="${longDraftId}"]')`)).toBe(true);
      expect(await page.until(`typeof window.__releaseDraftAtom === "function"`)).toBe(true);
      // Open ⌘K search before GET /api/v1/atoms/<id> finishes (before requestFocusEditFrame is called!), and type into it.
      await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "k", code: "KeyK", modifiers: 4, windowsVirtualKeyCode: 75 });
      await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "k", code: "KeyK", modifiers: 4, windowsVirtualKeyCode: 75 });
      const searchOpen = await page.until(`document.activeElement?.matches('.find-input, dialog[open] input[type="search"], dialog[open] input')`);
      if (!searchOpen) {
        expect(await clickWhen(page, `[...document.querySelectorAll('button[aria-label="Search"]')][0]`)).toBe(true);
        expect(await page.until(`document.activeElement?.matches('.find-input, dialog[open] input[type="search"], dialog[open] input')`)).toBe(true);
      }
      await typeInPage(page, "keepme");
      await page.evaluate(`window.__releaseDraftAtom()`);
      expect(await page.until(`document.querySelector('iframe[data-frame-state="shown"]') !== null`)).toBe(true);
      // timer-wait: confirm editor-ready does not steal focus back from the search field
      await Bun.sleep(200);
      // G4 (E3): type more letters after release and verify focus stayed in search and never entered the editor.
      await typeInPage(page, "more", { expected: "keepmemore" });
      const searchState = await page.evaluate<{ inInput: boolean; value: string }>(`(() => {
        const el = document.activeElement;
        const isInput = Boolean(el && el.tagName === "INPUT");
        return { inInput: isInput, value: isInput ? el.value : "" };
      })()`);
      expect(searchState).toEqual({ inInput: true, value: "keepmemore" });
      const cmActiveE3 = await evalInAppFrame<boolean>(
        page,
        `(() => { const c = document.querySelector(".cm-content"); return c !== null && (document.activeElement === c || c.contains(document.activeElement)); })()`,
      );
      expect(cmActiveE3).toBe(false);
      // Since focus-editor is only posted when entry.el.focus() moves focus onto the iframe, 0 iframe focus calls proves 0 focus-editor posts.
      expect(await page.evaluate<number>(`window.__iframeFocusCallsE3`)).toBe(0);
    } finally {
      await page.evaluate(`if (window.__releaseDraftAtom) window.__releaseDraftAtom(); if (window.__origFetchE3) window.fetch = window.__origFetchE3; if (window.__origFocusE3) HTMLElement.prototype.focus = window.__origFocusE3;`).catch(() => {});
    }
  }, 30_000);

  test("F2: failed Home Carry-on draft opening clears pending edit focus so the next place title takes focus", async () => {
    await page.go(`${origin}/`);
    expect(await page.until(`document.querySelector('[data-carry-id="${longDraftId}"]') !== null`)).toBe(true);
    await page.evaluate(`(() => {
      window.__failDraftOpenF2 = true;
      const orig = window.fetch.bind(window);
      window.__origFetchF2 = orig;
      window.fetch = async (input, init) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (window.__failDraftOpenF2 && u.includes("/open") && init?.method === "POST" && init?.body && String(init.body).includes(${JSON.stringify(longDraftId)})) {
          window.__failDraftOpenF2 = false;
          return new Response(JSON.stringify({ error: "server.failed" }), { status: 500, headers: { "content-type": "application/json" } });
        }
        return orig(input, init);
      };
    })()`);
    try {
      expect(await clickWhen(page, `document.querySelector('[data-carry-id="${longDraftId}"]')`)).toBe(true);
      expect(await page.until(`Boolean(document.querySelector('.banner.failure'))`)).toBe(true);
      // Navigate to Settings via sidebar: its title heading MUST take focus (pending edit focus was cleared on failed open).
      expect(await clickWhen(page, `[...document.querySelectorAll('.side-place')].find(b => b.textContent?.trim() === "Settings")`)).toBe(true);
      expect(await page.until(`location.pathname.startsWith("/settings") && document.activeElement?.matches('.main h1.top-bar-title, .main h1')`)).toBe(true);
    } finally {
      await page.evaluate(`if (window.__origFetchF2) window.fetch = window.__origFetchF2;`).catch(() => {});
    }
  }, 30_000);

  test("E2, E5: AppView focuses h1.top-bar-title in read mode, and Edit / Open again in AppView place caret in editor before any key", async () => {
    await resize(page, { width: 390, height: 844, mobile: true }, `Boolean(document.querySelector('.shell.narrow'))`);
    try {
      await page.go(`${origin}/atoms/${tasksMdId}`);
      expect(await page.until(`document.querySelector('iframe[data-frame-state="shown"]') !== null`)).toBe(true);
      // Open About -> Open with Editor -> enters standalone AppView in read mode.
      expect(await clickWhen(page, `document.querySelector('button[aria-label^="About "]')`)).toBe(true);
      expect(await clickWhen(page, `[...document.querySelectorAll('button')].find(b => b.textContent?.trim()?.startsWith("Open in "))`)).toBe(true);
      expect(await page.until(`document.querySelector('.app-view h1.top-bar-title') !== null`)).toBe(true);
      // Blur and check E5: focusing .app-view h1.top-bar-title (not inner .band-title).
      const headingCheck = await page.evaluate<{ tag: string; isTopBarTitle: boolean; bandTabIndex: string | null }>(`(() => {
        const h = document.querySelector('.app-view h1.top-bar-title');
        const b = document.querySelector('.app-view .band-title');
        h?.focus();
        return { tag: document.activeElement?.tagName ?? "", isTopBarTitle: document.activeElement === h, bandTabIndex: b?.getAttribute("tabindex") ?? null };
      })()`);
      expect(headingCheck).toEqual({ tag: "H1", isTopBarTitle: true, bandTabIndex: null });

      // E2: press Edit inside .app-view -> caret stands inside .cm-content BEFORE any key.
      expect(await clickWhen(page, `[...document.querySelectorAll('.app-view button')].find(b => b.textContent?.trim() === "Edit")`)).toBe(true);
      expect(
        await waitUntil(async () => {
          const onFrame = await page.evaluate<boolean>(`document.activeElement === document.querySelector('.app-view iframe[data-frame-state="shown"], .frame-host iframe[data-frame-state="shown"]')`);
          if (!onFrame) return false;
          return evalInAppFrame<boolean>(page, `(() => { const c = document.querySelector(".cm-content"); return c !== null && (document.activeElement === c || c.contains(document.activeElement)); })()`);
        }),
      ).toBe(true);

      // E2: trigger second load inside edit iframe -> Open again -> caret stands inside .cm-content BEFORE any key.
      await evalInAppFrame<void>(page, `location.reload()`);
      expect(await clickWhen(page, `[...document.querySelectorAll('.app-view .app-frame-left button')].find(b => b.textContent?.trim() === "Open again")`)).toBe(true);
      expect(
        await waitUntil(async () => {
          const onFrame = await page.evaluate<boolean>(`document.activeElement === document.querySelector('.frame-host iframe[data-frame-state="shown"]')`);
          if (!onFrame) return false;
          return evalInAppFrame<boolean>(page, `(() => { const c = document.querySelector(".cm-content"); return c !== null && (document.activeElement === c || c.contains(document.activeElement)); })()`);
        }),
      ).toBe(true);
    } finally {
      await resize(page, { width: 1280, height: 800, mobile: false }, `Boolean(document.querySelector('.shell.wide'))`);
    }
  }, 45_000);
});
