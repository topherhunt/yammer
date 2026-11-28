import { beforeAll, describe, it, expect } from "vitest";
import type {
  AppState,
  SearchProvider,
  SearchResult,
  SituationalContext,
  Version,
} from "@yammer/shared";
import { initialState } from "@yammer/shared";
import { assembleContext, createVersion, formatStamp } from "@yammer/core";
import { eq } from "drizzle-orm";
import { buildApp } from "../app";
import { documents, versions } from "../db/schema";
import { ENVELOPE_SCHEMA_TEXT } from "./turn-log";
import {
  authHeaders,
  createTestDb,
  FakeLlm,
  FakeSearch,
  llmResult,
  seedUser,
} from "../test-support";

beforeAll(() => {
  process.env.SESSION_SECRET = "test-secret-please-ignore";
});

function jsonHeaders(userId: string): Record<string, string> {
  return { ...authHeaders(userId), "content-type": "application/json" };
}

/** An AppState whose active document matches a repo-created document. */
function stateForDoc(doc: {
  id: string;
  name: string;
  text: string;
  currentVersionId: string;
  currentSeq: number;
}): AppState {
  return initialState({ activeDocument: { ...doc } });
}

/** The situational-context payload the client sends with a turn (thin relay). */
function contextForDoc(doc: {
  id: string;
  name: string;
  text: string;
  currentVersionId: string;
  currentSeq: number;
}): SituationalContext {
  return assembleContext(stateForDoc(doc), clock());
}

/** The client's clock as a turn sends it. */
function clock(timeZone = "America/New_York") {
  return { now: new Date().toISOString(), timeZone };
}

/** A minimal edit Version appended by the client after applying the reducer. */
function editVersion(overrides: Partial<Version> & { documentId: string; seq: number }): Version {
  return {
    id: `v-${overrides.seq}`,
    parentVersionId: null,
    author: "ai",
    kind: "edit",
    summary: "edited",
    fullText: "",
    diff: [],
    createdAt: "2026-02-02T00:00:00.000Z",
    ...overrides,
  };
}

const SESSION = "session-1";

function researchBody(queries: string[]): string {
  return JSON.stringify({ queries, sessionId: SESSION, turnId: null });
}

/** A POST /api/turn body: turn t1, the first of SESSION, unless overridden. */
function turnBody(
  doc: Parameters<typeof contextForDoc>[0] | null,
  overrides: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    transcript: "hello",
    context: doc ? contextForDoc(doc) : assembleContext(initialState(), clock()),
    turnId: "t1",
    sessionId: SESSION,
    prevTurnId: null,
    chatKeep: 0,
    documentId: doc ? doc.id : null,
    documentVersionId: doc ? doc.currentVersionId : null,
    ...overrides,
  });
}

function sseEvents(body: string) {
  return body
    .split("\n\n")
    .filter((f) => f.startsWith("data: "))
    .map((f) => JSON.parse(f.slice("data: ".length)) as { type: string; text?: string; chatMessage?: string; actions?: unknown[]; message?: string });
}

interface DiagnosticsOut {
  format: string;
  document: { id: string } | null;
  systemPrompts: Record<string, string>;
  versions: { seq: number }[];
  sessions: {
    sessionId: string;
    timeline: {
      kind: string;
      rebuild?: unknown;
      lookups?: unknown;
      documentVersionSeq?: number | null;
      chatAdded?: unknown;
      systemPromptHash?: string;
      response: { chatMessage: string | null };
      note?: string;
      trace?: unknown;
    }[];
  }[];
}

describe("auth guard", () => {
  it("rejects unauthenticated access to data routes with 401", async () => {
    const { repos } = createTestDb();
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });
    const res = await app.request("/api/documents");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("rejects a tampered session cookie", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });
    const res = await app.request("/api/me", {
      headers: { cookie: `yammer_session=${user.id}.forgedsignature` },
    });
    expect(res.status).toBe(401);
  });
});

describe("documents CRUD", () => {
  it("creates, reads, lists, and renames a document for its owner", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });

    const created = await app.request("/api/documents", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: JSON.stringify({ name: "My Doc" }),
    });
    expect(created.status).toBe(201);
    const { document } = (await created.json()) as { document: { id: string; text: string } };
    expect(document.text).toBe("");

    const list = await app.request("/api/documents", { headers: authHeaders(user.id) });
    expect(((await list.json()) as { documents: unknown[] }).documents).toHaveLength(1);

    const renamed = await app.request(`/api/documents/${document.id}`, {
      method: "PATCH",
      headers: jsonHeaders(user.id),
      body: JSON.stringify({ name: "Renamed" }),
    });
    expect(((await renamed.json()) as { document: { name: string } }).document.name).toBe("Renamed");
  });

  it("returns 404 when reading another user's document", async () => {
    const { repos } = createTestDb();
    const alice = await seedUser(repos);
    const bob = await seedUser(repos);
    const doc = await repos.documents.create(alice.id, { name: "Alice Doc" });
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });

    const res = await app.request(`/api/documents/${doc.id}`, { headers: authHeaders(bob.id) });
    expect(res.status).toBe(404);
  });

  it("rejects creating a document whose name duplicates an existing one (case-insensitive) with 409", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });

    const first = await app.request("/api/documents", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: JSON.stringify({ name: "Journal" }),
    });
    expect(first.status).toBe(201);

    const dup = await app.request("/api/documents", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: JSON.stringify({ name: "journal" }),
    });
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as { error: string }).error).toMatch(/already exists/);
    // No duplicate was created -- the user still has exactly one document.
    const list = await app.request("/api/documents", { headers: authHeaders(user.id) });
    expect(((await list.json()) as { documents: unknown[] }).documents).toHaveLength(1);
  });

  it("rejects renaming a document onto another document's name (case-insensitive) with 409", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    await repos.documents.create(user.id, { name: "Journal" });
    const notes = await repos.documents.create(user.id, { name: "Notes" });
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });

    const res = await app.request(`/api/documents/${notes.id}`, {
      method: "PATCH",
      headers: jsonHeaders(user.id),
      body: JSON.stringify({ name: "JOURNAL" }),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/already exists/);
    // The rename did not take: "Notes" is unchanged.
    expect((await repos.documents.get(user.id, notes.id))?.name).toBe("Notes");
  });
});

