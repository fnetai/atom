// UX10: when an atom changed, as people say it in the browser's language.

/** `iso` said against `now`: the time today, yesterday's word, a weekday within six days, a day and month this year, else the date with its year. */
export function saidWhen(iso: string, now = new Date()): string {
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return "";
  const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((day(now) - day(then)) / 86_400_000);
  if (then.getTime() > now.getTime()) return then.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  if (days === 0) return then.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (days === 1) return capital(new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(-1, "day"));
  if (days <= 6) return then.toLocaleDateString(undefined, { weekday: "long" });
  if (then.getFullYear() === now.getFullYear()) return then.toLocaleDateString(undefined, { day: "numeric", month: "long" });
  return then.toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
}

const capital = (text: string) => text.charAt(0).toLocaleUpperCase() + text.slice(1);
