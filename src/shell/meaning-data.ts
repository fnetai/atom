// SM11, SM12: lightweight shared state for Settings › Search by meaning and the shell-wide
// one-time outside-service notice banner (keeps Home well under SH4's 150 KiB budget).

import { signal } from "@preact/signals";
import { onSignOutClean } from "./announce";
import { api } from "./api";
import { signOutIfSessionEnded } from "./session-end";
import { me, meaningNoticePending } from "./state";

export type MeaningDisclosure = "off" | "local_ollama" | "local_other" | "outside" | "stopped_needs_consent";

export interface MeaningAdminStatus {
  state: "off" | "preparing" | "on" | "unavailable" | "model_changed" | "needs_consent" | "oom";
  disclosure: MeaningDisclosure;
  calibrated: boolean;
  leavesMachine: boolean;
  gen: number;
  ready: number | null;
  total: number | null;
  parked: number;
  memoryBytes: number;
  memoryCapBytes: number | null;
  nearlyFull: boolean;
  memoryNeededBytes: number | null;
  diskBytes: number;
  etaSeconds: number | null;
  endpointKind: "ollama_local" | "typed" | null;
  endpointProtocol: "ollama" | "openai" | null;
  modelId: string | null;
  displayUrl: string | null;
  lockedByStartSetting: boolean;
  lastError: { kind: string; status: number | null } | null;
}

export interface MeaningResponse {
  enabled: boolean;
  disclosure: MeaningDisclosure;
  notice_pending: boolean;
  calibrated?: boolean;
  has_api_key?: boolean;
  endpoint_protocol?: "ollama" | "openai" | null;
  model_id?: string | null;
  display_url?: string | null;
  leaves_machine?: boolean;
  locked_by_start_setting?: boolean;
  in_flight?: boolean;
  status?: MeaningAdminStatus;
}

export const meaningStatus = signal<{ status: "loading" | "loaded" | "failed"; data: MeaningResponse | null }>({
  status: "loading",
  data: null,
});
export const meaningNoticeBusy = signal(false);

let activeLoadSeq = 0;

export const OUTSIDE_NOTICE_BANNER_TEXT =
  "Search by meaning now sends your atoms and what you search for to a service outside this avioos. Search by words still works.";

export function resetMeaningState(): void {
  activeLoadSeq++;
  meaningStatus.value = { status: "loading", data: null };
  meaningNoticePending.value = false;
  meaningNoticeBusy.value = false;
}

onSignOutClean(resetMeaningState);

export async function loadMeaningStatus(passive = true, signal?: AbortSignal): Promise<MeaningResponse | null> {
  const who = me.value?.id;
  if (!who) return null;
  const seq = ++activeLoadSeq;
  const res = await api<MeaningResponse & { error?: string }>("/api/v1/system/meaning", { passive, signal });
  if (signal?.aborted || seq !== activeLoadSeq || me.value?.id !== who) return null;
  if (res.status === 401) {
    await signOutIfSessionEnded(res.data?.error);
    return null;
  }
  if (res.ok && res.data) {
    meaningStatus.value = { status: "loaded", data: res.data };
    meaningNoticePending.value = res.data.notice_pending === true;
    return res.data;
  }
  if (meaningStatus.value.status !== "loaded") {
    meaningStatus.value = { status: "failed", data: null };
  }
  return null;
}

export async function dismissMeaningNotice(): Promise<void> {
  if (meaningNoticeBusy.value) return;
  const who = me.value?.id;
  if (!who) return;
  meaningNoticeBusy.value = true;
  const res = await api<{ ok?: boolean; error?: string }>("/api/v1/system/meaning/notice", { method: "POST", body: {} });
  if (me.value?.id !== who) return;
  meaningNoticeBusy.value = false;
  if (res.status === 401) {
    await signOutIfSessionEnded(res.data?.error);
    return;
  }
  if (res.ok) {
    meaningNoticePending.value = false;
    const prev = meaningStatus.value;
    if (prev.status === "loaded" && prev.data !== null) {
      meaningStatus.value = { status: "loaded", data: { ...prev.data, notice_pending: false } };
    }
  }
}

export function meaningStateLine(data: MeaningResponse | null, isAdmin: boolean): string {
  if (data === null) return "";
  if (!isAdmin) {
    if (!data.enabled) return "Off";
    return data.disclosure === "outside" ? "On · Outside service" : "On";
  }
  const s = data.status;
  if (!s || s.state === "off") return "Off";
  if (s.state === "preparing") {
    if (s.ready !== null && s.total !== null) {
      return `Preparing · ${formatCount(s.ready)} of ${formatCount(s.total)}`;
    }
    return "Preparing";
  }
  if (s.state === "unavailable") return "Unavailable";
  if (s.state === "needs_consent") return "Stopped";
  if (s.state === "oom") return "Needs more memory";
  if (s.state === "model_changed") return "Model changed";
  return data.disclosure === "outside" ? "On · Outside service" : "On";
}

export function formatCount(n: number): string {
  return String(Math.max(0, Math.floor(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}