describe("settings", () => {
  it("returns defaults then persists an update", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });

    const before = await app.request("/api/settings", { headers: authHeaders(user.id) });
    expect(((await before.json()) as { settings: { theme: string } }).settings.theme).toBe("system");

    const put = await app.request("/api/settings", {
      method: "PUT",
      headers: jsonHeaders(user.id),
      body: JSON.stringify({
        settings: {
          theme: "dark",
          loadDocSort: "name",
          sfxEnabled: false,
          silenceThresholdMs: 900,
          optimisticSendMs: 300,
          chatCompactThreshold: 10,
        },
      }),
    });
    expect(((await put.json()) as { settings: { theme: string } }).settings.theme).toBe("dark");

    const after = await app.request("/api/settings", { headers: authHeaders(user.id) });
    expect(((await after.json()) as { settings: { sfxEnabled: boolean } }).settings.sfxEnabled).toBe(false);
  });

  it("rejects an invalid settings payload with 400", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });
    const res = await app.request("/api/settings", {
      method: "PUT",
      headers: jsonHeaders(user.id),
      body: JSON.stringify({ settings: { theme: "neon" } }),
    });
    expect(res.status).toBe(400);
  });
});

describe("POST /api/turn (thin relay)", () => {
  it("relays the raw LLM envelope + usage and does NOT itself apply or persist a version", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Doc" });
    const llm = new FakeLlm([
      llmResult([{ type: "insert_text", position: "end", text: "Hello world" }], {
        chatMessage: "Added your sentence.",
        usage: { inputTokens: 200, cachedInputTokens: 50, outputTokens: 12 },
        raw: { model_said: "hi" },
      }),
    ]);
    const app = buildApp({ repos, llm, search: new FakeSearch() });

    const res = await app.request("/api/turn", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: turnBody(doc, { transcript: "add hello world", sttSeconds: 3 }),
    });
    expect(res.status).toBe(200);
    const out = (await res.json()) as {
      chatMessage: string;
      actions: { type: string }[];
      usage: { sttSeconds: number; inputTokens: number };
      raw: { model_said: string };
      state?: unknown;
    };
    // Raw, UNvalidated actions come straight back for the client to apply.
    expect(out.chatMessage).toBe("Added your sentence.");
    expect(out.actions[0]!.type).toBe("insert_text");
    expect(out.raw.model_said).toBe("hi");
    expect(out.usage).toEqual({ sttSeconds: 3, inputTokens: 200, cachedInputTokens: 50, outputTokens: 12 });
    // The relay does not run the reducer, so there is no applied state delta.
    expect(out.state).toBeUndefined();

    // The relay persists NO version -- only the seq-0 create remains, head unchanged.
    const versions = await repos.versions.listForDocument(user.id, doc.id);
    expect(versions.map((v) => v.seq)).toEqual([0]);
    expect((await repos.documents.get(user.id, doc.id))?.text).toBe("");
  });

  it("logs the turn with a compact context, the base version, and the prompt texts by hash", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Doc" });
    const llm = new FakeLlm([
      llmResult([{ type: "insert_text", position: "end", text: "Hi" }], {
        chatMessage: "Added.",
        usage: { inputTokens: 200, cachedInputTokens: 0, outputTokens: 12 },
      }),
    ]);
    const app = buildApp({ repos, llm, search: new FakeSearch() });

    await app.request("/api/turn", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: turnBody(doc, { transcript: "add hi" }),
    });

    const turn = (await repos.turns.get(user.id, "t1"))!;
    expect(turn.transcript).toBe("add hi");
    expect(turn.sessionId).toBe(SESSION);
    expect(turn.documentVersionId).toBe(doc.currentVersionId);
    expect(turn.chatMessage).toBe("Added.");
    expect(turn.usage!.inputTokens).toBe(200);
    expect(turn.error).toBeNull();
    // The document text is not copied into the log; the cursor window is kept.
    expect(turn.context.document).toEqual({ name: "Doc", lineCount: 0, cursor: { line: 1, before: "", after: "" } });
    expect(turn.context).not.toHaveProperty("historySummary");
    // The system prompt the model saw is stored once, by hash.
    const texts = await repos.promptTexts.getMany([turn.systemPromptHash, turn.envelopeSchemaHash]);
    expect(texts[turn.systemPromptHash]).toBe(llm.requests[0]!.system);
    expect(texts[turn.envelopeSchemaHash]).toBe(ENVELOPE_SCHEMA_TEXT);
  });

  it("streams the turn as SSE when the client asks (chat text live, then a done event)", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Doc" });
    const llm = new FakeLlm([
      llmResult([{ type: "insert_text", position: "end", text: "Hi" }], {
        chatMessage: "On it -- adding that now.",
        usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 5 },
        raw: { r: 1 },
      }),
    ]);
    const app = buildApp({ repos, llm, search: new FakeSearch() });

    const res = await app.request("/api/turn", {
      method: "POST",
      headers: { ...jsonHeaders(user.id), accept: "text/event-stream" },
      body: turnBody(doc, { transcript: "add hi" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const events = sseEvents(await res.text());
    // At least one live chat delta, ending at the full message...
    const chats = events.filter((e) => e.type === "chat");
    expect(chats.length).toBeGreaterThan(0);
    expect(chats.at(-1)!.text).toBe("On it -- adding that now.");
    // ...and a final done with the full result the client applies.
    const done = events.find((e) => e.type === "done");
    expect(done?.chatMessage).toBe("On it -- adding that now.");
    expect((done?.actions?.[0] as { type: string }).type).toBe("insert_text");

    // The turn is logged exactly like the non-streamed path.
    expect((await repos.turns.get(user.id, "t1"))!.chatMessage).toBe("On it -- adding that now.");
  });

  it("still relays raw actions when the model output is invalid, logging them unvalidated", async () => {
    // The client is authoritative and re-validates, so the relay does not 4xx on a
    // bad envelope -- it hands the raw actions back and logs exactly what came back.
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Doc" });
    const llm = new FakeLlm([llmResult([{ type: "not_a_real_action" }], { raw: { junk: true } })]);
    const app = buildApp({ repos, llm, search: new FakeSearch() });

    const res = await app.request("/api/turn", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: turnBody(doc),
    });
    expect(res.status).toBe(200);
    const out = (await res.json()) as { actions: { type: string }[] };
    expect(out.actions[0]!.type).toBe("not_a_real_action");

    const turn = (await repos.turns.get(user.id, "t1"))!;
    expect(turn.actions).toEqual([{ type: "not_a_real_action" }]);
    expect(turn.llmRawResponse).toEqual({ junk: true });
  });

  it("returns 502 when the LLM provider throws, and logs the failed turn", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Doc" });
    const llm = new FakeLlm([]); // drained -> complete() throws
    const app = buildApp({ repos, llm, search: new FakeSearch() });

    const res = await app.request("/api/turn", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: turnBody(doc),
    });
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toMatch(/LLM request failed/);
    const turn = (await repos.turns.get(user.id, "t1"))!;
    expect(turn.error).toMatch(/no more canned results/);
    expect(turn.actions).toBeNull();
    expect(turn.usage).toBeNull();
  });

  it("sends an error event when a streamed LLM call throws, and logs the failed turn", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Doc" });
    const app = buildApp({ repos, llm: new FakeLlm([]), search: new FakeSearch() });

    const res = await app.request("/api/turn", {
      method: "POST",
      headers: { ...jsonHeaders(user.id), accept: "text/event-stream" },
      body: turnBody(doc),
    });
    const events = sseEvents(await res.text());
    expect(events.at(-1)).toEqual({ type: "error", message: "FakeLlm has no more canned results." });
    expect((await repos.turns.get(user.id, "t1"))!.error).toBe("FakeLlm has no more canned results.");
  });

  it("offers list_documents, which returns the user's documents with their openings, and logs each call", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const chucks = await repos.documents.create(user.id, { name: "Chucks" });
    const v1 = createVersion({
      id: "v-chucks",
      createdAt: new Date().toISOString(),
      documentId: chucks.id,
      parent: (await repos.versions.listForDocument(user.id, chucks.id))[0]!,
      author: "user",
      kind: "edit",
      newText: "How much wood\n\nwould a woodchuck chuck?",
      summary: "typed",
    });
    await repos.versions.append(user.id, v1);
    const other = await seedUser(repos);
    await repos.documents.create(other.id, { name: "Not yours" });
    const llm = new FakeLlm([llmResult([{ type: "load_document", documentId: chucks.id }])]);
    llm.lookupsToRun = [{ name: "list_documents", input: {} }];
    const app = buildApp({ repos, llm, search: new FakeSearch() });

    const res = await app.request("/api/turn", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: turnBody(null, { transcript: "open the woodchuck one" }),
    });
    expect(res.status).toBe(200);

    expect(llm.requests[0]!.lookups!.tools.map((t) => t.name)).toEqual(["list_documents"]);
    const turn = (await repos.turns.get(user.id, "t1"))!;
    expect(turn.lookups).toHaveLength(1);
    expect(turn.lookups[0]!.name).toBe("list_documents");
    expect(turn.lookups[0]!.input).toEqual({});
    expect(turn.lookups[0]!.result).toContain(`id ${chucks.id} | "Chucks"`);
    expect(turn.lookups[0]!.result).toContain("opens: How much wood would a woodchuck chuck?");
    expect(turn.lookups[0]!.result).not.toContain("Not yours");
  });

  it("dates list_documents in the time zone of the clock the turn was sent with", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    await repos.documents.create(user.id, { name: "Chucks" });
    const [listed] = await repos.documents.listWithOpenings(user.id, 10);
    const llm = new FakeLlm([llmResult([])]);
    llm.lookupsToRun = [{ name: "list_documents", input: {} }];
    const app = buildApp({ repos, llm, search: new FakeSearch() });
    // UTC+14, so its wall time differs from the server's and from UTC by hours.
    const kiritimati = clock("Pacific/Kiritimati");

    const res = await app.request("/api/turn", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: turnBody(null, { context: assembleContext(initialState(), kiritimati) }),
    });
    expect(res.status).toBe(200);
    const result = (await repos.turns.get(user.id, "t1"))!.lookups[0]!.result;
    expect(result).toContain(`created ${formatStamp(listed!.createdAt, kiritimati)} (today)`);
  });

  it("rejects a context whose clock has an unknown time zone with 400", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const app = buildApp({ repos, llm: new FakeLlm([]), search: new FakeSearch() });

    const res = await app.request("/api/turn", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: turnBody(null, { context: assembleContext(initialState(), clock("Mars/Olympus_Mons")) }),
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("not an IANA time zone");
  });

  it("streams a status event before a lookup runs, and logs the lookup when the turn then fails", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const llm = new FakeLlm([]); // drained: fails after the lookup
    llm.lookupsToRun = [{ name: "list_documents", input: {} }];
    const app = buildApp({ repos, llm, search: new FakeSearch() });

    const res = await app.request("/api/turn", {
      method: "POST",
      headers: { ...jsonHeaders(user.id), accept: "text/event-stream" },
      body: turnBody(null),
    });
    const events = sseEvents(await res.text());
    expect(events[0]).toEqual({ type: "status", text: "Looking at your documents…" });
    expect(events.at(-1)!.type).toBe("error");
    const turn = (await repos.turns.get(user.id, "t1"))!;
    expect(turn.error).toMatch(/no more canned results/);
    expect(turn.lookups).toEqual([{ name: "list_documents", input: {}, result: "The user has no documents." }]);
  });

  it("fails the turn when the model calls an unknown lookup", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const llm = new FakeLlm([llmResult([])]);
    llm.lookupsToRun = [{ name: "delete_everything", input: {} }];
    const app = buildApp({ repos, llm, search: new FakeSearch() });

    const res = await app.request("/api/turn", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: turnBody(null),
    });
    expect(res.status).toBe(502);
    expect((await repos.turns.get(user.id, "t1"))!.error).toBe("Unknown lookup tool delete_everything");
  });

  it("rejects a malformed context ({}) with 400 -- before any LLM call, not a 500", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Doc" });
    // Drained: if the handler reached the provider it would 502, not 400. A 400 here
    // proves validation short-circuits before any (paid) LLM call.
    const app = buildApp({ repos, llm: new FakeLlm([]), search: new FakeSearch() });

    const res = await app.request("/api/turn", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: turnBody(doc, { context: {} }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/SituationalContext/);
    // No turn logged for a request that never ran.
    expect(await repos.turns.listForSessions(user.id, [SESSION])).toHaveLength(0);
  });

  it("rejects a missing transcript with 400", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Doc" });
    const app = buildApp({ repos, llm: new FakeLlm([]), search: new FakeSearch() });

    const res = await app.request("/api/turn", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: turnBody(doc, { transcript: undefined }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects a chatKeep longer than the chat with 400", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const app = buildApp({ repos, llm: new FakeLlm([]), search: new FakeSearch() });

    const res = await app.request("/api/turn", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: turnBody(null, { chatKeep: 1 }),
    });
    expect(res.status).toBe(400);
  });

  it("logs only the chat lines added since the previous turn of the session", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const app = buildApp({ repos, llm: new FakeLlm([llmResult([]), llmResult([])]), search: new FakeSearch() });
    const base = assembleContext(initialState(), clock());
    const first = [{ role: "user", text: "hi" }];
    const second = [...first, { role: "assistant", text: "hello" }, { role: "user", text: "how are you" }];

    await app.request("/api/turn", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: turnBody(null, { context: { ...base, recentChat: first } }),
    });
    await app.request("/api/turn", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: turnBody(null, { turnId: "t2", prevTurnId: "t1", chatKeep: 1, context: { ...base, recentChat: second } }),
    });

    const t2 = (await repos.turns.get(user.id, "t2"))!;
    expect(t2.prevTurnId).toBe("t1");
    expect(t2.chatKeep).toBe(1);
    expect(t2.chatAdded).toEqual(second.slice(1));
  });

  it("logs the whole chat when the previous turn is not in this session", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const app = buildApp({ repos, llm: new FakeLlm([llmResult([]), llmResult([])]), search: new FakeSearch() });
    const chat = [{ role: "user", text: "hi" }, { role: "user", text: "again" }];
    const context = { ...assembleContext(initialState(), clock()), recentChat: chat };

    await app.request("/api/turn", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: turnBody(null, { sessionId: "other-session", context }),
    });
    await app.request("/api/turn", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: turnBody(null, { turnId: "t2", prevTurnId: "t1", chatKeep: 1, context }),
    });

    const t2 = (await repos.turns.get(user.id, "t2"))!;
    expect(t2.prevTurnId).toBeNull();
    expect(t2.chatKeep).toBe(0);
    expect(t2.chatAdded).toEqual(chat);
  });

  it("logs a turn under the caller, never under the document's owner", async () => {
    const { repos } = createTestDb();
    const alice = await seedUser(repos);
    const bob = await seedUser(repos);
    const aliceDoc = await repos.documents.create(alice.id, { name: "Alice Doc" });
    const llm = new FakeLlm([llmResult([])]);
    const app = buildApp({ repos, llm, search: new FakeSearch() });

    const res = await app.request("/api/turn", {
      method: "POST",
      headers: jsonHeaders(bob.id),
      body: turnBody(aliceDoc, { transcript: "edit it" }),
    });
    expect(res.status).toBe(200);
    expect(await repos.turns.sessionIdsForDocument(alice.id, aliceDoc.id)).toEqual([]);
    expect(await repos.turns.get(alice.id, "t1")).toBeNull();
    expect((await repos.turns.get(bob.id, "t1"))!.transcript).toBe("edit it");
  });
});

