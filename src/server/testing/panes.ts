import { nextFrames, type Page } from "./chrome";

/**
 * Waits until a Split handle sits at the same viewport point across two
 * consecutive animation frames, then returns that point. Fails after 2 s with
 * the selector and both positions when the handle never settles.
 */
export async function handlePoint(p: Page, selector: string): Promise<{ x: number; y: number }> {
  return await p.evaluate<{ x: number; y: number }>(`new Promise((resolve, reject) => {
    const sel = ${JSON.stringify(selector)};
    const deadline = performance.now() + 2000;
    let prev = null;
    let cur = null;
    const fmt = (pt) => pt ? "(" + pt.x.toFixed(1) + ", " + pt.y.toFixed(1) + ", h=" + pt.height.toFixed(1) + ")" : "null";
    const tick = () => {
      const h = document.querySelector(sel);
      if (h) {
        const r = h.getBoundingClientRect();
        const next = {
          x: h.classList.contains("last") ? r.left - 3 : r.left + r.width / 2,
          y: r.top + Math.min(80, Math.max(24, r.height / 2)),
          height: r.height,
        };
        prev = cur;
        cur = next;
        if (prev && cur.height > 0 && Math.abs(cur.x - prev.x) <= 0.5 && Math.abs(cur.y - prev.y) <= 0.5) {
          resolve({ x: cur.x, y: cur.y });
          return;
        }
      } else {
        prev = cur;
        cur = null;
      }
      if (performance.now() >= deadline) {
        reject(new Error("handlePoint timed out for " + sel + ": prev=" + fmt(prev) + " cur=" + fmt(cur)));
        return;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  })`);
}

/**
 * Widens pane animations in the current document by multiplying `--quick` and
 * `animatePaneOnce`'s 260 ms end timer by `factor`. Returns a cleanup function
 * that restores both on the same document (no-op after navigation).
 */
export async function widenPaneAnimations(p: Page, factor = 6): Promise<() => Promise<void>> {
  const token = await p.evaluate<number>(`(() => {
    const stateKey = "__atomPaneAnimWiden";
    const prev = window[stateKey];
    if (prev && typeof prev.restore === "function") prev.restore();

    const root = document.documentElement;
    const raw = getComputedStyle(root).getPropertyValue("--quick").trim();
    const match = raw.match(/^([0-9]*\\.?[0-9]+)(ms|s)$/);
    const baseMs = match ? Number(match[1]) * (match[2] === "s" ? 1000 : 1) : 0;
    if (!(baseMs > 0)) {
      throw new Error("widenPaneAnimations expected positive --quick, got " + JSON.stringify(raw));
    }

    const prevInline = root.style.getPropertyValue("--quick");
    const prevPriority = root.style.getPropertyPriority("--quick");
    root.style.setProperty("--quick", (baseMs * ${JSON.stringify(factor)}) + "ms");

    const origSetTimeout = window.setTimeout.bind(window);
    const wrappedSetTimeout = function (handler, timeout, ...args) {
      const nextTimeout = timeout === 260 ? 260 * ${JSON.stringify(factor)} : timeout;
      return origSetTimeout(handler, nextTimeout, ...args);
    };
    window.setTimeout = wrappedSetTimeout;

    const id = (prev?.id ?? 0) + 1;
    const restore = () => {
      if (window[stateKey]?.id !== id) return;
      if (window.setTimeout === wrappedSetTimeout) {
        window.setTimeout = origSetTimeout;
      }
      if (prevInline) {
        root.style.setProperty("--quick", prevInline, prevPriority);
      } else {
        root.style.removeProperty("--quick");
      }
      delete window[stateKey];
    };
    window[stateKey] = { id, restore };
    return id;
  })()`);

  return async () => {
    await p.evaluate(`(() => {
      const state = window.__atomPaneAnimWiden;
      if (state && state.id === ${JSON.stringify(token)}) state.restore();
    })()`).catch(() => {});
  };
}

/**
 * Dispatches a same-frame `pointerdown` on `handleSelector` and reports whether
 * `paneSelector` was animating beforehand, whether the handle entered dragging,
 * the frozen pane width right after the press, and the ARIA target width.
 */
export async function pressAnimatedHandle(
  p: Page,
  handleSelector: string,
  paneSelector: string,
): Promise<{ x: number; y: number; wasAnimating: boolean; dragging: boolean; frozenPx: number; targetPx: number }> {
  return await p.evaluate(`(() => {
    const h = document.querySelector(${JSON.stringify(handleSelector)});
    const pane = document.querySelector(${JSON.stringify(paneSelector)});
    if (!h) throw new Error("Missing handle " + ${JSON.stringify(handleSelector)});
    if (!pane) throw new Error("Missing pane " + ${JSON.stringify(paneSelector)});
    const r = h.getBoundingClientRect();
    const x = h.classList.contains("last") ? r.left - 3 : r.left + r.width / 2;
    const y = r.top + Math.min(80, Math.max(24, r.height / 2));
    const wasAnimating = pane.classList.contains("split-animating");
    const targetPx = Number(h.getAttribute("aria-valuenow"));
    h.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: 1,
      pointerId: 1,
      pointerType: "mouse",
      clientX: x,
      clientY: y,
    }));
    const dragging = h.classList.contains("dragging");
    const frozenPx = pane.getBoundingClientRect().width;
    return { x, y, wasAnimating, dragging, frozenPx, targetPx };
  })()`);
}

