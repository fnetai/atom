// UX18: moving through a stack is seen. Going down slides the new view in from the trailing
// edge, going up from the leading edge (ui/motion.css), with the browser's View Transitions
// where it has them; without them, where less motion is asked (`--push` 0), or where Atoms is
// in columns (by its pane's width, UX1), the view changes at once. The side bar, whole or a
// rail, does not move. A press during a slide ends it at once, and acts.

import { columns } from "./ui/layout";

export type Move = "down" | "up" | "focus";

let moving: ViewTransition | null = null;
/** The change a slide is to draw, until it is made: the browser calls for it a frame later. */
let pending: (() => void) | null = null;

/** Makes at once a change a slide has not drawn yet: what comes after it (a press, back) acts on the view it made. */
export function settle(): void {
  const change = pending;
  pending = null;
  change?.();
}

/** Forgets a change a slide has not drawn yet: the browser has gone elsewhere (back, forward), whose view is drawn instead. */
export function drop(): void {
  pending = null;
}

/** Whether a move is to be seen: the browser draws it, more than no time is given to it, and stacks only slide below columns. */
function seen(direction: Move): boolean {
  if (typeof document.startViewTransition !== "function") return false;
  if (document.hidden) return false;
  if (direction !== "focus" && columns.value) return false;
  return parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--push")) > 0;
}

/** Changes the view, `change` drawing it, as a move down or up the stack, or into/out of Focus; with no move, at once. */
export function move(direction: Move | null, change: () => unknown): void {
  moving?.skipTransition();
  if (direction === null || !seen(direction)) {
    void change();
    return;
  }
  const root = document.documentElement;
  root.dataset.move = direction;
  // The new view is the one Preact draws from the signals `change` sets: drawn before the next task.
  const made = () => void change();
  pending = made;
  const transition = document.startViewTransition(() => {
    if (pending === made) settle();
    return new Promise<void>(drawn => setTimeout(drawn));
  });
  moving = transition;
  void transition.finished.finally(() => {
    if (moving !== transition) return;
    moving = null;
    delete root.dataset.move;
  });
}

/**
 * A press during a slide ends it at once (`skipTransition()`): a slide never stops a press. The
 * browser gives a press that begins during a slide to the page itself, not to what is under the
 * finger, and the click that ends it too: that click is given to what the press ended on.
 */
export function pressEnds(): void {
  const root = document.documentElement;
  let during = false;
  let ended: Element | null = null;
  window.addEventListener(
    "pointerdown",
    event => {
      during = moving !== null && event.target === root;
      ended = null;
      settle();
      moving?.skipTransition();
    },
    { capture: true },
  );
  window.addEventListener(
    "pointerup",
    event => {
      ended = during && event.target instanceof HTMLElement && event.target !== root ? event.target : null;
      during = false;
    },
    { capture: true },
  );
  window.addEventListener(
    "click",
    event => {
      const target = ended;
      ended = null;
      if (target === null || event.target !== root || !target.isConnected) return;
      event.stopImmediatePropagation();
      (target as HTMLElement).click();
    },
    { capture: true },
  );
  window.addEventListener(
    "keydown",
    () => {
      settle();
      moving?.skipTransition();
    },
    { capture: true },
  );
}
