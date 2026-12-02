import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState } from "@yammer/shared";
import { CONTINUE_CUE } from "@yammer/shared";
import { createVersion } from "@yammer/core";
import { ApiError } from "../api/client";
import { MockApiClient } from "../api/mock-client";
import type { MockApiConfig } from "../api/mock-client";
import { MockStt } from "../stt/mock-stt";
import { createAppStore } from "./store";

const createV = createVersion({
  id: "v0",
  createdAt: "2026-01-01T00:00:00.000Z",
  documentId: "d1",
  parent: null,
  author: "user",
  kind: "create",
  newText: "the cat sat",
  summary: "Created document",
});

const openDocState: Partial<AppState> = {
  activeDocument: {
    id: "d1",
    name: "Doc",
    text: "the cat sat",
    currentVersionId: "v0",
    currentSeq: 0,
  },
  history: [createV],
  undoStack: ["v0"],
  undoCursor: 0,
};

function makeStore(
  config: {
    api?: MockApiConfig;
    initial?: Partial<AppState>;
    retryDelayMs?: (attempt: number) => number;
    reDrainDelayMs?: number;
    startCapture?: () => Promise<void>;
    voiceReady?: boolean;
    onSignedOut?: () => void;
    onReload?: () => void;
  } = {},
) {
  const api = new MockApiClient(config.api);
  const stt = new MockStt();
  let n = 0;
  const store = createAppStore({
    api,
    stt,
    newId: () => `id-${++n}`,
    sessionId: "session-1",
    now: () => "2026-01-01T00:00:00.000Z",
    initial: config.initial ?? openDocState,
    // Drop the backoff in tests; the retry semantics are what we assert, not wall time.
    retryDelayMs: config.retryDelayMs ?? (() => 0),
    // A huge default so the exhausted-retry re-drain timer never fires mid-test
    // (tests that exercise re-drain override it or use the `online` event).
    reDrainDelayMs: config.reDrainDelayMs ?? 10_000_000,
    ...(config.startCapture ? { startCapture: config.startCapture } : {}),
    ...(config.voiceReady !== undefined ? { voiceReady: config.voiceReady } : {}),
    ...(config.onSignedOut ? { onSignedOut: config.onSignedOut } : {}),
    onReload: config.onReload ?? (() => {}),
  });
  return { store, api, stt };
}

const usage = { sttSeconds: 1, inputTokens: 100, cachedInputTokens: 0, outputTokens: 5 };

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("dispatch of a reducer edit", () => {
  it("applies the edit, appends a version, and persists it", () => {
    const { store, api } = makeStore();
    store.getState().dispatch({ type: "edit_text", edits: [{ find: "cat", replace: "dog" }] });

    const app = store.getState().app;
    expect(app.activeDocument?.text).toBe("the dog sat");
    expect(app.history).toHaveLength(2);
    expect(app.history[1]!.summary).toContain("dog");
    // The edit version was pushed to the backend via a persist_version effect.
    expect(api.persistedVersions.map((v) => v.id)).toEqual(["id-1"]);
    // Chat carries the attributed edit entry.
    const last = app.chat.at(-1);
    expect(last?.kind).toBe("edit");
  });
});

