// AC8 to AC12 (the-activity.md): lazily loaded Activity state, API fetches, pagination,
// cooperative cancellation, and passive live refreshes (registers sign-out cleanup via announce.ts).

import { signal } from "@preact/signals";
import { replacePath, syncDocumentTitle } from "./address";
import { stepUpFromGone } from "./address-routes";
import { onSignOutClean, plainShown } from "./announce";
import { api } from "./api";
import { focusViewTitle } from "./live";
import { remoteSignOut } from "./session";
import { activity, activityTitle, me, notice, place, type ActivityTab } from "./state";
import { LINK_GONE, said, VIEW_GONE } from "./words";
import { isRunActive, runTitle } from "./activity-words";

export type RunsFilter = "all" | "active" | "problems";

export interface ActivityRunSource {
  id: string;
  name: string;
  how: "trigger" | "address";
  openable: boolean;
}

export interface ActivityRunItem {
  run: { id: string };
  source: ActivityRunSource;
  state: string;
  leg: number;
  again: number;
  began: string;
  updated: string;
  ends: string;
  over?: string;
  until?: string;
  can_cancel: boolean;
  entry?: string;
  version?: string;
  flow?: string;
  status?: number;
  name?: string;
  why?: string;
  waits?: { for?: string[]; until?: string };
  waiting_for_you?: boolean;
}

export interface ActivityTriggerLast {
  due?: string;
  count?: number;
  missed?: boolean;
  began: string;
  took: number;
  came: string;
  status?: number;
  name?: string;
  why?: string;
  run?: string;
}

export interface ActivityTriggerItem {
  trigger: { id: string; name: string; openable: boolean };
  kind: "time" | "change" | "invalid";
  off: boolean;
  schedule?: { every: number; at: number };
  on?: { kinds: string[]; types?: string[]; place?: { id: string; name: string; openable: boolean } };
  next: string | null;
  runs?: { entry: string; version: string; flow: string };
  last: ActivityTriggerLast | null;
}

export interface ActivityProcessSource {
  entry: string;
  version: string;
}

export interface ActivityProcessItem {
  state: "loading" | "ready";
  sources: ActivityProcessSource[];
  file: string;
  running: number;
  waiting: number;
  by_change: number;
  started: string;
  asked: string;
  idle_ends?: string;
}

export interface ActivityHeldItem {
  sources: ActivityProcessSource[];
  file: string;
  until: string;
}

export interface ActivityProcessesSnapshot {
  scope: "local";
  limits: {
    processes: number;
    runs_per_process: number;
    change_runs_per_process: number;
    idle_seconds: number;
    run_seconds: number;
  };
  processes: ActivityProcessItem[];
  held: ActivityHeldItem[];
}

const MAX_PASSIVE_PAGES = 5;

export const runsFilter = signal<RunsFilter>("all");
export const canSeeProcesses = signal<boolean | null>(null);
export const nonAdminNoTriggers = signal<boolean | null>(null);

export const runsList = signal<ActivityRunItem[] | null>(null);
export const runsNext = signal<string | null>(null);
export const runsError = signal<string | null>(null);
let runsPages = 1;
let runsGen = 0;
let runsMutGen = 0;

export const activeRun = signal<ActivityRunItem | null>(null);
export const activeRunLoading = signal(false);
export const activeRunError = signal<string | null>(null);
let runDetailGen = 0;

export const triggersList = signal<ActivityTriggerItem[] | null>(null);
export const triggersNext = signal<string | null>(null);
export const triggersError = signal<string | null>(null);
let triggersPages = 1;
let triggersGen = 0;
let triggersMutGen = 0;

export const activeTrigger = signal<ActivityTriggerItem | null>(null);
export const activeTriggerLoading = signal(false);
export const activeTriggerError = signal<string | null>(null);
let triggerDetailGen = 0;

export const processesData = signal<ActivityProcessesSnapshot | null>(null);
export const processesError = signal<string | null>(null);
let processesGen = 0;

let sessionEpoch = 0;

/** Optional hook installed while the Cancel sheet is mounted so AC12 can close it calmly when !busy. */
let onRunEndedLive: ((runId: string) => void) | null = null;
export function setOnRunEndedLive(fn: ((runId: string) => void) | null): void {
  onRunEndedLive = fn;
}

