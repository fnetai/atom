// UX14 and UX17 (the-shell-for-people.md): how the inspector says a time in full, and a date, in
// the shell's language with the conventions of the browser's region. The shell's own module,
// given a clock and a region; the browser draws it in shell-reading.test.ts.

import { afterAll, describe, expect, test } from "bun:test";
import { askAttribution, askRowTime, saidDate, saidDayInSentence, saidUntil, saidUntilFully, saidWhenFully } from "../shell/when-fully";
import { asWords } from "../shell/wording";

const was = Object.getOwnPropertyDescriptor(navigator, "language");
const region = (language: string) => Object.defineProperty(navigator, "language", { value: language, configurable: true });
// A browser may put a narrow space before AM and PM.
const plain = (said: string) => said.replace(/ /g, " ");
afterAll(() => {
  if (was) Object.defineProperty(navigator, "language", was);
  else delete (navigator as { language?: string }).language;
});

/** The clock at 10:00 on Friday 11 December 2026, local time. */
const now = new Date(2026, 11, 11, 10, 0);
const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).toISOString();

describe("UX14 the inspector says the time in full", () => {
  test("UX14 in Great Britain: today and yesterday by the calendar, a weekday within six days, else the date with its year; the future as a date", () => {
    region("en-GB");
    expect(saidWhenFully(at(11, 8), now)).toBe("Today at 08:00");
    // 11 hours before, and 30: yesterday either way, by the calendar, not by a count of 24 or 48 hours.
    expect(saidWhenFully(at(10, 23), now)).toBe("Yesterday at 23:00");
    expect(saidWhenFully(at(10, 4), now)).toBe("Yesterday at 04:00");
    expect(saidWhenFully(at(9, 23, 20), now)).toBe("Wednesday at 23:20");
    expect(saidWhenFully(at(5, 23, 20), now)).toBe("Saturday at 23:20");
    expect(saidWhenFully(at(4, 23, 20), now)).toBe("4 December 2026 at 23:20");
    expect(saidWhenFully(new Date(2025, 2, 3, 12, 0).toISOString(), now)).toBe("3 March 2025 at 12:00");
    // Later today than the clock, and tomorrow: the future, as a date with its year.
    expect(saidWhenFully(at(11, 11), now)).toBe("11 December 2026 at 11:00");
    expect(saidWhenFully(at(12, 11), now)).toBe("12 December 2026 at 11:00");
    expect(saidWhenFully("not a time", now)).toBe("");
  });

  test("UX14 in the United States: its order of day and month, and its clock", () => {
    region("en-US");
    expect(plain(saidWhenFully(at(11, 8), now))).toBe("Today at 8:00 AM");
    expect(plain(saidWhenFully(at(10, 23), now))).toBe("Yesterday at 11:00 PM");
    expect(plain(saidWhenFully(at(9, 23, 20), now))).toBe("Wednesday at 11:20 PM");
    expect(plain(saidWhenFully(at(4, 23, 20), now))).toBe("December 4, 2026 at 11:20 PM");
    expect(plain(saidWhenFully(at(12, 11), now))).toBe("December 12, 2026 at 11:00 AM");
  });
});

describe("UX17 a field's value as a person reads it", () => {
  test("UX17 a date written as ISO 8601 is said as a date with its year, in the region's order", () => {
    region("en-GB");
    expect(saidDate("2027-03-02")).toBe("2 March 2027");
    region("en-US");
    expect(saidDate("2027-03-02")).toBe("March 2, 2027");
  });

  test("saidDayInSentence says today, yesterday, this year, or another year without a clock time", () => {
    region("en-GB");
    expect(saidDayInSentence(at(11, 8, 15), now)).toBe("today");
    expect(saidDayInSentence(at(10, 23, 45), now)).toBe("yesterday");
    expect(saidDayInSentence(at(4, 23, 20), now)).toBe("4 December");
    expect(saidDayInSentence(new Date(2025, 2, 3, 12, 30).toISOString(), now)).toBe("3 March 2025");
    expect(saidDayInSentence(at(12, 11, 15), now)).toBe("12 December");
    expect(saidDayInSentence("not a time", now)).toBe("");

    region("en-US");
    expect(saidDayInSentence(at(11, 8, 15), now)).toBe("today");
    expect(saidDayInSentence(at(10, 23, 45), now)).toBe("yesterday");
    expect(saidDayInSentence(at(4, 23, 20), now)).toBe("December 4");
    expect(saidDayInSentence(new Date(2025, 2, 3, 12, 30).toISOString(), now)).toBe("March 3, 2025");
    expect(saidDayInSentence(at(12, 11, 15), now)).toBe("December 12");
    for (const out of [
      saidDayInSentence(at(11, 8, 15), now),
      saidDayInSentence(at(10, 23, 45), now),
      saidDayInSentence(at(4, 23, 20), now),
      saidDayInSentence(new Date(2025, 2, 3, 12, 30).toISOString(), now),
      saidDayInSentence(at(12, 11, 15), now),
    ]) {
      expect(out).not.toMatch(/\d{1,2}:\d{2}/);
    }
  });
});