describe("submitTranscript turn loop", () => {
  it("appends the user message, applies the LLM turn, and records usage", async () => {
    const { store } = makeStore({
      api: {
        turnResponder: (req) => ({
          actions: [{ type: "insert_text", position: "end", text: ` ${req.transcript}` }],
          usage: { sttSeconds: 2, inputTokens: 500, cachedInputTokens: 300, outputTokens: 20 },
          raw: {},
        }),
      },
    });

    await store.getState().submitTranscript("on the mat");

    const state = store.getState();
    expect(state.app.activeDocument?.text).toBe("the cat sat on the mat");
    expect(state.usages).toHaveLength(1);
    expect(state.usages[0]!.inputTokens).toBe(500);
    expect(state.sttPhase).toBe("idle");
    const kinds = state.app.chat.map((e) => e.kind);
    expect(kinds).toContain("user_message");
    expect(kinds).toContain("edit");
  });

  it("coalesces utterances spoken back-to-back into ONE turn with the combined text", async () => {
    const { store, api } = makeStore({
      api: {
        turnResponder: () => ({ actions: [], usage, raw: {} }),
      },
    });

    // Two utterances submitted before the loop yields: both queue together.
    const p1 = store.getState().submitTranscript("first part");
    const p2 = store.getState().submitTranscript("second part");
    await Promise.all([p1, p2]);

    // Each shows as its own bubble immediately (a visible stack)...
    const userTexts = store
      .getState()
      .app.chat.filter((e) => e.kind === "user_message")
      .map((e) => (e as { text: string }).text);
    expect(userTexts).toEqual(["first part", "second part"]);

    // ...but the model was asked ONCE, with both folded into a single request, so it
    // never works on a stale half of the thought.
    expect(api.turnRequests).toHaveLength(1);
    expect(api.turnRequests[0]!.transcript).toBe("first part\nsecond part");
    // The coalesced turn's own messages are NOT duplicated into recent-chat history.
    const recent = api.turnRequests[0]!.context.recentChat ?? [];
    expect(recent.some((m) => (m as { text?: string }).text?.includes("first part"))).toBe(false);
    expect(store.getState().workingAnchorId).toBeNull(); // cleared when done
  });

  it("re-invokes the model after read_version so a one-paragraph restore finishes without the user speaking again", async () => {
    // v0 had the wording the user wants back; v1 (current) rewrote it.
    const v1 = createVersion({
      id: "v1",
      createdAt: "2026-01-01T00:00:01.000Z",
      documentId: "d1",
      parent: createV,
      author: "ai",
      kind: "edit",
      newText: "the dog sat",
      summary: "Edit 1",
    });
    const responses = [
      { actions: [{ type: "read_version", seq: 0 }], usage, raw: {} },
      { actions: [{ type: "restore_fragment", seq: 0, find: "dog", replace: "cat" }], usage, raw: {} },
    ];
    const { store, api } = makeStore({
      initial: {
        activeDocument: { id: "d1", name: "Doc", text: "the dog sat", currentVersionId: "v1", currentSeq: 1 },
        history: [createV, v1],
        undoStack: ["v0", "v1"],
        undoCursor: 1,
      },
      api: { turnResponder: () => responses[api.turnRequests.length - 1]! },
    });

    await store.getState().submitTranscript("put the animal back the way it was");
    for (let i = 0; i < 6; i++) await flush();

    expect(api.turnRequests).toHaveLength(2);
    // The follow-up sees the version it asked for, and the user's request in the chat.
    const follow = api.turnRequests[1]!;
    expect(follow.context.openedVersion).toMatchObject({ seq: 0 });
    expect(follow.context.openedVersion!.numberedText).toContain("the cat sat");
    expect(JSON.stringify(follow.context.recentChat)).toContain("put the animal back");
    expect(store.getState().app.activeDocument?.text).toBe("the cat sat");
    expect(store.getState().workingAnchorId).toBeNull();
  });

  it("runs a follow-up turn on `continue`, after the document it opened has loaded", async () => {
    const woodchuckV0 = createVersion({
      id: "w0",
      createdAt: "2026-01-01T00:00:00.000Z",
      documentId: "w",
      parent: null,
      author: "user",
      kind: "create",
      newText: "How much wood",
      summary: "Created document",
    });
    const responses = [
      { actions: [{ type: "load_document", documentId: "w" }, { type: "continue" }], usage, raw: {} },
      { actions: [{ type: "insert_text", position: "end", text: "?" }], usage, raw: {} },
    ];
    const { store, api } = makeStore({
      api: {
        documentPayloads: {
          w: {
            document: { id: "w", name: "Woodchucks", text: "How much wood", currentVersionId: "w0", currentSeq: 0 },
            history: [woodchuckV0],
          },
        },
        turnResponder: () => responses[api.turnRequests.length - 1]!,
      },
    });

    await store.getState().submitTranscript("open the woodchuck one and add a question mark");
    for (let i = 0; i < 10; i++) await flush();

    expect(api.turnRequests).toHaveLength(2);
    // The follow-up was built against the opened document, not the one before it.
    expect(api.turnRequests[1]!.documentId).toBe("w");
    expect(api.turnRequests[1]!.context.document!.numberedText).toContain("How much wood");
    expect(api.turnRequests[1]!.transcript).toBe(CONTINUE_CUE);
    expect(store.getState().app.activeDocument!.text).toBe("How much wood?");
    expect(store.getState().workingAnchorId).toBeNull();
  });

  it("stops a chain of follow-ups at the cap and says so, then lets the next command chain again", async () => {
    const { store, api } = makeStore({
      api: { turnResponder: () => ({ actions: [{ type: "continue" }], usage, raw: {} }) },
    });

    await store.getState().submitTranscript("keep going");
    for (let i = 0; i < 20; i++) await flush();

    // The spoken turn plus four follow-ups.
    expect(api.turnRequests).toHaveLength(5);
    const errors = store.getState().app.chat.filter((e) => e.kind === "error");
    expect(errors.map((e) => (e as { message: string }).message)).toEqual([
      "Stopped after 4 automatic follow-up steps. Say what to do next.",
    ]);

    await store.getState().submitTranscript("again");
    for (let i = 0; i < 20; i++) await flush();
    expect(api.turnRequests).toHaveLength(10);
  });

  it("lets a command spoken mid-chain replace the pending `continue`, so \"stop\" ends the chain", async () => {
    const { store, api } = makeStore({
      api: {
        turnResponder: (req) =>
          req.transcript === "stop"
            ? { chatMessage: "Stopped.", actions: [], usage, raw: {} }
            : { actions: [{ type: "continue" }], usage, raw: {} },
      },
    });

    await store.getState().submitTranscript("revise the whole essay");
    // The first follow-up is in flight now; the user speaks during it.
    await store.getState().submitTranscript("stop");
    for (let i = 0; i < 20; i++) await flush();

    expect(api.turnRequests.map((r) => r.transcript)).toEqual([
      "revise the whole essay",
      CONTINUE_CUE,
      "stop",
    ]);
    expect(store.getState().app.chat.filter((e) => e.kind === "error")).toEqual([]);
  });

  it("shows each lookup status the server streams as a status line before the reply", async () => {
    const { store, api } = makeStore({
      api: { turnResponder: () => ({ chatMessage: "Which one?", actions: [], usage, raw: {} }) },
    });
    api.nextTurnStatuses = ["Looking at your documents…"];

    await store.getState().submitTranscript("open my notes");

    const chat = store.getState().app.chat;
    const status = chat.findIndex((e) => e.kind === "thinking" && e.status === "Looking at your documents…");
    const reply = chat.findIndex((e) => e.kind === "ai_message" && e.text === "Which one?");
    expect(status).toBeGreaterThan(-1);
    expect(reply).toBeGreaterThan(status);
  });

  it("holds a command spoken during a document load until the load lands, then sees the loaded document", async () => {
    let releaseLoad!: () => void;
    const { store, api } = makeStore({
      api: {
        documentPayloads: {
          w: {
            document: { id: "w", name: "Woodchucks", text: "How much wood", currentVersionId: "w0", currentSeq: 0 },
            history: [],
          },
        },
        turnResponder: (req) =>
          req.transcript === "open woodchucks"
            ? { actions: [{ type: "load_document", documentId: "w" }], usage, raw: {} }
            : { actions: [], usage, raw: {} },
      },
    });
    const getDocument = api.getDocument.bind(api);
    api.getDocument = async (...args) => {
      await new Promise<void>((r) => (releaseLoad = r));
      return getDocument(...args);
    };

    await store.getState().submitTranscript("open woodchucks");
    const spoken = store.getState().submitTranscript("and make it short");
    for (let i = 0; i < 5; i++) await flush();
    expect(api.turnRequests).toHaveLength(1);

    releaseLoad();
    await spoken;
    expect(api.turnRequests.map((r) => r.transcript)).toEqual(["open woodchucks", "and make it short"]);
    expect(api.turnRequests[1]!.documentId).toBe("w");
  });

  it("skips a malformed streamed action + surfaces it, applying the valid ones (no whole-turn retry)", async () => {
    let calls = 0;
    const { store } = makeStore({
      api: {
        turnResponder: () => {
          calls += 1;
          return {
            // One valid action, one malformed -- streaming applies per-action.
            actions: [
              { type: "insert_text", position: "end", text: " ok" },
              { type: "not_a_real_action" },
            ],
            usage: { sttSeconds: 1, inputTokens: 10, cachedInputTokens: 0, outputTokens: 1 },
            raw: {},
          };
        },
      },
    });

    await store.getState().submitTranscript("do two things");

    const state = store.getState();
    // Streaming applies each action as it validates: the good one lands, the bad one
    // is skipped + surfaced -- NOT whole-turn-retried (append-only versions already
    // committed, nothing to roll back).
    expect(calls).toBe(1);
    expect(state.app.activeDocument?.text).toBe("the cat sat ok"); // the valid action applied
    expect(state.app.chat.some((e) => e.kind === "error")).toBe(true); // the bad one surfaced
    expect(state.usages).toHaveLength(1); // billed once
  });

  it("shows the server's reason for a spend-capped turn without retrying, and refreshes today's spend", async () => {
    const message = "Today's AI spend limit of $5.00 is used up. It resets at midnight UTC.";
    let calls = 0;
    const { store, api } = makeStore({
      api: {
        turnResponder: () => {
          calls += 1;
          throw new ApiError("POST /api/turn failed: 429 ...", 429, message);
        },
      },
    });
    api.spend = { todayUsd: 5.003, capUsd: 5 };

    await store.getState().submitTranscript("one more thing");
    await flush();

    const state = store.getState();
    expect(calls).toBe(1);
    expect(state.app.chat.filter((e) => e.kind === "error").map((e) => e.kind === "error" && e.message)).toEqual([
      message,
    ]);
    expect(state.dailySpend).toEqual({ todayUsd: 5.003, capUsd: 5 });
  });
});

