// Focus state kept in Home's entry chunk (SH4): the active pair, sessionStorage key, and last
// place visited inside Focus for returning from "Atoms" in the side bar.
import { computed, signal } from "@preact/signals";
import type { ComponentType } from "preact";
import { atomsBin, place, way } from "./state";

export type FocusPair = readonly [id: string, who: string];
export interface FocusState {
  id: string;
  who: string;
}
export interface FocusPlace {
  id: string;
  chosen?: string | null;
  open?: boolean;
}

export const FOCUS_KEY = "atom.focus";
export const focusOn = signal<FocusState | null>(null);
export const focusHead = signal<ComponentType | null>(null);
export const focusLoading = signal(false);
export const focusInside: { current: { id: string; place: FocusPlace } | null } = { current: null };

const store = (p: FocusPair | null): void => {
  try {
    if (p) sessionStorage.setItem(FOCUS_KEY, JSON.stringify(p));
    else sessionStorage.removeItem(FOCUS_KEY);
  } catch {
    // Storage unavailable.
  }
};

const KERNEL_ID = /^[0-9A-Za-z]{12}$/;

export const validFocus = (raw: unknown, who: string | null): FocusPair | null =>
  who !== null &&
  KERNEL_ID.test(who) &&
  Array.isArray(raw) &&
  raw.length === 2 &&
  typeof raw[0] === "string" &&
  KERNEL_ID.test(raw[0]) &&
  raw[1] === who
    ? [raw[0], raw[1]]
    : null;

export function readStoredFocus(who: string | null): FocusPair | null {
  try {
    const raw = sessionStorage.getItem(FOCUS_KEY);
    if (raw === null) return null;
    const valid = validFocus(JSON.parse(raw), who);
    if (valid === null) store(null);
    return valid;
  } catch {
    store(null);
    return null;
  }
}

export function setFocus(pair: FocusPair | null): void {
  focusOn.value = pair ? { id: pair[0], who: pair[1] } : null;
  if (!pair) focusLoading.value = false;
  if (!pair || focusInside.current?.id !== pair[0]) focusInside.current = null;
  store(pair);
}

/** Returns the focused folder from `way` when Focus is active and on that way, else null (never drawn on `way = []`). */
export const focusedAtomOn = <T extends { id: string }>(list: readonly T[]): T | null => {
  const f = focusOn.value;
  return f === null ? null : (list.find(a => a.id === f.id) ?? null);
};

/** True only when Atoms (not Bin) is shown with an active Focus folder present on `way`. */
export const focusShown = computed(() => place.value === "atoms" && !atomsBin.value && focusedAtomOn(way.value) !== null);