describe("AS12 future deadlines and dotted field labels", () => {
  test("AS12 saidUntil and saidUntilFully in Great Britain across all bands", () => {
    region("en-GB");
    // Past / clock-skew
    expect(saidUntil(at(11, 9, 59), now)).toBe("Ending soon");
    expect(saidUntil(at(11, 10, 0), now)).toBe("Ending soon");
    expect(saidUntilFully(at(11, 9, 59), now)).toBe("soon");
    // Under 60 minutes (rounded up, min 1)
    expect(saidUntil(new Date(2026, 11, 11, 10, 0, 5).toISOString(), now)).toBe("Ends in 1 min");
    expect(saidUntil(at(11, 10, 45), now)).toBe("Ends in 45 min");
    expect(saidUntilFully(at(11, 10, 45), now)).toBe("in 45 min");
    // Later today (>= 60 min)
    expect(saidUntil(at(11, 15, 30), now)).toBe("Ends today at 15:30");
    expect(saidUntilFully(at(11, 15, 30), now)).toBe("today at 15:30");
    // Tomorrow (by calendar, even < 24 h)
    expect(saidUntil(at(12, 9, 0), now)).toBe("Ends tomorrow at 09:00");
    expect(saidUntilFully(at(12, 9, 0), now)).toBe("tomorrow at 09:00");
    // Within 6 days: weekday + time
    expect(saidUntil(at(14, 14, 0), now)).toBe("Ends Monday at 14:00");
    expect(saidUntilFully(at(14, 14, 0), now)).toBe("Monday at 14:00");
    expect(saidUntil(at(17, 14, 0), now)).toBe("Ends Thursday at 14:00");
    expect(saidUntilFully(at(17, 14, 0), now)).toBe("Thursday at 14:00");
    // Beyond 6 days same year: short date in list, full date with year in detail
    expect(saidUntil(at(18, 14, 0), now)).toBe("Ends 18 Dec at 14:00");
    expect(saidUntilFully(at(18, 14, 0), now)).toBe("18 December 2026 at 14:00");
    // Different year: short date + year in list, full date + year in detail
    const nextYear = new Date(2027, 0, 5, 16, 15).toISOString();
    expect(saidUntil(nextYear, now)).toBe("Ends 5 Jan 2027 at 16:15");
    expect(saidUntilFully(nextYear, now)).toBe("5 January 2027 at 16:15");
    // Invalid input
    expect(saidUntil("not a time", now)).toBe("");
    expect(saidUntilFully("not a time", now)).toBe("");
  });

  test("AS12 saidUntil and saidUntilFully in the United States use US date order and 12-hour clock", () => {
    region("en-US");
    expect(plain(saidUntil(at(11, 15, 30), now))).toBe("Ends today at 3:30 PM");
    expect(plain(saidUntil(at(18, 14, 0), now))).toBe("Ends Dec 18 at 2:00 PM");
    expect(plain(saidUntilFully(at(18, 14, 0), now))).toBe("December 18, 2026 at 2:00 PM");
    const nextYear = new Date(2027, 0, 5, 16, 15).toISOString();
    expect(plain(saidUntil(nextYear, now))).toBe("Ends Jan 5, 2027 at 4:15 PM");
    expect(plain(saidUntilFully(nextYear, now))).toBe("January 5, 2027 at 4:15 PM");
  });

  test("AS13 asWords splits dots alongside underscores, hyphens, spaces, and camelCase", () => {
    expect(asWords("shipping.address")).toBe("Shipping address");
    expect(asWords("max_retry-count.v2")).toBe("Max retry count v2");
    expect(asWords("firstName")).toBe("First name");
  });

  test("AS12 askAttribution follows the 4-tier hierarchy and askRowTime switches at 7 days", () => {
    expect(askAttribution({ source: "Billing Hook", flow: "approve", entry: "@acme/finance" })).toBe("Billing Hook");
    expect(askAttribution({ flow: "approve_expense", entry: "@acme/finance" })).toBe("Approve expense");
    expect(askAttribution({ flow: "main", entry: "@acme/expense-tracker" })).toBe("Expense tracker");
    expect(askAttribution({ flow: "main" })).toBe("Main");

    region("en-GB");
    const base = { asked_at: at(11, 8, 30) };
    // Within 7 days -> saidUntil ("Ends ...")
    expect(askRowTime({ ...base, until: at(14, 15, 0) }, now)).toBe("Ends Monday at 15:00");
    // Beyond 7 days -> falls back to saidWhen(asked_at)
    expect(askRowTime({ ...base, until: at(20, 15, 0) }, now)).toBe("08:30");
    // No until -> saidWhen(asked_at)
    expect(askRowTime(base, now)).toBe("08:30");
  });
});
