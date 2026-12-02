import { beforeAll, describe, it, expect, vi } from "vitest";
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
import { documents, feedback, versions } from "../db/schema";
import { ENVELOPE_SCHEMA_TEXT } from "./turn-log";
import {
  authHeaders,
  createTestDb,
  FakeLlm,
  FakeSearch,
  llmResult,
  seedUser,
} from "../test-support";
import { reportError, reportFeedback } from "../alerts";

vi.mock("../alerts", () => ({ reportError: vi.fn(async () => {}), reportFeedback: vi.fn(async () => {}) }));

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
    }[];
  }[];
}

describe("error alerts", () => {
  it("answers an unexpected route error with a plain 500 and reports it", async () => {
    const { repos } = createTestDb();
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });
    app.get("/boom", () => {
      throw new Error("kaboom");
    });

    const res = await app.request("/boom");

    expect(res.status).toBe(500);
    expect(await res.text()).toBe("Internal Server Error");
    expect(reportError).toHaveBeenCalledWith("GET /boom failed", new Error("kaboom"));
  });
});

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

describe("logout", () => {
  it("ends the session: the cookie it was sent with gets a 401 afterward, and the response clears it", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });
    const headers = authHeaders(user.id);
    expect((await app.request("/api/me", { headers })).status).toBe(200);

    const res = await app.request("/auth/logout", { method: "POST", headers });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toMatch(/yammer_session=;.*Max-Age=0/);
    expect((await app.request("/api/me", { headers })).status).toBe(401);
  });

  it("ends the account's sessions on every device, while a session signed after it works", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const other = await seedUser(repos);
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });
    const laptop = authHeaders(user.id);
    const phone = authHeaders(user.id);

    await app.request("/auth/logout", { method: "POST", headers: laptop });

    expect((await app.request("/api/me", { headers: phone })).status).toBe(401);
    expect((await app.request("/api/me", { headers: authHeaders(user.id, 1) })).status).toBe(200);
    expect((await app.request("/api/me", { headers: authHeaders(other.id) })).status).toBe(200);
  });

  it("only clears the cookie when there is no valid session to end", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });

    const res = await app.request("/auth/logout", {
      method: "POST",
      headers: { cookie: `yammer_session=${user.id}.forgedsignature` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toMatch(/yammer_session=;.*Max-Age=0/);
    expect((await app.request("/api/me", { headers: authHeaders(user.id) })).status).toBe(200);
  });
});

