// FL2: per-user shell preferences (`GET` / `PUT /api/v1/me/prefs`), fetched lazily on Atoms and
// You (outside SH4's 4-request Home cap) and synced with `⌘⇧.` on Apple platforms.

import { signal } from "@preact/signals";
import { addressOf, replacePath, show } from "./address";
import { announce, onSignOutClean } from "./announce";
import { api } from "./api";
import { SEED_ROOTS } from "./kinds";
import { me, notice, place, way } from "./state";
import { said } from "./words";

/** FL2: whether the `System` section is shown in Atoms (default false). */
export const showSystemAtoms = signal(false);
/** Whether `/api/v1/me/prefs` has been loaded at least once for the current session. */
export const prefsLoaded = signal(false);
/** Whether a `PUT /api/v1/me/prefs` write is currently in flight. */
export const prefsBusy = signal(false);
/** Plain-language failure from the most recent `PUT /api/v1/me/prefs`, or empty string. */
export const prefsError = signal("");

let gen = 0;
let inFlight: Promise<boolean> | null = null;

onSignOutClean(() => {
  gen++;
  inFlight = null;
  showSystemAtoms.value = false;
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

/** Lazily loads `GET /api/v1/me/prefs` once (or refreshes on passive sync). Never called on Home load (SH4). */
export async function ensurePrefs(passive = false): Promise<boolean> {
  if (me.value === null) return false;
  if (!passive && prefsLoaded.value) return showSystemAtoms.value;
  if (inFlight !== null) return inFlight;
  const now = gen;
  const task = (async () => {
    const res = await api<{ show_system_atoms: boolean }>("/api/v1/me/prefs", { passive: true });
    if (gen !== now) return false;
    if (res.ok && res.data !== null) {
      showSystemAtoms.value = res.data.show_system_atoms === true;
      prefsLoaded.value = true;
      prefsError.value = "";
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

/** Persists `show_system_atoms` via `PUT /api/v1/me/prefs`, announces the change, and navigates calmly out of hidden system views. */
export async function setShowSystemAtoms(next: boolean): Promise<boolean> {
  if (me.value === null || prefsBusy.value) return false;
  const now = gen;
  prefsBusy.value = true;
  prefsError.value = "";
  try {
    const res = await api<{ show_system_atoms: boolean; error?: string }>("/api/v1/me/prefs", {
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
    showSystemAtoms.value = saved;
    prefsLoaded.value = true;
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