/** Bumps detail/processes generations when closing detail or leaving Activity so late responses cannot overwrite unrelated views. */
export function cancelRunDetailLoad(): void {
  runDetailGen++;
}
export function cancelTriggerDetailLoad(): void {
  triggerDetailGen++;
}
export function cancelProcessesLoad(): void {
  processesGen++;
}

function setCanProcesses(allowed: boolean): void {
  canSeeProcesses.value = allowed;
  if (!allowed) {
    processesData.value = null;
    processesError.value = null;
  }
}

/** AC12, SC3: clears all Activity state and resets Runs filter on sign-out. */
export function forgetActivity(): void {
  sessionEpoch++;
  runsGen++;
  runsMutGen++;
  runDetailGen++;
  triggersGen++;
  triggersMutGen++;
  triggerDetailGen++;
  processesGen++;
  runsFilter.value = "all";
  canSeeProcesses.value = null;
  nonAdminNoTriggers.value = null;
  runsList.value = null;
  runsNext.value = null;
  runsError.value = null;
  runsPages = 1;
  activeRun.value = null;
  activeRunLoading.value = false;
  activeRunError.value = null;
  triggersList.value = null;
  triggersNext.value = null;
  triggersError.value = null;
  triggersPages = 1;
  activeTrigger.value = null;
  activeTriggerLoading.value = false;
  activeTriggerError.value = null;
  processesData.value = null;
  processesError.value = null;
  onRunEndedLive = null;
}

onSignOutClean(forgetActivity);

