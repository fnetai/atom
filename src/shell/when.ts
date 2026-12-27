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
