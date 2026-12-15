// UX10: when an atom changed, as people say it in the shell's language (English) with the
// conventions of the browser's region: its clock (21:20, or 9:20 PM) and the order of its day and month.

import { asWords } from "./wording";

/** English, as the shell speaks it, of the browser's region. */
function locale(): string {
  try {
    const region = new Intl.Locale(navigator.language).maximize().region;
    return region ? `en-${region}` : "en";
  } catch {
    return "en";
  }
}

/** `iso` said against `now`: the time today, yesterday's word, a weekday within six days, a day and month this year, else the date with its year. */
export function saidWhen(iso: string, now = new Date()): string {
  const at = locale();
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return "";
  const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((day(now) - day(then)) / 86_400_000);
  if (then.getTime() > now.getTime()) return then.toLocaleDateString(at, { day: "numeric", month: "short", year: "numeric" });
  if (days === 0) return then.toLocaleTimeString(at, { timeStyle: "short" });
  if (days === 1) return capital(new Intl.RelativeTimeFormat(at, { numeric: "auto" }).format(-1, "day"));
  if (days <= 6) return then.toLocaleDateString(at, { weekday: "long" });
  if (then.getFullYear() === now.getFullYear()) return then.toLocaleDateString(at, { day: "numeric", month: "long" });
  return then.toLocaleDateString(at, { day: "numeric", month: "long", year: "numeric" });
}

const capital = (text: string) => text.charAt(0).toLocaleUpperCase() + text.slice(1);

/**
 * UX14: `iso` said in full, with its time: "Today at 21:20", "Yesterday at 23:20" by the
 * calendar, the day of the week and the time within six days, else the date with its year and
 * the time; a time after `now`, the date with its year and the time.
 */
export function saidWhenFully(iso: string, now = new Date()): string {
  const at = locale();
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return "";
  const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((day(now) - day(then)) / 86_400_000);
  const time = then.toLocaleTimeString(at, { timeStyle: "short" });
  if (then.getTime() > now.getTime()) return `${then.toLocaleDateString(at, { day: "numeric", month: "long", year: "numeric" })} at ${time}`;
  const relative = new Intl.RelativeTimeFormat(at, { numeric: "auto" });
  if (days === 0) return `${capital(relative.format(0, "day"))} at ${time}`;
  if (days === 1) return `${capital(relative.format(-1, "day"))} at ${time}`;
  if (days <= 6) return `${then.toLocaleDateString(at, { weekday: "long" })} at ${time}`;
  return `${then.toLocaleDateString(at, { day: "numeric", month: "long", year: "numeric" })} at ${time}`;
}

/** UX17: a date written as ISO 8601 (`2027-03-02`) said as a date with its year, in the shell's language. */
export function saidDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y!, m! - 1, d!).toLocaleDateString(locale(), { day: "numeric", month: "long", year: "numeric" });
}

/**
 * AS12: future deadline for a Waiting list row. Always says "Ends …" (or "Ending soon" when
 * `<= now`) so future deadlines never look like past `saidWhen` timestamps.
 */
export function saidUntil(iso: string, now = new Date()): string {
  const at = locale();
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return "";
  const diff = then.getTime() - now.getTime();
  if (diff <= 0) return "Ending soon";
  if (diff < 60 * 60_000) return `Ends in ${Math.max(1, Math.ceil(diff / 60_000))} min`;
  const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((day(then) - day(now)) / 86_400_000);
  const time = then.toLocaleTimeString(at, { timeStyle: "short" });
  if (days === 0) return `Ends today at ${time}`;
  if (days === 1) return `Ends tomorrow at ${time}`;
  if (days <= 6) return `Ends ${then.toLocaleDateString(at, { weekday: "long" })} at ${time}`;
  const dateOpts: Intl.DateTimeFormatOptions =
    then.getFullYear() === now.getFullYear() ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" };
  return `Ends ${then.toLocaleDateString(at, dateOpts)} at ${time}`;
}

/**
 * AS12, AS13: full future deadline paired with `" · Ends <saidUntilFully>"` in the ask detail header.
 */
export function saidUntilFully(iso: string, now = new Date()): string {
  const at = locale();
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return "";
  const diff = then.getTime() - now.getTime();
  if (diff <= 0) return "soon";
  if (diff < 60 * 60_000) return `in ${Math.max(1, Math.ceil(diff / 60_000))} min`;
  const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((day(then) - day(now)) / 86_400_000);
  const time = then.toLocaleTimeString(at, { timeStyle: "short" });
  if (days === 0) return `today at ${time}`;
  if (days === 1) return `tomorrow at ${time}`;
  if (days <= 6) return `${then.toLocaleDateString(at, { weekday: "long" })} at ${time}`;
  return `${then.toLocaleDateString(at, { day: "numeric", month: "long", year: "numeric" })} at ${time}`;
}

const SEVEN_DAYS_MS = 7 * 86_400_000;

/** AS12: single time cue for a Waiting row (`saidUntil` when within 7 days, else `saidWhen`). */
export function askRowTime(ask: { until?: string; asked_at: string }, now = new Date()): string {
  if (ask.until !== undefined) {
    const untilMs = Date.parse(ask.until);
    if (!Number.isNaN(untilMs) && untilMs - now.getTime() <= SEVEN_DAYS_MS) {
      return saidUntil(ask.until, now);
    }
  }
  return saidWhen(ask.asked_at, now);
}

/**
 * AS12, AS13: attribution hierarchy — `from.source`, else `from.flow` when not `"main"`,
 * else humanized package name from `from.entry`, else `asWords(from.flow)`.
 */
export function askAttribution(from: { flow: string; entry?: string; source?: string }): string {
  if (from.source) return from.source;
  if (from.flow && from.flow !== "main") return asWords(from.flow);
  if (from.entry) {
    const slash = from.entry.indexOf("/");
    const pkg = slash >= 0 ? from.entry.slice(slash + 1) : from.entry;
    return asWords(pkg || from.entry);
  }
  return asWords(from.flow || "flow");
}
