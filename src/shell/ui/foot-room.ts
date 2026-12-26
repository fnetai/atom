// Keeps `--foot-height` clearance growing immediately while deferring shrinks until no pane
// (or the phone page) that stood in that room stays scrolled into it, or until the visit changes.

import { onVisitChange } from "../state";

let appliedPx = 0;
let targetPx = 0;
let heldElements: Element[] = [];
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
  heldElements = [];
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
  if (el === null || !el.isConnected || delta <= 0) return false;
  const html = el as HTMLElement;
  if (html.scrollTop <= 0 || html.scrollHeight <= html.clientHeight) return false;
  return html.scrollHeight - (html.scrollTop + html.clientHeight) < delta;
}

function collectScrolledIntoDelta(delta: number): Element[] {
  const out: Element[] = [];
  const docEl = document.scrollingElement;
  if (docEl !== null && elementScrolledIntoRoom(docEl, delta)) out.push(docEl);
  const main = document.querySelector(".main");
  if (main !== null) {
    const nodes = main.querySelectorAll("*");
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i]!;
      if (elementScrolledIntoRoom(el, delta)) out.push(el);
    }
  }
  return out;
}

/** Releases any held bottom room immediately (e.g. when a view switches in place without a visit change). */
export function releaseHeldFootRoom(): void {
  if (appliedPx === targetPx && heldElements.length === 0) return;
  detachListeners();
  applyRoom(targetPx);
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
  const delta = appliedPx - clamped;
  const found = collectScrolledIntoDelta(delta);
  if (found.length === 0) {
    detachListeners();
    applyRoom(clamped);
    return;
  }
  heldElements = found;
  if (unsubScroll === null) {
    const onScroll = (ev: Event) => {
      const remaining = appliedPx - targetPx;
      const scrolled = ev.target === document ? document.scrollingElement : ev.target instanceof Element ? ev.target : null;
      if (scrolled !== null && elementScrolledIntoRoom(scrolled, remaining) && !heldElements.includes(scrolled)) {
        heldElements.push(scrolled);
      }
      heldElements = heldElements.filter(el => elementScrolledIntoRoom(el, remaining));
      if (heldElements.length === 0) {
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
