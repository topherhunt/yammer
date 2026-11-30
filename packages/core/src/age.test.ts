import { describe, expect, it } from "vitest";
import { formatAge, formatDayAge, formatNow, formatStamp } from "./age";

// Monday Jul 20, 2026, 8:00 PM in New York (EDT, UTC-4), which is already Tuesday in UTC.
const clock = { now: "2026-07-21T00:00:00.000Z", timeZone: "America/New_York" };
const ny = (wallTime: string) => new Date(`${wallTime}:00-04:00`).toISOString();
const ago = (ms: number) => new Date(Date.parse(clock.now) - ms).toISOString();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe("formatAge", () => {
  it("says just now for the last minute, and for a clock a little ahead", () => {
    expect(formatAge(ago(20_000), clock)).toBe("just now");
    expect(formatAge(ago(-5_000), clock)).toBe("just now");
  });

  it("counts minutes, then hours while it is still the same local day", () => {
    expect(formatAge(ago(MINUTE), clock)).toBe("1 minute ago");
    expect(formatAge(ago(7 * MINUTE + 30_000), clock)).toBe("7 minutes ago");
    expect(formatAge(ago(HOUR), clock)).toBe("1 hour ago");
    expect(formatAge(ny("2026-07-20T00:30"), clock)).toBe("19 hours ago");
  });

  it("counts calendar days in the clock's time zone, not 24-hour spans", () => {
    expect(formatAge(ny("2026-07-19T23:30"), clock)).toBe("yesterday");
    expect(formatAge(ny("2026-07-19T00:10"), clock)).toBe("yesterday");
    expect(formatAge(ny("2026-07-18T23:00"), clock)).toBe("2 days ago");
    expect(formatAge(ny("2026-07-14T09:00"), clock)).toBe("6 days ago");
    // The same instants read from Tokyo, where it is already Tuesday morning.
    const tokyo = { ...clock, timeZone: "Asia/Tokyo" };
    expect(formatAge(ny("2026-07-19T23:30"), tokyo)).toBe("yesterday");
    expect(formatAge(ny("2026-07-20T12:00"), tokyo)).toBe("8 hours ago");
  });

  it("gives the date from a week back, with the year when it differs", () => {
    expect(formatAge(ny("2026-07-13T15:00"), clock)).toBe("Jul 13");
    expect(formatAge(new Date("2025-12-30T14:00:00-05:00").toISOString(), clock)).toBe("Dec 30, 2025");
  });
});

describe("formatDayAge", () => {
  it("names the calendar day relative to the clock's today", () => {
    expect(formatDayAge(ny("2026-07-19T17:10"), clock)).toBe("yesterday");
    expect(formatDayAge(ny("2026-07-18T10:00"), clock)).toBe("2 days ago");
    expect(formatDayAge(ny("2026-06-10T09:00"), clock)).toBe("40 days ago");
  });

  it("names the part of today, so 'this morning' is not left to the reader", () => {
    expect(formatDayAge(ny("2026-07-20T09:30"), clock)).toBe("today, this morning");
    expect(formatDayAge(ny("2026-07-20T12:00"), clock)).toBe("today, this afternoon");
    expect(formatDayAge(ny("2026-07-20T17:00"), clock)).toBe("today, this evening");
  });
});

describe("formatStamp", () => {
  it("gives the local weekday, date and time, with the year only when it differs", () => {
    expect(formatStamp(ny("2026-07-19T17:10"), clock)).toBe("Sun Jul 19, 5:10 PM");
    expect(formatStamp(ny("2026-07-20T00:05"), clock)).toBe("Mon Jul 20, 12:05 AM");
    expect(formatStamp(new Date("2025-03-03T20:00:00-05:00").toISOString(), clock)).toBe("Mon Mar 3, 2025, 8:00 PM");
  });
});

describe("formatNow", () => {
  it("spells out the clock's local date and time", () => {
    expect(formatNow(clock)).toBe("Monday, July 20, 2026, 8:00 PM");
    expect(formatNow({ ...clock, timeZone: "UTC" })).toBe("Tuesday, July 21, 2026, 12:00 AM");
  });
});
