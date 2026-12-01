import { beforeAll, describe, expect, it } from "vitest";
import { initialState } from "@yammer/shared";
import { assembleContext, RATES } from "@yammer/core";
import { eq } from "drizzle-orm";
import { buildApp } from "./app";
import { turns } from "./db/schema";
import { dailySpend } from "./spend";
import { authHeaders, createTestDb, FakeLlm, FakeSearch, llmResult, seedUser } from "./test-support";

beforeAll(() => {
  process.env.SESSION_SECRET = "test-secret-please-ignore";
});

function turnRequest(userId: string, turnId: string) {
  return {
    method: "POST",
    headers: { ...authHeaders(userId), "content-type": "application/json" },
    body: JSON.stringify({
      transcript: "hello",
      context: assembleContext(initialState(), { now: new Date().toISOString(), timeZone: "UTC" }),
      turnId,
      sessionId: "s1",
      prevTurnId: null,
      chatKeep: 0,
      documentId: null,
      documentVersionId: null,
      sttSeconds: 60,
    }),
  };
}

describe("daily spend", () => {
  it("sums today's turns (tokens, STT and web lookups) for this user only", async () => {
    const { db, repos } = createTestDb();
    const user = await seedUser(repos);
    const other = await seedUser(repos);
    const llm = new FakeLlm([
      llmResult([], { usage: { outputTokens: 1000 } }),
      llmResult([], { usage: { outputTokens: 1000 } }),
      llmResult([], { usage: { outputTokens: 1000 } }),
    ]);
    llm.lookupsToRun = [{ name: "web_search", input: { query: "q" } }];
    const app = buildApp({ repos, llm, search: new FakeSearch() });
    await app.request("/api/turn", turnRequest(user.id, "today"));
    await app.request("/api/turn", turnRequest(user.id, "yesterday"));
    await app.request("/api/turn", turnRequest(other.id, "other"));
    await db.update(turns).set({ createdAt: "2026-01-01T23:59:59.000Z" }).where(eq(turns.id, "yesterday"));

    const res = await app.request("/api/spend", { headers: authHeaders(user.id) });
    const spend = (await res.json()) as { todayUsd: number; capUsd: number };
    const oneTurn = 60 * RATES.sttPerSecond + 1000 * RATES.outputPerToken;
    expect(spend.todayUsd).toBeCloseTo(oneTurn + RATES.webLookupPerCall, 10);
    expect(spend.capUsd).toBe(5);
  });

  it("starts each day at midnight UTC", async () => {
    const { db, repos } = createTestDb();
    const user = await seedUser(repos);
    const app = buildApp({ repos, llm: new FakeLlm([llmResult([])]), search: new FakeSearch() });
    await app.request("/api/turn", turnRequest(user.id, "t1"));
    await db.update(turns).set({ createdAt: "2026-03-04T00:00:00.000Z" }).where(eq(turns.id, "t1"));

    expect((await dailySpend(repos, user.id, new Date("2026-03-04T23:59:00.000Z"))).todayUsd).toBeGreaterThan(0);
    expect((await dailySpend(repos, user.id, new Date("2026-03-05T00:00:00.000Z"))).todayUsd).toBe(0);
  });

  it("refuses a turn with 429 once today's spend reaches the cap, without calling the model", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    // 10M output tokens at $0.50/1M is exactly the $5.00 cap.
    const llm = new FakeLlm([llmResult([], { usage: { outputTokens: 10_000_000 } })]);
    const app = buildApp({ repos, llm, search: new FakeSearch() });
    expect((await app.request("/api/turn", turnRequest(user.id, "t1"))).status).toBe(200);

    const res = await app.request("/api/turn", turnRequest(user.id, "t2"));
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: string }).error).toContain("spend limit of $5.00");
    expect(llm.requests).toHaveLength(1);
    expect(await repos.turns.get(user.id, "t2")).toBeNull();
  });
});
