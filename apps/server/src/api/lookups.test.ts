import { describe, expect, it } from "vitest";
import { renderDocumentList } from "./lookups";

// Monday Jul 20, 2026, 8:00 PM in New York, already Tuesday in UTC.
const clock = { now: "2026-07-21T00:00:00.000Z", timeZone: "America/New_York" };

describe("renderDocumentList", () => {
  it("heads the list with the user's local time and dates each document in it with its calendar day", () => {
    const list = renderDocumentList(
      [
        {
          id: "doc-1",
          name: "Grocery List",
          createdAt: "2026-06-10T13:00:00.000Z",
          updatedAt: "2026-07-19T21:10:00.000Z",
          opening: "Milk,\n\neggs",
        },
      ],
      clock,
    );
    expect(list).toBe(
      "Current date and time (the user's local time): Monday, July 20, 2026, 8:00 PM\n" +
        '- id doc-1 | "Grocery List" | created Wed Jun 10, 9:00 AM (40 days ago) | updated Sun Jul 19, 5:10 PM (yesterday) | opens: Milk, eggs',
    );
  });
});
