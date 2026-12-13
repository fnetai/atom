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

export const state: { me: { name: string } | null; view: "home" | "files"; path: AtomSeen[]; open: Opened | null } = {
  me: null,
  view: "home",
  path: [],
  open: null,
};

let drawing: () => void = () => {};

/** Says what draws the shell: the main module, once. */
export function drawWith(draw: () => void): void {
  drawing = draw;
}

/** Draws the shell again, as `state` now says. */
export function redraw(): void {
  drawing();
}
