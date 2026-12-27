// AC10, AC11 (the-activity.md): plain-English vocabulary and formatting for Activity runs,
// triggers, and flow processes (UX6: never raw internal codes).

import { plainShown } from "./announce";
import { saidWhen } from "./when";
import { saidUntil } from "./when-fully";
import { asWords } from "./wording";

export type Tone = "accent" | "soft" | "danger";
export type StatusIconKind = "running" | "waiting" | "finished" | "cancelled" | "problem";

export interface StateDisplay {
  label: string;
  tone: Tone;
  icon: StatusIconKind;
}

export const ACTIVE_RUN_STATES = new Set(["running", "owed", "waiting"]);
export const RUN_CANCELLED_ANNOUNCEMENT = "Run cancelled.";
export const RUN_ALREADY_ENDED = "This run has already ended.";

export function isRunActive(state: string): boolean {
  return ACTIVE_RUN_STATES.has(state);
}

/** AC11: human-readable run state label, semantic tone, and icon kind. */
export function runStateInfo(state: string): StateDisplay {
  switch (state) {
    case "running":
      return { label: "Running", tone: "accent", icon: "running" };
    case "owed":
      return { label: "Resuming", tone: "accent", icon: "running" };
    case "waiting":
      return { label: "Waiting", tone: "accent", icon: "waiting" };
    case "returned":
      return { label: "Finished", tone: "soft", icon: "finished" };
    case "cancelled":
      return { label: "Cancelled", tone: "soft", icon: "cancelled" };
    case "failed":
      return { label: "Failed", tone: "danger", icon: "problem" };
    case "refused":
      return { label: "Refused", tone: "danger", icon: "problem" };
    case "timeout":
      return { label: "Timed out", tone: "danger", icon: "problem" };
    case "unloadable":
      return { label: "Could not start", tone: "danger", icon: "problem" };
    case "lost":
      return { label: "Interrupted", tone: "danger", icon: "problem" };
    case "nothing":
      return { label: "Stopped", tone: "danger", icon: "problem" };
    case "expired":
      return { label: "Expired", tone: "danger", icon: "problem" };
    default:
      return { label: "Stopped", tone: "danger", icon: "problem" };
  }
}

/** AC11: human-readable trigger firing outcome label, semantic tone, and icon kind. */
export function firingOutcomeInfo(came: string): StateDisplay {
  if (came === "nothing") return { label: "Did not run", tone: "danger", icon: "problem" };
  if (came === "busy") return { label: "Skipped (busy)", tone: "danger", icon: "problem" };
  return runStateInfo(came);
}

/** AC11: effective display for a trigger firing, preferring live `run_state` over stale `came: "waiting"`. */
export function effectiveFiringInfo(entry: { came: string; run_state?: string }): StateDisplay {
  if (entry.run_state !== undefined) return runStateInfo(entry.run_state);
  return firingOutcomeInfo(entry.came);
}

/** AC11: plain-English explanation for `why` problem codes. */
export function whySentence(why: string | undefined): string | null {
  switch (why) {
    case "legs":
      return "Stopped after reaching the step limit.";
    case "writer":
      return "Its author is no longer an administrator or lost access.";
    case "version":
      return "No allowed version matches this flow.";
    case "flow":
      return "This flow is no longer allowed to run.";
    case "entry":
      return "The package is unavailable.";
    case "trigger":
      return "The trigger was changed or paused.";
    case "place":
      return "The watched folder is no longer available.";
    default:
      return null;
  }
}

/** AC10: plain-text title for a run row and detail heading (never raw run IDs). */
export function runTitle(run: { source: { name: string }; flow?: string; entry?: string }): string {
  if (run.source.name) return run.source.name;
  if (run.flow && run.flow !== "main") return asWords(run.flow);
  if (run.entry) {
    const slash = run.entry.indexOf("/");
    const pkg = slash >= 0 ? run.entry.slice(slash + 1) : run.entry;
    if (pkg) return asWords(pkg);
  }
  return "Run";
}

const SEVEN_DAYS_MS = 7 * 86_400_000;

/** AC10: single time cue for a run row (`saidUntil` when waiting within 7 days, else `saidWhen`). */
export function runRowTime(run: { state: string; until?: string; updated: string }, now = new Date()): string {
  if (run.state === "waiting" && run.until !== undefined) {
    const untilMs = Date.parse(run.until);
    if (!Number.isNaN(untilMs) && untilMs - now.getTime() <= SEVEN_DAYS_MS) {
      return saidUntil(run.until, now);
    }
  }
  return saidWhen(run.updated, now);
}

/** AC10: human-readable step line without internal "Leg" jargon. */
export function stepSummary(leg: number, again: number): string {
  if (again <= 0) return String(leg);
  return again === 1 ? `${leg} · 1 retry` : `${leg} · ${again} retries`;
}

/** AC11: plain-English duration for trigger last firing (`took` in ms). */
export function durationSummary(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000) {
    const s = ms / 1000;
    return `${s >= 10 ? Math.round(s) : Math.round(s * 10) / 10} s`;
  }
  const m = Math.round(ms / 60_000);
  return m === 1 ? "1 min" : `${m} min`;
}

/** AC11: plain-English schedule summary for time-based triggers (`every` and `at` in seconds, TR3). */
export function scheduleSummary(schedule: { every: number; at?: number }): string {
  const s = schedule.every;
  if (s === 60) return "Every minute";
  if (s === 3600) return "Every hour";
  if (s === 86_400) return "Every day";
  if (s === 604_800) return "Every week";
  if (s > 0 && s % 86_400 === 0) return `Every ${s / 86_400} days`;
  if (s > 0 && s % 3600 === 0) return `Every ${s / 3600} hours`;
  if (s > 0 && s % 60 === 0) return `Every ${s / 60} minutes`;
  return `Every ${s} seconds`;
}

/** AC11: plain-English process source headline pieces so untrusted names isolate individually in `<bdi>` (MK13). */
export function processSourceHeadline(
  sources: readonly { entry: string; version: string }[],
  file: string,
): { entry?: string; version?: string; extra?: number; removedFile?: string } {
  if (sources.length === 0) {
    return { removedFile: plainShown(file) };
  }
  return {
    entry: plainShown(sources[0]!.entry),
    version: plainShown(sources[0]!.version),
    extra: sources.length > 1 ? sources.length - 1 : undefined,
  };
}

/** AC11: plain-English filter description for the quiet filter bar and phone `aria-label`. */
export function filterWords(filter: "all" | "active" | "problems"): { bar: string; aria: string } {
  if (filter === "active") return { bar: "Showing active runs", aria: "Filter runs, showing active runs" };
  if (filter === "problems") return { bar: "Showing problems", aria: "Filter runs, showing problems" };
  return { bar: "", aria: "Filter runs" };
}
