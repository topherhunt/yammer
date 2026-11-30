import type { Clock } from "@yammer/shared";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

interface LocalTime {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number; // 0-23
  minute: number;
  /** Days since the epoch of this calendar date, for counting calendar days. */
  dayNumber: number;
  weekday: number; // 0 = Sunday
}

// Built from formatToParts numbers rather than toLocaleString, whose spacing varies
// by ICU version (newer ones put a narrow no-break space before "AM").
function localTime(iso: string, timeZone: string): LocalTime {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23",
  }).formatToParts(new Date(iso));
  const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)!.value);
  const [year, month, day] = [part("year"), part("month"), part("day")];
  const dayNumber = Date.UTC(year, month - 1, day) / DAY;
  return { year, month, day, hour: part("hour"), minute: part("minute"), dayNumber, weekday: new Date(dayNumber * DAY).getUTCDay() };
}

const clockTime = (t: LocalTime) =>
  `${t.hour % 12 === 0 ? 12 : t.hour % 12}:${String(t.minute).padStart(2, "0")} ${t.hour < 12 ? "AM" : "PM"}`;

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"} ago`;

/** Calendar days from `iso` to the clock's today, in the clock's time zone. */
function calendarDaysAgo(iso: string, clock: Clock): number {
  return localTime(clock.now, clock.timeZone).dayNumber - localTime(iso, clock.timeZone).dayNumber;
}

/** How long ago `iso` was, the way a person says it: "just now", "7 minutes ago",
 * "5 hours ago" (earlier today), "yesterday", "3 days ago" (by calendar day), then the
 * date from a week back ("Nov 9", with the year if not this one). */
export function formatAge(iso: string, clock: Clock): string {
  const ms = Date.parse(clock.now) - Date.parse(iso);
  if (ms < MINUTE) return "just now";
  if (ms < HOUR) return plural(Math.floor(ms / MINUTE), "minute");
  const days = calendarDaysAgo(iso, clock);
  if (days === 0) return plural(Math.floor(ms / HOUR), "hour");
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} days ago`;
  const then = localTime(iso, clock.timeZone);
  const year = then.year === localTime(clock.now, clock.timeZone).year ? "" : `, ${then.year}`;
  return `${MONTHS[then.month - 1]!.slice(0, 3)} ${then.day}${year}`;
}

/** Which day `iso` fell on relative to today: "today, this morning" (or afternoon,
 * from noon, or evening, from 5 PM), "yesterday", "12 days ago". */
export function formatDayAge(iso: string, clock: Clock): string {
  const days = calendarDaysAgo(iso, clock);
  if (days < 0) return "after now";
  if (days === 0) {
    const { hour } = localTime(iso, clock.timeZone);
    return `today, this ${hour < 12 ? "morning" : hour < 17 ? "afternoon" : "evening"}`;
  }
  if (days === 1) return "yesterday";
  return `${days} days ago`;
}

/** A local timestamp with its weekday, e.g. "Sun Jul 19, 5:10 PM", with the year
 * when it differs from the clock's ("Tue Mar 3, 2025, 8:00 PM"). */
export function formatStamp(iso: string, clock: Clock): string {
  const t = localTime(iso, clock.timeZone);
  const year = t.year === localTime(clock.now, clock.timeZone).year ? "" : `, ${t.year}`;
  return `${WEEKDAYS[t.weekday]!.slice(0, 3)} ${MONTHS[t.month - 1]!.slice(0, 3)} ${t.day}${year}, ${clockTime(t)}`;
}

/** The clock's local date and time in full, e.g. "Monday, July 20, 2026, 8:00 PM". */
export function formatNow(clock: Clock): string {
  const t = localTime(clock.now, clock.timeZone);
  return `${WEEKDAYS[t.weekday]}, ${MONTHS[t.month - 1]} ${t.day}, ${t.year}, ${clockTime(t)}`;
}
