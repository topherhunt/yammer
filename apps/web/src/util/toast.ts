import type { ChatEntry } from "@yammer/shared";

// Selection and timing for the phone voice toast (components/VoiceToast.tsx).

/** ~33 characters a second, about 350 words a minute. */
export const REVEAL_MS_PER_CHAR = 30;
/** How long a fully typed reply stays up before it leaves. */
export const FADE_AFTER_TYPED_MS = 2000;
/** Keep in sync with the qa-toast-out animation duration in index.css. */
export const EXIT_MS = 300;
/** Constant speed of the ticker's upward glide as new lines are typed. */
export const GLIDE_PX_PER_SEC = 40;

export interface Toast {
  kind: "reply" | "error";
  /** Stable while the toast grows: its first entry's id. */
  key: string;
  /** Its newest entry's id: once dismissed, only entries after this one show. */
  lastId: string;
  text: string;
}

/** What the toast shows: the newest error, or else every AI reply, joined, since the
 * user last spoke and since `seenThroughId`. Null when there is nothing new. */
export function toastFor(chat: ChatEntry[], seenThroughId: string | null): Toast | null {
  let start = 0;
  for (let i = chat.length - 1; i >= 0; i--) {
    const e = chat[i]!;
    if (e.kind === "user_message" || e.id === seenThroughId) {
      start = i + 1;
      break;
    }
  }
  const fresh = chat.slice(start);
  const notes = fresh.filter((e) => e.kind === "ai_message" || e.kind === "error");
  const newest = notes[notes.length - 1];
  if (!newest) return null;
  if (newest.kind === "error") return { kind: "error", key: newest.id, lastId: newest.id, text: newest.message };
  const replies = fresh.filter((e): e is Extract<ChatEntry, { kind: "ai_message" }> => e.kind === "ai_message");
  return {
    kind: "reply",
    key: replies[0]!.id,
    lastId: newest.id,
    text: replies.map((r) => r.text).join("\n\n"),
  };
}
