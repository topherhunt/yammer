import { afterEach, describe, expect, it, vi } from "vitest";
import type { SituationalContext, Version } from "@yammer/shared";
import { FetchApiClient } from "./fetch-client";
import { ApiError } from "./client";

// Drive FetchApiClient against a mocked global fetch: assert the URL, method,
// credentials, and body it sends, plus how it maps each response. No real
// network, no server -- this pins the HTTP contract the client speaks.

const BASE = "https://api.test";

/** A fetch stub that returns canned responses keyed by "METHOD path". */
function stubFetch(routes: Record<string, unknown>) {
  const calls: { url: string; method: string; body: unknown; credentials?: string }[] = [];
  const fn = vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const path = url.slice(BASE.length);
    calls.push({
      url,
      method,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      credentials: init?.credentials,
    });
    const key = `${method} ${path}`;
    if (!(key in routes)) {
      return { ok: false, status: 404, statusText: "Not Found", json: async () => ({ error: "not found" }) } as unknown as Response;
    }
    const payload = routes[key];
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => payload,
      blob: async () => new Blob([JSON.stringify(payload)]),
    } as unknown as Response;
  });
  vi.stubGlobal("fetch", fn);
  return { calls };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const emptyContext: SituationalContext = {
  clock: { now: "2026-07-21T00:00:00.000Z", timeZone: "UTC" },
  document: null,
  visible: null,
  openDialog: null,
  activePanel: "chat",
  listening: "listening",
  chatSummary: "",
  recentChat: [],
  historySummary: "",
  openedVersion: null,
};

describe("FetchApiClient.turn", () => {
  it("POSTs the whole turn request (log ids included) and maps the LlmResult", async () => {
    const { calls } = stubFetch({
      "POST /api/turn": {
        chatMessage: "ok",
        actions: [{ type: "insert_text" }],
        usage: { sttSeconds: 2, inputTokens: 10, cachedInputTokens: 0, outputTokens: 3 },
        raw: { r: 1 },
      },
    });
    const client = new FetchApiClient(BASE);
    const req = {
      transcript: "hello",
      context: emptyContext,
      turnId: "t2",
      sessionId: "s1",
      prevTurnId: "t1",
      chatKeep: 3,
      documentId: "doc-1",
      documentVersionId: "v-4",
      sttSeconds: 2,
    };

    const result = await client.turn(req);

    expect(result.chatMessage).toBe("ok");
    expect(result.actions).toEqual([{ type: "insert_text" }]);
    expect(result.usage.sttSeconds).toBe(2);

    const call = calls[0]!;
    expect(call.url).toBe("https://api.test/api/turn");
    expect(call.method).toBe("POST");
    expect(call.credentials).toBe("include");
    expect(call.body).toEqual(req);
  });
});

describe("FetchApiClient.turnStreaming", () => {
  it("relays status, chat and action events in order, then returns the done result", async () => {
    const usage = { sttSeconds: 0, inputTokens: 10, cachedInputTokens: 0, outputTokens: 3 };
    const events = [
      { type: "status", text: "Looking at your documents…" },
      { type: "chat", text: "Opening" },
      { type: "action", action: { type: "load_document", documentId: "d1" } },
      { type: "done", chatMessage: "Opening", actions: [{ type: "load_document", documentId: "d1" }], usage, raw: {} },
    ];
    const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, { headers: { "content-type": "text/event-stream" } })),
    );
    const seen: string[] = [];
    const client = new FetchApiClient(BASE);

    const result = await client.turnStreaming(
      { transcript: "open the woodchuck one", context: emptyContext, turnId: "t1", sessionId: "s1", prevTurnId: null, chatKeep: 0, documentId: null, documentVersionId: null },
      {
        onStatus: (t) => seen.push(`status:${t}`),
        onChat: (t) => seen.push(`chat:${t}`),
        onAction: (a) => seen.push(`action:${(a as { type: string }).type}`),
      },
    );

    expect(seen).toEqual(["status:Looking at your documents…", "chat:Opening", "action:load_document"]);
    expect(result.actions).toEqual([{ type: "load_document", documentId: "d1" }]);
  });
});

