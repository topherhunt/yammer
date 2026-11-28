import { describe, expect, it } from "vitest";
import { act, fireEvent } from "@testing-library/react";
import type { ChatEntry } from "@yammer/shared";
import { ChatSidebar } from "./ChatSidebar";
import { renderWithStore } from "../test/render";

const chat: ChatEntry[] = [
  { kind: "user_message", id: "1", at: "t", text: "write a haiku" },
  { kind: "ai_message", id: "2", at: "t", text: "Here is a start." },
  { kind: "edit", id: "3", at: "t", author: "ai", summary: "Inserted a line", versionId: "v1" },
  { kind: "error", id: "4", at: "t", message: "Version not found" },
];

describe("ChatSidebar", () => {
  it("renders each chat entry with its attributed content", () => {
    const { container } = renderWithStore(<ChatSidebar />, { initial: { chat } });

    expect(container.querySelector(".qa-chat-user")?.textContent).toBe("write a haiku");
    expect(container.querySelector(".qa-chat-ai")?.textContent).toBe("Here is a start.");

    const edit = container.querySelector(".qa-chat-edit");
    expect(edit?.getAttribute("data-author")).toBe("ai");
    expect(edit?.textContent).toContain("Inserted a line");

    expect(container.querySelector(".qa-chat-error")?.textContent).toBe("Version not found");
  });

  it("shows the spend meter total for the recorded turn usages", () => {
    const { container, store } = renderWithStore(<ChatSidebar />, { initial: { chat: [] } });

    act(() => {
      store.setState({
        usages: [
          { sttSeconds: 0, inputTokens: 1000, cachedInputTokens: 900, outputTokens: 100 },
        ],
      });
    });

    // 1000 input + 100 output tokens.
    expect(container.querySelector(".qa-spend-tokens")?.textContent).toBe("1,100 tokens");
    // 100*$0.10/1M + 900*$0.01/1M + 100*$0.50/1M = $0.000069.
    expect(container.querySelector(".qa-spend-usd")?.textContent).toBe("$0.0001");
  });

  it("folds a research turn's usage into the spend meter alongside LLM turns", async () => {
    const { container, store } = renderWithStore(<ChatSidebar />, {
      initial: {
        activeDocument: { id: "d1", name: "Doc", text: "x", currentVersionId: "v0", currentSeq: 0 },
        history: [],
        undoStack: [],
        undoCursor: -1,
      },
      api: {
        researchSummary: "Findings.",
        researchUsage: { sttSeconds: 0, inputTokens: 300, cachedInputTokens: 0, outputTokens: 40 },
      },
    });

    // Seed a prior LLM-turn usage, then run a research turn.
    act(() => {
      store.setState({
        usages: [{ sttSeconds: 0, inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 }],
      });
    });
    await act(async () => {
      store.getState().dispatch({ type: "research", queries: ["q"] });
      await new Promise((r) => setTimeout(r, 0));
    });

    // 100+10 (turn) + 300+40 (research) = 450 tokens summed into the meter.
    expect(container.querySelector(".qa-spend-tokens")?.textContent).toBe("450 tokens");
    // And the digested note is rendered as a research entry.
    expect(container.querySelector(".qa-chat-research")?.textContent).toContain("Findings.");
  });
});

describe("ChatSidebar scrolling", () => {
  // jsdom has no layout: give the list a 400px viewport over `content` px of
  // messages, with scrollTop clamped the way a browser clamps it.
  function setup(initial: { chat: ChatEntry[]; activePanel?: "chat" | "document" }) {
    const harness = renderWithStore(<ChatSidebar />, { initial });
    const list = harness.container.querySelector<HTMLElement>(".qa-chat-list")!;
    const box = { content: 1000, top: 0 };
    Object.defineProperties(list, {
      clientHeight: { get: () => 400 },
      scrollHeight: { get: () => box.content },
      scrollTop: {
        get: () => box.top,
        set: (v: number) => (box.top = Math.min(Math.max(v, 0), box.content - 400)),
      },
    });
    const readerScrollsTo = (top: number) => {
      list.scrollTop = top;
      fireEvent.scroll(list);
    };
    const addReply = (id: string, extraHeight: number) =>
      act(() => {
        box.content += extraHeight;
        harness.store.setState((s) => ({
          app: { ...s.app, chat: [...s.app.chat, { kind: "ai_message", id, at: "t", text: "A long reply." }] },
        }));
      });
    return { ...harness, list, readerScrollsTo, addReply };
  }

  it("follows a reply taller than the follow margin when the reader was at the bottom", () => {
    const { list, readerScrollsTo, addReply } = setup({ chat, activePanel: "chat" });
    readerScrollsTo(600);
    addReply("5", 700);
    expect(list.scrollTop).toBe(1300);
  });

  it("leaves the reader where they are when they had scrolled up", () => {
    const { list, readerScrollsTo, addReply } = setup({ chat, activePanel: "chat" });
    readerScrollsTo(100);
    addReply("5", 700);
    expect(list.scrollTop).toBe(100);
  });

  it("shows how far up the reader has scrolled on the indicator beside the list", () => {
    const { container, readerScrollsTo } = setup({ chat, activePanel: "chat" });
    readerScrollsTo(300); // halfway up 600px of scroll
    const thumb = container.querySelector<HTMLElement>(".qa-scroll-indicator .qa-scroll-thumb")!;
    expect(thumb.style.top).toBe("50%");
  });

  it("pins to the newest message when the chat panel is shown", () => {
    const { list, store } = setup({ chat, activePanel: "document" });
    act(() => store.getState().dispatch({ type: "set_panel", panel: "chat" }));
    expect(list.scrollTop).toBe(600);
  });

  it("scrolls the chat by voice: up a page from the newest message, then back to the end", () => {
    const { list, store, readerScrollsTo } = setup({ chat, activePanel: "document" });
    act(() => store.getState().dispatch({ type: "scroll", target: "chat", direction: "up", amount: "page", count: 1 }, "ai"));
    expect(store.getState().app.activePanel).toBe("chat");
    expect(list.scrollTop).toBe(240); // 600 - 0.9 * 400

    readerScrollsTo(0);
    act(() => store.getState().dispatch({ type: "scroll", target: "chat", direction: "down", amount: "end", count: 1 }, "ai"));
    expect(list.scrollTop).toBe(600);
  });

  it("holds a voice scroll of a few lines from the bottom against the replies that follow it", () => {
    const { list, store, readerScrollsTo, addReply } = setup({ chat, activePanel: "chat" });
    readerScrollsTo(600);
    act(() => store.getState().dispatch({ type: "scroll", target: "chat", direction: "up", amount: "line", count: 3 }, "ai"));
    expect(list.scrollTop).toBe(540);
    // The browser reports the command's own move as a scroll, still within the follow margin.
    fireEvent.scroll(list);
    addReply("5", 100);
    expect(list.scrollTop).toBe(540);
  });
});
