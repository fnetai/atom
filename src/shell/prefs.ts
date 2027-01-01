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

export interface PrefsPayload {
  show_system_atoms?: boolean;
  show_properties?: boolean;
  atoms_view?: AtomsViewMode;
  atoms_order?: AtomsOrder;
  error?: string;
}

export type PrefsPatch = Partial<{ show_properties: boolean; atoms_view: AtomsViewMode; atoms_order: AtomsOrder }>;

let pendingModule: typeof import("./prefs-pending") | null = null;

function hasPendingPrefs(): boolean {
  try {
    return sessionStorage.getItem(PREFS_PENDING_KEY) !== null;
  } catch {
    return false;
  }
}

function loadPendingPrefsModule(): Promise<typeof import("./prefs-pending") | null> {
  if (pendingModule !== null) return Promise.resolve(pendingModule);
  return import("./prefs-pending")
    .then(mod => {
      pendingModule = mod;
      return mod;
    })
    .catch(() => null);
}

function dropPendingPrefKey(key: keyof PrefsPatch): void {
  if (!hasPendingPrefs()) return;
  const who = me.value?.id ?? null;
  if (pendingModule !== null) {
    pendingModule.dropPendingKey(who, key);
  } else {
    void loadPendingPrefsModule().then(mod => mod?.dropPendingKey(who, key));
  }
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
  try {
    sessionStorage.removeItem(PREFS_PENDING_KEY);
  } catch {
    // Storage unavailable (private mode or restricted context).
  }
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

function applyPrefsData(d: PrefsPayload, startPropVer?: number): void {
  showSystemAtoms.value = d.show_system_atoms === true;
  const allowShowProperties = startPropVer === undefined || propVer === startPropVer;
  const serverProp = typeof d.show_properties === "boolean" ? d.show_properties : undefined;
  if (allowShowProperties && serverProp !== undefined) serverShowProperties = serverProp;
  const parsedView = parseView(d.atoms_view);
  const parsedOrder = parseOrder(d.atoms_order);
  const merged =
    pendingModule !== null && hasPendingPrefs()
      ? pendingModule.reconcilePendingPrefs(me.value?.id ?? null, d, allowShowProperties, parsedView, parsedOrder, serverShowProperties)
      : null;
  const nextShowProperties = merged !== null ? merged.showProperties : allowShowProperties ? serverProp : undefined;
  if (nextShowProperties !== undefined && propSeq === 0) showProperties.value = nextShowProperties;
  if (viewSeq === 0) atomsView.value = merged !== null ? merged.atomsView : parsedView;
  if (orderSeq === 0) atomsOrder.value = merged !== null ? merged.atomsOrder : parsedOrder;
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
      if (pendingModule === null && hasPendingPrefs()) {
        await loadPendingPrefsModule();
        if (gen !== now) return false;
      }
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
  const prev = pendingModule?.readPendingEntry(me.value.id)?.patch;
  try {
    sessionStorage.setItem(
      PREFS_PENDING_KEY,
      JSON.stringify({ who: me.value.id, at: Date.now(), patch: { ...prev, ...body } }),
    );
  } catch {
    // Storage unavailable (private mode or restricted context).
  }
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
  dropPendingPrefKey("show_properties");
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
  dropPendingPrefKey("atoms_view");
  const now = gen;
  viewSeq++;
  atomsView.value = next;
  return await enqueuePrefsPatch({ atoms_view: next }, now);
}

/** Persists `atoms_order` via serialized partial `PUT /api/v1/me/prefs` across all folders. */
export async function setAtomsOrder(next: AtomsOrder): Promise<boolean> {
  if (me.value === null) return false;
  dropPendingPrefKey("atoms_order");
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
