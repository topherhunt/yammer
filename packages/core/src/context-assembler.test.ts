import { describe, expect, it } from "vitest";
import {
  assembleContext,
  commonChatPrefix,
  compactContext,
  rebuildContext,
} from "./context-assembler";
import { applyAction } from "./reducer";
import { docState, makeCtx } from "./test-helpers";

const NOW = { now: "2026-11-27T12:00:00.000Z", timeZone: "UTC" };
const ago = (minutes: number) => new Date(Date.parse(NOW.now) - minutes * 60_000).toISOString();

describe("assembleContext", () => {
  it("carries the user's clock so the model knows when now is", () => {
    expect(assembleContext(docState("x"), NOW).clock).toEqual(NOW);
  });

  it("numbers the document lines for reliable addressing", () => {
    const ctx = assembleContext(docState("first\nsecond"), NOW);
    expect(ctx.document?.name).toBe("My Document");
    expect(ctx.document?.lineCount).toBe(2);
    expect(ctx.document?.numberedText).toBe("1 | first\n2 | second");
  });

  it("reports no document when none is open", () => {
    const empty = assembleContext(
      docState("x", { activeDocument: null }),
      NOW,
    );
    expect(empty.document).toBeNull();
    expect(empty.visible).toBeNull();
  });

  it("lists the open load dialog's documents with their ages, as the dialog shows them", () => {
    const state = docState("x", {
      openDialog: "load",
      documents: [
        { id: "d1", name: "Letter", createdAt: "2026-11-09T15:00:00.000Z", updatedAt: ago(3 * 24 * 60) },
      ],
    });
    const ctx = assembleContext(state, NOW);
    expect(ctx.openDialog).toEqual({ kind: "load", contents: "- Letter (created Nov 9, updated 3 days ago)" });
  });

  it("lists the open history with each version's author and age, as the dialog shows them", () => {
    const state = docState("x", { openDialog: "history" });
    const [v0] = state.history;
    state.history = [
      { ...v0!, createdAt: ago(3 * 24 * 60) },
      { ...v0!, id: "v1", seq: 1, author: "ai", kind: "edit", summary: "Added a line", createdAt: ago(7) },
    ];
    expect(assembleContext(state, NOW).openDialog?.contents).toBe(
      "- v0 (user, 3 days ago): Created document\n- v1 (ai, 7 minutes ago): Added a line",
    );
  });

  it("shows the open feedback draft word for word, and whether the session log goes with it", () => {
    const state = docState("x", {
      openDialog: "feedback",
      feedback: { message: "The mic cuts me off.", includeSessionLog: true, draftedFor: null },
    });
    const contents = assembleContext(state, NOW).openDialog!.contents;
    expect(contents).toContain('"The mic cuts me off."');
    expect(contents).toContain("Include session log: yes");
  });

  it("sends only chat after the checkpoint verbatim and surfaces the summary", () => {
    const state = docState("hello", {
      chat: [
        { kind: "user_message", id: "m1", at: "t", text: "old one" },
        { kind: "user_message", id: "m2", at: "t", text: "old two" },
        { kind: "user_message", id: "m3", at: "t", text: "recent three" },
      ],
      chatSummary: "User asked to write in a terse style.",
      chatSummarizedCount: 2, // first two entries are folded into the summary
    });
    const ctx = assembleContext(state, NOW);
    expect(ctx.chatSummary).toContain("terse style");
    expect(ctx.recentChat).toEqual([{ role: "user", text: "recent three" }]);
  });

  it("summarizes history rather than dumping every diff", () => {
    const edited = applyAction(
      docState("one"),
      { type: "edit_text", edits: [{ find: "one", replace: "two" }] },
      makeCtx("ai"),
    ).state;
    const ctx = assembleContext(edited, NOW);
    expect(ctx.historySummary).toContain("v1");
    expect(ctx.historySummary).toContain("edit");
  });

  it("surfaces an opened (read) version's full text for patching", () => {
    const state = docState("current text", {
      readVersion: { seq: 2, text: "line a\nline b" },
    });
    const ctx = assembleContext(state, NOW);
    expect(ctx.openedVersion?.seq).toBe(2);
    expect(ctx.openedVersion?.numberedText).toContain("line a");
  });
});

describe("compactContext / rebuildContext", () => {
  function editedState() {
    const ctx = makeCtx("ai");
    let state = docState("one\ntwo", {
      chat: [
        { kind: "user_message", id: "m1", at: "t", text: "make it three lines" },
        { kind: "ai_message", id: "m2", at: "t", text: "Done." },
      ],
    });
    state = applyAction(state, { type: "insert_text", position: "end", text: "\nthree" }, ctx).state;
    state = applyAction(state, { type: "edit_text", edits: [{ find: "two", replace: "TWO" }] }, ctx).state;
    return applyAction(state, { type: "read_version", seq: 1 }, ctx).state;
  }

  it("keeps no document, history or chat text in the compact form", () => {
    const compact = compactContext(assembleContext(editedState(), NOW));
    const json = JSON.stringify(compact);
    expect(json).not.toContain("numberedText");
    expect(json).not.toContain("Created document"); // the history list
    expect(json).not.toContain("make it"); // the chat
    expect(compact.openedVersionSeq).toBe(1);
    expect(compact.document?.lineCount).toBe(3);
  });

  it("rebuilds the exact context from the versions and the chat", () => {
    const state = editedState();
    const original = assembleContext(state, NOW);
    const rebuilt = rebuildContext(compactContext(original), state.history, original.recentChat);
    expect(rebuilt).toEqual(original);
  });

  it("rebuilds a no-document context from an empty history", () => {
    const original = assembleContext(docState("x", { activeDocument: null, history: [] }), NOW);
    expect(rebuildContext(compactContext(original), [], [])).toEqual(original);
  });

  it("throws when the opened version is missing rather than guessing", () => {
    const state = editedState();
    const compact = compactContext(assembleContext(state, NOW));
    expect(() => rebuildContext(compact, state.history.slice(0, 1), [])).toThrow(/opened version v1/);
  });
});

describe("commonChatPrefix", () => {
  const a = { role: "user", text: "a" };
  const b = { role: "assistant", text: "b" };
  const c = { role: "user", text: "c" };

  it("counts the shared leading lines", () => {
    expect(commonChatPrefix([a, b], [a, b, c])).toBe(2);
    expect(commonChatPrefix([a, b, c], [a, c])).toBe(1);
    expect(commonChatPrefix([], [a])).toBe(0);
  });

  it("treats a role change as a different line", () => {
    expect(commonChatPrefix([a], [{ role: "assistant", text: "a" }])).toBe(0);
  });
});
