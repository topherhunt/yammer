import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "@testing-library/react";
import type { ChatEntry } from "@yammer/shared";
import { VoiceToast } from "./VoiceToast";
import { renderWithStore } from "../test/render";
import { EXIT_MS, FADE_AFTER_TYPED_MS, REVEAL_MS_PER_CHAR } from "../util/toast";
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
  // Each character is its own timer, scheduled once the previous one renders.
  const typeChars = (n: number) => {
    for (let i = 0; i < n; i++) advance(REVEAL_MS_PER_CHAR);
  };
  const shown = () => q(".qa-toast-text")?.textContent;
  const add = (entry: ChatEntry) => update((s) => ({ app: { ...s.app, chat: [...s.app.chat, entry] } }));
  return { ...harness, q, update, advance, typeChars, shown, add };
}

describe("VoiceToast", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("types the latest AI reply out at reading speed over the document panel", () => {
    const { typeChars, shown } = setup({ chat: asked });
    expect(shown()).toBe("");
    typeChars(11);
    expect(shown()).toBe("The opening");
    typeChars(REPLY.length - 11);
    expect(shown()).toBe(REPLY);
  });

  it("renders nothing while the chat panel is showing", () => {
    const { container } = setup({ chat: asked, activePanel: "chat" });
    expect(container.querySelector(".qa-voice-toast")).toBeNull();
  });

  it("leaves 2s after the typing ends, once the turn has settled", () => {
    const { q, update, advance, typeChars } = setup({ chat: asked });
    update({ workingAnchorId: "u1" });
    typeChars(REPLY.length);
    advance(60_000);
    expect(q(".qa-toast-ai")).not.toBeNull();

    update({ workingAnchorId: null });
    advance(FADE_AFTER_TYPED_MS - 1);
    expect(q(".qa-toast-ai")?.classList.contains("qa-toast-in")).toBe(true);
    advance(1);
    expect(q(".qa-toast-ai")?.classList.contains("qa-toast-out")).toBe(true);
    advance(EXIT_MS);
    expect(q(".qa-toast-reply")).toBeNull();
  });

  it("types a second reply into the same ticker and waits for it before leaving", () => {
    const { q, advance, typeChars, shown, add } = setup({ chat: asked });
    typeChars(REPLY.length);
    advance(FADE_AFTER_TYPED_MS - 100);
    add({ kind: "ai_message", id: "a2", at: "t", text: "More." });
    expect(shown()).toBe(REPLY);

    typeChars("\n\nMore.".length);
    expect(shown()).toBe(`${REPLY}\n\nMore.`);
    advance(FADE_AFTER_TYPED_MS - 1);
    expect(q(".qa-toast-ai")?.classList.contains("qa-toast-in")).toBe(true);
  });

  it("shows only the new reply when one arrives after the last has left", () => {
    const { q, advance, typeChars, shown, add } = setup({ chat: asked });
    typeChars(REPLY.length);
    advance(FADE_AFTER_TYPED_MS);
    advance(EXIT_MS);
    expect(q(".qa-toast-reply")).toBeNull();

    add({ kind: "ai_message", id: "a2", at: "t", text: "Research done." });
    typeChars("Research done.".length);
    expect(shown()).toBe("Research done.");
  });

  it("retires the reply as soon as the user speaks again", () => {
    const { q, add } = setup({ chat: asked });
    add({ kind: "user_message", id: "u2", at: "t", text: "Next." });
    expect(q(".qa-toast-reply")).toBeNull();
  });

  it("shows an error in full at once and keeps it up until the user speaks again", () => {
    const { q, advance, shown, add } = setup({
      chat: [...asked, { kind: "error", id: "x1", at: "t", message: "Microphone disconnected" }],
    });
    expect(shown()).toBe("Microphone disconnected");
    advance(10 * 60_000);
    expect(q(".qa-toast-error .qa-toast-text")?.textContent).toBe("Microphone disconnected");
    expect(q(".qa-toast-error")?.getAttribute("role")).toBe("alert");

    add({ kind: "user_message", id: "u2", at: "t", text: "Hello?" });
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