describe("turn log ids and outcomes", () => {
  it("chains turns in one session and sends only how much of the previous chat repeats", async () => {
    const { store, api } = makeStore({
      api: { turnResponder: () => ({ chatMessage: "Sure.", actions: [], usage, raw: {} }) },
    });
    await store.getState().submitTranscript("first");
    await store.getState().submitTranscript("second");

    const [t1, t2] = api.turnRequests;
    expect(t1).toMatchObject({ sessionId: "session-1", prevTurnId: null, chatKeep: 0, documentId: "d1", documentVersionId: "v0" });
    expect(t2).toMatchObject({ sessionId: "session-1", prevTurnId: t1!.turnId, documentId: "d1" });
    // Turn 2's chat starts with everything turn 1 sent.
    expect(t2!.chatKeep).toBe(t1!.context.recentChat.length);
    expect(t2!.context.recentChat.length).toBeGreaterThan(t1!.context.recentChat.length);
    expect(t2!.turnId).not.toBe(t1!.turnId);
  });

  it("sends null document ids when no document is open", async () => {
    const { store, api } = makeStore({ initial: { ...openDocState, activeDocument: null, history: [] } });
    await store.getState().submitTranscript("hello");
    expect(api.turnRequests[0]).toMatchObject({ documentId: null, documentVersionId: null });
  });

  it("names the head version the model saw after committing keyboard typing", async () => {
    const { store, api } = makeStore();
    store.getState().setDocumentText("the cat sat typed");
    await store.getState().submitTranscript("ok");
    const sent = api.turnRequests[0]!;
    const head = store.getState().app.history.find((v) => v.id === sent.documentVersionId);
    expect(head!.fullText).toBe("the cat sat typed");
  });

  it("reports each action's fate by position: applied, rejected by the reducer, or invalid", async () => {
    const { store, api } = makeStore({
      api: {
        turnResponder: () => ({
          actions: [
            { type: "insert_text", position: "end", text: " ok" },
            { type: "edit_text", edits: [{ find: "no such text", replace: "x" }] },
            { type: "not_a_real_action" },
          ],
          usage,
          raw: {},
        }),
      },
    });
    await store.getState().submitTranscript("do three things");
    await flush();

    expect(api.turnOutcomes).toHaveLength(1);
    const { turnId, outcome } = api.turnOutcomes[0]!;
    expect(turnId).toBe(api.turnRequests[0]!.turnId);
    expect(outcome.actions.map((a) => a.status)).toEqual(["applied", "rejected", "invalid"]);
    expect(outcome.actions[1]!.error).toMatch(/no such text/);
    const doc = store.getState().app.activeDocument!;
    expect(outcome).toMatchObject({ documentIdAfter: "d1", documentVersionIdAfter: doc.currentVersionId });
  });

  it("reports outcomes on the non-streaming path too, and a response error for an invalid envelope", async () => {
    const { store, api } = makeStore({
      api: {
        turnResponses: [
          { actions: "not an array" as unknown as unknown[], usage, raw: {} },
          { actions: [{ type: "insert_text", position: "end", text: " ok" }], usage, raw: {} },
        ],
      },
    });
    (api as { turnStreaming?: unknown }).turnStreaming = undefined;
    await store.getState().submitTranscript("go");
    await flush();

    expect(api.turnOutcomes.map((o) => o.outcome.responseError !== undefined)).toEqual([true, false]);
    expect(api.turnOutcomes[1]!.outcome.actions).toEqual([{ status: "applied" }]);
    // The retry is its own logged turn, chained to the failed attempt.
    expect(api.turnRequests[1]!.prevTurnId).toBe(api.turnRequests[0]!.turnId);
  });

});

