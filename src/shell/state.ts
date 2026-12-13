// What the shell shows, in one place: who signed in, which place, the way through Files, and
// the app that is open. A view changes it and asks for the shell to be drawn again.

export interface AtomSeen {
  id: string;
  name: string;
  type: string;
  doc?: Record<string, unknown>;
  updated_at?: string;
}

export interface App {
  id: string;
  scope: string;
  name: string;
  version: string;
  icon?: string;
  grants: string[];
}

export interface Opened {
  app: App;
  atom: AtomSeen;
  frame: string;
  token: string;
}

export const state: { me: { id: string; name: string } | null; view: "home" | "files"; path: AtomSeen[]; open: Opened | null } = {
  me: null,
  view: "home",
  path: [],
  open: null,
};

let drawing: () => void = () => {};
/** What a view drawn now undoes when it is left: a listener of the window, a timer. */
let leaving: (() => void)[] = [];

/** Says what to undo when the view drawn now is left, however it is left. */
export function onLeave(undo: () => void): void {
  leaving.push(undo);
}

function leave(): void {
  const undo = leaving;
  leaving = [];
  for (const each of undo) each();
}

/** Forgets all of who was signed in: nothing of one user is drawn for the next in the same tab. */
export function forget(): void {
  leave();
  state.me = null;
  state.view = "home";
  state.path = [];
  state.open = null;
}

/** Says what draws the shell: the main module, once. */
export function drawWith(draw: () => void): void {
  drawing = draw;
}

/** Draws the shell again, as `state` now says. */
export function redraw(): void {
  leave();
  drawing();
}
