// Unit tests for Focus's third layout case in `src/shell/ui/layout.ts` and `focusShown` in `src/shell/focus.ts`.
// Uses dynamic shell imports so root `bun check` never pulls DOM libs into server checking.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultShellGlobals, installShellPage } from "./testing/shell-globals";

// Load narrow on purpose: verifies FOCUS_ROOM never depends on initial window width.
let widthPx = 390;
const mqListeners: Array<{ query: string; fn: (ev: { matches: boolean }) => void }> = [];

function matchesQuery(query: string): boolean {
  if (query === "print") return false;
  if (query.includes("(hover: hover)")) return widthPx >= 700;
  const m = query.match(/min-width:\s*([\d.]+)em/);
  if (!m) return false;
  const needPx = parseFloat(m[1]!) * 16;
  return widthPx >= needPx;
}

const setWidth = (px: number) => {
  widthPx = px;
  for (const l of mqListeners) l.fn({ matches: matchesQuery(l.query) });
};

const savedExtra = new Map<string, PropertyDescriptor | undefined>();
savedExtra.set("requestAnimationFrame", Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame"));
savedExtra.set("sessionStorage", Object.getOwnPropertyDescriptor(globalThis, "sessionStorage"));

const defaults = defaultShellGlobals();
const restoreGlobals = installShellPage({
  window: {
    ...(defaults.window as Record<string, unknown>),
    matchMedia: (query: string) => ({
      get matches() {
        return matchesQuery(query);
      },
      addEventListener: (type: string, fn: (ev: { matches: boolean }) => void) => {
        if (type === "change") mqListeners.push({ query, fn });
      },
      removeEventListener: () => {},
    }),
  },
});

Object.defineProperty(globalThis, "requestAnimationFrame", { value: (fn: () => void) => (fn(), 1), configurable: true, writable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: { getItem: () => null, setItem: () => {}, removeItem: () => {} }, configurable: true, writable: true });

afterAll(() => {
  restoreGlobals();
  for (const [key, desc] of savedExtra) {
    if (desc !== undefined) Object.defineProperty(globalThis, key, desc);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

const FOCUS_MOD = "../shell/focus";
const STATE_MOD = "../shell/state";
const LAYOUT_MOD = "../shell/ui/layout";
const ATOMS_LAYOUT_MOD = "../shell/ui/atoms-layout";

type Sig<T> = { value: T };

const focus = (await import(FOCUS_MOD)) as {
  focusOn: Sig<{ id: string; who: string } | null>;
  focusShown: Sig<boolean>;
  setFocus: (pair: readonly [string, string] | null) => void;
};
const state = (await import(STATE_MOD)) as {
  place: Sig<string>;
  atomsBin: Sig<boolean>;
  way: Sig<Array<{ id: string; name: string; type: string }>>;
  forget: () => void;
};
const baseLayout = (await import(LAYOUT_MOD)) as {
  FOCUS_ROOM: number;
  sideBar: Sig<boolean>;
  rail: Sig<boolean>;
  columns: Sig<boolean>;
};
const atomsLayout = (await import(ATOMS_LAYOUT_MOD)) as {
  explorerCanSplit: Sig<boolean>;
  listPanelDefault: Sig<boolean>;
};
const layout = { ...baseLayout, ...atomsLayout };

beforeEach(() => {
  state.forget();
  focus.setFocus(null);
  state.place.value = "atoms";
  state.atomsBin.value = false;
  state.way.value = [
    { id: "dir-u1", name: "My Atoms", type: "atom.user.directory" },
    { id: "f1", name: "Renovation", type: "atom.folder" },
  ];
  setWidth(1280);
});

describe("Focus layout third case and focusShown", () => {
  test("FOCUS_ROOM matches --focus-room-wide in focus.css", () => {
    const css = readFileSync(join(import.meta.dir, "..", "shell", "ui", "focus.css"), "utf8");
    const m = css.match(/--focus-room-wide:\s*([\d.]+)rem;/);
    expect(m).not.toBeNull();
    expect(baseLayout.FOCUS_ROOM).toBe(2 * parseFloat(m![1]!));
  });

  test("focusShown is true only on Atoms (non-Bin) when the focused folder is on way", () => {
    expect(focus.focusShown.value).toBe(false);
    focus.setFocus(["f1", "u1"]);
    expect(focus.focusShown.value).toBe(true);

    // Non-Atoms places and Bin keep Focus waiting, not drawn.
    state.place.value = "home";
    expect(focus.focusShown.value).toBe(false);
    state.place.value = "atoms";
    state.atomsBin.value = true;
    expect(focus.focusShown.value).toBe(false);
    state.atomsBin.value = false;

    // Unreachable/empty way never draws Focus.
    state.way.value = [];
    expect(focus.focusShown.value).toBe(false);
  });

  test("rail, columns, explorerCanSplit, and listPanelDefault use window minus Focus room (load narrow, widen)", () => {
    // Loaded narrow (390px, --focus-room: 0.5rem); widening must still use wide Focus room (2.5rem = 40px).
    focus.setFocus(["f1", "u1"]);
    setWidth(1024); // 64em: 64 - 2.5 = 61.5em (< 62.5em) -> false (would be true if 1rem were cached!)
    expect(layout.columns.value).toBe(false);
    setWidth(1040); // 65em: 65 - 2.5 = 62.5em -> true
    expect(layout.columns.value).toBe(true);

    focus.setFocus(null);
    // At 1152px (72em):
    //   without Focus: whole sidebar 15em leaves 57em (< 62.5em) -> rail=true, listPanelDefault=false (needs 68.75+4.25=73em = 1168px)
    //   with Focus: 72em - 2.5em = 69.5em (>= 68.75em) -> rail=false, columns=true, listPanelDefault=true!
    setWidth(1152);
    expect(layout.sideBar.value).toBe(true);
    expect(layout.rail.value).toBe(true);
    expect(layout.listPanelDefault.value).toBe(false);

    focus.setFocus(["f1", "u1"]);
    expect(layout.rail.value).toBe(false);
    expect(layout.columns.value).toBe(true);
    expect(layout.explorerCanSplit.value).toBe(true);
    expect(layout.listPanelDefault.value).toBe(true);

    // At 736px (46em):
    //   without Focus: beside rail (4.25em) leaves 41.75em (< 42.5em) -> explorerCanSplit=false
    //   with Focus: 46em - 2.5em = 43.5em (>= 42.5em) -> explorerCanSplit=true!
    focus.setFocus(null);
    setWidth(736);
    expect(layout.sideBar.value).toBe(true);
    expect(layout.explorerCanSplit.value).toBe(false);

    focus.setFocus(["f1", "u1"]);
    expect(layout.explorerCanSplit.value).toBe(true);
    expect(layout.columns.value).toBe(false);
    expect(layout.listPanelDefault.value).toBe(false);
    expect(layout.rail.value).toBe(false);

    // On a phone (390px): sideBar=false, all split signals stay false.
    setWidth(390);
    expect(layout.sideBar.value).toBe(false);
    expect(layout.rail.value).toBe(false);
    expect(layout.columns.value).toBe(false);
    expect(layout.explorerCanSplit.value).toBe(false);
    expect(layout.listPanelDefault.value).toBe(false);
  });
});
