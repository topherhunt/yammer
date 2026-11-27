import { cx } from "../util/cx";
import { useAppStore, useStoreApi } from "../store/context";

// The round mic toggle: red while listening, grows and glows with the mic level,
// pulses while the VAD hears speech, and spins a radial while an utterance is sent.
// `className` sets its size, font size, and qa hook.

export function MicButton({ className }: { className: string }) {
  const api = useStoreApi();
  const listening = useAppStore((s) => s.app.listening);
  const vad = useAppStore((s) => s.vadActive);
  const phase = useAppStore((s) => s.sttPhase);
  const micLevel = useAppStore((s) => s.micLevel);
  const listeningPhase = useAppStore((s) => s.listeningPhase);
  const backgrounded = useAppStore((s) => s.micBackgrounded);

  // Backgrounded: capture is suspended until the tab returns, so it shows inactive.
  const isListening = listening === "listening" && !backgrounded;
  const busy = phase === "sending" || listeningPhase === "finalizing";

  return (
    <button
      type="button"
      // Soft pause (not hard mute) so the wake word keeps a hands-free resume.
      onClick={() => api.getState().dispatch({ type: "set_listening", state: isListening ? "paused" : "listening" })}
      aria-pressed={isListening}
      aria-label="Toggle microphone"
      style={
        isListening
          ? {
              transform: `scale(${(1 + micLevel * 0.4).toFixed(3)})`,
              filter: `brightness(${(1 + micLevel * 0.5).toFixed(3)})`,
            }
          : undefined
      }
      className={cx(
        "btn relative grid shrink-0 place-items-center rounded-full text-white",
        "transition-transform duration-75 ease-out will-change-transform",
        isListening ? "bg-red-500" : "bg-gray-400 dark:bg-slate-600",
        isListening && vad && "qa-mic-pulsing",
        className,
      )}
    >
      <span aria-hidden>{isListening ? "●" : "○"}</span>
      {busy && <span className="qa-radial" aria-label="Working" />}
    </button>
  );
}