describe("POST /api/turns/:id/outcome", () => {
  async function loggedTurn() {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const app = buildApp({ repos, llm: new FakeLlm([llmResult([])]), search: new FakeSearch() });
    await app.request("/api/turn", { method: "POST", headers: jsonHeaders(user.id), body: turnBody(null) });
    return { repos, user, app };
  }

  it("records what the client did with each action", async () => {
    const { repos, user, app } = await loggedTurn();
    const outcome = {
      actions: [{ status: "applied" }, { status: "rejected", error: "anchor not found" }],
      documentIdAfter: null,
      documentVersionIdAfter: null,
    };
    const res = await app.request("/api/turns/t1/outcome", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: JSON.stringify(outcome),
    });
    expect(res.status).toBe(200);
    expect((await repos.turns.get(user.id, "t1"))!.outcome).toEqual(outcome);
  });

  it("returns 404 for another user's turn and leaves it untouched", async () => {
    const { repos, user, app } = await loggedTurn();
    const other = await seedUser(repos);
    const res = await app.request("/api/turns/t1/outcome", {
      method: "POST",
      headers: jsonHeaders(other.id),
      body: JSON.stringify({ actions: [], documentIdAfter: null, documentVersionIdAfter: null }),
    });
    expect(res.status).toBe(404);
    expect((await repos.turns.get(user.id, "t1"))!.outcome).toBeNull();
  });

  it("rejects a malformed outcome with 400", async () => {
    const { user, app } = await loggedTurn();
    const res = await app.request("/api/turns/t1/outcome", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: JSON.stringify({ actions: [{ status: "great" }] }),
    });
    expect(res.status).toBe(400);
  });
});

