// UX18: moving through a stack is seen. Going down slides the new view in from the trailing
// edge, going up from the leading edge (ui/motion.css), with the browser's View Transitions
// where it has them; without them, where less motion is asked (`--push` 0), or where Atoms is
// in columns, the view changes at once. A press during a slide ends it at once, and acts.

import { columns } from "./ui/layout";
import "./ui/motion.css";

export type Move = "down" | "up";

let moving: ViewTransition | null = null;
/** The change a slide is to draw, until it is made: the browser calls for it a frame later. */
let pending: (() => void) | null = null;

/** Makes at once a change a slide has not drawn yet: what comes after it (a press, back) acts on the view it made. */
export function settle(): void {
  const change = pending;
  pending = null;
  change?.();
}

/** Whether a move is to be seen: the browser draws it, more than no time is given to it, and Atoms is a stack. */
function seen(): boolean {
  if (typeof document.startViewTransition !== "function" || columns.value) return false;
  return parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--push")) > 0;
}

/** Changes the view, `change` drawing it, as a move down or up the stack; with no move, at once. */
export function move(direction: Move | null, change: () => unknown): void {
  settle();
  moving?.skipTransition();
  if (direction === null || !seen()) {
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

/** A press during a slide ends it at once (`skipTransition()`): a slide never stops a press. */
export function pressEnds(): void {
  const end = () => {
    settle();
    moving?.skipTransition();
  };
  window.addEventListener("pointerdown", end, { capture: true });
  window.addEventListener("keydown", end, { capture: true });
}
