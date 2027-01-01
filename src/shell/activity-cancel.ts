// AC10 (the-activity.md): run cancellation helpers loaded lazily with `activity-run-detail.tsx`
// so Activity's initial chunk graph stays well within SH4's 96 KiB route budget.

import {
  activeRun,
  activityEpoch,
  activityErrorCode,
  noteRunMutation,
  runsFilter,
  runsList,
} from "./activity-data";
import { isRunActive } from "./activity-words";
import { api } from "./api";
import { remoteSignOut } from "./session";
import { me } from "./state";
import { said } from "./words";

/** AC10: updates the run state immediately from a `200` cancel response before unmounting the sheet (MK9). */
export function applyCancelledLocal(id: string, over: string): void {
  noteRunMutation(true);
  if (activeRun.value?.run.id === id) {
    const prev = activeRun.value;
    activeRun.value = {
      ...prev,
      state: "cancelled",
      over,
      updated: over,
      until: undefined,
      waits: undefined,
      can_cancel: false,
      waiting_for_you: false,
    };
  }
  if (runsList.value !== null) {
    const filter = runsFilter.value;
    const next = runsList.value
      .map(item =>
        item.run.id === id
          ? { ...item, state: "cancelled", over, updated: over, until: undefined, can_cancel: false }
          : item,
      )
      .filter(item => (filter === "active" ? isRunActive(item.state) : filter === "problems" ? item.run.id !== id : true));
    runsList.value = next;
  }
}

/** AC10: clears `can_cancel` immediately on `409 run.over` before the refresh completes. */
export function markRunEndedLocal(id: string): void {
  if (activeRun.value?.run.id === id && activeRun.value.can_cancel) {
    activeRun.value = { ...activeRun.value, can_cancel: false };
  }
}

/** AC10: removes a vanished run from `runsList` immediately on `404` cancel before stepping up. */
export function removeRunLocal(id: string): void {
  noteRunMutation(false);
  if (runsList.value !== null) {
    runsList.value = runsList.value.filter(item => item.run.id !== id);
  }
}

export type CancelOutcome =
  | { kind: "cancelled"; over: string }
  | { kind: "already_over" }
  | { kind: "forbidden" }
  | { kind: "gone" }
  | { kind: "signed_out" }
  | { kind: "stale" }
  | { kind: "failed"; text: string; retryable: boolean };

/** AC3, AC10: cooperative cancellation via `POST /api/v1/runs/<id>/cancel` with `{}` body. */
export async function cancelRunRequest(id: string): Promise<CancelOutcome> {
  const who = me.value?.id;
  if (!who) return { kind: "stale" };
  const epoch = activityEpoch();
  const res = await api<{ run?: { id: string }; state?: string; over?: string; error?: string }>(
    `/api/v1/runs/${encodeURIComponent(id)}/cancel`,
    { method: "POST", body: {} },
  );
  if (epoch !== activityEpoch() || me.value?.id !== who) return { kind: "stale" };
  if (res.status === 401) {
    remoteSignOut();
    return { kind: "signed_out" };
  }
  if (res.ok && res.data !== null) {
    return { kind: "cancelled", over: res.data.over ?? new Date().toISOString() };
  }
  const code = activityErrorCode(res);
  if (res.status === 409 && code === "run.over") return { kind: "already_over" };
  if (res.status === 403) return { kind: "forbidden" };
  if (res.status === 404) return { kind: "gone" };
  return { kind: "failed", text: said(code), retryable: res.status === 0 || res.status >= 500 || res.status === 429 };
}
