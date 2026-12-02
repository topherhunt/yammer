import { createStore } from "zustand/vanilla";
import type { StoreApi } from "zustand/vanilla";
import type {
  Action,
  AppState,
  Author,
  Effect,
  ListeningState,
  LlmResponse,
  ScrollState,
  Settings,
  SfxSound,
  SttProvider,
  TurnOutcome,
  Usage,
  Version,
} from "@yammer/shared";
import type { Sfx } from "../voice/interfaces";
import { CONTINUE_CUE, initialState, READ_VERSION_CONTINUE_CUE } from "@yammer/shared";
import {
  applyAction,
  applyTurn,
  assembleContext,
  commonChatPrefix,
  parseAction,
  parseLlmResponse,
  withTitleHeading,
} from "@yammer/core";
import type { Ctx, DailySpend, ReduceResult } from "@yammer/core";
import { ApiError, type ApiClient, type PersistUndo } from "../api/client";
import { copyToClipboard, downloadFile, playSfx, reloadPage } from "./browser-effects";
import { reportClientDebug } from "../util/debug";
import { userClock } from "../util/clock";

// The Zustand store is the edge: it holds AppState, drives the pure reducer with
// validated actions, and carries out the Effect[] the reducer returns (persist,
// load, scroll, clipboard, download, SFX). The UI is a pure function
// of `app`. Voice/LLM/network are injected (ApiClient, SttProvider) so the whole
// store is testable with mocks and never touches a real API.

export type SttPhase = "idle" | "finalizing" | "sending";

/** A turn (request + valid response) gets this many attempts before we give up and
 * surface an error -- covers a transient upstream 502 and the occasional unusable
 * model response, both of which usually succeed on a retry. */
const MAX_TURN_ATTEMPTS = 3;
/** Linear backoff base between turn retries (multiplied by the attempt number). */
const TURN_RETRY_DELAY_MS = 400;
/** Why the model runs again without the user speaking, and what it is told. */
type FollowUpReason = "read_version" | "continue";
const FOLLOW_UP_CUES: Record<FollowUpReason, string> = {
  read_version: READ_VERSION_CONTINUE_CUE,
  continue: CONTINUE_CUE,
};
/** Follow-up turns one spoken command may chain before the loop stops and says so. */
const MAX_FOLLOW_UPS = 4;
const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** One-shot scroll command forwarded to a panel; the nonce makes repeats fire. */
export interface ScrollCommand {
  target: "document" | "chat" | "dialog";
  direction: "up" | "down";
  amount: "line" | "page" | "end";
  count: number;
  nonce: number;
}

export interface AppStore {
  app: AppState;
  /** Per-document turn usages; the spend meter sums these. Reset on doc switch. */
  usages: Usage[];
  /** The account's spend today against its daily cap (server-computed); null until fetched. */
  dailySpend: DailySpend | null;
  /** True while the mic detects speech (drives the pulse indicator). */
  vadActive: boolean;
  /** Smoothed mic input level, 0..1, updated ~30x/s while listening. Drives the
   * amplitude-reactive size/glow of the mic button so the user can see it hearing
   * them. 0 when not listening. */
  micLevel: number;
  /** Live partial transcript ("what you're saying now"), shown as gray text in the
   * composer until the utterance is submitted as a message. Empty when not
   * mid-utterance. */
  interimTranscript: string;
  /** True while capture is suspended because the tab/window is backgrounded (mode is
   * still "listening", auto-resumes on focus). Drives the grayed-out mic + label. */
  micBackgrounded: boolean;
  /** The id of the LAST user message included in the LLM turn currently in flight,
   * so the view can show a "working" spinner beside it. Messages after it are queued
   * (spoken while the turn ran) and not yet seen by the model. Null when idle. */
  workingAnchorId: string | null;
  sttPhase: SttPhase;
  /** Machine-derived: "finalizing" while an utterance is finalizing or in the
   * pre-send grace window (drives the radial). Distinct from `sttPhase`, which
   * the turn loop owns for the LLM "sending" phase. */
  listeningPhase: "idle" | "finalizing";
  /** Which page shows: the home page (where every page load starts, and where the
   * go_home action returns with the mic released) or the workspace. An edge/session
   * flag, not domain state: the session underneath survives a trip home. */
  screen: "home" | "workspace";
  /** Whether the voice pipeline (the late-bound dynamic import) is wired and ready
   * to accept a start. An early tap before this is true is queued, not lost. */
  voiceReady: boolean;
  lastError: string | null;
  /** A short status shown as a toast on either screen (feedback sending/sent/failed). */
  notice: string | null;
  scrollCommand: ScrollCommand | null;