describe("FetchApiClient.listDocuments", () => {
  it("GETs /api/documents with the sort query and returns the documents array", async () => {
    const docs = [{ id: "a", name: "A", createdAt: "2026-01-01", updatedAt: "2026-01-02" }];
    const { calls } = stubFetch({ "GET /api/documents?sort=name": { documents: docs } });
    const client = new FetchApiClient(BASE);

    const out = await client.listDocuments("name");
    expect(out).toEqual(docs);
    expect(calls[0]!.url).toBe("https://api.test/api/documents?sort=name");
  });
});

describe("FetchApiClient.getDocument", () => {
  it("by id: composes the document + versions endpoints into a payload", async () => {
    const document = { id: "d1", name: "Doc", text: "hi", currentVersionId: "v1", currentSeq: 1 };
    const versions = [{ id: "v0", seq: 0 }, { id: "v1", seq: 1 }];
    const { calls } = stubFetch({
      "GET /api/documents/d1": { document },
      "GET /api/documents/d1/versions": { versions },
    });
    const client = new FetchApiClient(BASE);

    const payload = await client.getDocument("d1");
    expect(payload.document).toEqual(document);
    expect(payload.history).toEqual(versions);
    expect(calls.map((c) => c.url).sort()).toEqual([
      "https://api.test/api/documents/d1",
      "https://api.test/api/documents/d1/versions",
    ]);
  });

  it("by name: resolves via the list endpoint then fetches the matched id", async () => {
    const document = { id: "d2", name: "Report", text: "x", currentVersionId: "v1", currentSeq: 1 };
    stubFetch({
      "GET /api/documents": {
        documents: [
          { id: "d1", name: "Notes", createdAt: "2026-01-01", updatedAt: "2026-01-01" },
          { id: "d2", name: "Report", createdAt: "2026-01-02", updatedAt: "2026-01-02" },
        ],
      },
      "GET /api/documents/d2": { document },
      "GET /api/documents/d2/versions": { versions: [] },
    });
    const client = new FetchApiClient(BASE);

    const payload = await client.getDocument(undefined, "Report");
    expect(payload.document.id).toBe("d2");
  });

  it("by name: ignores case, so a spoken name finds the document", async () => {
    stubFetch({
      "GET /api/documents": {
        documents: [{ id: "d2", name: "Woodchuck Notes", createdAt: "2026-01-02", updatedAt: "2026-01-02" }],
      },
      "GET /api/documents/d2": { document: { id: "d2", name: "Woodchuck Notes", text: "", currentVersionId: "v0", currentSeq: 0 } },
      "GET /api/documents/d2/versions": { versions: [] },
    });
    const client = new FetchApiClient(BASE);

    const payload = await client.getDocument(undefined, "woodchuck notes");
    expect(payload.document.id).toBe("d2");
  });

  it("by name: refuses to guess when several documents share the name up to case", async () => {
    stubFetch({
      "GET /api/documents": {
        documents: [
          { id: "d1", name: "Notes", createdAt: "2026-01-01", updatedAt: "2026-01-01" },
          { id: "d2", name: "notes", createdAt: "2026-01-02", updatedAt: "2026-01-02" },
        ],
      },
    });
    const client = new FetchApiClient(BASE);
    await expect(client.getDocument(undefined, "NOTES")).rejects.toThrow(/2 documents are named "NOTES"/);
  });

  it("by name: still requires the whole name, not a fragment of it", async () => {
    stubFetch({
      "GET /api/documents": {
        documents: [{ id: "d2", name: "Woodchuck Notes", createdAt: "2026-01-02", updatedAt: "2026-01-02" }],
      },
    });
    const client = new FetchApiClient(BASE);
    await expect(client.getDocument(undefined, "woodchuck")).rejects.toThrow(/No document named "woodchuck"/);
  });

  it("fails explicitly when no document matches byName", async () => {
    stubFetch({ "GET /api/documents": { documents: [] } });
    const client = new FetchApiClient(BASE);
    await expect(client.getDocument(undefined, "Missing")).rejects.toThrow(/No document named/);
  });
});

