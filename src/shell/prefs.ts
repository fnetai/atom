// FL2, UX1: per-user shell preferences (`GET` / `PUT /api/v1/me/prefs`), fetched lazily
// on Atoms and You (outside SH4's 4-request Home cap) and synced with `⌘⇧.` on Apple platforms.

import { signal } from "@preact/signals";
import { addressOf, replacePath, show } from "./address";
import { announce, onSignOutClean } from "./announce";
import { api } from "./api";
import { SEED_ROOTS } from "./kinds";
import { me, notice, place, way } from "./state";
import { sideBar } from "./ui/layout";
import { said } from "./words";

export type AtomsViewMode = "columns" | "list" | "tiles" | "explorer";
export type AtomsOrderBy = "name" | "changed" | "kind";
export type AtomsOrderDir = "asc" | "desc";
export interface AtomsOrder {
  by: AtomsOrderBy;
  dir: AtomsOrderDir;
}

const VALID_VIEWS = new Set<string>(["columns", "list", "tiles", "explorer"]);
const VALID_ORDER_BY = new Set<string>(["name", "changed", "kind"]);
const VALID_ORDER_DIR = new Set<string>(["asc", "desc"]);

export const DEFAULT_ATOMS_VIEW: AtomsViewMode = "explorer";
export const DEFAULT_ATOMS_ORDER: AtomsOrder = { by: "name", dir: "asc" };
export const PREFS_PENDING_KEY = "atom.prefs.pending";
export const PREFS_PENDING_TTL_MS = 10_000;

const KERNEL_ID = /^[0-9A-Za-z]{12}$/;

function parseView(v: unknown): AtomsViewMode {
  return typeof v === "string" && VALID_VIEWS.has(v) ? (v as AtomsViewMode) : DEFAULT_ATOMS_VIEW;
}

function parseOrder(v: unknown): AtomsOrder {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return { ...DEFAULT_ATOMS_ORDER };
  const obj = v as { by?: unknown; dir?: unknown };
  if (typeof obj.by === "string" && VALID_ORDER_BY.has(obj.by) && typeof obj.dir === "string" && VALID_ORDER_DIR.has(obj.dir)) {
    return { by: obj.by as AtomsOrderBy, dir: obj.dir as AtomsOrderDir };
  }
  return { ...DEFAULT_ATOMS_ORDER };
}

interface PrefsPayload {
  show_system_atoms?: boolean;
  show_properties?: boolean;
  atoms_view?: AtomsViewMode;
  atoms_order?: AtomsOrder;
  error?: string;
}

type PrefsPatch = Partial<{ show_properties: boolean; atoms_view: AtomsViewMode; atoms_order: AtomsOrder }>;

function sanitizePrefsPatch(raw: unknown): PrefsPatch | null {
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
  if (typeof obj.atoms_order === "object" && obj.atoms_order !== null && !Array.isArray(obj.atoms_order)) {
    const order = obj.atoms_order as Record<string, unknown>;
    if (
      typeof order.by === "string" &&
      VALID_ORDER_BY.has(order.by) &&
      typeof order.dir === "string" &&
      VALID_ORDER_DIR.has(order.dir)
    ) {
      out.atoms_order = { by: order.by as AtomsOrderBy, dir: order.dir as AtomsOrderDir };
      hasAny = true;
    }
  }
  return hasAny ? out : null;
}

function clearPendingPrefs(): void {
  try {
    sessionStorage.removeItem(PREFS_PENDING_KEY);
  } catch {
    // Storage unavailable.
  }
}

