// Shared test scaffolding: an in-memory SQLite database built exactly as the server
// builds its file database, plus interface-compatible fake providers and a
// session-cookie helper. No network, no spend.

import { randomUUID } from "node:crypto";
import type {
  LlmProvider,
  LlmRequest,
  LlmResult,
  SearchProvider,
  SearchResult,
} from "@yammer/shared";
import { zeroUsage } from "@yammer/shared";
import { createRepos, type Repos } from "./db/repos";
import { applyMigrations, readMigrations } from "./db/migrate";
import { drizzleOver, openSqlite, type Database } from "./db/sqlite";
import { signSession, SESSION_COOKIE } from "./auth/session";

const MIGRATIONS = readMigrations();

export interface TestContext {
  db: Database;
  repos: Repos;
}

export interface CreateTestDbOptions {
  /**
   * Optional fault injector for atomicity tests: return true for the SQL (with `?`
   * placeholders) of a statement that should throw instead of executing. Lets a
   * test fail the SECOND write of a transactional pair and assert the FIRST rolled
   * back too.
   */
  failOn?: (sql: string) => boolean;
}

export function createTestDb(opts: CreateTestDbOptions = {}): TestContext {
  const sqlite = openSqlite(":memory:");
  applyMigrations(sqlite, MIGRATIONS);
  const { failOn } = opts;
  if (failOn) {
    const prepare = sqlite.prepare.bind(sqlite);
    sqlite.prepare = (text: string) => {
      if (failOn(text)) throw new Error(`injected write fault for: ${text}`);
      return prepare(text);
    };
  }
  const db = drizzleOver(sqlite);
  return { db, repos: createRepos(db) };
}

/** Insert a user directly and return it. Each call gets a distinct googleSub. */
export async function seedUser(
  repos: Repos,
  overrides: { email?: string; name?: string; googleSub?: string } = {},
) {
  return repos.users.create({
    googleSub: overrides.googleSub ?? `sub-${randomUUID()}`,
    email: overrides.email ?? `${randomUUID()}@example.com`,
    name: overrides.name ?? "Test User",
  });
}

/** A `cookie` header carrying a signed session for `userId` (valid while the user's session version is `sessionVersion`). */
export function authHeaders(userId: string, sessionVersion = 0): Record<string, string> {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error("Set SESSION_SECRET before building auth headers.");
  return { cookie: `${SESSION_COOKIE}=${signSession(userId, sessionVersion, secret)}` };
}

/** LlmProvider fake: replays canned results in order (fails loudly when drained). */
export class FakeLlm implements LlmProvider {
  private queue: LlmResult[];
  public readonly requests: LlmRequest[] = [];
  /** Lookups the next call makes through req.lookups before it answers. */
  public lookupsToRun: Array<{ name: string; input: unknown }> = [];

  constructor(results: LlmResult[] = []) {
    this.queue = [...results];
  }

  async complete(req: LlmRequest): Promise<LlmResult> {
    this.requests.push(req);
    for (const { name, input } of this.lookupsToRun.splice(0)) {
      if (!req.lookups) throw new Error("FakeLlm: lookupsToRun set but the request offers no lookups");
      await req.lookups.run(name, input);
    }
    const next = this.queue.shift();
    if (!next) throw new Error("FakeLlm has no more canned results.");
    return next;
  }

  async completeStreaming(
    req: LlmRequest,
    onTextDelta: (delta: string) => void,
  ): Promise<LlmResult> {
    const result = await this.complete(req);
    const json = JSON.stringify({
      ...(result.chatMessage !== undefined ? { chatMessage: result.chatMessage } : {}),
      actions: result.actions,
    });
    // Emit in two chunks so the streaming/relay path is genuinely exercised.
    const mid = Math.ceil(json.length / 2);
    onTextDelta(json.slice(0, mid));
    onTextDelta(json.slice(mid));
    return result;
  }
}

/** Build an LlmResult envelope with sensible usage defaults. */
export function llmResult(
  actions: unknown[],
  opts: { chatMessage?: string; usage?: Partial<LlmResult["usage"]>; raw?: unknown } = {},
): LlmResult {
  return {
    ...(opts.chatMessage !== undefined ? { chatMessage: opts.chatMessage } : {}),
    actions,
    usage: { ...zeroUsage, ...opts.usage },
    raw: opts.raw ?? { canned: true },
  };
}

/** SearchProvider fake: canned search results + canned fetched content. */
export class FakeSearch implements SearchProvider {
  public readonly searched: string[] = [];
  public readonly fetched: string[] = [];

  constructor(
    private readonly results: SearchResult[] = [],
    private readonly contentByUrl: Record<string, string> = {},
  ) {}

  async search(query: string): Promise<SearchResult[]> {
    this.searched.push(query);
    return this.results;
  }

  async fetchContent(url: string): Promise<string> {
    this.fetched.push(url);
    return this.contentByUrl[url] ?? `content of ${url}`;
  }
}
