// UX1, UX4, UX20: unit tests for Split pane storage, debounced writer flush, and sign flipping.

import { describe, expect, test } from "bun:test";
import { installShellGlobals } from "./testing/shell-globals";
import {
  PANES_STORAGE_KEY,
  applyDragDelta,
  createDebouncedWriter,
  parseStoredPanes,
  readPaneWidth,
  writePaneWidth,
} from "../shell/ui/split-state";

function makeMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
    dump: () => Object.fromEntries(store.entries()),
  };
}

describe("Split storage and geometry (UX1, UX20)", () => {
  test("readPaneWidth and parseStoredPanes ignore corrupt JSON, non-numbers, and out-of-range widths", () => {
    const storage = makeMemoryStorage();
    const restore = installShellGlobals({ localStorage: storage });
    try {
      expect(readPaneWidth("tree")).toBeNull();
      expect(readPaneWidth(undefined)).toBeNull();

      storage.setItem(PANES_STORAGE_KEY, "{not json");
      expect(parseStoredPanes("{not json")).toEqual({});
      expect(readPaneWidth("tree")).toBeNull();

      storage.setItem(PANES_STORAGE_KEY, JSON.stringify(["nope"]));
      expect(readPaneWidth("tree")).toBeNull();

      storage.setItem(
        PANES_STORAGE_KEY,
        JSON.stringify({
          tree: 18.25,
          tooSmall: 2,
          tooLarge: 200,
          str: "20",
          info: 19.336,
        }),
      );
      expect(readPaneWidth("tree")).toBe(18.25);
      expect(readPaneWidth("tooSmall")).toBeNull();
      expect(readPaneWidth("tooLarge")).toBeNull();
      expect(readPaneWidth("str")).toBeNull();
      expect(readPaneWidth("info")).toBe(19.34);
    } finally {
      restore();
    }
  });

  test("writePaneWidth persists clamped values and removes empty storage key on delete", () => {
    const storage = makeMemoryStorage();
    const restore = installShellGlobals({ localStorage: storage });
    try {
      writePaneWidth("tree", 20.5);
      writePaneWidth("info", 1); // clamped to MIN_PANE_REM (4)
      expect(JSON.parse(storage.getItem(PANES_STORAGE_KEY)!)).toEqual({ tree: 20.5, info: 4 });

      writePaneWidth("tree", null);
      expect(JSON.parse(storage.getItem(PANES_STORAGE_KEY)!)).toEqual({ info: 4 });

      writePaneWidth("info", null);
      expect(storage.getItem(PANES_STORAGE_KEY)).toBeNull();
    } finally {
      restore();
    }
  });

  test("writePaneWidth and readPaneWidth never throw when localStorage is refused", () => {
    const throwingStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {
        throw new Error("denied");
      },
      clear: () => {},
      key: () => null,
      length: 0,
    };
    const restore = installShellGlobals({ localStorage: throwingStorage });
    try {
      expect(readPaneWidth("tree")).toBeNull();
      expect(() => writePaneWidth("tree", 22)).not.toThrow();
    } finally {
      restore();
    }
  });

  test("createDebouncedWriter coalesces rapid updates and flushes pending write on unmount", async () => {
    const storage = makeMemoryStorage();
    const restore = installShellGlobals({ localStorage: storage });
    try {
      const writer = createDebouncedWriter("tree", 300);
      writer.schedule(15);
      writer.schedule(18);
      writer.schedule(21.5);
      expect(storage.getItem(PANES_STORAGE_KEY)).toBeNull();

      // Unmount flushes rather than dropping the queued write.
      writer.flush();
      expect(JSON.parse(storage.getItem(PANES_STORAGE_KEY)!)).toEqual({ tree: 21.5 });

      // Cancel drops queued write when a drag commits directly.
      writer.schedule(25);
      writer.cancel();
      writer.flush();
      expect(JSON.parse(storage.getItem(PANES_STORAGE_KEY)!)).toEqual({ tree: 21.5 });
    } finally {
      restore();
    }
  });

  test("createDebouncedWriter flushes a pending write on window pagehide", () => {
    const storage = makeMemoryStorage();
    const listeners = new Map<string, Set<() => void>>();
    const fakeWindow = {
      addEventListener(type: string, fn: () => void) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        listeners.get(type)?.delete(fn);
      },
    };
    const restore = installShellGlobals({ localStorage: storage, window: fakeWindow });
    try {
      const writer = createDebouncedWriter("tree", 300);
      writer.schedule(24.5);
      expect(storage.getItem(PANES_STORAGE_KEY)).toBeNull();
      expect(listeners.get("pagehide")?.size).toBe(1);
      for (const fn of [...(listeners.get("pagehide") ?? [])]) fn();
      expect(JSON.parse(storage.getItem(PANES_STORAGE_KEY)!)).toEqual({ tree: 24.5 });
      expect(listeners.get("pagehide")?.size).toBe(0);
    } finally {
      restore();
    }
  });

  test("applyDragDelta keeps side='end' and RTL sign flipping inside Split", () => {
    const limits = { minPx: 176, maxPx: 600, rootPx: 16 };
    // Start pane grows when dragged right (+50) and shrinks when dragged left (-50).
    expect(applyDragDelta(260, 310, 260, "start", limits, false)).toBe(310);
    expect(applyDragDelta(260, 210, 260, "start", limits, false)).toBe(210);

    // End pane grows when dragged left (-50) and shrinks when dragged right (+50).
    expect(applyDragDelta(300, 250, 300, "end", limits, false)).toBe(350);
    expect(applyDragDelta(300, 350, 300, "end", limits, false)).toBe(250);

    // Clamping respects minPx and maxPx.
    expect(applyDragDelta(200, 50, 200, "start", limits, false)).toBe(176);
    expect(applyDragDelta(550, 700, 550, "start", limits, false)).toBe(600);
    expect(applyDragDelta(550, 350, 550, "end", limits, false)).toBe(600);

    // RTL flips the horizontal delta sign.
    expect(applyDragDelta(260, 210, 260, "start", limits, true)).toBe(310);
    expect(applyDragDelta(300, 350, 300, "end", limits, true)).toBe(350);
  });
});