describe("STT wiring", () => {
  it("runs a turn when the mock STT finalizes an utterance", async () => {
    const { store, stt } = makeStore({
      api: {
        turnResponder: (req) => ({
          actions: [{ type: "insert_text", position: "end", text: ` ${req.transcript}` }],
          usage: { sttSeconds: 1, inputTokens: 100, cachedInputTokens: 0, outputTokens: 5 },
          raw: {},
        }),
      },
    });

    stt.emitFinal("again");
    await flush();

    expect(store.getState().app.activeDocument?.text).toBe("the cat sat again");
  });

  it("toggles the VAD pulse flag", () => {
    const { store, stt } = makeStore();
    expect(store.getState().vadActive).toBe(false);
    stt.emitVad(true);
    expect(store.getState().vadActive).toBe(true);
    stt.emitVad(false);
    expect(store.getState().vadActive).toBe(false);
  });
});

describe("dialog + document effects", () => {
  it("loads the document list when the load dialog opens", async () => {
    const { store } = makeStore({
      api: {
        documents: [
          { id: "a", name: "Beta", createdAt: "2026-01-02", updatedAt: "2026-01-05" },
          { id: "b", name: "Alpha", createdAt: "2026-01-01", updatedAt: "2026-01-09" },
        ],
      },
    });

    store.getState().dispatch({ type: "open_dialog", dialog: "load", sort: "name" });
    await flush();

    const app = store.getState().app;
    expect(app.openDialog).toBe("load");
    // Sorted by name.
    expect(app.documents.map((d) => d.name)).toEqual(["Alpha", "Beta"]);
    expect(app.settings.loadDocSort).toBe("name");
  });

  it("restores a prior version through the reducer", () => {
    const { store } = makeStore();
    store.getState().dispatch({ type: "edit_text", edits: [{ find: "cat", replace: "dog" }] });
    expect(store.getState().app.activeDocument?.text).toBe("the dog sat");

    store.getState().dispatch({ type: "restore_version", seq: 0 });
    const app = store.getState().app;
    expect(app.activeDocument?.text).toBe("the cat sat");
    expect(app.chat.at(-1)?.kind).toBe("restore");
  });

  it("creates a fresh document IN-STATE synchronously and resets the spend meter", () => {
    const { store } = makeStore();
    store.getState().usages.push({ sttSeconds: 9, inputTokens: 9, cachedInputTokens: 0, outputTokens: 9 });
    store.getState().dispatch({ type: "new_document", name: "Fresh" });

    // Synchronous: the reducer creates the doc + its seq-0 version in-state, so a
    // same-turn edit and the NEXT turn see it immediately (no async gap that would
    // spawn a duplicate document).
    const state = store.getState();
    expect(state.app.activeDocument?.name).toBe("Fresh");
    expect(state.app.activeDocument?.text).toBe("");
    expect(state.app.history).toHaveLength(1);
    expect(state.app.history[0]!.kind).toBe("create");
    expect(state.usages).toEqual([]); // spend meter resets on the new document
    // A visible divider marks the new document in the (retained) transcript.
    expect(state.app.chat.at(-1)).toMatchObject({
      kind: "document",
      event: "created",
      name: "Fresh",
    });
  });

  it("applies new_document + insert_text in ONE turn (the same-turn insert that used to fail)", async () => {
    // Exactly the reported failure: no document open, then a single turn that both
    // creates a document and writes into it. The insert must land in the new doc,
    // not error with "no document open".
    const { store, api } = makeStore({ initial: { activeDocument: null } });

    store.getState().applyResponse({
      actions: [
        { type: "new_document", name: "Poem" },
        { type: "insert_text", position: "end", text: "Once upon a midnight dreary" },
      ],
    });

    const doc = store.getState().app.activeDocument!;
    expect(doc.name).toBe("Poem");
    expect(doc.text).toBe("Once upon a midnight dreary"); // same-turn insert landed
    expect(store.getState().app.chat.some((e) => e.kind === "error")).toBe(false);

    // Both versions persist in order (v0 create, then v1 insert); the create carries
    // the document name so the server can auto-create the document row from it.
    await store.getState().flushPersistQueue();
    expect(api.persistedVersions.map((v) => v.seq)).toEqual([0, 1]);
    expect(api.persistedVersions[0]!.kind).toBe("create");
    expect(api.persistedVersions.every((v) => v.documentId === doc.id)).toBe(true);
    expect(api.persistedNames[0]).toBe("Poem");
  });
});

describe("keyboard-edit versioning", () => {
  it("does NOT version a keystroke immediately, but flushes to one version before a turn (persisted)", async () => {
    const { store, api } = makeStore();

    // Simulate keyboard typing -- updates live text, no version yet.
    store.getState().setDocumentText("the cat sat down");
    expect(api.persistedVersions).toHaveLength(0);

    // A voice turn flushes the pending keyboard group FIRST, so it becomes a
    // committed, persisted version the model can build on.
    await store.getState().submitTranscript("ok");
    await store.getState().flushPersistQueue();

    const kb = api.persistedVersions.find((v) => v.fullText === "the cat sat down");
    expect(kb).toBeDefined();
    expect(kb!.kind).toBe("edit");
  });
});

