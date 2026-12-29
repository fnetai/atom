// UX14, AS12, AS13, OW9: times said in full with their clock and future deadlines (`saidUntil`,
// `saidUntilFully`), apart from when.ts so that Home's initial bundle does not load them (SH4).

import { capital, locale, saidWhen } from "./when";
import { asWords } from "./wording";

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

function calendarDays(iso: string, now: Date): { at: string; then: Date; days: number } | null {
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return null;
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return { at: locale(), then, days: Math.round((day(now) - day(then)) / 86_400_000) };
}

const fullDate = (d: Date, at: string, year = true) =>
  d.toLocaleDateString(at, year ? { day: "numeric", month: "long", year: "numeric" } : { day: "numeric", month: "long" });

/**
 * UX14, OW9, OW13: `iso` said inside a sentence ("today at 21:20", "yesterday at 21:20",
 * "on Friday at 23:20", "on 11 December 2026 at 23:20"), with no-break space inside the time.
 */
export function saidWhenInSentence(iso: string, now = new Date()): string {
  const c = calendarDays(iso, now);
  if (!c) return "";
  const time = c.then.toLocaleTimeString(c.at, { timeStyle: "short" }).replace(/\s+/g, "\u00a0");
  if (c.then.getTime() > now.getTime()) return `on ${fullDate(c.then, c.at)} at ${time}`;
  if (c.days === 0) return `today at ${time}`;
  if (c.days === 1) return `yesterday at ${time}`;
  if (c.days <= 6) return `on ${c.then.toLocaleDateString(c.at, { weekday: "long" })} at ${time}`;
  return `on ${fullDate(c.then, c.at)} at ${time}`;
}

/** UX14, OW16: day only for "Added …" and "Set …" ("today", "yesterday", "December 20", with year for another year). */
export function saidDayInSentence(iso: string, now = new Date()): string {
  const c = calendarDays(iso, now);
  if (!c) return "";
  if (c.then.getTime() <= now.getTime()) {
    if (c.days === 0) return "today";
    if (c.days === 1) return "yesterday";
  }
  return fullDate(c.then, c.at, c.then.getFullYear() !== now.getFullYear());
}

/** UX17: a date written as ISO 8601 (`2027-03-02`) said as a date with its year, in the shell's language. */
export function saidDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y!, m! - 1, d!).toLocaleDateString(locale(), { day: "numeric", month: "long", year: "numeric" });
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
