// DI9, DI10: update availability check (`GET /api/v1/system/update`, passive) for administrators
// in System and You's foot. The modal `UpdateSheet` lives in `views/update-sheet.tsx` so You never
// carries `sheet.tsx`, `proof-fields.tsx`, or `vault-data.ts` (SH4).

import { signal } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { onSignOutClean } from "./announce";
import { api, type Answer } from "./api";
import { me, updateDot } from "./state";

export interface SystemUpdateInfo {
  current?: string;
  can_update?: boolean;
  available?: { version: string; channel: string; changes: string } | null;
  checked_at?: string | null;
  updates_off?: boolean;
  notice?: "release.expired" | "system.too_old";
  message?: string;
  managed?: "homebrew";
}

export type UpdateLoadState = {
  status: "loading" | "loaded" | "failed";
  data: SystemUpdateInfo | null;
};

/** DI7, UX6: shell sentence-case wording for freshness lapse notice. */
export const FRESHNESS_NOTICE_TEXT = "Cannot tell whether up to date.";

const cachedUpdate = signal<SystemUpdateInfo | null>(null);
const cachedStatus = signal<"idle" | "loading" | "loaded" | "failed">("idle");
const updateAttempt = signal(0);
let cachedForUser: string | null = null;
let cachedDenied = false;

onSignOutClean(() => {
  cachedUpdate.value = null;
  cachedStatus.value = "idle";
  updateAttempt.value = 0;
  cachedForUser = null;
  cachedDenied = false;
  updateDot.value = false;
});

export function retrySystemUpdate(): void {
  cachedDenied = false;
  cachedStatus.value = "loading";
  updateAttempt.value++;
}

export function fetchSystemUpdate(signal?: AbortSignal): Promise<Answer<SystemUpdateInfo>> {
  return api<SystemUpdateInfo>("/api/v1/system/update", { passive: true, signal });
}

/** Hook returning cached update state (version for everyone, update details & quiet dot for administrators). */
export function useSystemUpdateState(enabled = true): UpdateLoadState {
  const userId = me.value?.id ?? null;
  const isAdmin = me.value?.admin === true;
  const attempt = updateAttempt.value;

  useEffect(() => {
    if (userId === null) {
      cachedUpdate.value = null;
      cachedStatus.value = "idle";
      cachedForUser = null;
      cachedDenied = false;
      updateDot.value = false;
      return;
    }
    if (!enabled) return;
    if (cachedForUser === userId && (cachedDenied || cachedStatus.value === "loaded")) return;
    cachedStatus.value = "loading";
    const ctrl = new AbortController();
    void fetchSystemUpdate(ctrl.signal).then(res => {
      if (ctrl.signal.aborted || me.value?.id !== userId) return;
      cachedForUser = userId;
      if (res.ok && res.data !== null) {
        cachedDenied = false;
        cachedUpdate.value = res.data;
        cachedStatus.value = "loaded";
        updateDot.value = isAdmin && res.data.available !== null && res.data.available !== undefined;
      } else {
        if (res.status === 403) cachedDenied = true;
        cachedUpdate.value = null;
        cachedStatus.value = res.status === 403 ? "loaded" : "failed";
        updateDot.value = false;
      }
    });
    return () => ctrl.abort();
  }, [userId, isAdmin, enabled, attempt]);

  // Subscribe before the early return so the first render for a user updates when the answer arrives.
  const status = cachedStatus.value;
  const data = cachedUpdate.value;
  if (userId === null || cachedForUser !== userId) {
    return { status: enabled ? "loading" : "loaded", data: null };
  }
  return {
    status: status === "failed" ? "failed" : status === "loaded" ? "loaded" : "loading",
    data,
  };
}

/** Hook returning cached update availability (null while loading or when unavailable). */
export function useSystemUpdate(enabled = true): SystemUpdateInfo | null {
  return useSystemUpdateState(enabled).data;
}