describe("POST /api/documents/:id/versions (client-authoritative persistence)", () => {
  it("appends the client's version and advances the document head", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Doc" });
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });

    const version = editVersion({
      documentId: doc.id,
      seq: 1,
      parentVersionId: doc.currentVersionId,
      fullText: "Hello world",
      summary: "wrote hello",
    });

    const res = await app.request(`/api/documents/${doc.id}/versions`, {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: JSON.stringify({ version }),
    });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { version: { id: string } }).version.id).toBe("v-1");

    const head = await repos.documents.get(user.id, doc.id);
    expect(head?.text).toBe("Hello world");
    expect(head?.currentSeq).toBe(1);
    expect(head?.currentVersionId).toBe("v-1");
    expect((await repos.versions.listForDocument(user.id, doc.id)).map((v) => v.seq)).toEqual([0, 1]);
  });

  it("create-then-save round-trip: POST /api/documents returns the create version, then an edit saves against it", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });

    // Create through the HTTP API exactly as the client now does.
    const created = await app.request("/api/documents", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: JSON.stringify({ name: "Fresh" }),
    });
    expect(created.status).toBe(201);
    const { document, history } = (await created.json()) as {
      document: { id: string; currentVersionId: string; currentSeq: number };
      history: { seq: number; kind: string }[];
    };
    // The response carries the seq-0 create version so the client adopts the base
    // without a second round-trip (and without minting its own version 0).
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ seq: 0, kind: "create" });
    expect(document.currentSeq).toBe(0);

    // A subsequent edit (seq 1) saves against the now-existing document -- the exact
    // path that used to 404 forever because creation never happened server-side.
    const version = editVersion({
      documentId: document.id,
      seq: 1,
      parentVersionId: document.currentVersionId,
      fullText: "typed words",
      summary: "typed",
    });
    const saved = await app.request(`/api/documents/${document.id}/versions`, {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: JSON.stringify({ version }),
    });
    expect(saved.status).toBe(201);
    expect(
      (await repos.versions.listForDocument(user.id, document.id)).map((v) => v.seq),
    ).toEqual([0, 1]);
  });

  it("a version save to a never-created document is a clean 404 (a non-create version needs the doc)", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });

    const version = editVersion({ documentId: "ghost-doc", seq: 1, fullText: "x" });
    const res = await app.request("/api/documents/ghost-doc/versions", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: JSON.stringify({ version }),
    });
    expect(res.status).toBe(404);
  });

  it("auto-creates the document from the client's seq-0 create version (client-authoritative creation)", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });

    // The client minted the doc id + seq-0 create version in its reducer and now
    // persists it; the document row does not exist yet. The route creates it.
    const createV = editVersion({
      documentId: "client-doc-1",
      seq: 0,
      parentVersionId: null,
      kind: "create",
      fullText: "",
      summary: "Created document",
    });
    const res = await app.request("/api/documents/client-doc-1/versions", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: JSON.stringify({ version: createV, documentName: "Poem" }),
    });
    expect(res.status).toBe(201);

    // The document now exists under the CLIENT's id + name...
    const doc = await repos.documents.get(user.id, "client-doc-1");
    expect(doc).toMatchObject({ id: "client-doc-1", name: "Poem", currentSeq: 0 });

    // ...and a following seq-1 edit saves against it (no 404).
    const editV = editVersion({
      documentId: "client-doc-1",
      seq: 1,
      parentVersionId: createV.id,
      fullText: "written",
    });
    const saved = await app.request("/api/documents/client-doc-1/versions", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: JSON.stringify({ version: editV }),
    });
    expect(saved.status).toBe(201);
    expect(
      (await repos.versions.listForDocument(user.id, "client-doc-1")).map((v) => v.seq),
    ).toEqual([0, 1]);
  });

  it("persists the client's undo timeline when supplied", async () => {
    const { db, repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Doc" });
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });

    const version = editVersion({ documentId: doc.id, seq: 1, parentVersionId: doc.currentVersionId, fullText: "x" });
    await app.request(`/api/documents/${doc.id}/versions`, {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: JSON.stringify({ version, undoStack: [doc.currentVersionId, "v-1"], undoCursor: 1 }),
    });

    const rows = await db.select().from(documents).where(eq(documents.id, doc.id));
    expect(rows[0]!.undoStack).toEqual([doc.currentVersionId, "v-1"]);
    expect(rows[0]!.undoCursor).toBe(1);
  });

  it("is idempotent: re-posting the same version id is a no-op success", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Doc" });
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });

    const version = editVersion({ documentId: doc.id, seq: 1, parentVersionId: doc.currentVersionId, fullText: "once" });
    const body = JSON.stringify({ version });

    const first = await app.request(`/api/documents/${doc.id}/versions`, {
      method: "POST",
      headers: jsonHeaders(user.id),
      body,
    });
    expect(first.status).toBe(201);
    const second = await app.request(`/api/documents/${doc.id}/versions`, {
      method: "POST",
      headers: jsonHeaders(user.id),
      body,
    });
    expect(second.status).toBe(200);
    expect(((await second.json()) as { version: { fullText: string } }).version.fullText).toBe("once");

    // No double-append: the history still has exactly seq 0 and 1.
    expect((await repos.versions.listForDocument(user.id, doc.id)).map((v) => v.seq)).toEqual([0, 1]);
  });

  it("rejects a seq that is not head + 1 with 409 (reused seq under a different id)", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Doc" });
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });

    await app.request(`/api/documents/${doc.id}/versions`, {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: JSON.stringify({ version: editVersion({ id: "v-a", documentId: doc.id, seq: 1, fullText: "a" }) }),
    });

    // A different id trying to claim seq 1 again (head is now 1) is a conflict.
    const dup = await app.request(`/api/documents/${doc.id}/versions`, {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: JSON.stringify({ version: editVersion({ id: "v-b", documentId: doc.id, seq: 1, fullText: "b" }) }),
    });
    expect(dup.status).toBe(409);

    // A gap (seq 3 when head is 1) is likewise rejected.
    const gap = await app.request(`/api/documents/${doc.id}/versions`, {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: JSON.stringify({ version: editVersion({ id: "v-c", documentId: doc.id, seq: 3, fullText: "c" }) }),
    });
    expect(gap.status).toBe(409);

    // Head is unchanged: only seq 0 and the first appended seq 1 survive.
    expect((await repos.versions.listForDocument(user.id, doc.id)).map((v) => v.seq)).toEqual([0, 1]);
  });

  it("rejects a malformed version envelope with 400, persisting nothing", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Doc" });
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });

    // Only id/seq/documentId present -- the old code cast the rest straight to
    // Version and would 500 or persist an inconsistent snapshot. versionSchema now
    // rejects it as a clean 400.
    const res = await app.request(`/api/documents/${doc.id}/versions`, {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: JSON.stringify({ version: { id: "v-bad", seq: 1, documentId: doc.id } }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/invalid version/);

    // Nothing was persisted: only the seq-0 create survives, head unmoved.
    expect(
      (await repos.versions.listForDocument(user.id, doc.id)).map((v) => v.seq),
    ).toEqual([0]);
    expect(await repos.versions.get(user.id, "v-bad")).toBeNull();
  });

  it("rejects a version with a null fullText (the NULL-column 500) with 400", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Doc" });
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });

    const res = await app.request(`/api/documents/${doc.id}/versions`, {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: JSON.stringify({
        version: editVersion({
          documentId: doc.id,
          seq: 1,
          fullText: null as unknown as string,
        }),
      }),
    });
    expect(res.status).toBe(400);
    expect(
      (await repos.versions.listForDocument(user.id, doc.id)).map((v) => v.seq),
    ).toEqual([0]);
  });

  it("returns 404 when persisting to another user's document", async () => {
    const { repos } = createTestDb();
    const alice = await seedUser(repos);
    const bob = await seedUser(repos);
    const aliceDoc = await repos.documents.create(alice.id, { name: "Alice Doc" });
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });

    const res = await app.request(`/api/documents/${aliceDoc.id}/versions`, {
      method: "POST",
      headers: jsonHeaders(bob.id),
      body: JSON.stringify({
        version: editVersion({ documentId: aliceDoc.id, seq: 1, fullText: "hijack" }),
      }),
    });
    expect(res.status).toBe(404);
    // Alice's history is untouched.
    expect((await repos.versions.listForDocument(alice.id, aliceDoc.id)).map((v) => v.seq)).toEqual([0]);
  });

  it("maps a concurrent UNIQUE(document_id, seq) collision to the structured 409, not a 500", async () => {
    const { db, repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Doc" });
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });

    // Simulate a concurrent winner: a versions row already occupies (doc, seq 1) at
    // the DB level, but the document HEAD is still seq 0 (this request's view is
    // stale). The route's seq === head+1 check therefore passes (0+1 === 1), so the
    // collision can only surface as the DB unique violation -- which must become the
    // same { error, expectedSeq } 409, never an opaque 500.
    await db.insert(versions).values({
      id: "v-winner",
      userId: user.id,
      documentId: doc.id,
      seq: 1,
      parentVersionId: doc.currentVersionId,
      author: "ai",
      kind: "edit",
      summary: "winner",
      fullText: "winner",
      diff: [],
      createdAt: "2026-02-02T00:00:00.000Z",
      restoredFromVersionId: null,
    });

    const res = await app.request(`/api/documents/${doc.id}/versions`, {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: JSON.stringify({
        version: editVersion({
          id: "v-loser",
          documentId: doc.id,
          seq: 1,
          parentVersionId: doc.currentVersionId,
          fullText: "loser",
        }),
      }),
    });
    expect(res.status).toBe(409);
    const out = (await res.json()) as { error: string; expectedSeq: number };
    expect(out.error).toMatch(/seq conflict/);
    expect(typeof out.expectedSeq).toBe("number");

    // The losing append wrote nothing: only the seq-0 create and the winner survive.
    const seqs = (await repos.versions.listForDocument(user.id, doc.id)).map((v) => v.seq);
    expect(seqs).toEqual([0, 1]);
    expect(await repos.versions.get(user.id, "v-loser")).toBeNull();
  });
});

