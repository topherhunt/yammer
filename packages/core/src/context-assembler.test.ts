import { describe, expect, it } from "vitest";
import {
  assembleContext,
  commonChatPrefix,
  compactContext,
  rebuildContext,
} from "./context-assembler";
import { applyAction } from "./reducer";
import { docState, makeCtx } from "./test-helpers";

describe("assembleContext", () => {
  it("numbers the document lines for reliable addressing", () => {
    const ctx = assembleContext(docState("first\nsecond"));
    expect(ctx.document?.name).toBe("My Document");
    expect(ctx.document?.lineCount).toBe(2);
    expect(ctx.document?.numberedText).toBe("1 | first\n2 | second");
  });

  it("reports no document when none is open", () => {
    const empty = assembleContext(
      docState("x", { activeDocument: null }),
    );
    expect(empty.document).toBeNull();
    expect(empty.visible).toBeNull();
  });

  it("includes open-dialog contents (the load list)", () => {
    const state = docState("x", {
      openDialog: "load",
      documents: [
        { id: "d1", name: "Letter", createdAt: "2026-01-01", updatedAt: "2026-02-01" },
      ],
    });
    const ctx = assembleContext(state);
    expect(ctx.openDialog?.kind).toBe("load");
    expect(ctx.openDialog?.contents).toContain("Letter");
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
    const ctx = assembleContext(state);
    expect(ctx.chatSummary).toContain("terse style");
    expect(ctx.recentChat).toEqual([{ role: "user", text: "recent three" }]);
  });

  it("summarizes history rather than dumping every diff", () => {
    const edited = applyAction(
      docState("one"),
      { type: "edit_text", edits: [{ find: "one", replace: "two" }] },
      makeCtx("ai"),
    ).state;
    const ctx = assembleContext(edited);
    expect(ctx.historySummary).toContain("v1");
    expect(ctx.historySummary).toContain("edit");
  });

  it("surfaces an opened (read) version's full text for patching", () => {
    const state = docState("current text", {
      readVersion: { seq: 2, text: "line a\nline b" },
    });
    const ctx = assembleContext(state);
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
    const compact = compactContext(assembleContext(editedState()));
    const json = JSON.stringify(compact);
    expect(json).not.toContain("numberedText");
    expect(json).not.toContain("Created document"); // the history list
    expect(json).not.toContain("make it"); // the chat
    expect(compact.openedVersionSeq).toBe(1);
    expect(compact.document?.lineCount).toBe(3);
  });

  it("rebuilds the exact context from the versions and the chat", () => {
    const state = editedState();
    const original = assembleContext(state);
    const rebuilt = rebuildContext(compactContext(original), state.history, original.recentChat);
    expect(rebuilt).toEqual(original);
  });

  it("rebuilds a no-document context from an empty history", () => {
    const original = assembleContext(docState("x", { activeDocument: null, history: [] }));
    expect(rebuildContext(compactContext(original), [], [])).toEqual(original);
  });

  it("throws when the opened version is missing rather than guessing", () => {
    const state = editedState();
    const compact = compactContext(assembleContext(state));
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