  /** The home page's enter button: show the workspace and start listening. Must
   * run inside the click, which is the user gesture startMic needs. */
  enterWorkspace: () => void;
  /** Begin listening. Must run inside a user gesture so the mic-permission request
   * is allowed by the browser. If the voice pipeline is not yet ready the tap is
   * queued and runs on ready. */
  startMic: () => void;
  /** Mark the (late-bound) voice pipeline ready; runs any queued tap-to-start. */
  setVoiceReady: (ready: boolean) => void;
  /** Push a voice-pipeline error (STT/mic/reconnect/finalize) into the chat error
   * log so it is shown and announced (role=status/aria-live). The public
   * voice-error channel the voice pipeline routes its failures through. */
  pushVoiceError: (message: string) => void;
  /** Push the voice pipeline's derived indicator signals into the view. */
  setVoiceIndicator: (indicator: {
    vad: boolean;
    finalizing: boolean;
    suspended?: boolean;
  }) => void;
  /** Push the current smoothed mic input level (0..1) into the view. */
  setMicLevel: (level: number) => void;
  /** Push the live partial transcript into the composer (gray preview text). */
  setInterim: (text: string) => void;
  /** Submit typed composer text as a turn (the keyboard path; STT uses the same
   * submitTranscript under the hood). Clears any interim preview. */
  submitComposerText: (text: string) => void;
  /** Apply one action from a UI control (default author "user"). */
  dispatch: (action: Action, author?: Author) => void;
  /** Update one or more settings from the Settings dialog: merge into
   * app.settings (applied immediately -- e.g. theme via useTheme) and persist via
   * the persist_settings effect. Not routed through the reducer/Action protocol
   * because settings are edge/user-preference state, not an LLM-emitted action. */
  updateSettings: (patch: Partial<Settings>) => void;
  /** Apply a validated LLM turn (author "ai") and record its usage. */
  applyResponse: (response: LlmResponse, usage?: Usage) => void;
  /** Send a finished transcript through the turn loop (append user message,
   * call the LLM, validate, apply, record usage). `sttSeconds` is the utterance's
   * audio length, folded into the turn usage server-side for the spend meter. */
  submitTranscript: (text: string, sttSeconds?: number) => Promise<void>;
  setDocumentScroll: (scroll: ScrollState) => void;
  setChatScroll: (scroll: ScrollState) => void;
  /** Live text sync from direct keyboard editing (no version -- a dev
   * convenience; AI/voice edits are the ones that append to history). */
  setDocumentText: (text: string) => void;
  /** Move the insertion cursor from a user click/selection in the editor. Clamped to
   * the current text. This is where the next dictated content goes by default. */
  setCursor: (offset: number) => void;
  /** Fetch the account's spend today from the server (on mount and after each turn). */
  refreshSpend: () => Promise<void>;
  /** End this account's sessions and leave the app, refusing (with a surfaced reason)
   * while a turn is running or an edit is still unsaved. */
  signOut: () => Promise<void>;
  /** Resolves when the serial version-persist queue has drained (or paused on a
   * surfaced error). Primarily a test hook -- persistence is fire-and-await in
   * the background, and this lets callers wait for it deterministically. */
  flushPersistQueue: () => Promise<void>;
}

export interface StoreDeps {
  api: ApiClient;
  stt: SttProvider;
  now?: () => string;
  newId?: () => string;
  /** Groups this page load's turns in the server's turn log. Defaults to a fresh id. */
  sessionId?: string;
  initial?: Partial<AppState>;
  /** Backoff before retrying a failed persist (ms), by 0-based attempt index.
   * Overridable so tests can drop the delays. */
  retryDelayMs?: (attempt: number) => number;
  /** Sound-effect sink for the play_sfx effect. When omitted we fall back to the
   * built-in browser-effects tone (keeps the store usable with no voice wiring). */
  sfx?: Sfx;
  /** Routes the set_listening effect to the voice pipeline's listening machine.
   * When omitted the store just drives the injected SttProvider (Phase 3). */
  onSetListening?: (state: ListeningState) => void;
  /** Confirmed-capture tap-to-start: resolves once the mic is actually live and
   * rejects on a permission denial. When provided, startMic waits for it before
   * entering the listening state (so a denial never shows a lying "Listening").
   * When omitted the store falls back to the optimistic Phase-3 behavior. */
  startCapture?: () => Promise<void>;
  /** Whether the voice pipeline is ready at construction. The real app defers it
   * (false) until the dynamic voice import resolves; tests/mocks default ready. */
  voiceReady?: boolean;
  /** Delay before re-attempting a persist drain that paused on exhausted retries
   * (ms). Overridable so tests can drop the wait. */
  reDrainDelayMs?: number;
  /** Runs after a successful sign-out. Defaults to reloading the page, which lands on the sign-in screen. */
  onSignedOut?: () => void;
  /** Carries out the reload_page effect once everything has saved. Defaults to reloading the page. */
  onReload?: () => void;
  /** The screen a new store starts on. Defaults to the home page. */
  screen?: "home" | "workspace";
}

