import type { SttProvider } from "@yammer/shared";
import type {
  SttClientMessage,
  SttCloseReason,
  SttLatency,
  SttServerMessage,
} from "@yammer/shared";
import type { MicCapture, VadDetector } from "../voice/interfaces";

// The WebSocket-backed SttProvider. It opens /api/stt, speaks the shared wire
// protocol (packages/shared/src/stt.ts), and streams mic audio as binary frames
// -- gated by the VAD so pure silence is never streamed or charged. Interim and
// final transcripts surface through the SttProvider callbacks; `onFinalDetailed`
// additionally carries the audio-seconds the frozen interface can't.
//
// The mic (getUserMedia + audio graph), the VAD model, and the raw WebSocket are
// all injected behind interfaces, so this whole client is unit-tested with fakes
// and never touches real hardware or a real socket.

/** The minimal WebSocket surface we use, so tests can supply a fake. */
export interface WebSocketLike {
  binaryType: string;
  readyState: number;
  send(data: string | ArrayBufferLike | ArrayBufferView): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
  onclose: (() => void) | null;
}

export const WS_OPEN = 1;

/** What a non-routine server close tells the user (a reconnect notice follows). */
const CLOSE_MESSAGES: Record<Exclude<SttCloseReason, "idle_timeout" | "max_duration">, string> = {
  done: "Speech recognition ended the session.",
  byte_budget: "This listening session used up its audio allowance.",
  unauthenticated: "Speech recognition couldn't confirm you're signed in. Reloading the page should fix it.",
  spend_cap: "Today's AI spend limit is used up, so listening is off. It resets at midnight UTC.",
  server_error: "Speech recognition hit a problem on the server.",
};

export interface WsSttOptions {
  socketFactory: () => WebSocketLike;
  mic: MicCapture;
  vad: VadDetector;
  latency?: SttLatency;
  /** The frozen SttProvider has no error channel; surface protocol/socket errors
   * here (the store already funnels these into the chat log). */
  onError?: (message: string) => void;
  /** Cap on frames buffered before the server signals `ready`, so a slow upstream
   * can't grow memory without bound. Oldest frames drop past the cap. */
  maxPrebufferFrames?: number;
  /** Bounded auto-reconnect on an UNEXPECTED socket drop. Cap on retries before
   * we give up and surface a persistent error (default 5). An intentional stop()
   * never reconnects. */
  maxReconnectAttempts?: number;
  /** Backoff before the Nth (0-based) reconnect attempt, in ms. Default is a
   * bounded exponential; overridable so tests can drop the wait. */
  reconnectDelayMs?: (attempt: number) => number;
  /** Submit an utterance whose transcript hasn't grown for this long, even though
   * the VAD still hears speech (quiet background chatter can hold it open). Default 5000. */
  wordStallMs?: number;
}

export class WsSttClient implements SttProvider {
  private socket: WebSocketLike | null = null;
  private ready = false;
  private speaking = false;
  /** Samples streamed upstream since the last commit. OpenAI rejects a commit of
   * under ~100 ms of audio, so end-of-speech only commits once enough was sent. */
  private sentSamplesSinceCommit = 0;
  /** The latest ACCUMULATED interim transcript (the bridge sends running text, not
   * fragments). By end-of-speech every delta has arrived, so this IS the full
   * utterance -- we submit it immediately rather than waiting ~500ms for the
   * upstream's `completed`, which is the biggest removable slice of send latency. */
  private latestInterim = "";
  /** Drop the one real `final` that follows an interim-based submit (it would
   * otherwise submit the same utterance twice). */
  private suppressNextFinal = false;
  /** Frames captured before `ready`; flushed once the upstream is OPEN so the
   * leading edge of an utterance is not lost (and early frames don't tear the
   * connection down -- see plan.md voice security backlog). */
  private prebuffer: Int16Array[] = [];

  private interimCbs: Array<(text: string) => void> = [];
  private finalCbs: Array<(text: string) => void> = [];
  private finalDetailedCbs: Array<(text: string, seconds: number) => void> = [];
  private vadCbs: Array<(speaking: boolean) => void> = [];