function writePendingPrefs(who: string, patch: PrefsPatch, at = Date.now()): void {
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

function readPendingEntry(who: string | null): { at: number; patch: PrefsPatch } | null {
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
    // Expired or clock moved backwards: drop pending prefs so server wins.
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

function dropPendingKeys(keys: readonly (keyof PrefsPatch)[]): void {
  const who = me.value?.id ?? null;
  const current = readPendingEntry(who);
  if (current === null || who === null) return;
  const next: PrefsPatch = { ...current.patch };
  for (const k of keys) delete next[k];
  writePendingPrefs(who, next, current.at);
}

/** FL2: whether the `System` section is shown in Atoms (default false). */
export const showSystemAtoms = signal(false);
/** FL19: whether Markdown Properties start expanded in `@avioos/editor` read mode (default true). */
export const showProperties = signal(true);
/** UX1: persisted Atoms view on wide/tablet screens (default Explorer; never written from phone). */
export const atomsView = signal<AtomsViewMode>(DEFAULT_ATOMS_VIEW);
/** UX10: persisted Atoms sort order across folders (default Name ascending). */
export const atomsOrder = signal<AtomsOrder>({ ...DEFAULT_ATOMS_ORDER });
/** Whether `/api/v1/me/prefs` has been loaded at least once for the current session. */
export const prefsLoaded = signal(false);
/** Whether a `PUT /api/v1/me/prefs` write is currently in flight. */
export const prefsBusy = signal(false);
/** Plain-language failure from the most recent `PUT /api/v1/me/prefs`, or empty string. */
export const prefsError = signal("");

let gen = 0;
let propSeq = 0;
let propVer = 0;
let serverShowProperties = true;
let viewSeq = 0;
let orderSeq = 0;
let inFlight: Promise<boolean> | null = null;
let prefsWriteInFlight: Promise<boolean> | null = null;
let pendingPatch: PrefsPatch | null = null;
let inFlightBody: PrefsPatch | null = null;
let inFlightAbort: AbortController | null = null;

onSignOutClean(() => {
  clearPendingPrefs();
  gen++;
  propSeq = 0;
  propVer = 0;
  serverShowProperties = true;
  viewSeq = 0;
  orderSeq = 0;
  inFlight = null;
  prefsWriteInFlight = null;
  pendingPatch = null;
  inFlightAbort?.abort();
  inFlightAbort = null;
  inFlightBody = null;
  showSystemAtoms.value = false;
  showProperties.value = true;
  atomsView.value = DEFAULT_ATOMS_VIEW;
  atomsOrder.value = { ...DEFAULT_ATOMS_ORDER };
  prefsLoaded.value = false;
  prefsBusy.value = false;
  prefsError.value = "";
});

/** FL2: layout-safe `.` key match for `⌘⇧.` (US QWERTY emits `">"` with `Shift`, code `"Period"`). */
export function isPeriod(event: KeyboardEvent): boolean {
  return event.key === "." || event.key === ">" || event.code === "Period";
}

/** Whether `atom` is one of the five seed roots hidden under `System` by default. */
export function isSeedRoot(atom: { urn?: string | null } | undefined): boolean {
  return atom?.urn !== undefined && atom.urn !== null && SEED_ROOTS.includes(atom.urn);
}

function applyPrefsData(data: PrefsPayload, startPropVer?: number): void {
  const who = me.value?.id ?? null;
  const entry = readPendingEntry(who);
  const pending = entry?.patch ?? null;
  const remaining: PrefsPatch = {};
  let hasRemaining = false;

  showSystemAtoms.value = data.show_system_atoms === true;

  if (startPropVer === undefined || propVer === startPropVer) {
    if (typeof data.show_properties === "boolean") serverShowProperties = data.show_properties;
    if (pending?.show_properties !== undefined) {
      if (data.show_properties === pending.show_properties) {
        if (propSeq === 0) showProperties.value = data.show_properties;
      } else {
        remaining.show_properties = pending.show_properties;
        hasRemaining = true;
        if (propSeq === 0) showProperties.value = pending.show_properties;
      }
    } else if (typeof data.show_properties === "boolean" && propSeq === 0) {
      showProperties.value = data.show_properties;
    }
  } else if (pending?.show_properties !== undefined) {
    remaining.show_properties = pending.show_properties;
    hasRemaining = true;
  }

  // A local view or order choice wins over server GET or show_system_atoms PUT answers until reload or sign-out.
  const serverView = parseView(data.atoms_view);
  if (pending?.atoms_view !== undefined) {
    if (serverView === pending.atoms_view) {
      if (viewSeq === 0) atomsView.value = serverView;
    } else {
      remaining.atoms_view = pending.atoms_view;
      hasRemaining = true;
      if (viewSeq === 0) atomsView.value = pending.atoms_view;
    }
  } else if (viewSeq === 0) {
    atomsView.value = serverView;
  }

  const serverOrder = parseOrder(data.atoms_order);
  if (pending?.atoms_order !== undefined) {
    if (serverOrder.by === pending.atoms_order.by && serverOrder.dir === pending.atoms_order.dir) {
      if (orderSeq === 0) atomsOrder.value = serverOrder;
    } else {
      remaining.atoms_order = pending.atoms_order;
      hasRemaining = true;
      if (orderSeq === 0) atomsOrder.value = { by: pending.atoms_order.by, dir: pending.atoms_order.dir };
    }
  } else if (orderSeq === 0) {
    atomsOrder.value = serverOrder;
  }

  if (entry !== null) {
    if (hasRemaining && who !== null) writePendingPrefs(who, remaining, entry.at);
    else clearPendingPrefs();
  }

  prefsLoaded.value = true;
  prefsError.value = "";
}

/** Lazily loads `GET /api/v1/me/prefs` once (or refreshes on passive sync). Never called on Home load (SH4). */
export async function ensurePrefs(passive = false): Promise<boolean> {
  if (me.value === null) return false;
  if (!passive && prefsLoaded.value) return showSystemAtoms.value;
  if (inFlight !== null) return inFlight;
  const now = gen;
  const startPropVer = propVer;
  const task = (async () => {
    const res = await api<PrefsPayload>("/api/v1/me/prefs", { passive: true });
    if (gen !== now) return false;
    if (res.ok && res.data !== null) {
      applyPrefsData(res.data, startPropVer);
    }
    return showSystemAtoms.value;
  })();
  inFlight = task;
  try {
    return await task;
  } finally {
    if (inFlight === task) inFlight = null;
  }
}

function enqueuePrefsPatch(patch: PrefsPatch, now: number): Promise<boolean> {
  pendingPatch = { ...pendingPatch, ...patch };
  if (prefsWriteInFlight !== null) return prefsWriteInFlight;
  let flush!: Promise<boolean>;
  flush = (async (): Promise<boolean> => {
    let ok = true;
    try {
      while (pendingPatch !== null && gen === now) {
        const body = pendingPatch;
        pendingPatch = null;
        const sentPropSeq = propSeq;
        const sentViewSeq = viewSeq;
        const sentOrderSeq = orderSeq;
        const ctrl = new AbortController();
        inFlightBody = body;
        inFlightAbort = ctrl;
        const res = await api<PrefsPayload>("/api/v1/me/prefs", {
          method: "PUT",
          body,
          signal: ctrl.signal,
        });
        if (inFlightAbort === ctrl) {
          inFlightAbort = null;
          inFlightBody = null;
        }
        if (gen !== now) return false;
        const queued = pendingPatch as PrefsPatch | null;
        if (res.ok && res.data !== null) {
          if (body.show_properties !== undefined) {
            if (typeof res.data.show_properties === "boolean") serverShowProperties = res.data.show_properties;
            if (propSeq === sentPropSeq && queued?.show_properties === undefined) {
              if (typeof res.data.show_properties === "boolean") showProperties.value = res.data.show_properties;
              propSeq = 0;
            }
            propVer++;
          }
          if (body.atoms_view !== undefined && viewSeq === sentViewSeq) atomsView.value = parseView(res.data.atoms_view);
          if (body.atoms_order !== undefined && orderSeq === sentOrderSeq) atomsOrder.value = parseOrder(res.data.atoms_order);
          if (!prefsLoaded.value) applyPrefsData(res.data);
        } else {
          ok = false;
          if (body.show_properties !== undefined && propSeq === sentPropSeq && queued?.show_properties === undefined) {
            showProperties.value = serverShowProperties;
            propSeq = 0;
            propVer++;
          }
        }
      }
      return ok;
    } finally {
      if (prefsWriteInFlight === flush) prefsWriteInFlight = null;
    }
  })();
  prefsWriteInFlight = flush;
  return flush;
}

/** Aborts any in-flight prefs write and flushes merged view/order/show_properties prefs with `keepalive` on unload (skipped after sign-out). */
function flushPendingPrefsOnUnload(): void {
  if (me.value === null || (inFlightBody === null && pendingPatch === null)) return;
  const body = { ...inFlightBody, ...pendingPatch };
  const existing = readPendingEntry(me.value.id);
  writePendingPrefs(me.value.id, existing !== null ? { ...existing.patch, ...body } : body, Date.now());
  if (body.show_properties !== undefined) {
    propSeq = 0;
    propVer++;
  }
  inFlightAbort?.abort();
  inFlightAbort = null;
  inFlightBody = null;
  pendingPatch = null;
  void api("/api/v1/me/prefs", { method: "PUT", body, keepalive: true });
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushPendingPrefsOnUnload);
}

/** Persists `show_properties` silently (no announcement, no banner on failure; already-so writes nothing). */
export function setShowProperties(next: boolean): void {
  if (me.value === null) return;
  if (showProperties.value === next) return;
  dropPendingKeys(["show_properties"]);
  const now = gen;
  propSeq++;
  propVer++;
  showProperties.value = next;
  void enqueuePrefsPatch({ show_properties: next }, now);
}

/** Persists `atoms_view` via serialized partial `PUT /api/v1/me/prefs`. Never writes from a phone (`!sideBar.value`). */
export async function setAtomsView(next: AtomsViewMode): Promise<boolean> {
  if (me.value === null || !sideBar.value) return false;
  if (atomsView.value === next) return true;
  dropPendingKeys(["atoms_view"]);
  const now = gen;
  viewSeq++;
  atomsView.value = next;
  return await enqueuePrefsPatch({ atoms_view: next }, now);
}

/** Persists `atoms_order` via serialized partial `PUT /api/v1/me/prefs` across all folders. */
export async function setAtomsOrder(next: AtomsOrder): Promise<boolean> {
  if (me.value === null) return false;
  dropPendingKeys(["atoms_order"]);
  const now = gen;
  orderSeq++;
  atomsOrder.value = { by: next.by, dir: next.dir };
  return await enqueuePrefsPatch({ atoms_order: next }, now);
}

/** Persists `show_system_atoms` via `PUT /api/v1/me/prefs`, announces the change, and navigates calmly out of hidden system views. */
export async function setShowSystemAtoms(next: boolean): Promise<boolean> {
  if (me.value === null || prefsBusy.value) return false;
  const now = gen;
  const startPropVer = propVer;
  prefsBusy.value = true;
  prefsError.value = "";
  try {
    const res = await api<PrefsPayload>("/api/v1/me/prefs", {
      method: "PUT",
      body: { show_system_atoms: next },
    });
    if (gen !== now) return false;
    if (!res.ok || res.data === null) {
      const msg = said(res.data?.error);
      if (place.value === "you") {
        prefsError.value = msg;
      } else {
        notice.value = { text: msg, tone: "failure" };
        announce(msg);
      }
      return false;
    }
    const saved = res.data.show_system_atoms === true;
    applyPrefsData(res.data, startPropVer);
    if (notice.value?.tone === "failure") notice.value = null;
    announce(saved ? "System atoms shown." : "System atoms hidden.");
    // FL2: toggling OFF while viewing a system atom navigates calmly to `/atoms` without stranding an orphan history entry or stale overlay step.
    if (place.value === "atoms") {
      if (!saved && way.value.length > 0 && isSeedRoot(way.value[0])) {
        const target = { place: "atoms" as const, id: null };
        replacePath(addressOf(target), true);
        void show(target, {}, true);
      } else if (!saved && way.value.length === 0) {
        // If hiding System makes My Atoms the sole visible root, enter My Atoms cleanly.
        const target = { place: "atoms" as const, id: null };
        void show(target, {}, false);
      } else if (
        !saved &&
        way.value.length === 1 &&
        way.value[0]!.id === me.value.directory &&
        addressOf({ place: "atoms", id: way.value[0]!.id }) === "/atoms" &&
        location.pathname !== "/atoms"
      ) {
        // Symmetrically normalize `/atoms/<dirId>` back to `/atoms` when My Atoms becomes the sole visible root (UX9, SC1).
        replacePath("/atoms");
      } else if (saved && way.value.length === 1 && way.value[0]!.id === me.value.directory && location.pathname === "/atoms") {
        // When System becomes visible, keep the URL accurate for the opened My Atoms folder.
        replacePath(`/atoms/${encodeURIComponent(way.value[0]!.id)}`);
      }
    }
    return true;
  } finally {
    if (gen === now) prefsBusy.value = false;
  }
}

/** Toggles `show_system_atoms`, loading current server state first if not yet fetched. */
export async function toggleShowSystemAtoms(): Promise<boolean> {
  if (!prefsLoaded.value) await ensurePrefs(false);
  return setShowSystemAtoms(!showSystemAtoms.value);
}
