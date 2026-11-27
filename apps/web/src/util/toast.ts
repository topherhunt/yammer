import type { ChatEntry } from "@yammer/shared";

// Timing and selection for the phone voice toast (components/VoiceToast.tsx).

export type ToastEntry = Extract<ChatEntry, { kind: "ai_message" | "error" }>;

const HOLD_BASE_MS = 4000;
const HOLD_PER_WORD_MS = 250; // ~240 words per minute
/** Keep in sync with the qa-toast-out animation duration in index.css. */
export const EXIT_MS = 300;
const SCROLL_LEAD_MS = 3000;
const SCROLL_TAIL_MS = 2000;

/** The newest AI reply or error since the user last spoke, or null. Once they speak
 * again, the reply has had its chance to be read. */
export function latestReply(chat: ChatEntry[]): ToastEntry | null {
  for (let i = chat.length - 1; i >= 0; i--) {
    const e = chat[i]!;
    if (e.kind === "user_message") return null;
    if (e.kind === "ai_message" || e.kind === "error") return e;
  }
  return null;
}

/** How long a finished reply stays up: long enough to read it without a tap. */
export function replyHoldMs(text: string): number {
  const words = text.split(/\s+/).filter(Boolean).length;
  return HOLD_BASE_MS + words * HOLD_PER_WORD_MS;
}

/** Scroll offset for a reply taller than the toast, `elapsedMs` into its hold: still
 * for a lead-in, then a constant-speed scroll that reaches the end before the hold
 * does. */
export function teleprompterTop(elapsedMs: number, holdMs: number, overflowPx: number): number {
  // A short reply can overflow a tiny screen; its span may be zero or negative.
  const span = Math.max(holdMs - SCROLL_LEAD_MS - SCROLL_TAIL_MS, 1);
  const progress = Math.min(Math.max((elapsedMs - SCROLL_LEAD_MS) / span, 0), 1);
  return Math.round(progress * overflowPx);
}