  private readonly maxPrebufferFrames: number;

  /** True once stop() was called intentionally -- suppresses auto-reconnect. A
   * fresh start() clears it. */
  private stopping = false;
  private readonly maxReconnectAttempts: number;
  private readonly reconnectDelayMs: (attempt: number) => number;
  private reconnectAttempts = 0;
  /** The server refused the session for a reason a reconnect can't fix (spend_cap). */
  private refused = false;
  private reconnectHandle: ReturnType<typeof setTimeout> | null = null;
  /** The server announced a routine close (a silent stretch hit its idle timeout,
   * or the session hit its max duration): the coming socket close is not a drop. */
  private recycled = false;
  /** Recycled and waiting: the next speech start reconnects, and its leading edge
   * waits in the prebuffer meanwhile. */
  private dormant = false;
  /** Speech ended before the (re)connection was ready: commit once it is. */
  private commitWhenReady = false;
  private readonly wordStallMs: number;
  private wordStallHandle: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly opts: WsSttOptions) {
    // ~4s of 128-sample worklet frames at 24 kHz: enough to cover a reconnect's
    // upstream handshake without clipping the speech that triggered it.
    this.maxPrebufferFrames = opts.maxPrebufferFrames ?? 800;
    this.maxReconnectAttempts = opts.maxReconnectAttempts ?? 5;
    this.reconnectDelayMs =
      opts.reconnectDelayMs ?? ((attempt) => Math.min(8000, 250 * 2 ** attempt));
    this.wordStallMs = opts.wordStallMs ?? 5000;
    opts.mic.onFrame((frame) => this.onMicFrame(frame));
    opts.vad.onSpeechStart(() => {
      this.speaking = true;
      this.emitVad(true);
      if (this.dormant) {
        this.dormant = false;
        this.keepPreRoll();
        this.openSocket();
      }
    });
    opts.vad.onSpeechEnd(() => {
      this.speaking = false;
      this.emitVad(false);
      // End-of-speech: commit the utterance (so the upstream closes + bills it) AND
      // submit its transcript from the interim we already have, without waiting for
      // the upstream's slower `completed` event.
      this.finalizeUtterance();
    });
  }

  /** Open the STT session and confirm capture. The socket + audio graph come up;
   * the returned promise resolves only once mic + VAD capture is CONFIRMED and
   * rejects if getUserMedia/permission is denied -- so the caller never enters a
   * lying "listening" state before the mic is actually live. */
  start(): Promise<void> {
    if (this.socket) return Promise.resolve(); // already streaming
    this.stopping = false;
    this.ready = false;
    this.speaking = false;
    this.sentSamplesSinceCommit = 0;
    this.latestInterim = "";
    this.suppressNextFinal = false;
    this.prebuffer = [];
    this.reconnectAttempts = 0;
    this.refused = false;
    this.recycled = false;
    this.dormant = false;
    this.commitWhenReady = false;

    this.openSocket();

    // Confirm capture before reporting success. A denial tears the half-open
    // session down and propagates, rather than leaving a dead mic that still
    // says "Listening".
    return Promise.all([this.opts.mic.start(), this.opts.vad.start()])
      .then(() => undefined)
      .catch((err) => {
        this.stop();
        throw new Error(`Microphone capture failed: ${errMessage(err)}`);
      });
  }

  /** Open (or re-open) the raw socket and wire its lifecycle. Reused by start()
   * and by the auto-reconnect path, so a reconnect re-sends the `start` control
   * message (via onopen) and resumes streaming without touching the mic/VAD,
   * which stay running across a drop. */
  private openSocket(): void {
    const socket = this.opts.socketFactory();
    socket.binaryType = "arraybuffer";
    this.socket = socket;

    socket.onopen = () => {
      const start: SttClientMessage = {
        type: "start",
        sampleRate: this.opts.mic.sampleRate,
        ...(this.opts.latency ? { latency: this.opts.latency } : {}),
      };
      socket.send(JSON.stringify(start));
    };
    // Events from a socket we already replaced or dropped are stale: ignore them.
    socket.onmessage = (ev) => {
      if (this.socket === socket) this.onServerMessage(ev.data);
    };
    // An error or close funnels to handleDrop once: the first nulls this.socket,
    // which makes its pair stale.
    socket.onerror = () => {
      if (this.socket === socket) this.handleDrop();
    };
    socket.onclose = () => {
      if (this.socket === socket) this.handleDrop();
    };
  }

  /** The socket closed without stop(). A routine recycle goes dormant quietly (or
   * reconnects at once if speech is underway); anything else is a real drop:
   * surface it and schedule a bounded, backed-off reconnect, then give up with a
   * persistent error once retries are exhausted. */
  private handleDrop(): void {
    this.clearWordStall();
    this.socket = null;
    this.ready = false;
    this.commitWhenReady = false;
    this.sentSamplesSinceCommit = 0; // the next socket is a fresh upstream session
    if (this.stopping || this.refused) return; // intentional stop or refusal -- never reconnect

    if (this.recycled) {
      this.recycled = false;
      if (this.speaking) this.openSocket();
      else this.dormant = true;
      return;
    }

    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.opts.onError?.(
        "Lost the connection and couldn't get it back. Tap the mic to start listening again.",
      );
      return;
    }

    const attempt = this.reconnectAttempts;
    this.reconnectAttempts += 1;
    this.opts.onError?.("Lost the connection for a moment -- reconnecting…");
    this.reconnectHandle = setTimeout(() => {
      this.reconnectHandle = null;
      if (this.stopping || this.socket) return;
      this.openSocket(); // mic/VAD still running; frames re-buffer until `ready`
    }, this.reconnectDelayMs(attempt));
  }

  stop(): void {
    const socket = this.socket;
    this.stopping = true;
    this.dormant = false;
    if (this.reconnectHandle !== null) {
      clearTimeout(this.reconnectHandle);
      this.reconnectHandle = null;
    }
    this.clearWordStall();
    this.opts.mic.stop();
    this.opts.vad.stop();
    this.speaking = false;
    this.prebuffer = [];
    if (socket) {
      if (socket.readyState === WS_OPEN) {
        const stop: SttClientMessage = { type: "stop" };
        socket.send(JSON.stringify(stop));
      }
      socket.close();
    }
    this.socket = null;
    this.ready = false;
  }

  onInterim(cb: (text: string) => void): void {
    this.interimCbs.push(cb);
  }
  onFinal(cb: (text: string) => void): void {
    this.finalCbs.push(cb);
  }
  /** Beyond SttProvider: the final transcript with its audio-seconds. */
  onFinalDetailed(cb: (text: string, seconds: number) => void): void {
    this.finalDetailedCbs.push(cb);
  }
  onVad(cb: (speaking: boolean) => void): void {
    this.vadCbs.push(cb);
  }

  private onMicFrame(frame: Int16Array): void {
    if (!this.ready) {
      // Buffer the leading edge; drop oldest past the cap.
      this.prebuffer.push(frame);
      if (this.prebuffer.length > this.maxPrebufferFrames) this.prebuffer.shift();
      return;
    }
    // Once streaming, only forward audio while the VAD reports speech, so pure
    // silence is never streamed or billed.
    if (this.speaking) this.sendFrame(frame);
  }

  private sendFrame(frame: Int16Array): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== WS_OPEN) return;
    // Send the exact bytes of this frame (never the whole shared backing buffer).
    socket.send(
      frame.buffer.slice(
        frame.byteOffset,
        frame.byteOffset + frame.byteLength,
      ),
    );
    this.sentSamplesSinceCommit += frame.length;
  }

  /** On end-of-speech (or a word stall): commit the utterance to the upstream (so it closes + bills
   * the segment) and IMMEDIATELY submit its transcript from the accumulated interim,
   * rather than waiting for the upstream's `completed`. Guarded: a segment under
   * ~120 ms of audio is a fleeting VAD blip -- neither committed nor submitted. */
  private finalizeUtterance(): void {
    this.clearWordStall();
    const socket = this.socket;
    if (!socket) return;
    if (socket.readyState !== WS_OPEN || !this.ready) {
      this.commitWhenReady = true; // the utterance is still in the prebuffer
      return;
    }
    const minSamples = this.opts.mic.sampleRate * 0.12;
    if (this.sentSamplesSinceCommit < minSamples) return;

    // Audio-seconds for the spend meter, measured client-side (the interim carries
    // no duration). Read before the commit resets the counter.
    const seconds = this.sentSamplesSinceCommit / this.opts.mic.sampleRate;
    this.sentSamplesSinceCommit = 0;
    socket.send(JSON.stringify({ type: "commit" } satisfies SttClientMessage));

    const text = this.latestInterim.trim();
    this.latestInterim = "";
    if (!text) return; // no transcript yet -- fall back to the upstream's final
    // Submit now; drop the redundant `completed` that will arrive ~500ms later.
    this.suppressNextFinal = true;
    for (const cb of this.finalCbs) cb(text);
    for (const cb of this.finalDetailedCbs) cb(text, seconds);
  }

  private onServerMessage(data: unknown): void {
    if (typeof data !== "string") return; // transcripts/control are JSON text
    let msg: SttServerMessage;
    try {
      msg = JSON.parse(data) as SttServerMessage;
    } catch {
      this.opts.onError?.("Malformed STT server message");
      return;
    }
    switch (msg.type) {
      case "ready":
        this.ready = true;
        // A confirmed (re)connection refreshes the retry budget, so a later drop
        // gets the full reconnect allowance again.
        this.reconnectAttempts = 0;
        this.flushPrebuffer();
        if (this.commitWhenReady) {
          this.commitWhenReady = false;
          // Still speaking means a new utterance began; its own end commits both.
          if (!this.speaking) this.finalizeUtterance();
        }
        break;
      case "interim":
        // The bridge sends the running (accumulated) transcript; keep the latest so
        // end-of-speech can submit it without awaiting `completed`.
        if (msg.text !== this.latestInterim && this.speaking) this.armWordStall();
        this.latestInterim = msg.text;
        for (const cb of this.interimCbs) cb(msg.text);
        break;
      case "final":
        if (this.suppressNextFinal) {
          // Already submitted from the interim -- drop the redundant authoritative
          // final (the upstream still emits it for its own bookkeeping).
          this.suppressNextFinal = false;
          this.latestInterim = "";
          break;
        }
        this.latestInterim = "";
        for (const cb of this.finalCbs) cb(msg.text);
        for (const cb of this.finalDetailedCbs) cb(msg.text, msg.seconds);
        break;
      case "error":
        this.opts.onError?.(msg.message);
        break;
      case "closed":
        if (msg.reason === "idle_timeout" || msg.reason === "max_duration") {
          this.recycled = true;
        } else {
          if (msg.reason === "spend_cap") this.refused = true;
          this.opts.onError?.(CLOSE_MESSAGES[msg.reason]);
        }
        break;
    }
  }

  /** Drop all but the last second of buffered audio: the dormant stretch before it
   * is silence, which would only be billed (and invite hallucinated words). */
  private keepPreRoll(): void {
    let samples = 0;
    let i = this.prebuffer.length;
    while (i > 0 && samples < this.opts.mic.sampleRate) samples += this.prebuffer[--i]!.length;
    this.prebuffer = this.prebuffer.slice(i);
  }

  private flushPrebuffer(): void {
    for (const frame of this.prebuffer) this.sendFrame(frame);
    this.prebuffer = [];
  }

  /** (Re)start the countdown to submitting the utterance as is: each new word restarts it. */
  private armWordStall(): void {
    this.clearWordStall();
    this.wordStallHandle = setTimeout(() => {
      this.wordStallHandle = null;
      if (this.speaking) this.finalizeUtterance();
    }, this.wordStallMs);
  }

  private clearWordStall(): void {
    if (this.wordStallHandle === null) return;
    clearTimeout(this.wordStallHandle);
    this.wordStallHandle = null;
  }

  private emitVad(speaking: boolean): void {
    for (const cb of this.vadCbs) cb(speaking);
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
