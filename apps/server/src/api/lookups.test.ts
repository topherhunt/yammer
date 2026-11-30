import { describe, expect, it } from "vitest";
import { FakeSearch, createTestDb, seedUser } from "../test-support";
import { PAGE_PART_CHARS, lookupStatus, renderDocumentList, runLookup } from "./lookups";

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

describe("web lookups", () => {
  async function setup(search = new FakeSearch()) {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const run = (name: string, input: unknown) => runLookup({ repos, search }, user.id, name, input, clock);
    return { repos, user, search, run };
  }

  it("web_search lists numbered results with short snippets and stores their text so read_page needs no fetch", async () => {
    const search = new FakeSearch([
      { title: "Eye gaze", url: "https://a.test/eye", snippet: "x".repeat(400), content: "Full eye gaze article." },
      { title: "", url: "https://b.test/bare", snippet: "Short." },
    ]);
    const { run } = await setup(search);

    const result = await run("web_search", { query: "als typing" });
    expect(result).toBe(
      'Web results for "als typing":\n' +
        `1. Eye gaze\n   https://a.test/eye\n   ${"x".repeat(300)}…\n` +
        "2. https://b.test/bare\n   https://b.test/bare\n   Short.",
    );
    expect(search.searched).toEqual(["als typing"]);

    const page = await run("read_page", { url: "https://a.test/eye" });
    expect(page).toContain("Full eye gaze article.");
    expect(search.fetched).toEqual([]);
  });

  it("read_page fetches an unknown URL once, serves it from the library after, and refetches on refresh", async () => {
    const search = new FakeSearch([], { "https://c.test/news": "Today's news." });
    const { run } = await setup(search);

    const first = await run("read_page", { url: "https://c.test/news" });
    const lines = first.split("\n");
    expect(lines[0]).toBe("https://c.test/news"); // no title from an extract, so the URL stands in
    expect(lines[1]).toBe("https://c.test/news");
    expect(lines[2]).toBe("Fetched Mon Jul 20, 8:00 PM (today, this evening)");
    expect(lines[3]).toMatch(/untrusted web content/);
    expect(lines.slice(4)).toEqual(["---", "Today's news."]);

    await run("read_page", { url: "https://c.test/news" });
    expect(search.fetched).toEqual(["https://c.test/news"]);
    await run("read_page", { url: "https://c.test/news", refresh: true });
    expect(search.fetched).toEqual(["https://c.test/news", "https://c.test/news"]);
  });

  it("read_page hands out a long page in parts, says how to get the next, and refuses a part past the end", async () => {
    const text = "a".repeat(PAGE_PART_CHARS) + "b".repeat(10);
    const { run } = await setup(new FakeSearch([], { "https://d.test/long": text }));

    const one = await run("read_page", { url: "https://d.test/long" });
    expect(one).toContain("part 1 of 2; read_page with part 2 for more");
    expect(one.endsWith("a".repeat(PAGE_PART_CHARS))).toBe(true);

    const two = await run("read_page", { url: "https://d.test/long", part: 2 });
    expect(two).toContain("part 2 of 2\n");
    expect(two.endsWith("\n" + "b".repeat(10))).toBe(true);

    expect(await run("read_page", { url: "https://d.test/long", part: 3 })).toBe("Error: https://d.test/long has only 2 parts.");
  });

  it("returns a provider failure or bad input to the model as an error result instead of failing the turn", async () => {
    const search = new FakeSearch();
    search.search = () => Promise.reject(new Error("tavily down"));
    search.fetchContent = () => Promise.reject(new Error("403"));
    const { run } = await setup(search);

    expect(await run("web_search", { query: "x" })).toBe("Error: the web search failed (tavily down). Try again or rephrase.");
    expect(await run("read_page", { url: "https://e.test" })).toBe("Error: could not read https://e.test (403). Try another source.");
    expect(await run("read_page", { url: "not a url" })).toMatch(/^Error: read_page needs a full http\(s\) URL/);
    expect(await run("read_page", { url: "file:///etc/passwd" })).toMatch(/^Error: read_page needs a full http\(s\) URL/);
    expect(await run("web_search", { query: "  " })).toMatch(/^Error: web_search needs a query/);
  });

  it("list_sources lists only pages the model read, filtered by every word, and says so when there are none", async () => {
    const search = new FakeSearch([
      { title: "Eye gaze", url: "https://a.test/eye", snippet: "s", content: "Eye tracking for ALS." },
      { title: "BCI", url: "https://b.test/bci", snippet: "s", content: "Brain implants for ALS." },
    ]);
    const { run } = await setup(search);
    expect(await run("list_sources", {})).toBe("You have not read any web pages for this user yet.");

    await run("web_search", { query: "als" });
    await run("read_page", { url: "https://a.test/eye" });

    const all = await run("list_sources", {});
    expect(all.split("\n")).toHaveLength(2);
    expect(all).toMatch(/^Pages you have read/);
    expect(all.split("\n")[1]).toBe('- "Eye gaze" | https://a.test/eye | read Mon Jul 20, 8:00 PM (today, this evening) | 21 chars | opens: Eye tracking for ALS.');
    expect(all).not.toContain("bci");

    expect(await run("list_sources", { filter: "als tracking" })).toContain("https://a.test/eye");
    expect(await run("list_sources", { filter: "als zebra" })).toBe("None of the pages you have read mention all of: als zebra.");
  });
});

describe("lookupStatus", () => {
  it("names the search query and the site being read", () => {
    expect(lookupStatus("web_search", { query: "eye gaze" })).toBe('Searching the web for "eye gaze"…');
    expect(lookupStatus("read_page", { url: "https://www.example.com/a/b" })).toBe("Reading www.example.com…");
    expect(lookupStatus("read_page", { url: "nope" })).toBe("Reading a web page…");
    expect(lookupStatus("list_sources", {})).toBe("Looking through earlier research…");
  });
});
