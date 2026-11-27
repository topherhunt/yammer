import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { cx } from "../util/cx";
import { useAppStore } from "../store/context";
import { EXIT_MS, FADE_AFTER_TYPED_MS, GLIDE_PX_PER_SEC, REVEAL_MS_PER_CHAR, toastFor } from "../util/toast";

// Phone-only overlay on the document panel, where the chat is hidden, above a status
// pill ("Heard: ..." while the user speaks, "Working..." while a turn runs). AI
// replies type out at reading speed into an 8-line ticker that glides up as lines
// fill, and leave 2s after the typing ends and the turn settles. An error shows at
// once and holds until the user speaks again. Hands-free: nothing here needs a tap.

const INTERIM_TAIL_CHARS = 120;

export function VoiceToast() {
  const chat = useAppStore((s) => s.app.chat);
  const onDocument = useAppStore((s) => s.app.activePanel === "document");
  const interim = useAppStore((s) => s.interimTranscript);
  const busy = useAppStore((s) => s.workingAnchorId !== null || s.researching);
  const [seenThroughId, setSeenThroughId] = useState<string | null>(null);
  const [typed, setTyped] = useState({ key: "", chars: 0 });
  // The toast's lastId + length when it began leaving: new text cancels the exit.
  const [leavingStamp, setLeavingStamp] = useState<string | null>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const glide = useRef<{ el: HTMLDivElement | null; top: number; frame: number | null }>({ el: null, top: 0, frame: null });

  const toast = toastFor(chat, seenThroughId);
  const key = toast ? toast.key : null;
  const lastId = toast ? toast.lastId : null;
  const stamp = toast ? `${toast.lastId}:${toast.text.length}` : null;
  const showing = onDocument && toast !== null;
  const chars = !toast ? 0 : toast.kind === "error" ? toast.text.length : typed.key === toast.key ? typed.chars : 0;
  const typedOut = toast !== null && chars >= toast.text.length;
  const leaving = showing && leavingStamp === stamp;
  const fading = showing && typedOut && !busy && !leaving && toast.kind === "reply";

  // The chat panel shows every reply in full, so one that arrives there is read.
  useEffect(() => {
    if (!onDocument && lastId) setSeenThroughId(lastId);
  }, [onDocument, lastId]);

  useEffect(() => {
    if (!showing || typedOut || !key) return;
    const timer = setTimeout(() => setTyped({ key, chars: chars + 1 }), REVEAL_MS_PER_CHAR);
    return () => clearTimeout(timer);
  }, [showing, typedOut, key, chars]);

  useEffect(() => {
    if (!fading) return;
    const timer = setTimeout(() => setLeavingStamp(stamp), FADE_AFTER_TYPED_MS);
    return () => clearTimeout(timer);
  }, [fading, stamp]);

  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => setSeenThroughId(lastId), EXIT_MS);
    return () => clearTimeout(timer);
  }, [leaving, lastId]);

  // Glide the ticker up at a constant speed until the newest line is in view. The
  // position lives in a ref because scrollTop rounds, which would stall sub-pixel steps.
  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    if (glide.current.el !== el) glide.current = { el, top: 0, frame: null };
    const g = glide.current;
    if (g.frame !== null || g.top >= el.scrollHeight - el.clientHeight) return;
    let last = performance.now();
    g.frame = requestAnimationFrame(function step(now) {
      const target = el.scrollHeight - el.clientHeight;
      g.top = Math.min(target, g.top + (GLIDE_PX_PER_SEC * Math.max(now - last, 0)) / 1000);
      last = now;
      el.scrollTo({ top: g.top, behavior: "instant" });
      g.frame = g.top < target ? requestAnimationFrame(step) : null;
    });
  }, [key, chars]);

  useEffect(
    () => () => {
      const { frame } = glide.current;
      if (frame !== null) cancelAnimationFrame(frame);
    },
    [],
  );

  const status = interim
    ? `Heard: ${interim.length > INTERIM_TAIL_CHARS ? `…${interim.slice(-INTERIM_TAIL_CHARS)}` : interim}`
    : busy
      ? "Working…"
      : null;

  if (!onDocument || (!showing && !status)) return null;

  return (
    <div className="qa-voice-toast pointer-events-none fixed inset-x-0 bottom-0 z-[60] flex flex-col items-start gap-2 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pr-10 md:hidden">
      {showing && (
        <div
          key={toast.key}
          role={toast.kind === "error" ? "alert" : undefined}
          className={cx(
            "qa-toast-reply max-w-[85%] rounded-lg px-3 py-2 text-sm shadow-lg",
            toast.kind === "error"
              ? "qa-toast-error bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-300"
              : "qa-toast-ai bg-gray-100 text-gray-800 dark:bg-slate-700 dark:text-slate-100",
            leaving ? "qa-toast-out" : "qa-toast-in",
          )}
        >
          {/* Zero-height copy of the finished text: sizes the bubble's width up front. */}
          <div aria-hidden className="invisible h-0 overflow-hidden whitespace-pre-line">
            {toast.text}
          </div>
          <div ref={scrollerRef} className="max-h-40 overflow-hidden whitespace-pre-line">
            <span className="qa-toast-text">{toast.text.slice(0, chars)}</span>
            {/* The rest of the word being typed, laid out unseen so it never jumps lines. */}
            <span aria-hidden className="invisible">
              {toast.text.slice(chars).match(/^\S*/)![0]}
            </span>
          </div>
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
