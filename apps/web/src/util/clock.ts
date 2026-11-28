import type { Clock } from "@yammer/shared";

/** This device's clock right now, in its own time zone. */
export function userClock(): Clock {
  return { now: new Date().toISOString(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}
