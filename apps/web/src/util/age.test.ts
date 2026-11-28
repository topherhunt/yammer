import { describe, expect, it } from "vitest";
import { formatAge } from "./age";

// Local-time dates, so the calendar-date cases hold in any time zone.
const now = new Date(2026, 10, 27, 12, 0, 0);
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("formatAge", () => {
  it("says just now for the last minute, and for a clock a little ahead", () => {
    expect(formatAge(ago(20_000), now)).toBe("just now");
    expect(formatAge(ago(-5_000), now)).toBe("just now");
  });

  it("counts minutes, hours and days, singular and plural", () => {
    expect(formatAge(ago(MINUTE), now)).toBe("1 minute ago");
    expect(formatAge(ago(7 * MINUTE + 30_000), now)).toBe("7 minutes ago");
    expect(formatAge(ago(HOUR), now)).toBe("1 hour ago");
    expect(formatAge(ago(5 * HOUR), now)).toBe("5 hours ago");
    expect(formatAge(ago(DAY), now)).toBe("1 day ago");
    expect(formatAge(ago(7 * DAY - MINUTE), now)).toBe("6 days ago");
  });

  it("gives the date from a week back, with the year when it differs", () => {
    expect(formatAge(new Date(2026, 10, 9, 15, 0).toISOString(), now)).toBe("Nov 9");
    expect(formatAge(new Date(2025, 11, 30, 9, 0).toISOString(), now)).toBe("Dec 30, 2025");
  });
});