describe("FetchApiClient.renameDocument", () => {
  it("PATCHes /api/documents/:id with the new name", async () => {
    const { calls } = stubFetch({ "PATCH /api/documents/d1": { document: { id: "d1", name: "New" } } });
    const client = new FetchApiClient(BASE);

    await client.renameDocument("d1", "New");
    expect(calls[0]!.method).toBe("PATCH");
    expect(calls[0]!.url).toBe("https://api.test/api/documents/d1");
    expect(calls[0]!.body).toEqual({ name: "New" });
  });
});

describe("FetchApiClient.persistVersion", () => {
  it("POSTs the version to the document's versions endpoint", async () => {
    const version: Version = {
      id: "v1",
      documentId: "d1",
      seq: 1,
      parentVersionId: "v0",
      author: "ai",
      kind: "edit",
      summary: "edit",
      fullText: "hi",
      diff: [],
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const { calls } = stubFetch({ "POST /api/documents/d1/versions": { version } });
    const client = new FetchApiClient(BASE);

    await client.persistVersion(version);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe("https://api.test/api/documents/d1/versions");
    expect(calls[0]!.body).toEqual({ version });
  });

  it("includes undoStack/undoCursor in the body when the undo timeline is passed (N3)", async () => {
    const version: Version = {
      id: "v2",
      documentId: "d1",
      seq: 2,
      parentVersionId: "v1",
      author: "ai",
      kind: "edit",
      summary: "edit",
      fullText: "hi there",
      diff: [],
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const { calls } = stubFetch({ "POST /api/documents/d1/versions": { version } });
    const client = new FetchApiClient(BASE);

    await client.persistVersion(version, { undoStack: ["v0", "v1", "v2"], undoCursor: 2 });
    expect(calls[0]!.body).toEqual({
      version,
      undoStack: ["v0", "v1", "v2"],
      undoCursor: 2,
    });
  });

  it("throws an ApiError carrying the numeric status on a non-2xx (for 409 branching)", async () => {
    const fn = vi.fn(
      async () => ({ ok: false, status: 409, statusText: "Conflict", json: async () => ({ error: "seq conflict" }) }) as unknown as Response,
    );
    vi.stubGlobal("fetch", fn);
    const version: Version = {
      id: "v1",
      documentId: "d1",
      seq: 1,
      parentVersionId: "v0",
      author: "ai",
      kind: "edit",
      summary: "edit",
      fullText: "hi",
      diff: [],
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const client = new FetchApiClient(BASE);

    await client.persistVersion(version).then(
      () => {
        throw new Error("expected persistVersion to reject");
      },
      (err: unknown) => {
        expect(err).toBeInstanceOf(ApiError);
        expect((err as ApiError).status).toBe(409);
      },
    );
  });
});

describe("FetchApiClient.persistSettings", () => {
  it("PUTs /api/settings with the settings wrapper", async () => {
    const settings = {
      theme: "dark" as const,
      loadDocSort: "name" as const,
      sfxEnabled: true,
      silenceThresholdMs: 800,
      optimisticSendMs: 250,
      chatCompactThreshold: 20,
    };
    const { calls } = stubFetch({ "PUT /api/settings": { settings } });
    const client = new FetchApiClient(BASE);

    await client.persistSettings(settings);
    expect(calls[0]!.method).toBe("PUT");
    expect(calls[0]!.body).toEqual({ settings });
  });
});

describe("FetchApiClient.reportTurnOutcome", () => {
  it("POSTs the outcome to the turn's outcome endpoint", async () => {
    const { calls } = stubFetch({ "POST /api/turns/t1/outcome": { ok: true } });
    const client = new FetchApiClient(BASE);
    const outcome = {
      actions: [{ status: "rejected" as const, error: "anchor not found" }],
      documentIdAfter: "d1",
      documentVersionIdAfter: "v-2",
    };

    await client.reportTurnOutcome("t1", outcome);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.body).toEqual(outcome);
  });
});

describe("FetchApiClient.getDiagnostics", () => {
  it("GETs the session's diagnostic log for a document, with credentials", async () => {
    const log = { format: "yammer-diagnostics/2", sessions: [] };
    const { calls } = stubFetch({ "GET /api/diagnostics?sessionId=s1&documentId=d1": log });
    const client = new FetchApiClient(BASE);

    expect(await client.getDiagnostics("s1", "d1")).toEqual(log);
    expect(calls[0]!.credentials).toBe("include");
  });

  it("omits documentId when no document is open", async () => {
    const log = { format: "yammer-diagnostics/2", sessions: [] };
    stubFetch({ "GET /api/diagnostics?sessionId=s1": log });
    const client = new FetchApiClient(BASE);
    expect(await client.getDiagnostics("s1", null)).toEqual(log);
  });

  it("throws on a non-2xx response instead of downloading nothing", async () => {
    stubFetch({}); // 404s
    const client = new FetchApiClient(BASE);
    await expect(client.getDiagnostics("s1", "d1")).rejects.toThrow(/diagnostics.* failed: 404/);
  });
});

describe("FetchApiClient.exportDocx", () => {
  it("GETs the docx export as a Blob", async () => {
    const { calls } = stubFetch({ "GET /api/documents/d1/export?format=docx": { bytes: "x" } });
    const client = new FetchApiClient(BASE);

    const blob = await client.exportDocx("d1");
    expect(blob).toBeInstanceOf(Blob);
    expect(calls[0]!.url).toBe("https://api.test/api/documents/d1/export?format=docx");
    expect(calls[0]!.credentials).toBe("include");
  });
});

describe("error surfacing", () => {
  it("throws on a non-2xx response instead of silently degrading", async () => {
    stubFetch({}); // every route 404s
    const client = new FetchApiClient(BASE);
    await expect(client.listDocuments("updated")).rejects.toThrow(/failed: 404/);
  });

  it("carries the server's error text on a refused turn", async () => {
    const message = "Today's AI spend limit of $5.00 is used up. It resets at midnight UTC.";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 429, statusText: "Too Many Requests", json: async () => ({ error: message }) }) as unknown as Response),
    );
    const client = new FetchApiClient(BASE);
    const req = { transcript: "hi", context: emptyContext, turnId: "t1", sessionId: "s1", prevTurnId: null, chatKeep: 0, documentId: null, documentVersionId: null };
    for (const call of [() => client.turn(req), () => client.turnStreaming(req, { onStatus() {}, onChat() {}, onAction() {} })]) {
      const err = await call().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(429);
      expect((err as ApiError).detail).toBe(message);
    }
  });
});

describe("FetchApiClient.getSpend", () => {
  it("GETs today's spend and cap", async () => {
    const { calls } = stubFetch({ "GET /api/spend": { todayUsd: 0.25, capUsd: 5 } });
    const client = new FetchApiClient(BASE);
    expect(await client.getSpend()).toEqual({ todayUsd: 0.25, capUsd: 5 });
    expect(calls[0]).toMatchObject({ url: `${BASE}/api/spend`, credentials: "include" });
  });
});

describe("FetchApiClient.logout", () => {
  it("POSTs to /auth/logout with the session cookie", async () => {
    const { calls } = stubFetch({ "POST /auth/logout": { ok: true } });
    await new FetchApiClient(BASE).logout();
    expect(calls[0]).toMatchObject({ url: `${BASE}/auth/logout`, method: "POST", credentials: "include" });
  });
});