describe("POST /api/research", () => {
  it("digests fetched pages into a note and never returns raw page text", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const search = new FakeSearch([
      { title: "ALS Overview", url: "https://ex.com/a", snippet: "s1", content: "RAW-PAGE-BODY-A" },
      { title: "Speech Devices", url: "https://ex.com/b", snippet: "s2" },
    ], { "https://ex.com/b": "RAW-PAGE-BODY-B" });
    const llm = new FakeLlm([
      llmResult([], { chatMessage: "Digest: ALS affects motor neurons; speech devices help." }),
    ]);
    const app = buildApp({ repos, llm, search });

    const res = await app.request("/api/research", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: researchBody(["ALS assistive tech"]),
    });
    expect(res.status).toBe(200);
    const out = (await res.json()) as {
      note: string;
      sources: { title: string; url: string }[];
    };
    expect(out.note).toMatch(/Digest: ALS affects motor neurons/);
    expect(out.sources.map((s) => s.url)).toEqual(["https://ex.com/a", "https://ex.com/b"]);

    // The raw page bodies must not leak into the response.
    const serialized = JSON.stringify(out);
    expect(serialized).not.toContain("RAW-PAGE-BODY-A");
    expect(serialized).not.toContain("RAW-PAGE-BODY-B");

    // Page B had no inline content, so it was fetched; page A's inline content was reused.
    expect(search.fetched).toEqual(["https://ex.com/b"]);
  });

  it("rejects more than 5 queries with 400 and never touches the search provider", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const search = new FakeSearch([{ title: "t", url: "https://ex.com/x", snippet: "s" }]);
    // FakeLlm/FakeSearch are drained: any provider call would throw, proving the cap
    // rejects BEFORE any paid fan-out happens.
    const app = buildApp({ repos, llm: new FakeLlm(), search });

    const res = await app.request("/api/research", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: researchBody(["a", "b", "c", "d", "e", "f"]),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/1-5/);
    expect(search.searched).toEqual([]);
  });

  it("rejects an over-long query with 400", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });

    const res = await app.request("/api/research", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: researchBody(["x".repeat(201)]),
    });
    expect(res.status).toBe(400);
  });

  it("accepts the boundary: exactly 5 queries of 200 chars each", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const search = new FakeSearch([
      { title: "T", url: "https://ex.com/a", snippet: "s", content: "BODY" },
    ]);
    const llm = new FakeLlm([llmResult([], { chatMessage: "Digested note." })]);
    const app = buildApp({ repos, llm, search });

    const res = await app.request("/api/research", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: researchBody(Array.from({ length: 5 }, () => "q".repeat(200))),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { note: string }).note).toBe("Digested note.");
  });

  it("dedupes results by URL across queries, digesting each URL only once", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    // The same two results come back for BOTH queries. After dedupe the note must
    // cite each URL exactly once -- the duplicate second-query hits are dropped.
    const search = new FakeSearch([
      { title: "A", url: "https://ex.com/a", snippet: "s", content: "BODY-A" },
      { title: "B", url: "https://ex.com/b", snippet: "s", content: "BODY-B" },
    ]);
    const llm = new FakeLlm([llmResult([], { chatMessage: "Merged digest." })]);
    const app = buildApp({ repos, llm, search });

    const res = await app.request("/api/research", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: researchBody(["als tech", "als devices"]),
    });
    expect(res.status).toBe(200);
    const out = (await res.json()) as { sources: { url: string }[] };
    // Both queries were searched, but the two URLs appear once each (not four rows).
    expect(search.searched).toEqual(["als tech", "als devices"]);
    expect(out.sources.map((s) => s.url)).toEqual(["https://ex.com/a", "https://ex.com/b"]);
  });

  it("caps the digested pages to MAX_PAGES (3) even when more results come back", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    // Five distinct results; only the first three may be fetched + summarized.
    const search = new FakeSearch(
      Array.from({ length: 5 }, (_, i) => ({
        title: `T${i}`,
        url: `https://ex.com/${i}`,
        snippet: "s",
        content: `BODY-${i}`,
      })),
    );
    const llm = new FakeLlm([llmResult([], { chatMessage: "Top-three digest." })]);
    const app = buildApp({ repos, llm, search });

    const res = await app.request("/api/research", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: researchBody(["broad query"]),
    });
    expect(res.status).toBe(200);
    const out = (await res.json()) as { sources: { url: string }[] };
    // Exactly the first three URLs are cited; results 4 and 5 are dropped by the cap.
    expect(out.sources.map((s) => s.url)).toEqual([
      "https://ex.com/0",
      "https://ex.com/1",
      "https://ex.com/2",
    ]);
    // Only one digest LLM call was made over those three pages.
    expect(llm.requests).toHaveLength(1);
  });

  it("returns ONLY the note, sources, and usage -- no raw pages or extra fields", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const search = new FakeSearch([
      { title: "Only", url: "https://ex.com/only", snippet: "s", content: "SECRET-BODY" },
    ]);
    const llm = new FakeLlm([
      llmResult([], {
        chatMessage: "The findings note.",
        usage: { inputTokens: 40, cachedInputTokens: 10, outputTokens: 8 },
      }),
    ]);
    const app = buildApp({ repos, llm, search });

    const res = await app.request("/api/research", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: researchBody(["q"]),
    });
    expect(res.status).toBe(200);
    const out = (await res.json()) as {
      note: string;
      sources: { title: string; url: string }[];
      usage: { sttSeconds: number; inputTokens: number; cachedInputTokens: number; outputTokens: number };
    };
    // The response surface is exactly these three keys -- nothing leaks the raw page.
    expect(Object.keys(out).sort()).toEqual(["note", "sources", "usage"]);
    expect(out.note).toBe("The findings note.");
    expect(out.sources).toEqual([{ title: "Only", url: "https://ex.com/only" }]);
    // usage is the LLM digest's token spend, with sttSeconds pinned to 0 (no audio).
    expect(out.usage).toEqual({ sttSeconds: 0, inputTokens: 40, cachedInputTokens: 10, outputTokens: 8 });
    expect(JSON.stringify(out)).not.toContain("SECRET-BODY");
  });

  it("returns 404 when the search yields no results, never calling the digest LLM", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const search = new FakeSearch([]); // every query comes back empty
    const llm = new FakeLlm([]); // drained: a digest call would throw
    const app = buildApp({ repos, llm, search });

    const res = await app.request("/api/research", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: researchBody(["nothing matches this"]),
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toMatch(/no search results/);
    // The search WAS attempted, but no page was digested (LLM untouched).
    expect(search.searched).toEqual(["nothing matches this"]);
    expect(llm.requests).toHaveLength(0);
  });

  it("surfaces an empty digest note as a 502, not an opaque 500", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const search = new FakeSearch([
      { title: "T", url: "https://ex.com/a", snippet: "s", content: "BODY" },
    ]);
    // The model returns only whitespace -> nothing usable to digest.
    const llm = new FakeLlm([llmResult([], { chatMessage: "   " })]);
    const app = buildApp({ repos, llm, search });

    const res = await app.request("/api/research", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: researchBody(["q"]),
    });
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toMatch(/empty note/);
  });

  it("maps a search-provider rejection to a 502, not an unhandled 500", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    // A provider whose search() rejects (e.g. Tavily down). The digest LLM is drained
    // so it would throw if reached -- proving the failure is caught at the search step.
    const boomSearch: SearchProvider = {
      search: async () => {
        throw new Error("tavily upstream 503");
      },
      fetchContent: async () => "unused",
    };
    const llm = new FakeLlm([]);
    const app = buildApp({ repos, llm, search: boomSearch });

    const res = await app.request("/api/research", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: researchBody(["als"]),
    });
    expect(res.status).toBe(502);
    const out = (await res.json()) as { error: string };
    expect(out.error).toMatch(/web search failed/);
    expect(out.error).toMatch(/tavily upstream 503/);
    expect(llm.requests).toHaveLength(0);

    // The failed run is logged with the error, so the diagnostic log shows it.
    const [run] = await repos.researchRuns.listForSessions(user.id, [SESSION]);
    expect(run!.error).toBe("web search failed: tavily upstream 503");
    expect(run!.trace.searchErrors).toEqual([{ query: "als", error: "tavily upstream 503" }]);
    expect(run!.note).toBeNull();
  });

  it("502s only when EVERY page fails to fetch (all-fail is fatal)", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const results: SearchResult[] = [{ title: "T", url: "https://ex.com/a", snippet: "s" }];
    const boomFetch: SearchProvider = {
      search: async () => results,
      fetchContent: async () => {
        throw new Error("extractor timeout");
      },
    };
    const llm = new FakeLlm([]);
    const app = buildApp({ repos, llm, search: boomFetch });

    const res = await app.request("/api/research", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: researchBody(["q"]),
    });
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toMatch(/no page content/);
    expect(llm.requests).toHaveLength(0);
  });

  it("SKIPS a flaky page and digests the ones that succeed (one bad page isn't fatal)", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    // Two results: the first blocks scrapers (rejects), the second returns content.
    // Research must proceed with the good one, not 502 the whole request.
    const results: SearchResult[] = [
      { title: "Blocked", url: "https://researchgate.net/x", snippet: "s" },
      { title: "Good", url: "https://ex.com/ok", snippet: "s" },
    ];
    const search: SearchProvider = {
      search: async () => results,
      fetchContent: async (url) => {
        if (url.includes("researchgate")) throw new Error("no content");
        return "Penguins dive deep and forage in coordinated groups.";
      },
    };
    const llm = new FakeLlm([
      {
        chatMessage: "Penguins forage together at depth.",
        actions: [],
        usage: { sttSeconds: 0, inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 },
        raw: {},
      },
    ]);
    const app = buildApp({ repos, llm, search });

    const res = await app.request("/api/research", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: researchBody(["penguin foraging"]),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { note: string }).note).toContain("forage");
    // The digest ran on the surviving page only.
    expect(llm.requests).toHaveLength(1);
  });
});