describe("email + password accounts", () => {
  const post = (app: ReturnType<typeof buildApp>, path: string, body: unknown, contentType = "application/json") =>
    app.request(path, { method: "POST", headers: { "content-type": contentType }, body: JSON.stringify(body) });
  const sessionOf = (res: Response) => {
    const cookie = res.headers.get("set-cookie")?.match(/yammer_session=[^;]+/)?.[0];
    if (!cookie) throw new Error("response set no session cookie");
    return { cookie };
  };
  const meEmail = async (app: ReturnType<typeof buildApp>, headers: Record<string, string>) =>
    ((await (await app.request("/api/me", { headers })).json()) as { user: { email: string } }).user.email;

  it("signs up a new account, returns it, and signs the browser in as it", async () => {
    const { repos } = createTestDb();
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });
    const res = await post(app, "/auth/signup", { email: " pat@example.com ", password: "x" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { user: { email: string } }).user.email).toBe("pat@example.com");
    expect(await meEmail(app, sessionOf(res))).toBe("pat@example.com");
  });

  it("logs in with the right password, ignoring the email's case, and refuses a wrong one or an unknown email alike", async () => {
    const { repos } = createTestDb();
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });
    await post(app, "/auth/signup", { email: "Pat@example.com", password: "secret" });

    const ok = await post(app, "/auth/login", { email: "pat@EXAMPLE.com", password: "secret" });
    expect(ok.status).toBe(200);
    expect(await meEmail(app, sessionOf(ok))).toBe("Pat@example.com");

    for (const creds of [
      { email: "pat@example.com", password: "Secret" },
      { email: "nobody@example.com", password: "secret" },
    ]) {
      const res = await post(app, "/auth/login", creds);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "Wrong email or password." });
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  });

  it("refuses to sign up an email any account already has, password or Google, ignoring case", async () => {
    const { repos } = createTestDb();
    await seedUser(repos, { email: "google@example.com" });
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });
    await post(app, "/auth/signup", { email: "pat@example.com", password: "a" });

    for (const email of ["PAT@example.com", "Google@example.com"]) {
      const res = await post(app, "/auth/signup", { email, password: "b" });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "An account with this email already exists." });
    }
    // The Google account is not reachable by password.
    expect((await post(app, "/auth/login", { email: "google@example.com", password: "b" })).status).toBe(401);
  });

  it("rejects a missing email or password, and a non-JSON body, with 400", async () => {
    const { repos } = createTestDb();
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });
    expect(await (await post(app, "/auth/signup", { email: "pat", password: "a" })).json()).toEqual({ error: "Enter an email address." });
    expect(await (await post(app, "/auth/signup", { email: "pat@example.com", password: "" })).json()).toEqual({ error: "Enter a password." });
    const form = await post(app, "/auth/login", { email: "pat@example.com", password: "a" }, "text/plain");
    expect(form.status).toBe(400);
    expect(await form.json()).toEqual({ error: "expected a JSON body" });
  });

  it("holds sign-up and log-in to the sign-in allowlist", async () => {
    const { repos } = createTestDb();
    const open = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });
    await post(open, "/auth/signup", { email: "outsider@example.com", password: "a" });
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch(), allowedEmails: ["pat@example.com"] });

    expect((await post(app, "/auth/signup", { email: "Pat@example.com", password: "a" })).status).toBe(200);
    expect((await post(app, "/auth/signup", { email: "eve@example.com", password: "a" })).status).toBe(403);
    expect((await post(app, "/auth/login", { email: "outsider@example.com", password: "a" })).status).toBe(403);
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

  it("returns 502 when the LLM provider throws, logs the failed turn and reports it", async () => {
    vi.mocked(reportError).mockClear();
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
    expect(reportError).toHaveBeenCalledWith("LLM request failed", new Error("FakeLlm has no more canned results."));
    const turn = (await repos.turns.get(user.id, "t1"))!;
    expect(turn.error).toMatch(/no more canned results/);
    expect(turn.actions).toBeNull();
    expect(turn.usage).toBeNull();
  });

  it("sends an error event when a streamed LLM call throws, logs the failed turn and reports it", async () => {
    vi.mocked(reportError).mockClear();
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
    expect(reportError).toHaveBeenCalledWith("LLM request failed", new Error("FakeLlm has no more canned results."));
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

    expect(llm.requests[0]!.lookups!.tools.map((t) => t.name)).toEqual([
      "list_documents",
      "web_search",
      "read_page",
      "list_sources",
    ]);
    expect(llm.requests[0]!.lookups!.maxCalls).toBe(10);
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
    expect(result).toContain(`created ${formatStamp(listed!.createdAt, kiritimati)} (today, this `);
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

  it("researches through the search provider mid-turn: streams a status per step, keeps pages in the user's library, and logs each call", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const other = await seedUser(repos);
    const search = new FakeSearch(
      [{ title: "Eye gaze", url: "https://a.test/eye", snippet: "Typing by eye.", content: "Eye tracking lets ALS patients type." }],
      { "https://b.test/given": "A page the user named." },
    );
    const llm = new FakeLlm([llmResult([], { chatMessage: "Eye tracking helps (a.test)." })]);
    llm.lookupsToRun = [
      { name: "web_search", input: { query: "als eye gaze" } },
      { name: "read_page", input: { url: "https://a.test/eye" } },
      { name: "read_page", input: { url: "https://b.test/given" } },
    ];
    const app = buildApp({ repos, llm, search });

    const res = await app.request("/api/turn", {
      method: "POST",
      headers: { ...jsonHeaders(user.id), accept: "text/event-stream" },
      body: turnBody(null, { transcript: "research eye gaze for ALS" }),
    });
    const events = sseEvents(await res.text());
    expect(events.filter((e) => e.type === "status").map((e) => e.text)).toEqual([
      'Searching the web for "als eye gaze"…',
      "Reading a.test…",
      "Reading b.test…",
    ]);
    expect(events.at(-1)).toMatchObject({ type: "done", chatMessage: "Eye tracking helps (a.test)." });

    // The search result's text came with the search; only the URL the model named was fetched.
    expect(search.searched).toEqual(["als eye gaze"]);
    expect(search.fetched).toEqual(["https://b.test/given"]);
    const turn = (await repos.turns.get(user.id, "t1"))!;
    expect(turn.lookups.map((l) => l.name)).toEqual(["web_search", "read_page", "read_page"]);
    expect(turn.lookups[1]!.result).toContain("Eye tracking lets ALS patients type.");

    expect((await repos.webPages.listRead(user.id, [], 10, 100)).map((p) => p.url).sort()).toEqual([
      "https://a.test/eye",
      "https://b.test/given",
    ]);
    expect(await repos.webPages.get(other.id, "https://a.test/eye")).toBeNull();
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

describe("POST /api/feedback", () => {
  const send = (app: ReturnType<typeof buildApp>, userId: string, body: unknown) =>
    app.request("/api/feedback", { method: "POST", headers: jsonHeaders(userId), body: JSON.stringify(body) });

  it("stores the message without a log when none was included, and reports that feedback arrived", async () => {
    const { db, repos } = createTestDb();
    const user = await seedUser(repos);
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });

    const res = await send(app, user.id, { message: "The mic cuts me off.", sessionId: SESSION, documentId: null, clientLog: null });

    expect(res.status).toBe(200);
    const rows = await db.select().from(feedback);
    expect(rows).toEqual([{ id: expect.any(String), userId: user.id, message: "The mic cuts me off.", sessionLog: null, createdAt: expect.any(String) }]);
    expect(reportFeedback).toHaveBeenCalledWith(rows[0]!.id);
  });

  it("stores the session's diagnostic log with the browser's part when the user included it", async () => {
    const { db, repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Doc" });
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });

    const res = await send(app, user.id, { message: "Odd edit.", sessionId: SESSION, documentId: doc.id, clientLog: { chat: ["hi"] } });

    expect(res.status).toBe(200);
    const [row] = await db.select().from(feedback);
    const log = JSON.parse(row!.sessionLog!) as { format: string; document: { name: string }; client: unknown };
    expect(log.format).toBe("yammer-diagnostics/3");
    expect(log.document.name).toBe("Doc");
    expect(log.client).toEqual({ chat: ["hi"] });
  });

  it("refuses an empty message, stores nothing, and sends no alert", async () => {
    const { db, repos } = createTestDb();
    const user = await seedUser(repos);
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });
    vi.mocked(reportFeedback).mockClear();

    const res = await send(app, user.id, { message: "   ", sessionId: SESSION, documentId: null, clientLog: null });

    expect(res.status).toBe(400);
    expect(await db.select().from(feedback)).toEqual([]);
    expect(reportFeedback).not.toHaveBeenCalled();
  });
});