export function createAppStore(deps: StoreDeps): StoreApi<AppStore> {
  let idCounter = 0;
  // Default to GLOBALLY-UNIQUE ids. A per-session counter (used only when a caller
  // injects its own -- e.g. deterministic tests) reused ids across reloads and
  // collided with prior sessions' documents/versions on the server, desyncing the
  // head and losing work. A forgetful caller must never re-introduce that.
  const newId =
    deps.newId ??
    (() =>
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `id-${++idCounter}-${Math.random().toString(36).slice(2)}`);
  const now = deps.now ?? (() => new Date().toISOString());
  const sessionId = deps.sessionId ?? newId();
  let scrollNonce = 0;
  /** A tap-to-start that arrived before the voice pipeline was ready; run on
   * setVoiceReady(true) so an early tap is never a lost no-op. */
  let queuedStart = false;

  const MAX_PERSIST_TRIES = 3;
  const retryDelayMs = deps.retryDelayMs ?? ((attempt) => 200 * 2 ** attempt);
  const delay = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

  const errMessage = (err: unknown): string =>
    err instanceof Error ? err.message : String(err);

  /** Numeric HTTP status if the error carries one (ApiError does), else undefined. */
  function httpStatus(err: unknown): number | undefined {
    if (typeof err === "object" && err !== null && "status" in err) {
      const s = (err as { status?: unknown }).status;
      if (typeof s === "number") return s;
    }
    return undefined;
  }

  const store = createStore<AppStore>((set, get) => {
    const ctxFor = (author: Author): Ctx => ({ newId, now, author });

    function pushEntry(entry: AppState["chat"][number]): void {
      set((s) => ({ app: { ...s.app, chat: [...s.app.chat, entry] } }));
    }

    /** Surface a failure loudly: an error entry in the chat log + lastError.
     * Nothing in the store should ever swallow a rejection -- a dropped edit is
     * the worst failure for a voice user, so every path funnels through here. */
    function surfaceError(message: string): void {
      pushEntry({ kind: "error", id: newId(), at: now(), message });
      set({ lastError: message });
      // Mirror every surfaced error into the file-based debug log so a bug report
      // doesn't require copy-pasting the chat sidebar (see reportClientDebug).
      reportClientDebug("error", { message });
    }

    const effectWork = new Set<Promise<void>>();
    /** Run an async effect without blocking the turn that caused it, surfacing any
     * rejection. Tracked in effectWork so the next turn waits for it (a document load
     * must land before the model looks again). */
    function runGuarded(label: string, work: () => Promise<void>): void {
      const p = work()
        .catch((err) => {
          surfaceError(`${label} failed: ${errMessage(err)}`);
        })
        .finally(() => effectWork.delete(p));
      effectWork.add(p);
    }

    // -- Durable, ordered version persistence -------------------------------
    // Versions persist through a serial FIFO queue: one in-flight write at a
    // time, drained strictly in order so the server's seq never sees a gap. A
    // transient failure retries with backoff and then surfaces (never drops) the
    // edit; a 409 seq-conflict means another device advanced the head, so we
    // reload the authoritative document and tell the user.

    interface PersistItem {
      version: Version;
      undo: PersistUndo;
      /** The document's name, captured at enqueue time. The server uses it ONLY to
       * auto-create the document when this is its seq-0 "create" version; ignored
       * for every later version. */
      documentName?: string;
    }
    const persistQueue: PersistItem[] = [];
    let draining = false;
    let drainPromise: Promise<void> = Promise.resolve();
    let reDrainHandle: ReturnType<typeof setTimeout> | null = null;
    const reDrainDelayMs = deps.reDrainDelayMs ?? 5000;
    // Consecutive re-drain failures, for exponential backoff, and a latch so a
    // stuck save surfaces ONE error, not a fresh chat entry on every retry. Both
    // reset the moment any version persists (connectivity is back).
    let reDrainAttempts = 0;
    let persistErrorSurfaced = false;
    /** Cap on the backoff so we keep retrying forever but at most once a minute --
     * never dropping the edit, never spamming. */
    const RE_DRAIN_MAX_MS = 60_000;

    /** Start draining if there is queued work and no drain is in flight. Safe to
     * call from anywhere (enqueue, the re-drain timer, the `online` event). */
    function kickDrain(): void {
      if (draining || persistQueue.length === 0) return;
      draining = true;
      drainPromise = drainPersistQueue().finally(() => {
        draining = false;
      });
    }

    /** After retries are exhausted the head item stays queued but nothing is
     * in flight, so schedule a delayed retry -- otherwise the last edit may never
     * persist unless the user makes another edit. Coalesced to one pending timer;
     * the `online` event resumes immediately (below). */
    function scheduleReDrain(): void {
      if (reDrainHandle !== null || persistQueue.length === 0) return;
      // Exponential backoff, capped: 5s, 10s, 20s, 40s, then 60s forever. Keeps
      // retrying indefinitely (the edit is never dropped) without hammering a down
      // server or flooding the log.
      const backoff = Math.min(
        RE_DRAIN_MAX_MS,
        reDrainDelayMs * 2 ** reDrainAttempts,
      );
      reDrainAttempts += 1;
      reDrainHandle = setTimeout(() => {
        reDrainHandle = null;
        kickDrain();
      }, backoff);
    }

    function enqueuePersist(
      version: Version,
      undo: PersistUndo,
      documentName?: string,
    ): void {
      persistQueue.push({ version, undo, documentName });
      kickDrain();
    }

    // Resume a paused persist queue the instant connectivity returns, so an edit
    // stranded by an offline blip persists without waiting on the re-drain timer
    // or another user action.
    if (
      typeof window !== "undefined" &&
      typeof window.addEventListener === "function"
    ) {
      window.addEventListener("online", () => kickDrain());
      // Persist any pending keyboard edits when the user leaves: tab-hide (the page
      // is still alive, so the save completes) and unload (the persist fetch uses
      // keepalive, so it survives the navigation). Typed text is never lost on a
      // refresh -- flushKeyboardEdit is hoisted; the keyboard state it reads is set
      // by the time these callbacks fire.
      window.addEventListener("beforeunload", () => flushKeyboardEdit());
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", () => {
          if (document.hidden) flushKeyboardEdit();
        });
      }
    }

    async function attemptPersist(
      item: PersistItem,
    ): Promise<"ok" | "conflict" | "failed"> {
      for (let attempt = 0; attempt < MAX_PERSIST_TRIES; attempt++) {
        try {
          await deps.api.persistVersion(item.version, item.undo, item.documentName);
          return "ok";
        } catch (err) {
          if (httpStatus(err) === 409) {
            // A seq conflict on a SINGLE-device session is almost certainly our own
            // client/server seq tracking slipping, not a real other-device edit.
            // Log the specifics (which version seq collided) so it is diagnosable.
            reportClientDebug("persist-conflict", {
              documentId: item.version.documentId,
              versionId: item.version.id,
              seq: item.version.seq,
              kind: item.version.kind,
              status: 409,
              detail: errMessage(err),
            });
            return "conflict";
          }
          if (attempt < MAX_PERSIST_TRIES - 1) await delay(retryDelayMs(attempt));
        }
      }
      return "failed";
    }

    async function drainPersistQueue(): Promise<void> {
      while (persistQueue.length > 0) {
        const item = persistQueue[0]!;
        const outcome = await attemptPersist(item);
        if (outcome === "ok") {
          persistQueue.shift();
          // A successful write means we're connected again: clear the backoff and
          // re-arm the one-shot error latch so a LATER outage surfaces once more.
          reDrainAttempts = 0;
          persistErrorSurfaced = false;
          continue;
        }
        if (outcome === "conflict") {
          // The server head advanced elsewhere for THIS document. Only edits for
          // the conflicting document are built on a now-stale base -- drop just
          // those and reconcile; pending edits for other documents the user
          // switched away from must not be silently dropped.
          const conflictedDoc = item.version.documentId;
          // Preserve the un-persisted work in the debug log BEFORE dropping it. On a
          // single device a 409 is a bug, and the reconcile reload discards these
          // local edits -- logging their full text means the user's writing is never
          // truly unrecoverable (it's in yammer-debug.log).
          reportClientDebug("persist-conflict-dropped", {
            documentId: conflictedDoc,
            dropped: persistQueue
              .filter((p) => p.version.documentId === conflictedDoc)
              .map((p) => ({ seq: p.version.seq, kind: p.version.kind, text: p.version.fullText })),
          });
          for (let i = persistQueue.length - 1; i >= 0; i--) {
            if (persistQueue[i]!.version.documentId === conflictedDoc) {
              persistQueue.splice(i, 1);
            }
          }
          await reconcile(conflictedDoc);
          continue; // keep draining any surviving other-document edits
        }
        // Transient failure survived every retry. PAUSE at the head (never drop
        // the edit) and schedule a backed-off re-drain (and the `online` event
        // resumes immediately) so the edit is retried even without another user
        // action. Ordering and the user's work are preserved. Surface the problem
        // ONCE per outage -- the latch stops a fresh chat error on every retry.
        if (!persistErrorSurfaced) {
          persistErrorSurfaced = true;
          surfaceError(
            `Could not save your last edit to the server (attempted ${MAX_PERSIST_TRIES} times). Your work is kept and will keep retrying in the background -- please check your connection.`,
          );
        }
        scheduleReDrain();
        return;
      }
    }

    /** Reload the authoritative document + history after a seq-conflict and
     * rebuild the undo timeline from the server, telling the user it changed. */
    async function reconcile(documentId: string): Promise<void> {
      try {
        const payload = await deps.api.getDocument(documentId);
        set((s) => ({
          app: {
            ...s.app,
            activeDocument: payload.document,
            history: payload.history,
            undoStack: payload.history.map((v) => v.id),
            undoCursor: payload.history.length - 1,
          },
        }));
        pushEntry({
          kind: "error",
          id: newId(),
          at: now(),
          message:
            "Your last edit couldn't be saved because the document was out of sync, so it's been reloaded from the server -- please re-apply that change. (If this recurs on a single device, it's a bug we're tracking.)",
        });
        set({ lastError: "Edit could not be saved (out of sync); reloaded from the server." });
      } catch (err) {
        surfaceError(
          `Reloading the document after a sync conflict failed: ${errMessage(err)}`,
        );
      }
    }

    function sfx(sound: SfxSound): void {
      if (!get().app.settings.sfxEnabled) return;
      if (deps.sfx) deps.sfx.play(sound);
      else playSfx(sound);
    }

    async function handleLoadDocument(e: {
      documentId?: string;
      byName?: string;
      byDate?: string;
    }): Promise<void> {
      // Persist any pending keyboard edits to the CURRENT doc before switching away.
      flushKeyboardEdit();
      const payload = await deps.api.getDocument(e.documentId, e.byName, e.byDate);
      set((s) => ({
        app: {
          ...s.app,
          activeDocument: payload.document,
          history: payload.history,
          undoStack: payload.history.map((v) => v.id),
          undoCursor: payload.history.length - 1,
          cursor: payload.document.text.length, // start at the end of the loaded doc
          openDialog: null,
        },
        usages: [],
      }));
      pushEntry({
        kind: "document",
        id: newId(),
        at: now(),
        event: "opened",
        name: payload.document.name,
      });
    }

    async function handleLoadDocuments(sort: AppState["settings"]["loadDocSort"]): Promise<void> {
      const documents = await deps.api.listDocuments(sort);
      set((s) => ({ app: { ...s.app, documents } }));
    }

    async function handleExport(
      documentId: string,
      format: "md" | "docx",
    ): Promise<void> {
      const doc = get().app.activeDocument;
      if (!doc || doc.id !== documentId) return;
      const safeName = doc.name.replace(/[^\w.-]+/g, "_") || "document";
      if (format === "md") {
        downloadFile(`${safeName}.md`, withTitleHeading(doc.name, doc.text), "text/markdown");
        return;
      }
      const blob = await deps.api.exportDocx(documentId);
      downloadFile(`${safeName}.docx`, blob, blob.type);
    }

    /** The diagnostic log's browser part: the whole chat as displayed (errors and
     * status lines included) and anything not yet saved. Commits and saves
     * everything first, so the server's part covers this moment too. */
    async function clientLog(): Promise<Record<string, unknown>> {
      await turnSettled;
      await outcomeSent;
      flushKeyboardEdit();
      await drainPromise;
      const app = get().app;
      return {
        sessionId,
        activeDocumentId: app.activeDocument ? app.activeDocument.id : null,
        cursor: app.cursor,
        chat: app.chat,
        unsavedVersions: persistQueue.map((item) => item.version),
      };
    }

    async function handleDiagnostics(documentId: string | null): Promise<void> {
      const client = await clientLog();
      const serverLog = await deps.api.getDiagnostics(sessionId, documentId);
      const app = get().app;
      const log = { ...serverLog, client };
      const doc = app.activeDocument;
      const base = doc ? doc.name.replace(/[^\w.-]+/g, "_") || "document" : "session";
      downloadFile(`${base}-diagnostics.json`, JSON.stringify(log, null, 2), "application/json");
    }

    let noticeTimer: ReturnType<typeof setTimeout> | undefined;
    function showNotice(text: string, forMs?: number): void {
      clearTimeout(noticeTimer);
      set({ notice: text });
      if (forMs !== undefined) noticeTimer = setTimeout(() => set({ notice: null }), forMs);
    }

    async function handleFeedback(effect: Extract<Effect, { type: "send_feedback" }>): Promise<void> {
      showNotice("Sending your feedback…");
      try {
        await deps.api.sendFeedback({
          message: effect.message,
          sessionId,
          documentId: effect.documentId,
          clientLog: effect.includeSessionLog ? await clientLog() : null,
        });
      } catch (err) {
        // Put the words back, so a voice user doesn't have to dictate them again.
        get().dispatch({ type: "draft_feedback", message: effect.message, includeSessionLog: effect.includeSessionLog });
        showNotice("Your feedback didn't send. It's back in the form to try again.", 8000);
        throw err;
      }
      showNotice("Feedback sent. Thank you!", 5000);
    }

    function applyListening(state: AppState["listening"]): void {
      // Prefer the voice pipeline's listening machine when wired; otherwise drive
      // the injected SttProvider directly (Phase 3 / test path).
      if (deps.onSetListening) deps.onSetListening(state);
      else if (state === "listening") deps.stt.start();
      else deps.stt.stop();
      if (state !== "listening") {
        // Not listening: the STT mic is stopped, so no more level updates arrive --
        // zero it now so the button rests at its normal size instead of frozen.
        set({
          vadActive: false,
          micLevel: 0,
          interimTranscript: "",
          sttPhase: "idle",
          listeningPhase: "idle",
        });
      }
    }

    function runEffects(effects: Effect[]): void {
      for (const effect of effects) {
        switch (effect.type) {
          case "persist_version": {
            // Persist the resulting version AND the current undo timeline (N3),
            // read after the reducer's state was committed above. The active doc's
            // name rides along so the server can auto-create the document from its
            // seq-0 "create" version (ignored for every later version).
            const { undoStack, undoCursor, activeDocument } = get().app;
            enqueuePersist(
              effect.version,
              { undoStack, undoCursor },
              activeDocument?.name,
            );
            break;
          }
          case "load_document":
            runGuarded("Loading the document", () => handleLoadDocument(effect));
            break;
          case "load_documents":
            runGuarded("Loading the document list", () =>
              handleLoadDocuments(effect.sort),
            );
            break;
          case "rename_document":
            runGuarded("Renaming the document", () =>
              deps.api.renameDocument(effect.documentId, effect.name),
            );
            break;
          case "continue_turn":
            requestFollowUp(effect.reason);
            break;
          case "scroll_to":
            set({
              scrollCommand: {
                target: effect.target,
                direction: effect.direction,
                amount: effect.amount,
                count: effect.count,
                nonce: ++scrollNonce,
              },
            });
            break;
          case "set_listening":
            applyListening(effect.state);
            break;
          case "show_home":
            set({ screen: "home" });
            break;
          case "reload_page":
            runGuarded("Reloading the page", reloadWhenSaved);
            break;
          case "copy_to_clipboard":
            runGuarded("Copying to the clipboard", () =>
              copyToClipboard(effect.text),
            );
            break;
          case "export_document":
            runGuarded("Exporting the document", () =>
              handleExport(effect.documentId, effect.format),
            );
            break;
          case "play_sfx":
            sfx(effect.sound);
            break;
          case "persist_settings":
            runGuarded("Saving your settings", () =>
              deps.api.persistSettings(effect.settings),
            );
            break;
          case "download_diagnostics":
            runGuarded("Downloading the diagnostic log", () =>
              handleDiagnostics(effect.documentId),
            );
            break;
          case "send_feedback":
            runGuarded("Sending feedback", () => handleFeedback(effect));
            break;
        }
      }
    }

    function applyResponse(response: LlmResponse, usage?: Usage): (string | null)[] {
      const prevDocId = get().app.activeDocument?.id;
      const result = applyTurn(get().app, response, ctxFor("ai"));
      // The spend meter is per-document: switching or creating a document (id
      // change) resets it. This turn's usage still counts toward the doc it ended on.
      const docChanged = result.state.activeDocument?.id !== prevDocId;
      set((s) => ({
        app: result.state,
        usages: docChanged ? (usage ? [usage] : []) : usage ? [...s.usages, usage] : s.usages,
        lastError: result.error ?? null,
      }));
      runEffects(result.effects);
      return result.actionErrors;
    }

    /** Apply one action to the live state (the body of dispatch). */
    function applyOne(action: Action, author: Author): ReduceResult {
      const prevDocId = get().app.activeDocument?.id;
      const result = applyAction(get().app, action, ctxFor(author));
      const docChanged = result.state.activeDocument?.id !== prevDocId;
      set((s) => ({
        app: result.state,
        lastError: result.error ?? null,
        ...(docChanged ? { usages: [] } : {}),
      }));
      runEffects(result.effects);
      return result;
    }

    // -- Turn log bookkeeping ----------------------------------------------
    // The previous turn sent this session and the chat it carried, so the next
    // turn tells the server how much of that chat it repeats (the log stores only
    // the new lines). Updated when a request is sent, whatever its fate.
    let lastSent: { turnId: string; chat: { role: string; text: string }[] } | null = null;
    // Settle when the in-flight turn finishes and when its outcome report lands, so
    // a diagnostics download the turn itself asked for still includes that turn.
    let turnSettled: Promise<void> = Promise.resolve();
    let outcomeSent: Promise<void> = Promise.resolve();

    function reportOutcome(
      turnId: string,
      actions: TurnOutcome["actions"],
      responseError?: string,
    ): void {
      const doc = get().app.activeDocument;
      const outcome: TurnOutcome = {
        actions,
        ...(responseError !== undefined ? { responseError } : {}),
        documentIdAfter: doc ? doc.id : null,
        documentVersionIdAfter: doc ? doc.currentVersionId : null,
      };
      outcomeSent = deps.api.reportTurnOutcome(turnId, outcome).catch((err) => {
        surfaceError(`Recording the turn outcome failed: ${errMessage(err)}`);
      });
    }

    const statusOf = (error: string | null): TurnOutcome["actions"][number] =>
      error === null ? { status: "applied" } : { status: "rejected", error };

    // -- Serialized voice turns --------------------------------------------
    // Utterances run through a FIFO queue, one turn fully committed before the
    // next starts. Two quickly-finalized utterances must not race: each turn
    // re-assembles SituationalContext against the LATEST committed state, so the
    // second turn sees the first turn's edits instead of a stale snapshot.

    interface PendingUtterance {
      text: string;
      id: string; // the user_message id (already shown as a bubble)
      sttSeconds?: number;
      resolve: () => void;
    }
    // Utterances awaiting the model. Each is ALREADY a chat bubble; when the loop is
    // free it COALESCES every pending utterance into ONE turn, so a follow-up spoken
    // while the model was working is folded into the same request (full context)
    // rather than firing a stale, fragmented second turn. New utterances that arrive
    // during an in-flight turn simply wait for the next coalesced batch.
    const pendingUtterances: PendingUtterance[] = [];
    let processingTurns = false;
    // A follow-up turn the model asked for (continue_turn effect), and how
    // many the current spoken command has run.
    let pendingFollowUp: FollowUpReason | null = null;
    let followUpsUsed = 0;

    /** Queue a follow-up turn. Not run here: this fires mid-turn (or mid-effect), and
     * turns never overlap. Several requests from one turn make one follow-up, cued by
     * the most specific reason. */
    function requestFollowUp(reason: FollowUpReason): void {
      if (followUpsUsed >= MAX_FOLLOW_UPS) {
        surfaceError(
          `Stopped after ${MAX_FOLLOW_UPS} automatic follow-up steps. Say what to do next.`,
        );
        return;
      }
      if (pendingFollowUp === null || pendingFollowUp === "continue") pendingFollowUp = reason;
      kickTurns();
    }

    // -- Keyboard-edit grouping --------------------------------------------
    // Direct keyboard edits update the live text instantly (setDocumentText) but are
    // snapshotted into ONE version per ~1-minute burst -- so history isn't spammed
    // with a version per keystroke (which would also confuse the AI). The pending
    // group is FLUSHED early before a voice turn, a document switch, tab-hide, and
    // page unload, so typed text ALWAYS persists and is never lost on refresh.
    const KEYBOARD_GROUP_MS = 60_000;
    let keyboardTimer: ReturnType<typeof setTimeout> | null = null;
    let keyboardGroupOpen = false;

    function commitKeyboardEdit(): void {
      if (keyboardTimer !== null) {
        clearTimeout(keyboardTimer);
        keyboardTimer = null;
      }
      keyboardGroupOpen = false;
      // commit_keyboard_edit is a no-op if nothing diverged from the head version.
      get().dispatch({ type: "commit_keyboard_edit" }, "user");
    }
    /** A keystroke landed: open a 1-minute group on the FIRST edit; later edits in the
     * window ride the same timer (so a burst becomes one version). */
    function noteKeyboardEdit(): void {
      if (keyboardGroupOpen) return;
      keyboardGroupOpen = true;
      keyboardTimer = setTimeout(commitKeyboardEdit, KEYBOARD_GROUP_MS);
    }
    /** Commit the pending keyboard group NOW (before a turn / switch / unload). */
    function flushKeyboardEdit(): void {
      if (keyboardGroupOpen) commitKeyboardEdit();
    }

    function kickTurns(): void {
      if (processingTurns) return;
      processingTurns = true;
      // Defer to a microtask so utterances submitted in the SAME tick (rapid speech,
      // two finals together) all land in `pendingUtterances` before the first batch
      // is taken -- otherwise the loop would grab just the first and not coalesce.
      queueMicrotask(() => void processTurns());
    }

    async function refreshSpend(): Promise<void> {
      try {
        set({ dailySpend: await deps.api.getSpend() });
      } catch (err) {
        surfaceError(`Checking today's spend failed: ${errMessage(err)}`);
      }
    }

    async function signOut(): Promise<void> {
      if (processingTurns || pendingUtterances.length > 0) {
        surfaceError("Yammer is still working on a request, so you're still signed in. Sign out once it finishes.");
        return;
      }
      kickDrain();
      await drainPromise;
      if (persistQueue.length > 0) {
        surfaceError("Some edits haven't saved yet, so you're still signed in. Sign out once they save.");
        return;
      }
      try {
        await deps.api.logout();
      } catch (err) {
        surfaceError(`Signing out failed: ${errMessage(err)}`);
        return;
      }
      (deps.onSignedOut ?? reloadPage)();
    }

    /** Reload only once the turn that asked for it, its outcome report, and every
     * edit have saved: a reload drops whatever is still in memory. */
    async function reloadWhenSaved(): Promise<void> {
      await turnSettled;
      await outcomeSent;
      flushKeyboardEdit();
      kickDrain();
      await drainPromise;
      if (persistQueue.length > 0) {
        throw new Error("some edits haven't saved yet. Try again once they save");
      }
      (deps.onReload ?? reloadPage)();
    }

    async function processTurns(): Promise<void> {
      try {
        for (;;) {
          // A turn must see what earlier turns' effects (a document load)
          // leave behind, so it waits for them.
          while (effectWork.size > 0) await Promise.all(effectWork);
          // Words spoken mid-chain replace a pending `continue` (they may be "stop"; the
          // model sees the chain so far and resumes it if they weren't). A read_version
          // follow-up delivers data the request needs, so it runs first.
          if (pendingFollowUp === "continue" && pendingUtterances.length > 0) pendingFollowUp = null;
          if (pendingFollowUp !== null) {
            const cue = FOLLOW_UP_CUES[pendingFollowUp];
            pendingFollowUp = null;
            followUpsUsed += 1;
            const anchorId = get().app.chat.at(-1)?.id ?? "";
            await runTurn(cue, new Set(), anchorId);
            continue;
          }
          if (pendingUtterances.length === 0) break;
          followUpsUsed = 0;
          const batch = pendingUtterances.splice(0, pendingUtterances.length);
          const combined = batch.map((u) => u.text).join("\n");
          const batchIds = new Set(batch.map((u) => u.id));
          const seconds = batch.reduce((sum, u) => sum + (u.sttSeconds ?? 0), 0);
          const anchorId = batch[batch.length - 1]!.id;
          try {
            await runTurn(combined, batchIds, anchorId, seconds || undefined);
          } finally {
            for (const u of batch) u.resolve();
          }
        }
      } finally {
        processingTurns = false;
      }
    }

    /** Run one (possibly coalesced) turn. The user messages are ALREADY in the chat;
     * `batchIds` are this turn's own messages, excluded from the recent-chat history
     * (they are the turn's input, not prior context). sttPhase + workingAnchorId are
     * reset in a `finally` no matter what fails -- the store is a module singleton,
     * so a stuck "sending" would freeze the mic forever. */
    async function runTurn(
      text: string,
      batchIds: Set<string>,
      anchorId: string,
      sttSeconds?: number,
    ): Promise<void> {
      set({
        interimTranscript: "",
        workingAnchorId: anchorId,
        sttPhase: "sending",
      });
      let settle!: () => void;
      turnSettled = new Promise((resolve) => (settle = resolve));

      try {
        // The model (and the turn log) must see committed text: an open keyboard
        // group would leave the document ahead of its head version.
        flushKeyboardEdit();
        const app = get().app;
        // Exclude this turn's own just-added messages from the recent-chat history;
        // they are the transcript, not prior context (avoids sending them twice).
        const context = assembleContext(
          batchIds.size
            ? { ...app, chat: app.chat.filter((e) => !batchIds.has(e.id)) }
            : app,
          userClock(),
        );
        const documentId = app.activeDocument ? app.activeDocument.id : null;
        const documentVersionId = app.activeDocument ? app.activeDocument.currentVersionId : null;

        // A turn can fail two ways -- the request itself (network / 502 upstream) or
        // an invalid model response -- and BOTH warrant a couple of retries: a
        // UI-driving AI that emits an unusable turn is UI-breaking, so we retry
        // before surfacing, and on final failure we log the FULL raw response so the
        // bug is diagnosable rather than a bare "expected string, received null".
        for (let attempt = 1; attempt <= MAX_TURN_ATTEMPTS; attempt++) {
          const last = attempt >= MAX_TURN_ATTEMPTS;
          const turnId = newId();
          const turnReq = {
            transcript: text,
            context,
            turnId,
            sessionId,
            prevTurnId: lastSent ? lastSent.turnId : null,
            chatKeep: lastSent ? commonChatPrefix(lastSent.chat, context.recentChat) : 0,
            documentId,
            documentVersionId,
            ...(sttSeconds !== undefined ? { sttSeconds } : {}),
          };
          lastSent = { turnId, chat: context.recentChat };
          // Per raw action, by position: what happened when the store applied it.
          const actionStatuses: TurnOutcome["actions"] = [];
          const applyRaw = (raw: unknown) => {
            const pa = parseAction(raw);
            if (!pa.ok) {
              actionStatuses.push({ status: "invalid", error: pa.error });
              return pa;
            }
            try {
              actionStatuses.push(statusOf(applyOne(pa.action, "ai").error ?? null));
            } catch (err) {
              actionStatuses.push({ status: "rejected", error: errMessage(err) });
              throw err;
            }
            return pa;
          };
          const streaming = typeof deps.api.turnStreaming === "function";
          // Streaming-apply bookkeeping (per attempt; streaming never retries).
          let streamedActionEvents = 0;
          const streamMsgId = newId();
          let chatStarted = false;
          // Render the streaming message as a REAL chat entry, updated IN PLACE, so
          // it doesn't blink out + re-animate when the turn finalizes (the old
          // preview-then-commit swap caused a visible stutter every message).
          const showStreamingChat = (t: string) => {
            const text = t.trim();
            if (!text) return;
            if (!chatStarted) {
              chatStarted = true;
              pushEntry({ kind: "ai_message", id: streamMsgId, at: now(), text });
            } else {
              set((s) => ({
                app: {
                  ...s.app,
                  chat: s.app.chat.map((e) =>
                    e.id === streamMsgId && e.kind === "ai_message" ? { ...e, text } : e,
                  ),
                },
              }));
            }
          };

          let result;
          try {
            if (streaming) {
              // Apply as it streams: the message fills in live (in place, no blink),
              // then EACH action is applied the moment its JSON closes + validates. A
              // malformed action is skipped + surfaced; valid ones stand (each its own
              // append-only version). The message streams BEFORE its actions.
              result = await deps.api.turnStreaming!(turnReq, {
                onStatus: (status) => pushEntry({ kind: "thinking", id: newId(), at: now(), status }),
                onChat: showStreamingChat,
                onAction: (raw) => {
                  streamedActionEvents += 1;
                  // A throw from applying an action must NOT propagate to the request
                  // retry -- earlier actions already applied, and retrying would
                  // double-apply them. Surface and move on.
                  try {
                    const pa = applyRaw(raw);
                    if (!pa.ok) {
                      // eslint-disable-next-line no-console
                      console.error(`[turn] skipped a malformed streamed action: ${pa.error}`, raw);
                      surfaceError(`An AI action couldn't be applied and was skipped: ${pa.error}`);
                    }
                  } catch (err) {
                    surfaceError(`Applying an AI action failed: ${errMessage(err)}`);
                  }
                },
              });
            } else {
              result = await deps.api.turn(turnReq);
            }
          } catch (err) {
            // The daily spend cap: a retry can't succeed, so show the server's reason as is.
            if (err instanceof ApiError && err.status === 429) {
              surfaceError(err.detail ?? err.message);
              return;
            }
            // Only retry when NOTHING was applied yet -- otherwise a retry would
            // double-apply the message/actions already committed this stream.
            if (!last && !chatStarted && streamedActionEvents === 0) {
              await delay(TURN_RETRY_DELAY_MS * attempt);
              continue;
            }
            surfaceError(`Turn request failed after ${attempt} attempts: ${errMessage(err)}`);
            return;
          }

          if (streaming) {
            // Reconcile the AUTHORITATIVE final message: usually a no-op (already shown
            // in place from deltas), but this also covers a message that arrived only in
            // the final envelope with no deltas (showStreamingChat then creates it).
            showStreamingChat(result.chatMessage ?? "");
            // Reconcile any actions the stream didn't deliver as events (backstop,
            // validated + idempotent via the event count); record usage; chirp. No
            // whole-envelope retry -- valid actions are already committed versions.
            const all = Array.isArray(result.actions) ? result.actions : [];
            for (let k = streamedActionEvents; k < all.length; k++) {
              applyRaw(all[k]);
            }
            set((s) => ({ usages: [...s.usages, result.usage] }));
            reportOutcome(turnId, actionStatuses);
            if (all.length > 0 || chatStarted) sfx("receive");
            return;
          }

          const parsed = parseLlmResponse({
            chatMessage: result.chatMessage,
            actions: result.actions,
          });
          if (parsed.ok) {
            reportOutcome(turnId, applyResponse(parsed.response, result.usage).map(statusOf));
            // A soft chirp when the AI responds with an action or a message, so the
            // user knows their turn landed without watching the sidebar.
            if (parsed.response.actions.length > 0 || parsed.response.chatMessage) {
              sfx("receive");
            }
            return;
          }

          // Invalid response: it was still billed, so record usage; log the raw
          // envelope (console -- the model's actual output) for troubleshooting.
          set((s) => ({ usages: [...s.usages, result.usage], lastError: parsed.error }));
          reportOutcome(turnId, [], parsed.error);
          // eslint-disable-next-line no-console
          console.error(
            `[turn] invalid LLM response (attempt ${attempt}/${MAX_TURN_ATTEMPTS}): ${parsed.error}`,
            { transcript: text, chatMessage: result.chatMessage, actions: result.actions, raw: result.raw },
          );
          if (!last) {
            await delay(TURN_RETRY_DELAY_MS * attempt);
            continue;
          }
          pushEntry({
            kind: "error",
            id: newId(),
            at: now(),
            message: `Invalid LLM response after ${attempt} attempts: ${parsed.error}. Full response logged to the browser console.`,
          });
          return;
        }
      } catch (err) {
        surfaceError(`Turn failed: ${errMessage(err)}`);
      } finally {
        set({ sttPhase: "idle", workingAnchorId: null });
        settle();
        void refreshSpend();
      }
    }

    return {
      app: initialState(deps.initial),
      usages: [],
      dailySpend: null,
      refreshSpend,
      signOut,
      vadActive: false,
      micLevel: 0,
      interimTranscript: "",
      micBackgrounded: false,
      workingAnchorId: null,
      sttPhase: "idle",
      listeningPhase: "idle",
      screen: deps.screen ?? "home",
      voiceReady: deps.voiceReady ?? true,
      lastError: null,
      notice: null,
      scrollCommand: null,

      enterWorkspace() {
        set({ screen: "workspace" });
        get().startMic();
      },

      startMic() {
        // The click IS the user gesture: create + resume the shared AudioContext
        // synchronously here (before any await), so iOS Safari does not leave it
        // suspended -- otherwise the first SFX is silent and the worklet dead.
        deps.sfx?.unlock();

        // Early-tap race: the voice pipeline is late-bound (dynamic import). If it
        // is not ready yet, remember the tap and run it on ready rather than
        // dropping it as a no-op.
        if (!get().voiceReady) {
          queuedStart = true;
          return;
        }

        if (!deps.startCapture) {
          // No real capture seam (mocks, tests): optimistic start.
          get().dispatch({ type: "set_listening", state: "listening" });
          return;
        }

        // Confirmed-capture path: do NOT enter the listening state until the mic
        // is actually live. On a getUserMedia/permission denial, surface a clear
        // error and stay muted so the user can retry from the mic button.
        void deps
          .startCapture()
          .then(() => {
            get().dispatch({ type: "set_listening", state: "listening" });
          })
          .catch((err) => {
            surfaceError(
              `Microphone access failed: ${errMessage(err)}. Please allow the microphone, then tap the mic button to try again.`,
            );
          });
      },

      setVoiceReady(ready) {
        set({ voiceReady: ready });
        if (ready && queuedStart) {
          queuedStart = false;
          get().startMic();
        }
      },

      pushVoiceError(message) {
        surfaceError(message);
      },

      setVoiceIndicator({ vad, finalizing, suspended }) {
        set({
          vadActive: vad,
          listeningPhase: finalizing ? "finalizing" : "idle",
          micBackgrounded: suspended ?? false,
        });
      },

      setMicLevel(level) {
        set({ micLevel: level });
      },

      setInterim(text) {
        set({ interimTranscript: text });
      },

      submitComposerText(text) {
        const trimmed = text.trim();
        if (!trimmed) return;
        set({ interimTranscript: "" });
        void get().submitTranscript(trimmed);
      },

      dispatch(action, author = "user") {
        applyOne(action, author);
      },

      applyResponse(response, usage) {
        applyResponse(response, usage);
      },

      updateSettings(patch) {
        // Route settings-dialog changes through the same update_settings action
        // the LLM emits by voice ("switch to dark mode"), so click and voice
        // share one path: the reducer updates settings + emits persist_settings.
        get().dispatch({ type: "update_settings", ...patch });
      },

      submitTranscript(text, sttSeconds) {
        const trimmed = text.trim();
        if (!trimmed) return Promise.resolve();
        // Commit any pending keyboard edits FIRST -- BEFORE the user's message bubble
        // -- so the "Edited by keyboard" marker lands in chronological order (typed,
        // then spoke) and the model builds on a committed version, not live text.
        flushKeyboardEdit();
        // Show the message as a bubble IMMEDIATELY (so several quick utterances stack
        // visibly), then queue it. The loop coalesces all pending utterances into one
        // turn; the returned promise resolves once THIS utterance's turn has fully
        // processed, so callers can await it.
        const id = newId();
        set((s) => ({
          app: {
            ...s.app,
            chat: [...s.app.chat, { kind: "user_message", id, at: now(), text: trimmed }],
          },
          interimTranscript: "",
        }));
        return new Promise<void>((resolve) => {
          pendingUtterances.push({ text: trimmed, id, sttSeconds, resolve });
          kickTurns();
        });
      },

      flushPersistQueue: () => drainPromise,

      setDocumentScroll(scroll) {
        set((s) => ({ app: { ...s.app, documentScroll: scroll } }));
      },

      setChatScroll(scroll) {
        set((s) => ({ app: { ...s.app, chatScroll: scroll } }));
      },

      setDocumentText(text) {
        set((s) =>
          s.app.activeDocument
            ? { app: { ...s.app, activeDocument: { ...s.app.activeDocument, text } } }
            : s,
        );
        // Group this keystroke into the pending ~1-minute keyboard-edit version.
        noteKeyboardEdit();
      },

      setCursor(offset) {
        set((s) => {
          const doc = s.app.activeDocument;
          if (!doc) return s;
          const clamped = Math.max(0, Math.min(offset, doc.text.length));
          if (clamped === s.app.cursor) return s;
          return { app: { ...s.app, cursor: clamped } };
        });
      },
    };
  });

  // Wire the injected STT into the store: a finished utterance runs a turn; VAD
  // drives the pulse indicator.
  deps.stt.onFinal((text) => {
    void store.getState().submitTranscript(text);
  });
  deps.stt.onVad((speaking) => {
    store.setState({ vadActive: speaking });
  });
  // Live partials -> the composer's gray preview. In the real pipeline the
  // VoiceController forwards these (deps.stt here is an inert MockStt); this wiring
  // serves the direct/test path where deps.stt is the live provider.
  deps.stt.onInterim((text) => {
    store.setState({ interimTranscript: text });
  });

  return store;
}