describe("request body-size limit", () => {
  it("returns 413 for a body over the 5 MB /api cap", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });

    // A ~6 MB name blows past the 5 MB cap; the middleware rejects before the handler.
    const oversized = "x".repeat(6 * 1024 * 1024);
    const res = await app.request("/api/documents", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: JSON.stringify({ name: oversized }),
    });
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error: string }).error).toMatch(/too large/);

    // Nothing was persisted.
    const list = await app.request("/api/documents", { headers: authHeaders(user.id) });
    expect(((await list.json()) as { documents: unknown[] }).documents).toHaveLength(0);
  });
});

describe("export + diagnostics", () => {
  it("exports raw markdown with a download disposition", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "My Notes" });
    await repos.versions.append(user.id, {
      id: "vexp",
      documentId: doc.id,
      seq: 1,
      parentVersionId: doc.currentVersionId,
      author: "user",
      kind: "edit",
      summary: "wrote",
      fullText: "# Title\n\nbody text",
      diff: [],
      createdAt: new Date().toISOString(),
    });
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });

    const res = await app.request(`/api/documents/${doc.id}/export?format=md`, {
      headers: authHeaders(user.id),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("My_Notes.md");
    expect(await res.text()).toBe("# Title\n\nbody text");
  });

  it("rebuilds and verifies what the model saw on each turn of the document's sessions", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Doc" });
    await repos.versions.append(
      user.id,
      editVersion({ documentId: doc.id, seq: 1, parentVersionId: doc.currentVersionId, fullText: "Hello world" }),
    );
    const history = await repos.versions.listForDocument(user.id, doc.id);
    const head = { ...doc, text: "Hello world", currentVersionId: "v-1", currentSeq: 1 };
    const chat1 = [{ role: "user", text: "write hello world" }];
    const chat2 = [...chat1, { role: "assistant", text: "Done." }, { role: "user", text: "and more" }];
    const ctx = (chat: { role: string; text: string }[]) => ({
      ...assembleContext(initialState({ activeDocument: head, history, cursor: 5 }), clock()),
      recentChat: chat,
    });
    const llm = new FakeLlm([
      llmResult([{ type: "insert_text", position: "cursor", text: "!" }], { chatMessage: "Done." }),
      llmResult([], { chatMessage: "a note" }), // the research digest
      llmResult([]),
    ]);
    const search = new FakeSearch([{ title: "T", url: "https://ex.com/a", snippet: "s", content: "PAGE-TEXT" }]);
    const app = buildApp({ repos, llm, search });

    llm.lookupsToRun = [{ name: "list_documents", input: {} }];
    await app.request("/api/turn", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: turnBody(head, { context: ctx(chat1), documentVersionId: "v-1" }),
    });
    // The timeline sorts by millisecond timestamps; keep the three rows from tying.
    await new Promise((r) => setTimeout(r, 2));
    await app.request("/api/research", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: JSON.stringify({ queries: ["q"], sessionId: SESSION, turnId: "t1" }),
    });
    await new Promise((r) => setTimeout(r, 2));
    await app.request("/api/turn", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: turnBody(head, { turnId: "t2", prevTurnId: "t1", chatKeep: 1, context: ctx(chat2), documentVersionId: "v-1" }),
    });

    const res = await app.request(`/api/diagnostics?documentId=${doc.id}&sessionId=${SESSION}`, {
      headers: authHeaders(user.id),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("Doc-diagnostics.json");
    const out = (await res.json()) as DiagnosticsOut;
    expect(out.format).toBe("yammer-diagnostics/2");
    expect(out.versions.map((v) => v.seq)).toEqual([0, 1]);
    expect(out.sessions.map((s) => s.sessionId)).toEqual([SESSION]);
    const timeline = out.sessions[0]!.timeline;
    expect(timeline.map((e) => e.kind)).toEqual(["turn", "research", "turn"]);
    const [t1, research, t2] = timeline;
    expect(t1!.rebuild).toEqual({ verified: true });
    expect(t1!.documentVersionSeq).toBe(1);
    expect(t1!.lookups).toEqual([
      { name: "list_documents", input: {}, result: expect.stringContaining(`id ${doc.id} | "Doc"`) },
    ]);
    expect(t2!.rebuild).toEqual({ verified: true });
    expect(t2!.lookups).toEqual([]);
    expect(t2!.chatAdded).toEqual(chat2.slice(1));
    expect(research!.note).toBe("a note");
    expect(research!.trace).toEqual({
      results: [{ title: "T", url: "https://ex.com/a" }],
      pages: [{ url: "https://ex.com/a", chars: "PAGE-TEXT".length }],
      searchErrors: [],
    });
    // The prompts are included once, and page text never.
    expect(out.systemPrompts[t1!.systemPromptHash!]).toMatch(/You are Yammer/);
    expect(JSON.stringify(out)).not.toContain("PAGE-TEXT");
  });

  it("flags a turn whose logged context does not rebuild to what was sent", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Doc" });
    const app = buildApp({ repos, llm: new FakeLlm([llmResult([])]), search: new FakeSearch() });
    // The client claims its context was based on v0, but it showed text v0 never had.
    const context = contextForDoc({ ...doc, text: "text that was never saved" });
    await app.request("/api/turn", { method: "POST", headers: jsonHeaders(user.id), body: turnBody(doc, { context }) });

    const res = await app.request(`/api/diagnostics?documentId=${doc.id}&sessionId=${SESSION}`, {
      headers: authHeaders(user.id),
    });
    const out = (await res.json()) as DiagnosticsOut;
    expect(out.sessions[0]!.timeline[0]!.rebuild).toEqual({ verified: false });
  });

  it("reports a turn whose base version was never stored, instead of dropping it", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Doc" });
    const app = buildApp({ repos, llm: new FakeLlm([llmResult([])]), search: new FakeSearch() });
    await app.request("/api/turn", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: turnBody(doc, { documentVersionId: "v-missing" }),
    });

    const res = await app.request(`/api/diagnostics?documentId=${doc.id}&sessionId=${SESSION}`, {
      headers: authHeaders(user.id),
    });
    const out = (await res.json()) as DiagnosticsOut;
    expect(out.sessions[0]!.timeline[0]!.rebuild).toEqual({
      error: `version v-missing of document ${doc.id} is not stored`,
    });
  });

  it("covers just the current session when no document is open", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const app = buildApp({ repos, llm: new FakeLlm([llmResult([], { chatMessage: "hi!" })]), search: new FakeSearch() });
    await app.request("/api/turn", { method: "POST", headers: jsonHeaders(user.id), body: turnBody(null) });

    const res = await app.request(`/api/diagnostics?sessionId=${SESSION}`, { headers: authHeaders(user.id) });
    expect(res.status).toBe(200);
    const out = (await res.json()) as DiagnosticsOut;
    expect(out.document).toBeNull();
    expect(out.versions).toEqual([]);
    const turn = out.sessions[0]!.timeline[0]!;
    expect(turn.response.chatMessage).toBe("hi!");
    expect(turn.rebuild).toEqual({ verified: true });
  });

  it("returns 404 for another user's document", async () => {
    const { repos } = createTestDb();
    const alice = await seedUser(repos);
    const bob = await seedUser(repos);
    const doc = await repos.documents.create(alice.id, { name: "Doc" });
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });
    const res = await app.request(`/api/diagnostics?documentId=${doc.id}&sessionId=${SESSION}`, {
      headers: authHeaders(bob.id),
    });
    expect(res.status).toBe(404);
  });
});