function errorCodeOf(res: { status: number; data: unknown }): string | undefined {
  if (res.status === 0) return "network.failed";
  const data = res.data as { error?: unknown } | null;
  return typeof data?.error === "string" ? data.error : undefined;
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** AC1, AC9: loads page 1 of Runs for `filter`; for non-admins with 0 runs on `all`, checks triggers?limit=1 before settling so scope bar never flashes. */
export async function loadRuns(filter: RunsFilter = runsFilter.value): Promise<void> {
  const who = me.value?.id;
  if (!who) return;
  const epoch = sessionEpoch;
  const gen = ++runsGen;
  runsMutGen++;
  runsError.value = null;
  runsList.value = null;
  runsNext.value = null;
  runsPages = 1;
  const qs = filter === "all" ? "" : `?state=${filter}`;
  const res = await api<{ runs: ActivityRunItem[]; next: string | null; can_see_processes: boolean }>(`/api/v1/activity/runs${qs}`);
  if (epoch !== sessionEpoch || gen !== runsGen || me.value?.id !== who) return;
  if (res.status === 401) {
    remoteSignOut();
    return;
  }
  if (!res.ok || res.data === null) {
    runsError.value = said(errorCodeOf(res));
    return;
  }
  const canProc = res.data.can_see_processes === true;
  let noTriggers: boolean | null = nonAdminNoTriggers.value;
  if (!canProc && filter === "all" && res.data.runs.length === 0) {
    const check = await api<{ triggers: ActivityTriggerItem[] }>("/api/v1/activity/triggers?limit=1");
    if (epoch !== sessionEpoch || gen !== runsGen || me.value?.id !== who) return;
    if (check.status === 401) {
      remoteSignOut();
      return;
    }
    if (check.ok && check.data !== null) {
      noTriggers = check.data.triggers.length === 0;
    } else {
      noTriggers = false;
    }
  } else if (canProc || res.data.runs.length > 0) {
    noTriggers = false;
  }
  setCanProcesses(canProc);
  nonAdminNoTriggers.value = noTriggers;
  runsList.value = res.data.runs;
  runsNext.value = res.data.next;
}

export async function loadMoreRuns(): Promise<string | null> {
  const who = me.value?.id;
  const cursor = runsNext.value;
  if (!who || cursor === null) return null;
  const epoch = sessionEpoch;
  const gen = runsGen;
  const filter = runsFilter.value;
  const qs = filter === "all" ? `?after=${encodeURIComponent(cursor)}` : `?state=${filter}&after=${encodeURIComponent(cursor)}`;
  const res = await api<{ runs: ActivityRunItem[]; next: string | null; can_see_processes: boolean }>(`/api/v1/activity/runs${qs}`);
  if (epoch !== sessionEpoch || gen !== runsGen || me.value?.id !== who) return null;
  if (res.status === 401) {
    remoteSignOut();
    return null;
  }
  if (!res.ok || res.data === null) return said(errorCodeOf(res));
  runsMutGen++;
  const prev = runsList.value ?? [];
  const seen = new Set(prev.map(r => r.run.id));
  const merged = [...prev, ...res.data.runs.filter(r => !seen.has(r.run.id))];
  runsList.value = merged;
  runsNext.value = res.data.next;
  runsPages = Math.min(MAX_PASSIVE_PAGES, runsPages + 1);
  setCanProcesses(res.data.can_see_processes === true);
  return null;
}

/** AC2, AC10, AC12: loads a single run detail (O(1) via `GET /api/v1/activity/runs/<id>`). */
export async function loadRunDetail(id: string): Promise<void> {
  const who = me.value?.id;
  if (!who) return;
  const epoch = sessionEpoch;
  const gen = ++runDetailGen;
  activeRunError.value = null;
  activeRunLoading.value = activeRun.value?.run.id !== id;
  const res = await api<{ run: ActivityRunItem }>(`/api/v1/activity/runs/${encodeURIComponent(id)}`);
  if (epoch !== sessionEpoch || gen !== runDetailGen || me.value?.id !== who) return;
  if (place.value !== "activity" || activity.value.tab !== "runs" || activity.value.id !== id) return;
  activeRunLoading.value = false;
  if (res.status === 401) {
    remoteSignOut();
    return;
  }
  if (res.status === 404 || res.status === 403) {
    activeRun.value = null;
    activity.value = { tab: "runs", id: null };
    activityTitle.value = null;
    replacePath("/activity", true);
    notice.value = { text: LINK_GONE, tone: "info" };
    syncDocumentTitle();
    focusViewTitle();
    return;
  }
  if (!res.ok || res.data?.run == null) {
    // Keep already-shown detail (and any open Cancel sheet) intact if a background revalidation fails transiently.
    if (activeRun.value?.run.id !== id) {
      activeRun.value = null;
      activeRunError.value = said(errorCodeOf(res));
    }
    return;
  }
  activeRun.value = res.data.run;
  activityTitle.value = plainShown(runTitle(res.data.run));
  syncDocumentTitle();
}

/** AC4: loads page 1 of Triggers. */
export async function loadTriggers(): Promise<void> {
  const who = me.value?.id;
  if (!who) return;
  const epoch = sessionEpoch;
  const gen = ++triggersGen;
  triggersMutGen++;
  triggersError.value = null;
  triggersList.value = null;
  triggersNext.value = null;
  triggersPages = 1;
  const res = await api<{ triggers: ActivityTriggerItem[]; next: string | null; can_see_processes: boolean }>("/api/v1/activity/triggers");
  if (epoch !== sessionEpoch || gen !== triggersGen || me.value?.id !== who) return;
  if (res.status === 401) {
    remoteSignOut();
    return;
  }
  if (!res.ok || res.data === null) {
    triggersError.value = said(errorCodeOf(res));
    return;
  }
  setCanProcesses(res.data.can_see_processes === true);
  if (res.data.triggers.length > 0) nonAdminNoTriggers.value = false;
  triggersList.value = res.data.triggers;
  triggersNext.value = res.data.next;
}

export async function loadMoreTriggers(): Promise<string | null> {
  const who = me.value?.id;
  const cursor = triggersNext.value;
  if (!who || cursor === null) return null;
  const epoch = sessionEpoch;
  const gen = triggersGen;
  const res = await api<{ triggers: ActivityTriggerItem[]; next: string | null; can_see_processes: boolean }>(`/api/v1/activity/triggers?after=${encodeURIComponent(cursor)}`);
  if (epoch !== sessionEpoch || gen !== triggersGen || me.value?.id !== who) return null;
  if (res.status === 401) {
    remoteSignOut();
    return null;
  }
  if (!res.ok || res.data === null) return said(errorCodeOf(res));
  triggersMutGen++;
  const prev = triggersList.value ?? [];
  const seen = new Set(prev.map(t => t.trigger.id));
  triggersList.value = [...prev, ...res.data.triggers.filter(t => !seen.has(t.trigger.id))];
  triggersNext.value = res.data.next;
  triggersPages = Math.min(MAX_PASSIVE_PAGES, triggersPages + 1);
  setCanProcesses(res.data.can_see_processes === true);
  return null;
}

/** AC4, AC11, AC12: loads a single trigger detail (`GET /api/v1/activity/triggers/<id>`). */
export async function loadTriggerDetail(id: string): Promise<void> {
  const who = me.value?.id;
  if (!who) return;
  const epoch = sessionEpoch;
  const gen = ++triggerDetailGen;
  activeTriggerError.value = null;
  activeTriggerLoading.value = activeTrigger.value?.trigger.id !== id;
  const res = await api<{ trigger: ActivityTriggerItem }>(`/api/v1/activity/triggers/${encodeURIComponent(id)}`);
  if (epoch !== sessionEpoch || gen !== triggerDetailGen || me.value?.id !== who) return;
  if (place.value !== "activity" || activity.value.tab !== "triggers" || activity.value.id !== id) return;
  activeTriggerLoading.value = false;
  if (res.status === 401) {
    remoteSignOut();
    return;
  }
  if (res.status === 404 || res.status === 403) {
    activeTrigger.value = null;
    activity.value = { tab: "triggers", id: null };
    activityTitle.value = null;
    replacePath("/activity/triggers", true);
    notice.value = { text: LINK_GONE, tone: "info" };
    syncDocumentTitle();
    focusViewTitle();
    return;
  }
  if (!res.ok || res.data?.trigger == null) {
    // Keep already-shown trigger detail intact if a background revalidation fails transiently.
    if (activeTrigger.value?.trigger.id !== id) {
      activeTrigger.value = null;
      activeTriggerError.value = said(errorCodeOf(res));
    }
    return;
  }
  activeTrigger.value = res.data.trigger;
  activityTitle.value = plainShown(res.data.trigger.trigger.name);
  syncDocumentTitle();
}

/** AC5, AC8: loads this Atom's flow processes; 403 resolves silently via replaceState to `/activity` (zero oracle). */
export async function loadProcesses(): Promise<void> {
  const who = me.value?.id;
  if (!who) return;
  const epoch = sessionEpoch;
  const gen = ++processesGen;
  processesError.value = null;
  processesData.value = null;
  const res = await api<ActivityProcessesSnapshot>("/api/v1/activity/processes");
  if (epoch !== sessionEpoch || gen !== processesGen || me.value?.id !== who) return;
  if (place.value !== "activity" || activity.value.tab !== "processes") return;
  if (res.status === 401) {
    remoteSignOut();
    return;
  }
  if (res.status === 403) {
    setCanProcesses(false);
    activity.value = { tab: "runs", id: null };
    activityTitle.value = null;
    replacePath("/activity", true);
    syncDocumentTitle();
    focusViewTitle();
    return;
  }
  if (!res.ok || res.data === null) {
    processesError.value = said(errorCodeOf(res));
    return;
  }
  canSeeProcesses.value = true;
  processesData.value = res.data;
}

/** AC10: updates the run state immediately from a `200` cancel response before unmounting the sheet (MK9). */
export function applyCancelledLocal(id: string, over: string): void {
  runsMutGen++;
  runDetailGen++;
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
  runsMutGen++;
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
  const epoch = sessionEpoch;
  const res = await api<{ run?: { id: string }; state?: string; over?: string; error?: string }>(
    `/api/v1/runs/${encodeURIComponent(id)}/cancel`,
    { method: "POST", body: {} },
  );
  if (epoch !== sessionEpoch || me.value?.id !== who) return { kind: "stale" };
  if (res.status === 401) {
    remoteSignOut();
    return { kind: "signed_out" };
  }
  if (res.ok && res.data !== null) {
    return { kind: "cancelled", over: res.data.over ?? new Date().toISOString() };
  }
  const code = errorCodeOf(res);
  if (res.status === 409 && code === "run.over") return { kind: "already_over" };
  if (res.status === 403) return { kind: "forbidden" };
  if (res.status === 404) return { kind: "gone" };
  return { kind: "failed", text: said(code), retryable: res.status === 0 || res.status >= 500 || res.status === 429 };
}

/** AC12: quiet passive refresh of ONLY the visible Activity segment + open detail (up to 5 pages, never flashing spinners/banners). */
export async function refreshVisibleActivityPassive(who: string, tab: ActivityTab, openId: string | null): Promise<void> {
  const epoch = sessionEpoch;
  if (me.value?.id !== who || place.value !== "activity") return;

  if (tab === "runs") {
    const filter = runsFilter.value;
    const startMut = runsMutGen;
    const startDetailGen = runDetailGen;
    const targetPages = Math.max(1, Math.min(MAX_PASSIVE_PAGES, runsPages));
    const collected: ActivityRunItem[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    let canProc: boolean | null = null;
    let ok = true;
    for (let page = 0; page < targetPages; page++) {
      const params = new URLSearchParams();
      if (filter !== "all") params.set("state", filter);
      if (cursor !== null) params.set("after", cursor);
      const qs = params.toString();
      const res = await api<{ runs: ActivityRunItem[]; next: string | null; can_see_processes: boolean }>(
        `/api/v1/activity/runs${qs ? `?${qs}` : ""}`,
        { passive: true },
      );
      if (epoch !== sessionEpoch || me.value?.id !== who || place.value !== "activity" || activity.value.tab !== "runs" || runsFilter.value !== filter) return;
      if (res.status === 401) {
        remoteSignOut();
        return;
      }
      if (!res.ok || res.data === null) {
        ok = false;
        break;
      }
      canProc = res.data.can_see_processes === true;
      for (const item of res.data.runs) {
        if (!seen.has(item.run.id)) {
          seen.add(item.run.id);
          collected.push(item);
        }
      }
      cursor = res.data.next;
      if (cursor === null) break;
    }
    if (ok && startMut === runsMutGen) {
      let nextNoTriggers = nonAdminNoTriggers.value;
      if (canProc === true || collected.length > 0) {
        nextNoTriggers = false;
      } else if (canProc === false && filter === "all" && collected.length === 0) {
        const check = await api<{ triggers: ActivityTriggerItem[] }>("/api/v1/activity/triggers?limit=1", { passive: true });
        if (epoch !== sessionEpoch || startMut !== runsMutGen || me.value?.id !== who || place.value !== "activity" || activity.value.tab !== "runs" || runsFilter.value !== filter) return;
        if (check.status === 401) {
          remoteSignOut();
          return;
        }
        if (check.ok && check.data !== null) nextNoTriggers = check.data.triggers.length === 0;
      }
      if (canProc !== null) setCanProcesses(canProc);
      nonAdminNoTriggers.value = nextNoTriggers;
      if (runsList.value === null || !sameJson(runsList.value, collected)) runsList.value = collected;
      if (runsNext.value !== cursor) runsNext.value = cursor;
      runsError.value = null;
    }

    if (openId !== null && activity.value.tab === "runs" && activity.value.id === openId) {
      const res = await api<{ run: ActivityRunItem }>(`/api/v1/activity/runs/${encodeURIComponent(openId)}`, { passive: true });
      if (epoch !== sessionEpoch || startDetailGen !== runDetailGen || me.value?.id !== who || place.value !== "activity" || activity.value.tab !== "runs" || activity.value.id !== openId) return;
      if (res.status === 401) {
        remoteSignOut();
        return;
      }
      if (res.status === 404 || res.status === 403) {
        activeRun.value = null;
        stepUpFromGone({ place: "activity", tab: "runs", id: null }, `/activity/runs/${encodeURIComponent(openId)}`, VIEW_GONE);
        return;
      }
      if (res.ok && res.data?.run != null) {
        const nextRun = res.data.run;
        const wasActive = activeRun.value !== null && isRunActive(activeRun.value.state);
        const nowOver = !isRunActive(nextRun.state);
        if (activeRun.value === null || !sameJson(activeRun.value, nextRun)) {
          activeRun.value = nextRun;
          activityTitle.value = plainShown(runTitle(nextRun));
          syncDocumentTitle();
        }
        if (wasActive && nowOver) {
          onRunEndedLive?.(openId);
        }
      }
    }
    return;
  }

  if (tab === "triggers") {
    const startMut = triggersMutGen;
    const startDetailGen = triggerDetailGen;
    const targetPages = Math.max(1, Math.min(MAX_PASSIVE_PAGES, triggersPages));
    const collected: ActivityTriggerItem[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    let canProc: boolean | null = null;
    let ok = true;
    for (let page = 0; page < targetPages; page++) {
      const qs: string = cursor !== null ? `?after=${encodeURIComponent(cursor)}` : "";
      const res = await api<{ triggers: ActivityTriggerItem[]; next: string | null; can_see_processes: boolean }>(`/api/v1/activity/triggers${qs}`, { passive: true });
      if (epoch !== sessionEpoch || me.value?.id !== who || place.value !== "activity" || activity.value.tab !== "triggers") return;
      if (res.status === 401) {
        remoteSignOut();
        return;
      }
      if (!res.ok || res.data === null) {
        ok = false;
        break;
      }
      canProc = res.data.can_see_processes === true;
      for (const item of res.data.triggers) {
        if (!seen.has(item.trigger.id)) {
          seen.add(item.trigger.id);
          collected.push(item);
        }
      }
      cursor = res.data.next;
      if (cursor === null) break;
    }
    if (ok && startMut === triggersMutGen) {
      if (canProc !== null) setCanProcesses(canProc);
      if (collected.length > 0) nonAdminNoTriggers.value = false;
      if (triggersList.value === null || !sameJson(triggersList.value, collected)) triggersList.value = collected;
      if (triggersNext.value !== cursor) triggersNext.value = cursor;
      triggersError.value = null;
    }

    if (openId !== null && activity.value.tab === "triggers" && activity.value.id === openId) {
      const res = await api<{ trigger: ActivityTriggerItem }>(`/api/v1/activity/triggers/${encodeURIComponent(openId)}`, { passive: true });
      if (epoch !== sessionEpoch || startDetailGen !== triggerDetailGen || me.value?.id !== who || place.value !== "activity" || activity.value.tab !== "triggers" || activity.value.id !== openId) return;
      if (res.status === 401) {
        remoteSignOut();
        return;
      }
      if (res.status === 404 || res.status === 403) {
        activeTrigger.value = null;
        stepUpFromGone({ place: "activity", tab: "triggers", id: null }, `/activity/triggers/${encodeURIComponent(openId)}`, VIEW_GONE);
        return;
      }
      if (res.ok && res.data?.trigger != null) {
        const nextTrig = res.data.trigger;
        if (activeTrigger.value === null || !sameJson(activeTrigger.value, nextTrig)) {
          activeTrigger.value = nextTrig;
          activityTitle.value = plainShown(nextTrig.trigger.name);
          syncDocumentTitle();
        }
      }
    }
    return;
  }

  if (tab === "processes") {
    const startProcGen = processesGen;
    const res = await api<ActivityProcessesSnapshot>("/api/v1/activity/processes", { passive: true });
    if (epoch !== sessionEpoch || startProcGen !== processesGen || me.value?.id !== who || place.value !== "activity" || activity.value.tab !== "processes") return;
    if (res.status === 401) {
      remoteSignOut();
      return;
    }
    if (res.status === 403) {
      // AC12, LV2: silent live admin demotion uses passive refresh (never touching session.doc.used or double-fetching).
      setCanProcesses(false);
      activity.value = { tab: "runs", id: null };
      activityTitle.value = null;
      replacePath("/activity", true);
      syncDocumentTitle();
      focusViewTitle();
      await refreshVisibleActivityPassive(who, "runs", null);
      return;
    }
    if (res.ok && res.data !== null) {
      canSeeProcesses.value = true;
      if (processesData.value === null || !sameJson(processesData.value, res.data)) processesData.value = res.data;
      processesError.value = null;
    }
  }
}
