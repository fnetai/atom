// UX14 and UX17 (the-shell-for-people.md): how the inspector says a time in full, and a date, in
// the shell's language with the conventions of the browser's region. The shell's own module,
// given a clock and a region; the browser draws it in shell-reading.test.ts.

import { afterAll, describe, expect, test } from "bun:test";
import { saidDate, saidWhenFully } from "../shell/when";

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
});
