// UX1, UX4, UX20: pure storage, debounced persistence, and drag math for Split dividers.
// Kept free of DOM/Preact types so server unit tests can import it directly without pulling in DOM libs.

export const PANES_STORAGE_KEY = "atom.panes";
export const MIN_PANE_REM = 4;
export const MAX_PANE_REM = 120;

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface EventTargetLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

function getStorage(): StorageLike | undefined {
  return (globalThis as { localStorage?: StorageLike }).localStorage;
}

function getWindow(): EventTargetLike | undefined {
  return (globalThis as { window?: EventTargetLike }).window;
}

export function clamp(n: number, min: number, max: number): number {
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

export function roundRem(rem: number): number {
  return Math.round(rem * 100) / 100;
}

/** Parses `localStorage["atom.panes"]`, dropping corrupt JSON, non-numbers, and out-of-range values. */
export function parseStoredPanes(raw: string | null): Record<string, number> {
  if (raw === null) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "number" && Number.isFinite(v) && v >= MIN_PANE_REM && v <= MAX_PANE_REM) {
        out[k] = roundRem(v);
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** Reads a persisted pane width in rem (`localStorage["atom.panes"]`), or `null` when missing/invalid. */
export function readPaneWidth(name: string | undefined): number | null {
  if (!name) return null;
  try {
    const storage = getStorage();
    if (storage === undefined) return null;
    const map = parseStoredPanes(storage.getItem(PANES_STORAGE_KEY));
    return map[name] ?? null;
  } catch {
    return null;
  }
}

/** Persists one pane width in rem, or deletes the key when `rem === null`. Never throws. */
export function writePaneWidth(name: string, rem: number | null): void {
  try {
    const storage = getStorage();
    if (storage === undefined) return;
    const map = parseStoredPanes(storage.getItem(PANES_STORAGE_KEY));
    if (rem === null) {
      delete map[name];
    } else if (Number.isFinite(rem)) {
      map[name] = roundRem(clamp(rem, MIN_PANE_REM, MAX_PANE_REM));
    }
    if (Object.keys(map).length === 0) {
      storage.removeItem(PANES_STORAGE_KEY);
    } else {
      storage.setItem(PANES_STORAGE_KEY, JSON.stringify(map));
    }
  } catch {
    // Storage refused or full: keep the change for this page only.
  }
}

export interface DebouncedWriter {
  schedule(rem: number | null): void;
  flush(): void;
  cancel(): void;
}

/** Coalesces rapid width writes (keyboard nudges, resets) and flushes cleanly on unmount or pagehide. */
export function createDebouncedWriter(name: string, delayMs = 300): DebouncedWriter {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let hasPending = false;
  let pending: number | null = null;
  let listeningPageHide = false;
  const detachPageHide = () => {
    const win = getWindow();
    if (listeningPageHide && win !== undefined) {
      win.removeEventListener("pagehide", flush);
      listeningPageHide = false;
    }
  };
  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    detachPageHide();
    if (!hasPending) return;
    const value = pending;
    hasPending = false;
    pending = null;
    writePaneWidth(name, value);
  };
  return {
    schedule(rem: number | null) {
      pending = rem;
      hasPending = true;
      const win = getWindow();
      if (!listeningPageHide && win !== undefined) {
        win.addEventListener("pagehide", flush);
        listeningPageHide = true;
      }
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(flush, delayMs);
    },
    flush,
    cancel() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      detachPageHide();
      hasPending = false;
      pending = null;
    },
  };
}

export interface SplitLimits {
  minPx: number;
  maxPx: number;
  rootPx: number;
}

/** Applies a pointer delta, keeping `side="end"` and RTL sign flipping solely inside Split. */
export function applyDragDelta(
  startPx: number,
  clientX: number,
  startX: number,
  side: "start" | "end",
  limits: SplitLimits,
  rtl = false,
): number {
  const rawDelta = clientX - startX;
  const signed = (side === "end" ? -rawDelta : rawDelta) * (rtl ? -1 : 1);
  return clamp(startPx + signed, limits.minPx, limits.maxPx);
}
