import { useEffect, useRef, useState } from "react";
import { cx } from "../util/cx";
import { useAppStore } from "../store/context";
import { EXIT_MS, latestReply, replyHoldMs, teleprompterTop } from "../util/toast";

// Phone-only overlay on the document panel, where the chat is hidden: the newest AI
// reply or error rises from the bottom, above a status pill ("Heard: ..." while the
// user speaks, "Working..." while a turn runs). A reply holds for a length-scaled
// time once the turn settles, scrolling itself if it overflows, then sinks away. An
// error holds until the user speaks again. Hands-free: nothing here needs a tap.

const INTERIM_TAIL_CHARS = 120;

export function VoiceToast() {
  const chat = useAppStore((s) => s.app.chat);
  const onDocument = useAppStore((s) => s.app.activePanel === "document");
  const interim = useAppStore((s) => s.interimTranscript);
  const busy = useAppStore((s) => s.workingAnchorId !== null || s.researching);
  const [dismissedId, setDismissedId] = useState<string | null>(null);
  const [leavingId, setLeavingId] = useState<string | null>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);

  const reply = latestReply(chat);
  const replyId = reply ? reply.id : null;
  const text = reply ? (reply.kind === "ai_message" ? reply.text : reply.message) : "";
  const showing = onDocument && reply !== null && reply.id !== dismissedId;
  const leaving = showing && leavingId === replyId;
  // A settled AI reply counts down; an error, or a reply still streaming, does not.
  const holding = showing && !busy && !leaving && reply.kind === "ai_message";

  // The chat panel shows every reply in full, so one that arrives there is read.
  useEffect(() => {
    if (!onDocument && replyId) setDismissedId(replyId);
  }, [onDocument, replyId]);

  useEffect(() => {
    if (!holding) return;
    const timer = setTimeout(() => setLeavingId(replyId), replyHoldMs(text));
    return () => clearTimeout(timer);
  }, [holding, replyId, text]);

  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => setDismissedId(replyId), EXIT_MS);
    return () => clearTimeout(timer);
  }, [leaving, replyId]);

  useEffect(() => {
    const el = bubbleRef.current;
    if (!holding || !el) return;
    const overflow = el.scrollHeight - el.clientHeight;
    if (overflow <= 0) return;
    const hold = replyHoldMs(text);
    const start = performance.now();
    let frame = requestAnimationFrame(function step(now: number) {
      el.scrollTo({ top: teleprompterTop(now - start, hold, overflow), behavior: "instant" });
      if (now - start < hold) frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [holding, text]);

  const status = interim
    ? `Heard: ${interim.length > INTERIM_TAIL_CHARS ? `…${interim.slice(-INTERIM_TAIL_CHARS)}` : interim}`
    : busy
      ? "Working…"
      : null;

  if (!onDocument || (!showing && !status)) return null;

  return (
    <div className="qa-voice-toast pointer-events-none fixed inset-x-0 bottom-0 z-[60] flex flex-col items-start gap-2 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:hidden">
      {showing && (
        <div
          key={reply.id}
          ref={bubbleRef}
          role={reply.kind === "error" ? "alert" : undefined}
          className={cx(
            "qa-toast-reply pointer-events-auto max-h-[50vh] max-w-[85%] overflow-y-auto whitespace-pre-line rounded-lg px-3 py-2 text-sm shadow-lg",
            reply.kind === "error"
              ? "qa-toast-error bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-300"
              : "qa-toast-ai bg-gray-100 text-gray-800 dark:bg-slate-700 dark:text-slate-100",
            leaving ? "qa-toast-out" : "qa-toast-in",
          )}
        >
          {text}
        </div>
      )}
      {status && (
        <div
          className={cx(
            "qa-toast-status flex max-w-full items-center gap-2 rounded-2xl bg-gray-900/80 px-3 py-1 text-xs text-white shadow dark:bg-slate-700/90",
            interim ? "qa-toast-heard" : "qa-toast-working",
          )}
        >
          {!interim && <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-blue-400" />}
          <span className="min-w-0">{status}</span>
        </div>
      )}
    </div>
  );
}