describe("durable version persistence", () => {
  it("persists the undo timeline alongside the version (N3)", async () => {
    const { store, api } = makeStore();
    store.getState().dispatch({ type: "edit_text", edits: [{ find: "cat", replace: "dog" }] });
    await store.getState().flushPersistQueue();

    expect(api.persistedVersions).toHaveLength(1);
    const app = store.getState().app;
    // The undo timeline advanced past the create version, and that exact state
    // was sent with the persisted version.
    expect(app.undoStack).toHaveLength(2);
    expect(app.undoCursor).toBe(1);
    expect(api.persistedUndo[0]).toEqual({
      undoStack: app.undoStack,
      undoCursor: app.undoCursor,
    });
  });

  it("retries a failed persist and surfaces the error without dropping the edit", async () => {
    const { store, api } = makeStore({
      api: {
        persistFailer: () => {
          throw new Error("network down");
        },
      },
    });

    store.getState().dispatch({ type: "edit_text", edits: [{ find: "cat", replace: "dog" }] });
    // The edit is applied locally regardless of the save outcome.
    expect(store.getState().app.activeDocument?.text).toBe("the dog sat");
    await store.getState().flushPersistQueue();

    // Three attempts (MAX_PERSIST_TRIES) before giving up -- no single silent try.
    expect(api.persistAttempts).toBe(3);
    // Nothing recorded as saved (every attempt threw), and the failure is loud.
    expect(api.persistedVersions).toHaveLength(0);
    expect(store.getState().app.chat.at(-1)).toMatchObject({ kind: "error" });
    expect(store.getState().lastError).toMatch(/could not save/i);
  });

  it("reloads and reconciles the document on a 409 seq-conflict (no silent drop)", async () => {
    const serverVersion = createVersion({
      id: "srv-1",
      createdAt: "2026-01-01T00:00:00.000Z",
      documentId: "d1",
      parent: null,
      author: "user",
      kind: "create",
      newText: "server wins",
      summary: "Created document",
    });
    const { store, api } = makeStore({
      api: {
        persistFailer: () => {
          const err = new Error("seq conflict") as Error & { status: number };
          err.status = 409;
          throw err;
        },
        documentPayloads: {
          d1: {
            document: {
              id: "d1",
              name: "Doc",
              text: "server wins",
              currentVersionId: "srv-1",
              currentSeq: 0,
            },
            history: [serverVersion],
          },
        },
      },
    });

    store.getState().dispatch({ type: "edit_text", edits: [{ find: "cat", replace: "dog" }] });
    await store.getState().flushPersistQueue();

    const app = store.getState().app;
    // A 409 is not retried -- it means reconcile, not backoff.
    expect(api.persistAttempts).toBe(1);
    // The authoritative server document + history replaced local state.
    expect(app.activeDocument?.text).toBe("server wins");
    expect(app.history.map((v) => v.id)).toEqual(["srv-1"]);
    expect(app.undoStack).toEqual(["srv-1"]);
    expect(app.undoCursor).toBe(0);
    // The user is told, loudly, that their edit couldn't be saved + was reloaded.
    expect(app.chat.at(-1)).toMatchObject({
      kind: "error",
      message: expect.stringMatching(/out of sync|couldn't be saved/i),
    });
    expect(store.getState().lastError).toMatch(/reloaded from the server/i);
  });
});

describe("persist re-drain after exhausted retries", () => {
  it("resumes and persists a stranded edit when the `online` event fires", async () => {
    let allow = false;
    const { store, api } = makeStore({
      api: {
        persistFailer: () => {
          // Fail until connectivity is 'restored', then let it through.
          if (!allow) throw new Error("offline");
        },
      },
    });

    store.getState().dispatch({ type: "edit_text", edits: [{ find: "cat", replace: "dog" }] });
    await store.getState().flushPersistQueue();

    // Exhausted the retries and paused at the head -- the edit is kept, not dropped.
    expect(api.persistedVersions).toHaveLength(0);
    expect(store.getState().app.chat.at(-1)).toMatchObject({ kind: "error" });

    // Connectivity returns: the queue resumes without any further user action and
    // the stranded edit finally persists.
    allow = true;
    window.dispatchEvent(new Event("online"));
    await store.getState().flushPersistQueue();

    expect(api.persistedVersions.map((v) => v.id)).toEqual(["id-1"]);
  });

  it("reschedules a delayed re-drain (does not need another edit) after exhaustion", async () => {
    let allow = false;
    const { store, api } = makeStore({
      reDrainDelayMs: 0, // fire on the next macrotask
      api: {
        persistFailer: () => {
          if (!allow) throw new Error("offline");
        },
      },
    });

    store.getState().dispatch({ type: "edit_text", edits: [{ find: "cat", replace: "dog" }] });
    await store.getState().flushPersistQueue();
    expect(api.persistedVersions).toHaveLength(0);

    // The re-drain timer fires on its own; the recovered connection persists it.
    allow = true;
    await flush(); // let the 0ms re-drain timer run
    await store.getState().flushPersistQueue();
    expect(api.persistedVersions.map((v) => v.id)).toEqual(["id-1"]);
  });
});

describe("scoped 409 conflict (other documents' edits survive)", () => {
  it("drops only the conflicting document's queued edits, not another doc's", async () => {
    // d1 (the initial doc) will 409; a new document's create version must survive.
    const { store, api } = makeStore({
      api: {
        persistFailer: (_attempt, version) => {
          if (version.documentId === "d1") {
            const err = new Error("seq conflict") as Error & { status: number };
            err.status = 409;
            throw err;
          }
        },
        documentPayloads: {
          d1: {
            document: { id: "d1", name: "Doc", text: "server", currentVersionId: "v0", currentSeq: 0 },
            history: [createV],
          },
        },
      },
    });

    // Queue two persists in one synchronous tick, before the drain's first `await`
    // yields: an edit on d1 (will 409), then -- switching to a second document --
    // an edit on d2. Both sit in the queue together, which is what makes the 409
    // reconcile's per-document scoping meaningful.
    const d2CreateV = createVersion({
      id: "d2v0",
      createdAt: "2026-01-01T00:00:00.000Z",
      documentId: "d2",
      parent: null,
      author: "user",
      kind: "create",
      newText: "",
      summary: "Created document",
    });
    store.getState().dispatch({ type: "edit_text", edits: [{ find: "cat", replace: "dog" }] });
    store.setState((s) => ({
      app: {
        ...s.app,
        activeDocument: { id: "d2", name: "Second", text: "", currentVersionId: "d2v0", currentSeq: 0 },
        history: [d2CreateV],
        undoStack: ["d2v0"],
        undoCursor: 0,
      },
    }));
    store.getState().dispatch({ type: "insert_text", position: "end", text: "hi" });
    await store.getState().flushPersistQueue();

    // The d1 edit conflicted and was reconciled away; the OTHER document's edit was
    // NOT dropped -- it persisted.
    const persistedDocs = api.persistedVersions.map((v) => v.documentId);
    expect(persistedDocs).not.toContain("d1");
    expect(persistedDocs).toContain("d2");
    // The 409 was surfaced to the user.
    expect(store.getState().app.chat.some((e) => e.kind === "error")).toBe(true);
  });
});

describe("voice-error channel + capture-start gating", () => {
  it("pushVoiceError surfaces a voice failure into the chat error log", () => {
    const { store } = makeStore();
    store.getState().pushVoiceError("Lost the connection for a moment -- reconnecting…");
    expect(store.getState().app.chat.at(-1)).toMatchObject({
      kind: "error",
      message: expect.stringMatching(/reconnect/i),
    });
    expect(store.getState().lastError).toMatch(/reconnect/i);
  });

  it("does NOT enter listening and surfaces an error when capture is denied", async () => {
    const startCapture = () => Promise.reject(new Error("Permission denied"));
    const { store } = makeStore({ startCapture });

    store.getState().startMic();
    await flush();

    // The mic was never confirmed: the listening state must NOT lie.
    expect(store.getState().app.listening).not.toBe("listening");
    expect(store.getState().app.chat.at(-1)).toMatchObject({ kind: "error" });
    expect(store.getState().lastError).toMatch(/microphone access failed/i);
  });

  it("enters listening only after capture is confirmed", async () => {
    const startCapture = () => Promise.resolve();
    const { store } = makeStore({ startCapture });

    store.getState().startMic();
    // Not yet: capture confirmation is async, so no optimistic flip.
    expect(store.getState().app.listening).not.toBe("listening");

    await flush();
    expect(store.getState().app.listening).toBe("listening");
  });
});

describe("early-tap race (voice pipeline not yet ready)", () => {
  it("queues a tap that arrives before ready, then starts on setVoiceReady", async () => {
    let capture: (() => Promise<void>) | null = null;
    const { store } = makeStore({
      voiceReady: false,
      startCapture: () => (capture ? capture() : Promise.resolve()),
    });
    capture = () => Promise.resolve();

    // The user taps before the late-bound voice pipeline is ready.
    store.getState().startMic();
    expect(store.getState().app.listening).not.toBe("listening");

    // The pipeline becomes ready: the queued tap runs and listening actually starts.
    store.getState().setVoiceReady(true);
    await flush();
    expect(store.getState().app.listening).toBe("listening");
  });
});

describe("serialized voice turns", () => {
  it("a turn started after a prior one completes sees the prior turn's committed edit", async () => {
    const { store, api } = makeStore({
      api: {
        turnResponses: [
          { actions: [{ type: "insert_text", position: "end", text: " ONE" }], usage, raw: {} },
          { actions: [{ type: "edit_text", edits: [{ find: "ONE", replace: "TWO" }] }], usage, raw: {} },
        ],
      },
    });

    // AWAIT the first fully before the second, so they are two DISTINCT turns (not
    // coalesced). Each re-assembles context against the latest committed state.
    await store.getState().submitTranscript("first");
    await store.getState().submitTranscript("second");

    // The second turn's edit anchor ("ONE") existed only because the first committed.
    expect(store.getState().app.activeDocument?.text).toBe("the cat sat TWO");
    expect(store.getState().app.chat.some((e) => e.kind === "error")).toBe(false);
    // The second turn re-assembled context against the first turn's result.
    expect(api.turnRequests[1]!.context.document?.numberedText).toContain("ONE");
  });

  it("resets sttPhase to idle when the turn request throws (never freezes the mic)", async () => {
    const { store } = makeStore({
      api: {
        turnResponder: () => {
          throw new Error("relay exploded");
        },
      },
    });

    await store.getState().submitTranscript("hello");

    expect(store.getState().sttPhase).toBe("idle");
    expect(store.getState().app.chat.at(-1)).toMatchObject({ kind: "error" });
  });

  it("surfaces an error and resets sttPhase when applying the turn throws (mic not frozen)", async () => {
    // A non-EditError thrown from inside the reducer (here: version-id minting)
    // must not leave sttPhase stuck at "sending" on the singleton store.
    let n = 0;
    const api = new MockApiClient({
      turnResponder: () => ({
        actions: [{ type: "insert_text", position: "end", text: " x" }],
        usage,
        raw: {},
      }),
    });
    const store = createAppStore({
      api,
      stt: new MockStt(),
      now: () => "2026-01-01T00:00:00.000Z",
      sessionId: "session-1",
      newId: () => {
        n += 1;
        // Call 1 mints the user_message id, call 2 the turn id; call 3 is the
        // reducer minting the new version -- throw there so applyTurn throws mid-turn.
        if (n === 3) throw new Error("reducer boom");
        return `id-${n}`;
      },
      initial: openDocState,
    });

    await store.getState().submitTranscript("go");

    expect(store.getState().sttPhase).toBe("idle");
    expect(store.getState().app.chat.some((e) => e.kind === "error")).toBe(true);
  });
});

describe("effect failure surfacing", () => {
  it("surfaces an error entry when a load_document effect rejects", async () => {
    // No document payloads configured, so the mock getDocument rejects.
    const { store } = makeStore({ api: {} });

    store.getState().dispatch({ type: "load_document", documentId: "missing" });
    await flush();

    expect(store.getState().app.chat.at(-1)).toMatchObject({ kind: "error" });
    expect(store.getState().lastError).toMatch(/loading the document/i);
  });
});

/** Capture what downloadFile hands the browser: each file's name and text. */
async function captureDownload(run: () => Promise<void>) {
  const blobs: Blob[] = [];
  (URL as unknown as { createObjectURL: unknown }).createObjectURL = (blob: Blob) => {
    blobs.push(blob);
    return "blob:diag";
  };
  (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = () => {};
  const names: string[] = [];
  const clickSpy = vi
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
  try {
    await run();
    const files = await Promise.all(
      blobs.map(
        (b) =>
          new Promise<string>((resolve, reject) => {
            // jsdom's Blob has no .text(); FileReader is its supported reader.
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(reader.error);
            reader.readAsText(b);
          }),
      ),
    );
    return { names, files };
  } finally {
    clickSpy.mockRestore();
    delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
    delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
  }
}

describe("document download", () => {
  it("downloads the .md under the document's name as an H1", async () => {
    const { store } = makeStore({ initial: openDocState });
    const { names, files } = await captureDownload(async () => {
      store.getState().dispatch({ type: "download_document", format: "md" });
      for (let i = 0; i < 4; i++) await flush();
    });
    expect(names).toEqual(["Doc.md"]);
    expect(files).toEqual(["# Doc\n\nthe cat sat"]);
  });
});

describe("sending feedback", () => {
  const draftAndSend = async (store: ReturnType<typeof makeStore>["store"], includeSessionLog: boolean) => {
    store.getState().dispatch({ type: "draft_feedback", message: "The mic cuts me off.", includeSessionLog });
    store.getState().dispatch({ type: "send_feedback" });
    for (let i = 0; i < 4; i++) await flush();
  };

  it("sends the message without a log when the box is unticked, then says it was sent", async () => {
    const { store, api } = makeStore({ initial: openDocState });
    await draftAndSend(store, false);

    expect(api.feedbackSent).toEqual([{ message: "The mic cuts me off.", sessionId: "session-1", documentId: "d1", clientLog: null }]);
    expect(store.getState().notice).toMatch(/sent/i);
    expect(store.getState().app.feedback).toBeNull();
  });

  it("with the session log included, sends the browser's part of the log for the server to store with it", async () => {
    const { store, api } = makeStore({ initial: openDocState });
    await draftAndSend(store, true);

    const clientLog = api.feedbackSent[0]!.clientLog as { sessionId: string; chat: unknown; unsavedVersions: unknown };
    expect(clientLog.sessionId).toBe("session-1");
    expect(clientLog.chat).toEqual(store.getState().app.chat);
    expect(clientLog.unsavedVersions).toEqual([]);
  });

  it("a send that fails reopens the form with the draft and reports the error", async () => {
    const { store, api } = makeStore({ initial: openDocState });
    api.sendFeedback = async () => {
      throw new Error("offline");
    };
    await draftAndSend(store, true);

    const { app } = store.getState();
    expect(app.openDialog).toBe("feedback");
    expect(app.feedback).toMatchObject({ message: "The mic cuts me off.", includeSessionLog: true });
    expect(app.chat.at(-1)).toMatchObject({ kind: "error", message: expect.stringContaining("offline") });
    expect(store.getState().notice).toMatch(/didn't send/);
  });
});

describe("diagnostic-log download", () => {
  interface DiagnosticsFile {
    sessions: unknown;
    client: { sessionId: string; activeDocumentId: string | null; chat: unknown; unsavedVersions: unknown };
  }

  it("downloads the server's log for this session + document, plus the client's chat and unsaved state", async () => {
    const serverLog = { format: "yammer-diagnostics/2", sessions: [{ sessionId: "session-1", timeline: [] }] };
    const { store, api } = makeStore({ initial: openDocState, api: { diagnostics: serverLog } });
    const { names, files } = await captureDownload(async () => {
      store.getState().dispatch({ type: "download_diagnostics" });
      for (let i = 0; i < 4; i++) await flush();
    });

    expect(api.diagnosticsRequests).toEqual([{ sessionId: "session-1", documentId: "d1" }]);
    expect(names).toEqual(["Doc-diagnostics.json"]);
    const file = JSON.parse(files[0]!) as DiagnosticsFile;
    expect(file.sessions).toEqual(serverLog.sessions);
    expect(file.client.sessionId).toBe("session-1");
    expect(file.client.activeDocumentId).toBe("d1");
    expect(file.client.chat).toEqual(store.getState().app.chat);
    expect(file.client.unsavedVersions).toEqual([]);
    expect(store.getState().app.chat.some((e) => e.kind === "error")).toBe(false);
  });

  it("works with no document open, naming the file after the session", async () => {
    const { store, api } = makeStore({ initial: { ...openDocState, activeDocument: null, history: [] } });
    const { names } = await captureDownload(async () => {
      store.getState().dispatch({ type: "download_diagnostics" });
      for (let i = 0; i < 4; i++) await flush();
    });
    expect(api.diagnosticsRequests).toEqual([{ sessionId: "session-1", documentId: null }]);
    expect(names).toEqual(["session-diagnostics.json"]);
  });

  it("commits and saves pending keyboard typing before fetching the log", async () => {
    const { store, api } = makeStore({ initial: openDocState });
    store.getState().setDocumentText("the cat sat typed");
    let savedBeforeFetch: string[] = [];
    const fetchLog = api.getDiagnostics.bind(api);
    api.getDiagnostics = (sessionId, documentId) => {
      savedBeforeFetch = api.persistedVersions.map((v) => v.fullText);
      return fetchLog(sessionId, documentId);
    };
    await captureDownload(async () => {
      store.getState().dispatch({ type: "download_diagnostics" });
      for (let i = 0; i < 4; i++) await flush();
    });
    expect(savedBeforeFetch).toContain("the cat sat typed");
  });

  it("waits for the turn that asked for the download to finish and report its outcome", async () => {
    const { store, api } = makeStore({
      initial: openDocState,
      api: { turnResponder: () => ({ actions: [{ type: "download_diagnostics" }], usage, raw: {} }) },
    });
    let outcomesAtFetch = -1;
    const fetchLog = api.getDiagnostics.bind(api);
    api.getDiagnostics = (sessionId, documentId) => {
      outcomesAtFetch = api.turnOutcomes.length;
      return fetchLog(sessionId, documentId);
    };
    await captureDownload(async () => {
      await store.getState().submitTranscript("download the diagnostic log");
      for (let i = 0; i < 4; i++) await flush();
    });
    expect(outcomesAtFetch).toBe(1);
  });

  it("surfaces an error in the chat channel when the diagnostics download fails", async () => {
    const { store, api } = makeStore({ initial: openDocState });
    api.getDiagnostics = () => Promise.reject(new Error("network down"));

    store.getState().dispatch({ type: "download_diagnostics" });
    await flush();

    expect(store.getState().app.chat.at(-1)).toMatchObject({ kind: "error" });
    expect(store.getState().lastError).toMatch(/diagnostic log/i);
  });
});

describe("signOut", () => {
  it("saves pending edits, ends the session on the server, then leaves the app", async () => {
    const onSignedOut = vi.fn();
    const { store, api } = makeStore({ onSignedOut });
    store.getState().dispatch({ type: "edit_text", edits: [{ find: "cat", replace: "dog" }] });

    await store.getState().signOut();

    expect(api.persistedVersions.map((v) => v.fullText)).toEqual(["the dog sat"]);
    expect(api.logouts).toBe(1);
    expect(onSignedOut).toHaveBeenCalledTimes(1);
  });

  it("stays signed in and says why when an edit could not be saved", async () => {
    const onSignedOut = vi.fn();
    const { store, api } = makeStore({
      onSignedOut,
      api: {
        persistFailer: () => {
          throw new Error("network down");
        },
      },
    });
    store.getState().dispatch({ type: "edit_text", edits: [{ find: "cat", replace: "dog" }] });

    await store.getState().signOut();

    expect(api.logouts).toBe(0);
    expect(onSignedOut).not.toHaveBeenCalled();
    expect(store.getState().lastError).toMatch(/haven't saved yet/);
  });
});

describe("home page and workspace", () => {
  it("starts on the home page; entering the workspace shows it and starts listening", () => {
    const { store } = makeStore();
    expect(store.getState().screen).toBe("home");

    store.getState().enterWorkspace();

    expect(store.getState().screen).toBe("workspace");
    expect(store.getState().app.listening).toBe("listening");
  });

  it("go_home mutes and returns to the home page, keeping the session", () => {
    const { store } = makeStore();
    store.getState().enterWorkspace();
    store.getState().dispatch({ type: "edit_text", edits: [{ find: "cat", replace: "dog" }] });

    store.getState().dispatch({ type: "go_home" });

    expect(store.getState().screen).toBe("home");
    expect(store.getState().app.listening).toBe("muted");
    expect(store.getState().app.activeDocument?.text).toBe("the dog sat");
  });

  it("reload_page saves pending edits, then reloads", async () => {
    const onReload = vi.fn();
    const { store, api } = makeStore({ onReload });
    store.getState().dispatch({ type: "edit_text", edits: [{ find: "cat", replace: "dog" }] });

    store.getState().dispatch({ type: "reload_page" });
    await vi.waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));

    expect(api.persistedVersions.map((v) => v.fullText)).toEqual(["the dog sat"]);
  });

  it("reload_page does not reload, and says why, when an edit could not be saved", async () => {
    const onReload = vi.fn();
    const { store } = makeStore({
      onReload,
      api: {
        persistFailer: () => {
          throw new Error("network down");
        },
      },
    });
    store.getState().dispatch({ type: "edit_text", edits: [{ find: "cat", replace: "dog" }] });

    store.getState().dispatch({ type: "reload_page" });
    await vi.waitFor(() => expect(store.getState().lastError).toMatch(/Reloading the page failed: .*haven't saved yet/));

    expect(onReload).not.toHaveBeenCalled();
  });
});