describe("export + diagnostics", () => {
  it("exports the markdown under its title with a download disposition", async () => {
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
      fullText: "body text",
      diff: [],
      createdAt: new Date().toISOString(),
    });
    const app = buildApp({ repos, llm: new FakeLlm(), search: new FakeSearch() });

    const res = await app.request(`/api/documents/${doc.id}/export?format=md`, {
      headers: authHeaders(user.id),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("My_Notes.md");
    expect(await res.text()).toBe("# My Notes\n\nbody text");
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
      llmResult([]),
    ]);
    const app = buildApp({ repos, llm, search: new FakeSearch() });

    llm.lookupsToRun = [{ name: "list_documents", input: {} }];
    await app.request("/api/turn", {
      method: "POST",
      headers: jsonHeaders(user.id),
      body: turnBody(head, { context: ctx(chat1), documentVersionId: "v-1" }),
    });
    // The timeline sorts by millisecond timestamps; keep the two rows from tying.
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
    expect(out.format).toBe("yammer-diagnostics/3");
    expect(out.versions.map((v) => v.seq)).toEqual([0, 1]);
    expect(out.sessions.map((s) => s.sessionId)).toEqual([SESSION]);
    const timeline = out.sessions[0]!.timeline;
    expect(timeline.map((e) => e.kind)).toEqual(["turn", "turn"]);
    const [t1, t2] = timeline;
    expect(t1!.rebuild).toEqual({ verified: true });
    expect(t1!.documentVersionSeq).toBe(1);
    expect(t1!.lookups).toEqual([
      { name: "list_documents", input: {}, result: expect.stringContaining(`id ${doc.id} | "Doc"`) },
    ]);
    expect(t2!.rebuild).toEqual({ verified: true });
    expect(t2!.lookups).toEqual([]);
    expect(t2!.chatAdded).toEqual(chat2.slice(1));
    // The prompts are included once.
    expect(out.systemPrompts[t1!.systemPromptHash!]).toMatch(/You are Yammer/);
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