export async function releaseAnimatedHandle(p: Page, handleSelector: string, x: number, y: number): Promise<void> {
  await p.evaluate(`(() => {
    const h = document.querySelector(${JSON.stringify(handleSelector)});
    if (!h) throw new Error("Missing handle " + ${JSON.stringify(handleSelector)});
    h.dispatchEvent(new PointerEvent("pointerup", {
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: 0,
      pointerId: 1,
      pointerType: "mouse",
      clientX: ${JSON.stringify(x)},
      clientY: ${JSON.stringify(y)},
    }));
  })()`);
}

export async function mouseMoveSteps(p: Page, fromX: number, toX: number, y: number, steps = 5): Promise<void> {
  for (let i = 1; i <= steps; i++) {
    const x = fromX + ((toX - fromX) * i) / steps;
    await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
  }
}

async function dispatchEscapeKey(p: Page): Promise<void> {
  await p.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
}

/**
 * Drags a Split divider with real mouse events and waits by state (not frames) until the paired
 * `.split-pane` width actually changes when `Math.abs(deltaX) > 2`, guaranteeing lazy `split-drag`
 * has loaded and painted before `Escape`, `cancel`, `blur`, or `mouseReleased`.
 */
export async function dragSplitHandle(
  p: Page,
  handleSelector: string,
  deltaX: number,
  opts: {
    paneSelector?: string;
    mode?: "up" | "cancel" | "escape" | "blur";
    roundTrip?: boolean;
    midCheck?: () => Promise<void>;
    steps?: number;
    waitForMove?: boolean;
  } = {},
): Promise<void> {
  const mode = opts.mode ?? "up";
  const { x: startX, y } = await handlePoint(p, handleSelector);
  const paneExpr = opts.paneSelector
    ? `document.querySelector(${JSON.stringify(opts.paneSelector)})`
    : `(() => { const h = document.querySelector(${JSON.stringify(handleSelector)}); if (!h) return null; const sp = h.closest(".split")?.querySelector(".split-pane"); if (sp) return sp; const ctrl = h.getAttribute("aria-controls"); return (ctrl ? document.getElementById(ctrl) : null) ?? h.previousElementSibling; })()`;
  const startInfo = await p.evaluate<{ w: number; canMove: boolean }>(`(() => {
    const h = document.querySelector(${JSON.stringify(handleSelector)});
    const pane = ${paneExpr};
    if (!h || !pane) return { w: 0, canMove: false };
    const min = Number(h.getAttribute("aria-valuemin"));
    const max = Number(h.getAttribute("aria-valuemax"));
    const now = Number(h.getAttribute("aria-valuenow"));
    const canMove = ${JSON.stringify(deltaX)} > 0 ? (max > now + 1) : ${JSON.stringify(deltaX)} < 0 ? (now > min + 1) : false;
    return { w: pane.getBoundingClientRect().width, canMove };
  })()`);
  await p.evaluate(`(() => {
    window.__pressedOn = null;
    window.addEventListener("pointerdown", e => {
      const h = document.querySelector(${JSON.stringify(handleSelector)});
      const on = e.target;
      window.__pressedOn = h !== null && h.contains(on) ? "handle" : on.tagName + "." + on.className;
    }, { capture: true, once: true });
  })()`);
  await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: startX, y, button: "left", buttons: 1, clickCount: 1 });
  await nextFrames(p, 2);
  // A press a frame took reaches no listener of the page: told here, not as a focus that is not there later.
  const pressedOn = await p.evaluate<string | null>(`window.__pressedOn`);
  if (pressedOn !== "handle") {
    await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: startX, y, button: "left", buttons: 0, clickCount: 1 });
    throw new Error(`dragSplitHandle: the press at (${startX}, ${y}) did not reach ${handleSelector}; it went to ${pressedOn ?? "a frame"}`);
  }
  if (Math.abs(deltaX) > 0) {
    await mouseMoveSteps(p, startX, startX + deltaX, y, opts.steps ?? 5);
    const shouldWait = (opts.waitForMove ?? true) && Math.abs(deltaX) > 2 && startInfo.canMove;
    if (shouldWait) {
      const moved = await p.until(`(() => { const pane = ${paneExpr}; return pane !== null && Math.abs(pane.getBoundingClientRect().width - ${JSON.stringify(startInfo.w)}) >= 1; })()`);
      if (!moved) {
        throw new Error(`dragSplitHandle timed out waiting for ${handleSelector} pane width to move from ${startInfo.w} px`);
      }
    } else {
      await nextFrames(p, 2);
    }
  }
  if (opts.midCheck) await opts.midCheck();
  if (opts.roundTrip && Math.abs(deltaX) > 0) {
    await mouseMoveSteps(p, startX + deltaX, startX, y, opts.steps ?? 5);
    await nextFrames(p, 2);
  }
  const endX = opts.roundTrip ? startX : startX + deltaX;
  if (mode === "up") {
    await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: endX, y, button: "left", buttons: 0, clickCount: 1 });
  } else if (mode === "cancel") {
    await p.evaluate(`(() => {
      const h = document.querySelector(${JSON.stringify(handleSelector)});
      h.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse" }));
    })()`);
    await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: endX, y, button: "left", buttons: 0, clickCount: 1 });
  } else if (mode === "blur") {
    await p.evaluate(`window.dispatchEvent(new Event("blur"))`);
    await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: endX, y, button: "left", buttons: 0, clickCount: 1 });
  } else {
    await dispatchEscapeKey(p);
    await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: endX, y, button: "left", buttons: 0, clickCount: 1 });
  }
  await nextFrames(p, 2);
}
