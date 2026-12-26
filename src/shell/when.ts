// UX10: when an atom changed, as people say it in the shell's language (English) with the
// conventions of the browser's region: its clock (21:20, or 9:20 PM) and the order of its day and month.

/** English, as the shell speaks it, of the browser's region. */
export function locale(): string {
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

/** A word with its first letter a capital. */
export const capital = (text: string) => text.charAt(0).toLocaleUpperCase() + text.slice(1);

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
