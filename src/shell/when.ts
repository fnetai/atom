// UX10: when an atom changed, as people say it in the shell's language (English) with the
// conventions of the browser's region: its clock and the order of its day and month.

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
  if (days === 0) return then.toLocaleTimeString(at, { hour: "numeric", minute: "2-digit" });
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
  const time = then.toLocaleTimeString(at, { hour: "numeric", minute: "2-digit" });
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
