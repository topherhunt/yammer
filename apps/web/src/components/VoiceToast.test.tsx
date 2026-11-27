import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "@testing-library/react";
import type { ChatEntry } from "@yammer/shared";
import { VoiceToast } from "./VoiceToast";
import { renderWithStore } from "../test/render";
import { EXIT_MS, replyHoldMs } from "../util/toast";
import type { AppStore } from "../store/store";

const REPLY = "The opening works; the closing paragraph overreaches.";
const asked: ChatEntry[] = [
  { kind: "user_message", id: "u1", at: "t", text: "What do you think?" },
  { kind: "ai_message", id: "a1", at: "t", text: REPLY },
];

function setup(initial: { chat: ChatEntry[]; activePanel?: "chat" | "document" }) {
  const harness = renderWithStore(<VoiceToast />, { initial });
  const q = (sel: string) => harness.container.querySelector(sel);
  const update = (fn: Partial<AppStore> | ((s: AppStore) => Partial<AppStore>)) => act(() => harness.store.setState(fn));
  const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));
  return { ...harness, q, update, advance };
}

describe("VoiceToast", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("shows the latest AI reply in full over the document panel", () => {
    const { q } = setup({ chat: asked });
    expect(q(".qa-toast-ai")?.textContent).toBe(REPLY);
  });

  it("renders nothing while the chat panel is showing", () => {
    const { container } = setup({ chat: asked, activePanel: "chat" });
    expect(container.querySelector(".qa-voice-toast")).toBeNull();
  });

  it("holds while the turn runs, then sinks away a length-scaled time after it settles", () => {
    const { q, update, advance } = setup({ chat: asked });
    update({ workingAnchorId: "u1" });
    advance(60_000);
    expect(q(".qa-toast-ai")).not.toBeNull();

    update({ workingAnchorId: null });
    advance(replyHoldMs(REPLY) - 1);
    expect(q(".qa-toast-ai")?.classList.contains("qa-toast-in")).toBe(true);
    advance(1);
    expect(q(".qa-toast-ai")?.classList.contains("qa-toast-out")).toBe(true);
    advance(EXIT_MS);
    expect(q(".qa-toast-reply")).toBeNull();
  });

  it("restarts the hold when the reply's text grows", () => {
    const { q, update, advance } = setup({ chat: asked });
    advance(replyHoldMs(REPLY) - 100);
    const longer = `${REPLY} Want me to draft a new one?`;
    update((s) => ({ app: { ...s.app, chat: [asked[0]!, { ...asked[1]!, text: longer } as ChatEntry] } }));
    advance(replyHoldMs(longer) - 1);
    expect(q(".qa-toast-ai")?.textContent).toBe(longer);
    expect(q(".qa-toast-ai")?.classList.contains("qa-toast-in")).toBe(true);
  });

  it("retires the reply as soon as the user speaks again", () => {
    const { q, update } = setup({ chat: asked });
    update((s) => ({
      app: { ...s.app, chat: [...s.app.chat, { kind: "user_message", id: "u2", at: "t", text: "Next." }] },
    }));
    expect(q(".qa-toast-reply")).toBeNull();
  });

  it("keeps an error up until the user speaks again", () => {
    const { q, update, advance } = setup({
      chat: [...asked, { kind: "error", id: "x1", at: "t", message: "Microphone disconnected" }],
    });
    advance(10 * 60_000);
    expect(q(".qa-toast-error")?.textContent).toBe("Microphone disconnected");
    expect(q(".qa-toast-error")?.getAttribute("role")).toBe("alert");

    update((s) => ({
      app: { ...s.app, chat: [...s.app.chat, { kind: "user_message", id: "u2", at: "t", text: "Hello?" }] },
    }));
    expect(q(".qa-toast-error")).toBeNull();
  });

  it("does not pop up a reply the user already saw on the chat panel", () => {
    const { q, update } = setup({ chat: asked, activePanel: "chat" });
    update((s) => ({ app: { ...s.app, activePanel: "document" } }));
    expect(q(".qa-toast-reply")).toBeNull();
  });

  it("shows what is being heard, then that the turn is working", () => {
    const { q, update } = setup({ chat: [] });
    expect(q(".qa-voice-toast")).toBeNull();

    update({ interimTranscript: "show me the" });
    expect(q(".qa-toast-heard")?.textContent).toBe("Heard: show me the");

    update({ interimTranscript: "", workingAnchorId: "u1" });
    expect(q(".qa-toast-heard")).toBeNull();
    expect(q(".qa-toast-working")?.textContent).toBe("Working…");

    update({ workingAnchorId: null });
    expect(q(".qa-voice-toast")).toBeNull();
  });

  it("shows only the tail of a long interim transcript", () => {
    const { q, update } = setup({ chat: [] });
    update({ interimTranscript: `${"a".repeat(200)} latest words` });
    const text = q(".qa-toast-heard")!.textContent!;
    expect(text.startsWith("Heard: …")).toBe(true);
    expect(text.endsWith("latest words")).toBe(true);
    expect(text.length).toBe("Heard: …".length + 120);
  });
});
