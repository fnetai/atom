// Keeps `--foot-height` clearance growing immediately while deferring shrinks until no pane
// (or the phone page) is scrolled into that room, or until the visit changes.

import { onVisitChange } from "../state";

let appliedPx = 0;
let targetPx = 0;
let unsubScroll: (() => void) | null = null;
let unsubVisit: (() => void) | null = null;

function applyRoom(px: number): void {
  appliedPx = px;
  const root = document.documentElement?.style;
  if (!root) return;
  if (px > 0) root.setProperty("--foot-height", `${px}px`);
  else root.removeProperty("--foot-height");
}

function detachListeners(): void {
  if (unsubScroll !== null) {
    unsubScroll();
    unsubScroll = null;
  }
  if (unsubVisit !== null) {
    unsubVisit();
    unsubVisit = null;
  }
}

function elementScrolledIntoRoom(el: Element | null, delta: number): boolean {
  if (el === null || delta <= 0) return false;
  const html = el as HTMLElement;
  if (html.scrollTop <= 0 || html.scrollHeight <= html.clientHeight) return false;
  return html.scrollHeight - (html.scrollTop + html.clientHeight) < delta;
}

function isScrolledIntoDelta(delta: number): boolean {
  if (elementScrolledIntoRoom(document.scrollingElement, delta)) return true;
  const main = document.querySelector(".main");
  if (main === null) return false;
  const nodes = main.querySelectorAll("*");
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i]!;
    if (el.scrollTop > 0 && elementScrolledIntoRoom(el, delta)) return true;
  }
  return false;
}

/** Updates reserved bottom foot clearance in pixels without shifting rows under a scrolled view. */
export function setFootRoom(nextPx: number): void {
  const clamped = Math.max(0, Math.ceil(nextPx));
  targetPx = clamped;
  if (clamped >= appliedPx) {
    detachListeners();
    applyRoom(clamped);
    return;
  }
  if (!isScrolledIntoDelta(appliedPx - clamped)) {
    detachListeners();
    applyRoom(clamped);
    return;
  }
  if (unsubScroll === null) {
    const onScroll = () => {
      if (!isScrolledIntoDelta(appliedPx - targetPx)) {
        detachListeners();
        applyRoom(targetPx);
      }
    };
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    unsubScroll = () => window.removeEventListener("scroll", onScroll, { capture: true });
  }
  if (unsubVisit === null) {
    unsubVisit = onVisitChange(() => {
      detachListeners();
      applyRoom(targetPx);
    });
  }
}
