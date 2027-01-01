// FL2, FL19: lazily loaded validation and reconciliation for pre-reload pending preferences
// kept in per-tab `sessionStorage` (`{ who, at, patch }`) so `prefs.ts` stays minimal inside `activity.tsx` (SH4).

import type { AtomsOrder, AtomsOrderBy, AtomsOrderDir, AtomsViewMode, PrefsPatch, PrefsPayload } from "./prefs";

export const PREFS_PENDING_KEY = "atom.prefs.pending";
export const PREFS_PENDING_TTL_MS = 10_000;

const KERNEL_ID = /^[0-9A-Za-z]{12}$/;
const VALID_VIEWS = new Set<string>(["columns", "list", "tiles", "explorer"]);
const VALID_ORDER_BY = new Set<string>(["name", "changed", "kind"]);
const VALID_ORDER_DIR = new Set<string>(["asc", "desc"]);

function isOrder(value: unknown): value is AtomsOrder {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const obj = value as { by?: unknown; dir?: unknown };
  return (
    typeof obj.by === "string" &&
    VALID_ORDER_BY.has(obj.by) &&
    typeof obj.dir === "string" &&
    VALID_ORDER_DIR.has(obj.dir)
  );
}

/** Keeps only allowlisted UI preference keys with validated values (drops unknown or `__proto__` keys). */
export function sanitizePrefsPatch(raw: unknown): PrefsPatch | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const out: PrefsPatch = {};
  let hasAny = false;
  if (typeof obj.show_properties === "boolean") {
    out.show_properties = obj.show_properties;
    hasAny = true;
  }
  if (typeof obj.atoms_view === "string" && VALID_VIEWS.has(obj.atoms_view)) {
    out.atoms_view = obj.atoms_view as AtomsViewMode;
    hasAny = true;
  }
  if (isOrder(obj.atoms_order)) {
    out.atoms_order = { by: obj.atoms_order.by as AtomsOrderBy, dir: obj.atoms_order.dir as AtomsOrderDir };
    hasAny = true;
  }
  return hasAny ? out : null;
}

export function clearPendingPrefs(): void {
  try {
    sessionStorage.removeItem(PREFS_PENDING_KEY);
  } catch {
    // Storage unavailable.
  }
}

export function writePendingPrefs(who: string, patch: PrefsPatch, at = Date.now()): void {
  if (!KERNEL_ID.test(who) || !Number.isFinite(at)) {
    clearPendingPrefs();
    return;
  }
  const clean = sanitizePrefsPatch(patch);
  if (clean === null) {
    clearPendingPrefs();
    return;
  }
  try {
    sessionStorage.setItem(PREFS_PENDING_KEY, JSON.stringify({ who, at, patch: clean }));
  } catch {
    // Storage unavailable.
  }
}

export function readPendingEntry(who: string | null): { at: number; patch: PrefsPatch } | null {
  try {
    const raw = sessionStorage.getItem(PREFS_PENDING_KEY);
    if (raw === null) return null;
    if (who === null || !KERNEL_ID.test(who)) {
      clearPendingPrefs();
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      clearPendingPrefs();
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.who !== who || typeof obj.at !== "number" || !Number.isFinite(obj.at)) {
      clearPendingPrefs();
      return null;
    }
    const now = Date.now();
    // Expired (> 10 s) or clock moved backwards: drop pending prefs so the server wins.
    if (now < obj.at || now - obj.at > PREFS_PENDING_TTL_MS) {
      clearPendingPrefs();
      return null;
    }
    const patch = sanitizePrefsPatch(obj.patch);
    if (patch === null) {
      clearPendingPrefs();
      return null;
    }
    return { at: obj.at, patch };
  } catch {
    clearPendingPrefs();
    return null;
  }
}

export function dropPendingKey(who: string | null, key: keyof PrefsPatch): void {
  const current = readPendingEntry(who);
  if (current === null || who === null) return;
  const next: PrefsPatch = { ...current.patch };
  delete next[key];
  writePendingPrefs(who, next, current.at);
}

export interface ReconciledPrefs {
  showProperties?: boolean;
  atomsView: AtomsViewMode;
  atomsOrder: AtomsOrder;
}

/**
 * Reconciles a server `GET /api/v1/me/prefs` payload with any valid pending entry for `who`.
 * Confirmed keys are dropped from storage; remaining unconfirmed keys keep their original `at`.
 */
export function reconcilePendingPrefs(
  who: string | null,
  data: PrefsPayload,
  propVerMatches: boolean,
  serverView: AtomsViewMode,
  serverOrder: AtomsOrder,
  fallbackShowProperties: boolean,
): ReconciledPrefs {
  const entry = readPendingEntry(who);
  if (entry === null) {
    return {
      ...(propVerMatches && typeof data.show_properties === "boolean" ? { showProperties: data.show_properties } : {}),
      atomsView: serverView,
      atomsOrder: serverOrder,
    };
  }
  const keep: PrefsPatch = {};
  let hasKeep = false;

  let nextShow: boolean | undefined;
  if (propVerMatches) {
    const serverShow = typeof data.show_properties === "boolean" ? data.show_properties : fallbackShowProperties;
    if (entry.patch.show_properties !== undefined && entry.patch.show_properties !== serverShow) {
      keep.show_properties = entry.patch.show_properties;
      hasKeep = true;
      nextShow = entry.patch.show_properties;
    } else if (typeof data.show_properties === "boolean") {
      nextShow = data.show_properties;
    }
  } else if (entry.patch.show_properties !== undefined) {
    keep.show_properties = entry.patch.show_properties;
    hasKeep = true;
  }

  let nextView = serverView;
  if (entry.patch.atoms_view !== undefined && entry.patch.atoms_view !== serverView) {
    keep.atoms_view = entry.patch.atoms_view;
    hasKeep = true;
    nextView = entry.patch.atoms_view;
  }

  let nextOrder = serverOrder;
  if (
    entry.patch.atoms_order !== undefined &&
    (entry.patch.atoms_order.by !== serverOrder.by || entry.patch.atoms_order.dir !== serverOrder.dir)
  ) {
    keep.atoms_order = entry.patch.atoms_order;
    hasKeep = true;
    nextOrder = { by: entry.patch.atoms_order.by, dir: entry.patch.atoms_order.dir };
  }

  if (hasKeep && who !== null) writePendingPrefs(who, keep, entry.at);
  else clearPendingPrefs();

  return {
    ...(nextShow !== undefined ? { showProperties: nextShow } : {}),
    atomsView: nextView,
    atomsOrder: nextOrder,
  };
}
