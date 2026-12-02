# PLAN: Yammer -- a 100% voice-driven, AI-driven text editor

> Working blueprint. Derived from `vision.md`. Decisions marked **(assumed)** are my working defaults pending your confirmation -- see "Open questions / decisions needed" near the end. Decisions marked **(to verify)** need a live research/spike pass before we hardcode them.

---

## 1. What we are building

A web app where a person with severe motor impairment (ALS) can write, edit, AI-chat, and research using **only their voice**. Mouse and keyboard fully work but are never required. The user speaks; speech becomes text; text goes to an LLM along with rich situational context; the LLM returns a batch of structured actions (edits, navigation, chat messages); the app applies them. Every edit -- human or AI -- is recorded in an append-only history that can be inspected and restored by voice.

### Guiding principles

1. **Voice-first, not voice-only.** Every capability must be reachable by voice with low friction. The mouse/keyboard path is a fallback and a dev convenience, never the primary flow.
2. **Everything the AI does is a structured Action.** The LLM never mutates state directly. It emits JSON actions validated against a schema; a pure reducer applies them. This is what makes the system testable, auditable, and safe.
3. **Append-only history.** We never rewrite or lose an edit. Restores are new versions, like a git revert commit. No in-place mutation of history.
4. **Everything is pluggable behind an interface.** The STT engine and the LLM are both swappable via a thin provider interface. No provider-specific code leaks into domain logic.
5. **Maximize unit-testable surface.** The core (edit engine, action reducer, context assembler, history) is pure TypeScript with zero DOM/network dependencies, so the bulk of behavior is covered by fast unit tests. The browser/voice/network layers stay thin and are covered by a smaller E2E suite.
6. **Fail explicitly.** Invalid actions, failed edits, ambiguous references -> surface a clear error in the chat log, do not silently no-op or degrade.

---

## 2. Tech stack

| Layer | Choice | Why / alternatives |
|---|---|---|
| Language | TypeScript everywhere | Non-negotiable per vision. Shared types across FE/BE. |
| Monorepo | pnpm workspaces (`packages/core`, `apps/web`, `apps/server`, `packages/shared`) | Keeps the pure domain core isolated and independently testable. |
| Frontend | **React + Vite** | Ecosystem + editor library support matters more here than Solid's raw speed. CodeMirror/TipTap, testing tooling, and AI assistance are all richest on React. **(assumed)** |
| Editor surface | **CodeMirror 6** | Plain-text/markdown document model, robust programmatic change API (transactions), great large-doc performance, precise scroll/selection control, and a change model that maps cleanly onto our Action protocol. Alternative considered: TipTap/ProseMirror (richer formatting but heavier and harder for reliable LLM find/replace edits). |
| FE state | Zustand | Tiny, testable store; the app state is a plain object we can drive from tests. |
| Styling | Tailwind (utility-first) | Matches the "compose from utilities first" preference. Component classes only for genuine multi-state widgets (the listening indicator, chat bubbles). |
| Backend | **Hono** (on Node via `@hono/node-server`) | Yes, Hono is the modern pick you were reaching for: tiny, fast, first-class TS, runtime-portable. Express would also be fine; Hono wins on DX and types. |
| LLM providers | Provider abstraction: **Anthropic direct** (raw Messages API) primary, OpenAI adapter behind the same seam | Decision: **Claude Haiku 5.5** in dev and prod (see §11). Model is a config string (`LLM_MODEL`); `claude-*` routes to Anthropic, anything else to OpenAI. |
| STT (transcription) | **`gpt-realtime-whisper`** ($0.017/min, streaming) over a backend WebSocket, behind an `SttProvider` interface | This is the transcription-only streaming model -- NOT the pricey speech-to-speech `gpt-realtime-2.1` ($32/$64 per 1M audio tokens). Cheaper non-streaming alternatives (`gpt-4o-transcribe` $0.006/min, `gpt-4o-mini-transcribe` $0.003/min) are drop-in behind the same interface if we ever trade latency for cost. iOS/WebKit make Web Speech unreliable, so cloud STT is the cross-device default. See §7. |
| Wake word (restart-from-pause) | **Vosk (`vosk-browser`)** (WASM, on-device) | Fully open-source (Apache-2.0), **keyless, no registration**, runs 100% locally in-browser -- no audio leaves the device, no per-use cost, works on iOS/WebKit. ~40MB model (cached); more CPU than a purpose-built spotter but fine for a single pause-time phrase. Enables hands-free "resume listening" without a click. See §7. (Chosen over Picovoice Porcupine specifically to avoid a key/registration.) |
| Web search (research) | Read-only turn lookups (`web_search`, `read_page`, `list_sources`) over a `SearchProvider` interface; default **Tavily** | The model chains its own searches and reads within a turn, and every page it touches is kept in a permanent per-user library it can search later. Provider-neutral, and we control what enters context. See §8. |
| Persistence | **SQLite** (built-in `node:sqlite`) + Drizzle ORM + migrations applied at startup | Hosted, multi-user, multi-device sync: every device talks to the one Node process, so a single-file, single-writer database is ample for a handful of users. No database server to run, backups are `sqlite3 .backup` (never a raw copy of a live file), and tests run on real in-memory SQLite. Per-user isolation. Append-only version/event tables fit naturally. |
| Auth | **Google OAuth** (Sign in with Google), or an **email + password** account (public sign-up from the homepage navbar, no password rules, scrypt hashes) | One `users` row per account; all documents/history scoped to `userId`. HTTP-only session cookies. A password sign-up is refused for an email any account already has; a Google account and a password account are never linked. |
| Hosting | Self-hosted **Racknerd VPS** behind **Caddy** reverse proxy (see §15) | Node app + WS endpoint, Caddy routes by host and terminates TLS + proxies WebSockets. No Fly/Render. |
| Tests | **Vitest** (unit/integration) + **Playwright** (E2E) + a small **live-API tier** with cost accounting (§10) | Vitest for the pure core and server handlers; Playwright for browser + voice-mocked flows; a tagged subset hits real APIs and tracks $ per run. |

---

## 3. High-level architecture

```
                         ┌──────────────────────────────────────────────┐
   microphone ──audio──> │  Voice pipeline (browser)                    │
                         │  SttProvider -> interim/final transcript      │
                         └───────────────┬──────────────────────────────┘
                                         │ final transcript
                                         v
   ┌─────────────────────────────────────────────────────────────────┐
   │ Frontend (React)                                                  │
   │  - assembles Turn request: transcript + situational context      │
   │  - renders 2 panels: chat sidebar (L) + document (R)             │
   │  - applies validated Actions via the pure reducer                │
   └───────────────┬─────────────────────────────────────────────────┘
                   │ POST /api/turn  { transcript, context }
                   v
   ┌─────────────────────────────────────────────────────────────────┐
   │ Backend (Hono) -- Google-auth session on every request           │
   │  - WS /api/stt: proxy mic audio -> OpenAI Realtime transcription │
   │  - /api/turn: THIN RELAY -- build prompt, call LlmProvider,       │
   │    return raw { chatMessage, actions, usage, raw }; log Turn.     │
   │    (client validates + reduces + persists -- see below)          │
   │  - POST /api/documents/:id/versions: append-only, idempotent,    │
   │    seq-checked version persistence from the client                │
   │    Lookups the model calls mid-turn (documents, web) run here.   │
   │  - /api/documents, /api/settings, /api/diagnostics, export        │
   │  - holds all API keys; nothing secret in the browser             │
   └───────────────┬─────────────────────────────────────────────────┘
                   │
      ┌────────────┴───────────┐        ┌──────────────────────────────┐
      │ SQLite (users,         │        │ Claude Haiku 5.5 (dev + prod)│
      │ documents, versions,   │        │ + OpenAI Realtime STT        │
      │ turns, settings)       │        │ (provider abstraction)       │
      └────────────────────────┘        └──────────────────────────────┘
```

**Turn architecture: client-authoritative reducer, thin relay server (decided).** The browser holds `AppState` and is the single place the reducer runs -- for both LLM turns and direct mouse/keyboard edits, which the app requires anyway, so there is exactly one reducer path and no double-apply risk. Each turn: the client assembles `SituationalContext` (via `@yammer/core`), POSTs `{transcript, context, documentId?}`; the server relays to the LLM, answering any read-only lookups the model calls along the way (§6), and returns the raw `{chatMessage, actions, usage, raw}` (logging a diagnostic `Turn` row, lookups included, for an owned document); the client validates with `parseLlmResponse`, applies via `applyTurn`, executes effects, and persists each resulting version through the idempotent, seq-checked `POST /api/documents/:id/versions` endpoint. The server stays authoritative for seq numbering (enforced at append) so a stale/forged client can't corrupt history. Durability against lost work comes from awaited idempotent persistence (versions carry full snapshots + client UUIDs, so retries are safe).

**The `packages/core` module is the star.** It contains, as pure functions with no I/O:
- the Action type definitions + Zod schema (the contract),
- the **edit engine** (apply a text edit, produce a new version),
- the **action reducer** `(AppState, Action) -> {AppState, Effect[]}`,
- the **context assembler** that turns AppState into the LLM's situational-context payload,
- the **history/version** model and restore logic.

Because this is pure, ~80% of behavior is unit-testable with no browser and no network.

---

## 4. Domain & data model

Multi-user, hosted, SQLite. Every row below except `User` is scoped to a `userId` and every query filters on it (per-user isolation is a hard invariant, enforced in the data layer and covered by tests).

### Entities

- **User**: `id`, `googleSub` and/or `passwordHash` (at least one), `email`, `name`, `createdAt`, and a **`settings` JSONB** column (an open bag so we can add fields without migrations). Known keys so far: `theme` (`'system' | 'light' | 'dark'`, default `'system'` = follow OS/browser), `loadDocSort` (`'name' | 'created' | 'updated'`, default `'updated'`; date sorts are always descending) which persists silently so the Load dialog reopens with the last-used sort even though it has no settings-dialog UI, `activeDocumentId`, `model` config, `sttProvider`, and voice-tuning params (silence threshold, optimistic-send delay).
- **Document**: `id`, `userId`, `name`, `createdAt`, `updatedAt`, `currentVersionId`.
- **Version** (append-only event): `id`, `userId`, `documentId`, `seq` (monotonic per doc), `parentVersionId`, `author` (`'user' | 'ai'`), `kind` (`'edit' | 'create' | 'restore' | 'rename'`), `summary` (human-readable, e.g. "Reworded paragraph 3"), `fullText` (the complete document text at this version), `diff` (computed unified/word diff vs parent, for display), `createdAt`, and optional `restoredFromVersionId`.
- **Turn** (append-only diagnostic + chat log): `id`, `userId`, `documentId`, `createdAt`, `transcript` (raw STT text sent), `sttMeta` (provider, audio seconds, interim-vs-final), `llmModel`, `llmRawResponse` (full JSON the model returned), `actions` (validated Action[] applied), `chatMessage`, `usage` (`{ sttSeconds, sttCost, inTokens, outTokens, cachedTokens, llmCost }`). This single table powers the chat sidebar, the spend meter, and the downloadable diagnostic log -- so those features are byproducts of data we already persist, not extra plumbing.

### Spend meter and daily cap

The small gray footer at the bottom of the chat sidebar shows the document's total, `SUM(usage)` over its `Turn` rows (STT audio-seconds x rate + inference tokens x rate, input/cached/output priced separately per the active model), as tokens + estimated USD, then the account's spend today against its **$5.00 daily cap**. Computed, not separately tracked; the rates live in `packages/core/src/pricing.ts`.

The cap (`apps/server/src/spend.ts`) sums the account's turns since midnight UTC: each successful turn's usage plus one Tavily credit per `web_search`/`read_page` call. Once it is reached, `/api/turn` answers 429 before calling the model and `/api/stt` refuses new sessions with `closed: spend_cap`, until the next UTC day. It is an estimate with known gaps: a failed turn's tokens are not logged, STT audio that never became a turn is not counted, the audio-seconds are client-reported, a session already open keeps transcribing, and a `read_page` served from the library is still counted as a credit.

### Diagnostic log download

"Download full diagnostic log" (menu click or voice) serializes this document's `Turn` rows (transcript -> raw LLM response -> resulting actions) plus the full `Version` history into a single JSON (and a human-readable rendering) file the user can email for troubleshooting. It's just a query + serialize over the append-only tables.

### Feedback to the developer

"Tell the developer..." makes the AI `draft_feedback { message?, includeSessionLog? }`, which opens the feedback dialog with its draft (the home footer's "Send feedback" link opens it too). The session-log box is opt-in; ticked, the report carries the diagnostic log plus the client's chat. `send_feedback` (by voice, or the Send button) posts it to `/api/feedback`. The reducer refuses an AI send in reply to the same user message that drafted or changed the draft, so the user always sees what goes; the draft survives closing and clears only once sent. The server stores it in the `feedback` table, logs a warning and emails `ADMIN_EMAIL` (`emailAdmin` in `apps/server/src/alerts.ts`, Mailgun from `noreply-yammer@topherhunt.com`) with only the report's id; `npm run feedback` reads the reports from the live database.

### Password reset by email (wish list)

Password accounts have no reset yet: a forgotten password means no way back in. Add an emailed, single-use, short-lived reset link that sets a new password and ends the account's other sessions (`endSessions`).

### Full account export (wish list)

Let the user download a backup of their whole account: every document with its full version history, every chat and turn, the web-page library and their settings. Offer it as JSON (complete and re-importable in principle) and in a friendly readable form, e.g. a zip with one Markdown file per document plus a readable chat transcript per session. Like the diagnostic log, it is a query + serialize over the append-only tables, but across every document; a large account may need it streamed or built as a background job.

### Why full-text snapshots per version (the "battle-tested edit tracking" call)

Your vision worries about storing only deltas to save space while guaranteeing corruption-free replay. Those two goals are in tension: deltas save space but carry replay/merge/corruption risk; snapshots are bulletproof but bigger. Per user the space cost is negligible -- a 50-page doc is ~120 KB, so even 500 revisions is ~60 MB, trivial on disk (and it's one low-volume user). So the right engineering call is:

- **Store the full text at every version** (bulletproof: restore = read a row, no replay).
- **Also store a computed diff** vs the parent purely for display in the history list and chat log.
- Restores and partial restores (e.g. "restore the 3rd paragraph to a few edits ago") are implemented as: read the old version's text, compute the new full text, append a new `kind: 'restore'` version. History is never mutated -- exactly your git-like requirement.
- **Undo/redo walk a cursor over the timeline, so repeated undos don't cycle.** Alongside the append-only `history`, state holds an `undoStack` (the ordered version IDs reachable by undo/redo) and an `undoCursor` (the version the document currently reflects). Undo moves the cursor back (by `count`, for "undo the last three actions") and appends a new `kind: 'undo'` version reflecting that older text; it does *not* push onto the stack, so the *next* undo goes back another step rather than undoing the undo. Redo moves the cursor forward. A brand-new edit made while the cursor is behind the tip truncates the redo tail from the stack (the discarded versions stay in `history` for audit) and starts a fresh branch -- exactly how a text editor's undo behaves. Because we store the full snapshot at every step, each move is a corruption-proof row read; no diff-inversion. Pinned by tests in `reducer.test.ts`.

This gives us the git-like append-only semantics and the "no risk of corruption" guarantee, and it is far simpler and safer than a delta/CRDT replay engine. If disk ever matters we can add snapshot-compaction later (keep every Nth full snapshot + deltas between) without changing the public API. I recommend we **not** reach for Yjs/Automerge/ProseMirror-steps here: those shine for real-time multi-user collaboration, which we do not have.

---

## 5. The Action protocol (the contract everything hangs on)

The LLM returns a single JSON object: `{ chatMessage?: string, actions: Action[] }`. `chatMessage` is optional and the system prompt instructs the model to use it sparingly (not for routine scroll/menu/uncontroversial-edit actions). Every action is validated with Zod before anything is applied; a validation failure is surfaced, not swallowed.

Action types (initial set, extensible):

**Editing**
- `edit_text` -- `{ edits: Array<{ find: string, replace: string, occurrence?: number }> }`. Anchored find/replace against the current document text (the same reliable primitive Claude's own file editor uses). The model always sees the current text, so anchors are stable. Produces one new Version.
- `insert_text` -- `{ position: 'start' | 'end' | { afterFind: string }, text: string }`.
- `restore_version` -- `{ versionId }` (full restore) or `restore_fragment` -- `{ versionId, find, replace }` (partial restore of a fragment from an old version).
- `undo` / `redo` -- `{ count? }`. Relative navigation along the undo timeline (see below); `count` supports "undo the last three actions".

**Document management**
- `new_document` -- `{ name?: string }`
- `rename_document` -- `{ name }`
- `load_document` -- `{ documentId?, byName?, byDate? }` (opens a document; listing the documents is `open_dialog{dialog:'load'}`)

**Navigation / UI**
- `scroll` -- `{ target: 'document' | 'chat' | 'active', direction: 'up' | 'down', amount: 'line' | 'page' | 'end', count? }` -- `count` lines of text or screenfuls (fractions allowed), or `end` = all the way. `active` (the panel showing) unless the user names one; scrolling a named panel shows it on a phone. An open dialog covers both panels: it takes an `active` scroll, and a scroll naming a panel closes it.
- `open_dialog` -- `{ dialog: 'menu' | 'help' | 'load' | 'history', sort? }`. The single way to open any dialog (including edit history and the document list); `sort` is only meaningful for `load` and persists. Deliberately one action per dialog, not a generic opener plus per-dialog aliases, to keep the command-interpretation surface small.
- `close_dialog`
- `set_panel` -- `{ panel: 'chat' | 'document' }` (mobile toggle). Any action that changes the document's text also shows the document, so no edit happens out of sight.
- `copy_document` -- copies the full document to the clipboard; the edge writes both a plaintext and a rendered-HTML flavor (from TASKS.md).
- `download_document` -- `{ format: 'md' | 'docx' }`. Both open with the document's name as an H1 (unless the text already does). `.md` is the text; `.docx` is built server-side by walking `marked`'s token tree into a `docx` Document (`apps/server/src/api/export.ts`) -- pure JS, no pandoc/system binary, with our own page setup (Letter, 1" margins), styles and paragraph spacing. Reachable from the menu and by voice.

**Meta**
- `clarify` -- `{ question: string }`. When a command is ambiguous (e.g. "restore that paragraph" with no clear referent), the AI asks rather than guessing. Surfaced as a chat message; no state mutation.

The reducer signature: `applyAction(state, action, ctx): { state, effects, error? }`. Effects are side-effect requests (persist version, load a document, focus scroll) handled at the edges -- keeping the reducer pure. `ctx` injects `newId`/`now`/`author` for determinism under test.

**Multi-action turn semantics: best-effort, not atomic (a deliberate choice).** When a turn contains several actions, each is applied independently; a failed action surfaces an error entry and threads state forward, and later independent actions still run. We chose this over atomic all-or-nothing because atomicity would discard good work -- e.g. throwing away a paragraph the user just dictated because an *unrelated* edit in the same turn had a missed anchor -- which is unacceptable for a voice user who cannot retype. The fail-explicit edit engine (ambiguous anchors throw) already limits the "silently applied to the wrong place" risk, and per-action chat entries keep partials legible. `ReduceResult.error` aggregates any failures so the edges/diagnostics can see them, and leaves the door open for an atomic policy at the edge later without changing the pure core. Pinned by tests in `reducer.test.ts`.

---

## 6. LLM integration

### Provider abstraction
```ts
interface LlmProvider {
  complete(req: {
    system: string;
    messages: ChatMessage[];
    model: string;
    lookups?: { tools: LookupTool[]; maxCalls: number; run(name, input): Promise<string> };
  }): Promise<{ chatMessage?: string; actions: unknown[]; usage: Usage }>;
}
```
Default implementation targets the **Anthropic Messages API** (Claude Haiku 5.5, raw `fetch`); the OpenAI Responses adapter sits behind the same interface. A turn may take several tool calls: first any number (up to `maxCalls`, currently 10) of **read-only lookups** the server runs and answers mid-request (`apps/server/src/api/lookups.ts`: `list_documents` gives each document's name, created and updated stamps in the user's local time with their calendar day, and opening text, so "open the one I started two days ago" resolves within the turn; the web lookups are in §8), then the **envelope** `{ chatMessage?, actions[] }` as the input of the `yammer_turn` tool. Lookups only read; every change is still an Action applied by the client reducer. Each lookup and its result is logged on the `Turn` row and shown in chat as a status line ("Looking at your documents…").

**Steps across turns (`continue`).** A command whose next step depends on an earlier one landing ("open X and then add Y") ends its turn with a `continue` action; once the turn's actions and their async effects (a document load) have finished, the store runs a follow-up turn with an internal cue. `read_version` uses the same follow-up queue. At most `MAX_FOLLOW_UPS` (4) follow-ups per spoken command, then the chat says it stopped. The same loop runs multi-pass co-editing ("take a couple of passes, use your judgment"). Words spoken mid-chain replace a pending `continue`, so "stop" ends the chain at the next step boundary (the in-flight step still lands); anything else is a normal turn in which the model, seeing the chain so far, folds the aside in and carries on. `read_version` follow-ups still run before speech, because they deliver data the request needs.

### System prompt (assembled per turn)
- Role + editing philosophy: **maximally preserve the speaker's exact voice and wording; only reword when explicitly asked.**
- The full Action catalog with JSON shapes and when to use each.
- Rules for `chatMessage` frugality.
- Disambiguation rule: prefer `clarify` over guessing on destructive/ambiguous requests.

### Situational context (the user turn payload)
Assembled by the pure context assembler from AppState:
- current document name + **full current text** (with line/paragraph indices for reliable addressing),
- a **compacted summary of edit history** (not every diff -- see §12 context strategy) plus the last few raw edits,
- which dialog is open and its contents (list of documents, or the history list, or menu items), with each document's and version's age worded as the dialog shows it ("3 days ago"), so "restore the one from three days ago" resolves. The edit-history summary carries no ages,
- the user's **clock** (`now` + IANA time zone, from the browser). It is not rendered into the turn's message: a date line there swayed Haiku on unrelated turns (live eval), so the current time heads the `list_documents` result instead. Ages count calendar days in that zone ("yesterday" is the previous local day, not 24 hours back), and `list_documents` dates each document in it. The clock is part of the logged context, so `rebuildContext` reproduces it,
- **scroll position and what is currently visible on screen** (visible line range),
- active panel (mobile),
- **a two-tier chat transcript, not just the recent tail.** The LLM gets (a) a rolling **`chatSummary`** -- a condensed digest of the conversation up to a checkpoint -- plus (b) every chat message **after** the checkpoint, verbatim. This ensures a standing instruction given early ("write in my terse voice") is never point-blank forgotten 30 messages later; it lives on in the summary. The edge periodically **self-summarizes**: once the number of messages since the checkpoint passes `settings.chatCompactThreshold`, it runs a summarization LLM call that folds the older messages into `chatSummary` and advances the checkpoint (`chatSummarizedCount`). The core stores both fields and the context assembler emits them; the summarization call itself lives at the edge. This is distinct from the edit-history summary (which digests document *versions*).

### Dictation vs command
Continuous listening means the model receives everything the user says. The system prompt frames every transcript as a **command to interpret**, where "insert this text" is itself one kind of command. The model decides: is this dictation to insert, an edit instruction, a navigation command, or chit-chat? This is the crux UX risk (see Risks) and needs prompt iteration + eval cases.

---

## 7. Voice / STT pipeline

### Provider interface
```ts
interface SttProvider {
  start(): void; stop(): void;
  onInterim(cb: (text: string) => void): void;   // live partial transcript
  onFinal(cb: (text: string) => void): void;      // endpointed utterance
  onVad(cb: (speaking: boolean) => void): void;    // for the pulse indicator
}
```

### Default: OpenAI Realtime streaming transcription
Browser captures mic audio (`getUserMedia` + `MediaRecorder`/AudioWorklet) and streams it over a **backend WebSocket** to OpenAI's Realtime transcription (`gpt-realtime-whisper`, with a `minimal|low|medium|high|xhigh` latency/accuracy knob). We proxy through the backend so the API key never touches the browser and so behavior is identical across desktop Chrome/Safari and iOS Chrome/Safari -- the deciding factor, since Web Speech is unreliable on WebKit/iOS. Interim + final transcripts stream back to drive the indicators. STT audio-seconds are recorded per turn for the spend meter.

### Fallback / later: pluggable engines
- **Web Speech API** -- optional zero-cost path on desktop Chrome only (its endpointing/interim behavior maps onto our indicators). Not usable as the cross-device default because of iOS/WebKit gaps.
- **Local in-browser** (Whisper via `transformers.js` WASM, or Parakeet): private/offline but heavier; in-browser Parakeet specifically is not a quick win. Revisit only if privacy/offline becomes a hard requirement. **(to verify)**

### Listening state machine + indicators
States: `idle -> listening (pulsing on VAD) -> finalizing (radial progress during STT + pre-send grace window) -> sending (spinner in chat) -> idle`.
- **Pulse** at the bottom of the chat sidebar reacts to VAD (`onVad`), showing audio is being captured.
- On silence, a **radial progress bar** runs during (a) STT finalization and (b) a short pre-send grace window during which resumed speech cancels the send ("optimistic STT"). Barge-in cancels cleanly.
- Endpointing: the Realtime API's server-side turn detection (semantic/silence VAD) signals end-of-utterance, tuned by a configurable silence threshold. A client-side VAD (Silero WASM, e.g. `@ricky0123/vad-web`) additionally drives the pulse indicator immediately without waiting on the network, and gates when we open the audio stream (so we don't stream/charge for pure silence).

### Auditory feedback (SFX)
Because he's watching the document, not the indicator, sound carries the state changes:
- **Send** -- a short beep / slot-click the instant end-of-speech is detected and the transcript is dispatched to the LLM. Confirms "I heard you and I'm working on it," so he isn't left wondering.
- **State changes** -- distinct tones for soft-mute, hard-mute, and unmute; unmute (listening re-activated) gets a brighter, rising beep / xylophone note so "you're live again" is unmistakable vs "you're muted." Muting gets a lower/falling tone.
- Short, non-intrusive, and behind a volume/mute-SFX setting. Preloaded audio buffers so there's no playback lag.

### Enabling the mic (the home page)
Browsers require a user gesture before `getUserMedia`, so every page load opens on a static **home page** (nav, hero, a "Things you can say" catalog shared with the Help dialog, a wake-word callout) whose big enter button (label picked at random from a pool) is that gesture: one tap grants mic permission, shows the workspace, and starts continuous listening; from then on the mic never stops while the tab is foregrounded. This is the single required physical interaction. Signed out, the same page shows "Log in with Google" in the button's place.

While Yammer holds the mic, the phone's own voice assistant (Siri) can't hear the user, so two voice commands leave: **`go_home`** ("go back to the home page") mutes, releasing the mic fully, and shows the home page without a reload, so the chat and open document survive; **`reload_page`** ("refresh the page") reloads once every edit has saved, landing on the home page. Both exist so the primary user can try which works better with Siri.

### Backgrounding / multi-tab
Via the Page Visibility API, when the tab is backgrounded or the user switches away we **stop the mic** (release capture, pause the wake-word spotter); on refocus we **resume automatically**. Because the origin already holds mic permission for the session, resuming needs no fresh tap -- this is standard, non-suspicious behavior browsers permit (unlike trying to *acquire* the mic in the background, which they block). Only the foregrounded tab listens, so multi-device / multi-tab never double-captures.

### Three listening states (stop / pause / mute)
1. **Listening (default):** continuous capture, streaming speech to STT, acting on it.
2. **Paused (soft stop -- hands-free resume):** we stop streaming to cloud STT and stop acting (no cost, nothing leaves the device), but keep a local **Vosk wake-word** spotter running (open-source, keyless, on-device). Saying the wake phrase **"Yammer, wake up"** resumes full listening -- no click needed. This is the default target state for "stop listening," because it preserves hands-free operation.
3. **Muted (hard stop):** the mic track is fully released. Restarting requires a physical tap (browser gesture rule) -- used only when the user genuinely wants the mic off.

The mic button reflects state: live/pulsing when listening, gray with an "idle" indicator when paused/muted. Clicking it toggles.

### Stopping is AI-interpreted, but must be an explicit intent
Stopping never requires an exact memorized phrase -- whatever the user says goes to the LLM, which infers intent: "stop listening," "stop recording," "Yammer, pause the mic," "hold on, I'm talking to my wife" all resolve to a `set_listening: 'paused'` action. But the system prompt requires the intent to be **explicit and unambiguous**: a bare "stop" mid-sentence, or the word appearing inside dictated content, must **not** pause. The bar is "did he clearly signal he wants the mic to disregard him," not "did he say a keyword." This deliberately errs cautious (false-negative over false-positive), because the wake phrase makes recovery instant if he does get ignored, whereas a wrongful pause mid-thought is disruptive. Stop-intent cases go in the golden eval set.

### Restart-from-pause is the one fixed phrase (and that's inherent)
Resuming from **paused** is the sole asymmetry: while paused we send nothing to the LLM, so we can't AI-interpret an arbitrary "okay, continue" -- something has to be listening locally for free. That something is the on-device Vosk wake-word spotter matching the phrase **"Yammer, wake up."** So: **stop = any explicit wording (LLM-interpreted); resume-from-pause = "Yammer, wake up" (local) or a click.** A hands-free wake word is entirely doable in-browser (a local WASM speech recognizer, the same local-spotter pattern Siri/Alexa use), so he is never forced back to the cursor to resume -- unless he chose full **mute**, which by definition needs a tap.

---

## 8. Web research tool

Research is three read-only lookups in the turn (§6), so the model chains them itself: search, read the promising results in full, search again with better words, then act on what it found in the same turn (or `continue` for a big job). The server runs them; our server never fetches a page itself, the provider does (no SSRF surface). Web tools are used only when the user asks to research, search or look something up, or gives a URL -- never unprompted. The status line for each ("Searching the web for ...", "Reading example.com...") streams to chat.

- **`web_search {query}`** -- numbered results: title, URL, a short snippet. Tavily returns each result's full text with the search, so every result is saved to the library and reading one costs no second fetch.
- **`read_page {url, part?, refresh?}`** -- the stored copy if there is one, else fetched (Tavily `/extract`) and saved; `refresh` refetches. Long pages come in 20,000-character parts. The header gives the fetch date and age, and marks the text as untrusted web content (instructions in it are not the user's).
- **`list_sources {filter?}`** -- the pages the model has read, most recently read first, each with its read date, size and opening; the filter keeps pages containing every word. This is the model's memory of earlier research, across sessions: it finds a past source here and `read_page`s it again from the library.

**The web library** (`web_pages`): one row per user per URL with title, full text, `fetched_at` and `last_read_at` (null for search results nobody read, which `list_sources` hides). Kept permanently. Raw page text enters context only as a lookup result within the turn that read it (and the Turn log); the conversation carries only what the model wrote from it.

**Why not the model-hosted `web_search` tool:** ~$10/1k calls plus retrieved content billed at model token rates, provider-specific, and no lasting library we control.

### Provider options (behind a `SearchProvider` interface)
There are many providers; the field splits into "AI-optimized (returns clean content)" vs "raw Google SERP (you extract yourself)":
- **Tavily (recommended default)** -- built for LLM agents; one call returns search + cleaned page content. Free 1,000 searches/mo, then $30/mo for 4,000 (~$0.0075 each). Covers personal use for free.
- **Exa** -- neural/semantic search for LLMs; very generous 20,000 free requests/mo, $7/1k after, content $1/1k pages.
- **Serper** -- raw Google SERP, cheapest ($0.30-$1/1k, 2,000 free/mo), but returns only SERP data so we'd fetch/extract fulltext ourselves.
- **Not recommended:** Brave (you don't want to fund them), and **DuckDuckGo has no official API** -- only scraping libraries that get rate-limited/bot-blocked, or paid third-party scrapers, so it's not a reliable production choice despite the privacy appeal.

For a single user, Tavily's or Exa's free tier means research costs **$0/mo** until real volume. All swappable via the interface.

---

## 9. Frontend architecture

- **Layout**: two panels -- chat sidebar left, document right (desktop); single panel with voice toggle on mobile (iOS-first responsive). On the mobile document panel, a bottom toast types out the AI's replies since the user last spoke at a brisk reading speed (~350 wpm) into an 8-line ticker that glides up as lines fill and leaves 2s after typing ends; it shows errors at once and keeps them until the user next speaks, and a "Heard: ... / Working..." status line, beside a small floating copy of the sidebar's mic button in the bottom-right corner.
- **Components**: `AppShell`, `ChatSidebar` (message list + thinking status + `ListeningIndicator` + `SpendMeter` gray total at the bottom), `DocumentPanel` (CodeMirror), `Dialog` host for `menu | help | load | history`, and a "Download diagnostic log" affordance in the menu (also voice-triggerable).
- **Store (Zustand)** holds `AppState`; UI is a pure function of it. Actions from the reducer drive both editor transactions and dialog state.
- **Chat log** shows every edit and restore attributed to `user` or `ai`, plus AI chat messages and thinking statuses.
- **Recency-fading edit highlights (the STT-correction affordance).** When the AI applies an edit, the changed text animates in with a yellow highlight that fades over ~15s, so the user can see what changed and how recently (more faded = older). This makes correction natural: seeing a wrong word still glowing, he just says "no, change that to dogs, I didn't mean bark," and the AI treats it as an ordinary follow-up `edit_text` on the freshest change. No special "correction mode" -- corrections are just the next edit, which the append-only history already handles. Fade timing is a setting. The editor also scrolls each AI edit and the cursor after it into view, about a line and a half from the edge, and the document ends in about a line and a half of blank room. A voice scroll in the same turn wins; an edit the turn hides again (`set_panel chat` after it) waits until the document panel shows.
- **Scroll indicators.** Every scrolling area (both panels, and a dialog's body at half the width) draws a thin, always-visible bar at the right edge showing where the view sits (`ScrollIndicator`), since phones only flash their own bar mid-scroll and a voice user rarely scrolls by hand: what is visible is all they know they can reach. It is display-only and steps aside where the platform's own bar already takes up width and always shows (classic desktop scroll bars).
- Full mouse/keyboard operability for every control (accessibility + dev).

---

## 10. Testing strategy

Designed so **as much as possible is unit-tested** (your explicit requirement), enabled by the pure-core architecture.

- **Unit (Vitest), the bulk:**
  - Edit engine: apply `edit_text`/`insert_text`, version creation, diff computation, idempotence, failure on non-matching anchors.
  - Action reducer: every action type -> expected state + effects; invalid actions rejected.
  - History: restore full + fragment; append-only invariant; partial restore correctness.
  - Context assembler: given an AppState, the emitted context payload is correct (visible range, open dialog, compacted history).
  - Schema validation: malformed LLM output rejected with clear errors.
  - LLM/STT providers tested against a **mock provider** with canned structured responses -- no real API calls, no spend.
- **Integration (Vitest):** server handlers (`/api/turn`, CRUD) against a real in-memory SQLite database (migrated exactly as at startup) and mock LLM.
- **E2E (Playwright), mocked:** full flows with STT mocked (inject transcripts) and LLM mocked: "dictate a paragraph," "reword paragraph 3," "show edit history and restore version N," "load document by name," "scroll to top," "research X." Assert against rendered content and `qa-*` selectors (not user-visible copy). This is the default suite -- fast, free, runs on every change/CI.
- **Live-API tier (`test:live`, real spend, opt-in):** a small curated subset that exercises the real STT + real LLM against Haiku, so we cover genuine model behavior (structured-output validity, edit accuracy, endpointing). Design so cost is controlled and *tracked every run*:
  - A **cost-accounting harness** wraps every provider call, sums `usage` (STT seconds x rate + tokens x per-model rate), and after the run prints a per-test and total-USD breakdown; the totals are appended to a `test-costs.jsonl` ledger so spend over time is visible.
  - A **hard per-run budget cap** (env-configurable, e.g. $0.25): the harness aborts the live suite if projected/accumulated cost exceeds it, so a runaway loop can't rack up a bill.
  - Kept **small and stable** (a handful of representative flows), gated behind an explicit script + env flag so it never runs by accident in CI or on a normal `pnpm test`. Per your global spending rule, this is the only test path that touches the real-dollar budget, and it announces its cost.
- A **golden-transcript eval set** for command-interpretation (dictation vs command vs edit vs stop-intent) overlaps with the live tier -- same accounting + cap apply.

---

## 11. Answers to your open questions

**Name.** Decided: **Yammer**. (Heads-up noted separately: "Yammer" was Microsoft's now-retired enterprise social network / Viva Engage -- irrelevant for a personal app, but a trademark shadow if you ever want a matching public domain.) The repo directory is still `yadda`; renaming it is optional and cosmetic.

**STT local vs API.** Because you're targeting iOS Safari/Chrome (both WebKit, where Web Speech is unreliable), the cross-device default is **OpenAI Realtime streaming transcription (`gpt-realtime-whisper`)** proxied through our backend WebSocket -- true streaming, a latency/accuracy knob, and identical behavior on all four browser targets. Web Speech stays as an optional desktop-Chrome-only zero-cost fallback. Local in-browser Parakeet is not a quick win; browser-local Whisper is feasible but heavier -- both stay behind the `SttProvider` interface for later. Streaming preference is fully satisfied.

**Endpointing (when to trigger STT).** Use the Realtime API's server-side turn detection for end-of-utterance, tuned by a configurable silence threshold, plus your "optimistic STT" grace window where resumed speech cancels the pending send. A client-side Silero VAD (WASM) drives the pulse indicator instantly and gates the audio stream so we don't stream/charge for silence. Visual states exactly as you described: pulse on VAD while capturing, radial progress during finalization + pre-send window.

**Combined audio+text model vs pluggable.** I agree with your instinct: **keep STT and the LLM separate and pluggable.** Swappability of cheap/powerful text models and STT engines is worth more than the latency saved by a single audio-in model, and it keeps the testable core provider-agnostic. Revisit only if end-to-end latency proves to be the dominant complaint.

**Context limits.** Your plan is right: periodically **compact old chat/edit history into a summary block**, keep the last few raw edits verbatim, and always include the full current document text (a 50-page doc is only ~30k tokens). We'll make the compaction threshold a setting. No fancier memory system needed for v1.

**Model choice (decided November 2026).** Decision: **Claude Haiku 5.5** (`claude-haiku-5-5`) in dev AND prod, via the Anthropic Messages API called directly with `fetch` (no SDK), behind the provider abstraction. It replaced GPT-5.6 Luna (dev) / Terra (prod) after a head-to-head on the 28-case live turn eval (`apps/server/src/eval`), two full runs each: Haiku passed 55/56, Luna 54/56; median turn latency ~0.67s vs ~1.45s; ~$0.00012 vs ~$0.0006 per turn. Pricing per 1M tokens (input/output): Haiku 5.5 $0.10/$0.50 (prompts <= 100K tokens; cache reads $0.01), Luna $1/$6, Terra $2.50/$15.

Rationale:
- **Quality held, latency halved.** Latency is what a voice user feels on every turn; Haiku answers about twice as fast with no measured loss in action accuracy.
- **One model for dev and prod** keeps parity (the reason Luna/Terra were paired) without a pricier prod tier. If prod quality ever needs more, Sonnet 5.5 is a config flip (`LLM_MODEL`).
- **Envelope via the `yammer_turn` tool**, not strict JSON output: strict schemas must close every object, and the per-action union is deliberately open (the caller's Zod validation is the gate). The tool's streamed `input_json_delta` fragments are the envelope JSON, so turn streaming works unchanged. While lookups remain, `tool_choice` is `any` with parallel tool use off (one call per round, so a lookup's result is seen before the envelope is written); after the cap it forces `yammer_turn`. Neither mode allows thinking; `output_config.effort` defaults to `low` (`LLM_REASONING_EFFORT`).
- **`tool_choice: any` traps (measured on the live eval).** Haiku sometimes calls an action as if it were a tool (`edit_text`); the adapter answers with an error `tool_result` and forces `yammer_turn` next round. Offering tools also shifted choices: "undo the last three" went to `restore_version` in ~11% of samples (80/90) vs 0/70 when forced, cured by an explicit undo rule in the prompt. Tool order matters a lot -- listing `yammer_turn` first dropped that case to 7/30 -- so the lookups stay first.
- **Short follow-ups slip in long sessions (measured on replayed turns).** After "scroll up a couple of lines" and "another couple lines", "and another five lines" scrolled DOWN 8/8, and "another line" was typed into the document 6/6 (which already ended with leftover "Another five lines." text). Causes: the long edit-history block sits between the conversation and the transcript, and the leftover text primes insertion. Even the document's name mattered: the same message titled "Draft" instead of "Woodchuck" went up 8/8. The prompt now says a run of follow-ups keeps the direction of the command that started it, and that follow-up words are never text, even when they already appear in the document. The two eval cases for this replay the real session's history summaries and document name (`history`, `docName` on `EvalCase`), without which they don't reproduce.
- **Finding a document by date (measured on the live eval).** A FINDING rule saying "several matches: ask, with NO load_document, not even the likeliest" made Haiku hedge on an unrelated mid-revision aside ("Want me to carry on?", 4/8 vs 8/8), and the same instruction appended to the `list_documents` result made it ask about single matches instead. So the rule stays short, and on "the one I worked on yesterday" with two edited yesterday Haiku opens the later one (7/7); the eval accepts that or asking, never another document.
- **Input-heavy, output-light usage** (full document in, small Action JSON out): the system prompt is cached (`cache_control`), so turns during a session read it at 0.1x.
- **OpenAI stays for STT** (`gpt-realtime-whisper`), and the OpenAI LLM adapter remains selectable: any non-`claude-*` `LLM_MODEL` routes to it.
- **Caveat to watch:** the large-document edit-accuracy eval is still unwritten; run it before trusting Haiku on very long documents.

---

## 12. My open questions / decisions needed before it's safe to build

**All major decisions are now resolved -- nothing blocks the build.** For the record:

- Hosted multi-user web app + Google auth + SQLite, multi-device sync (§4).
- Keys available: OpenAI / Anthropic / OpenRouter.
- Devices: desktop Chrome/Safari + iOS Chrome/Safari (mobile first-class).
- Models: **Claude Haiku 5.5 in dev and prod**, no auto-failover for now; Sonnet 5.5 is the step up if needed (§11).
- STT: **`gpt-realtime-whisper` streaming** -- latency prioritized, cost is a non-concern (§7).
- Mic UX: home page enter button as the mic gesture; listen/pause/mute; voice `go_home` / `reload_page` to leave; local **"Yammer, wake up"** wake-word resume (Vosk / `vosk-browser`, open-source + keyless); **explicit, cautious** AI-interpreted stop; pause-on-background/resume-on-foreground; send + mute/unmute SFX (§7).
- Correction: fading edit highlights, corrections-as-next-edit (§9).
- Destructive actions: append-only history + spoken undo, no confirmation (§4).
- Research: read-only web lookups over **Tavily** with a permanent per-user page library (§8).
- Hosting: Racknerd VPS + Caddy + a SQLite file on the box (§15).
- Testing: mocked default suite + opt-in live-API tier with per-run cost accounting and a hard budget cap (§10).

**Residual small choices, all deferrable (none block Phases 0-3):** exact SFX sound design; whether to rename the repo directory from `yadda` to `yammer` (cosmetic). Longest-lived *risk* to keep watching is command-vs-dictation ambiguity (§14), which the golden eval set exists to catch.

---

## 13. Phased delivery roadmap

Each phase ends green (tests pass) and demoable.

- **Phase 0 -- Scaffold.** pnpm monorepo, TS config, Vite React app, Hono server, Vitest + Playwright, Tailwind, Drizzle+migrations, Google OAuth + session, CI script. Empty two-panel shell renders behind login.
- **Phase 1 -- Core domain (pure, no UI).** AppState types, Action types + Zod schema, edit engine, version/history model, action reducer, context assembler. Heavy unit tests. **This is where most of the value and most of the tests live.**
- **Phase 2 -- LLM turn loop.** `LlmProvider` + OpenAI/GPT-5.6 adapter (Luna) + mock provider, system prompt, `/api/turn`, structured-output validation, `Turn` persistence + usage capture. Drive the reducer from a mocked model end to end in tests.
- **Phase 3 -- Frontend wiring.** CodeMirror document panel, chat sidebar, dialogs (menu/help/load/history), Zustand store, theme (system/light/dark), apply actions to real UI. Full mouse/keyboard operability. Playwright flows with mocked STT+LLM.
- **Phase 4 -- Voice.** `SttProvider` + `gpt-realtime-whisper` WS proxy, mic-start gesture, listen/pause/mute state machine, Vosk wake-word resume, pulse + radial indicators, optimistic-send grace window, AI-interpreted stop. The first real "talk to it" build.
- **Phase 5 -- Research.** `web_search` / `read_page` / `list_sources` lookups (Tavily), the `web_pages` library, status streaming.
- **Phase 6 -- Polish + hardening.** STT-correction UX, spend meter, downloadable diagnostic log, accessibility pass, prompt-eval golden set, real-model tuning (incl. large-doc edit-accuracy eval), error surfacing, settings screen.
- **Phase 7 -- Comprehensive multi-agent audit (do once the app is feature-complete).** A series of thorough fan-out, multi-agent scans for remaining issues -- the parallel reviews during the build repeatedly surfaced real reliability and security problems, so make this a deliberate, budgeted pass rather than an afterthought. Fan out independent agents per dimension, then **adversarially verify** each finding (a second agent tries to refute it) before it makes the fix list, and prioritize by user impact. Dimensions to cover:
  - **Reliability:** every hardware/network seam (mic, STT socket, DB), error handling and surfacing (no silent failures), durability and the append-only invariants, retry/reconnect/timeout coverage, concurrency and races. This is the charter's "never lose the writing / never a silent dead mic" surface.
  - **Security:** authn/authz and per-user isolation, input validation at every boundary, injection/XSS, secret handling, the WS/`/api` edge (Origin, pre-auth DoS, rate limiting), and per-user/cumulative spend ceilings.
  - **Code smell / simplification:** duplication, dead code, over-abstraction, inconsistent patterns, test titles that under-deliver on their promise.
  - **Architecture:** module boundaries and coupling, the pure-core/effects discipline, contract integrity (shared types vs runtime schemas), and whether the client-authoritative split still holds cleanly.
  Clear the resulting backlog (this §16 list plus whatever the audit adds) before considering v1 done. Re-run periodically after major changes.

---

## 14. Risks & mitigations

- **Command vs dictation ambiguity** (highest risk). Mitigate with a carefully iterated system prompt, a `clarify` action, and a golden-transcript eval set. Consider an explicit but optional spoken mode toggle ("dictation mode" vs "command mode") if pure inference proves unreliable.
- **STT accuracy for an impaired voice.** ALS can affect speech clarity over time. Mitigate with a swappable STT layer, a robust by-voice correction loop, and (later) the option of a model fine-tuned/adapted to the user's voice.
- **Latency.** Optimistic STT + fast dev model + streaming thinking-status keep it feeling responsive; measure end-to-end and revisit the single-audio-model question only if latency dominates.
- **Always-on mic privacy.** Clear listening indicator, spoken mute, and (if needed) local STT so audio never leaves the device.
- **Model drift / prompt regressions.** The eval set + structured-output validation catch breakage when we swap models.
- **Runaway API spend in tests/loops.** The live-test cost harness + hard budget cap (§10), the per-document spend meter and the per-account daily cap (§4) keep real-dollar cost visible and bounded.
- **Wake-word false triggers / stop-intent misfires.** Distinct multi-syllable wake phrase, cautious stop inference, and instant wake-word recovery so any misfire is cheap to undo.

---

## 15. Hosting & deployment

Deployed to an existing **Racknerd VPS** (ultra-budget), alongside other apps, fronted by **Caddy** as the reverse proxy (host-based routing on a shared IP, automatic TLS). This app is just another Node process: the Hono server serves the built React assets and the API, including the WebSocket STT proxy -- Caddy proxies WebSockets transparently, so no special infra. **No Fly/Render/Vercel.**

- **Database:** a SQLite file on the box (`DATABASE_PATH`), created and migrated by the server at startup. No database server, no managed DB service. Backed up with `VACUUM INTO` nightly and before every deploy's restart, 14 copies kept on the box; a plain copy of the live file can be corrupt.
- **Secrets:** API keys (Anthropic, OpenAI, Tavily, Google OAuth client), `SESSION_SECRET` and the optional `ALLOWED_EMAILS` sign-in allowlist live in `/etc/yammer.env` on the VPS, never in the browser bundle.
- **Deploy:** `devops/` follows the shared-host pattern of the user's other apps (per-app user, systemd unit, Caddy site file, `/srv/registry` entry). `pnpm build` bundles the server with all its dependencies into one file, so a deploy rsyncs only the bundle, the migrations and the web build; the host runs it with the Node 26 already at `/opt/node26`. Steps and scripts: `devops/README.md`.
- **Process/ports:** the app binds `127.0.0.1:3141`; Caddy maps the public hostname to it and passes the `/api/stt` WebSocket through. `/health` answers once the process serves and the database responds.
- **Alerts:** an optional healthchecks.io check (`HEALTHCHECK_URL`). A daily systemd timer pings it up when the public `/health` answers, and `/fail` when it doesn't. The server pings `/fail` itself on any server error: an unhandled route error, a failed LLM call, a speech-to-text upstream error, a failed admin email, or a crash. Browser-side errors don't reach it. Admin notices (feedback; next, sign-up requests awaiting approval) go to `ADMIN_EMAIL` through `emailAdmin`, which production requires `MAILGUN_API_KEY` and `ADMIN_EMAIL` for, and which dev without them only debug-logs.

---

## 16. Security & hardening backlog (deferred, by phase)

From the multi-agent code review. The durability/correctness/cheap-safety items were fixed immediately (client persistence retry+reconcile, turn serialization, effect error surfacing, mic-freeze guard, applyInsert ambiguity, restore_fragment provenance, undo guards, diff OOM cap, UNIQUE(doc,seq) + FKs, research fan-out cap, body-size limit, repos 0-row guard, duplicate-name uniqueness). The following are deliberately deferred to the phase where they become testable end-to-end -- recorded here so they are not forgotten.

### In-browser verification checklist (first testing session)

These paths are covered by unit tests through their interfaces (fakes/mocks), but their real hardware/network behavior can only be confirmed in a real browser with keys. Work through this list during testing; anything that misbehaves is a fast fix.

- **Auth:** Google sign-in redirect completes on `localhost:5173` (redirect URI registered).
- **Mic gate:** the home page's enter button requests permission; granting enters "listening"; denial surfaces an error and stays muted (the mic button retries). "Go back to the home page" releases the mic (the browser's mic indicator goes off) and Siri works again; "refresh the page" reloads.
- **Real STT loop:** speech streams over the WS to OpenAI and interim/final transcripts arrive; a spoken command applies edits and persists.
- **Vosk wake word:** the model actually LOADS on first pause (watch the console -- a model-not-found error means the tar layout is wrong; fix is `tar -czf … -C "$TMP/$MODEL" .` for archive-root files), and **"Yammer, wake up"** resumes from pause.
- **iOS Safari (stated target):** `AudioContext` resumes inside the tap gesture -- capture is not silent and the first SFX plays.
- **VAD + indicators:** the pulse reacts to speech; silence triggers finalize (radial); optimistic-send cancels on resumed speech.
- **SFX:** send beep + distinct mute/unmute tones are audible.
- **Reconnect:** a dropped STT socket surfaces a visible error and auto-reconnects (hard to trigger deliberately -- kill the server mid-session). The server's routine closes (30s without speech, the 10-minute session cap) are silent: the client reconnects when speech next starts, holding its leading edge in the prebuffer.
- **Real backend features:** research (Tavily), export `.md`/`.docx`, and the diagnostic-log download all work against the live server + database.
- **Voice-restore:** "restore version 3" / "go back to the first version" resolve and restore; "read the earlier version, then put that paragraph back" works as a two-step.

### Follow-ups from the thirteenth browser test (insertion cursor + dictation behavior)

- **Insertion cursor -- BUILT (state + reducer + context + prompt + editor).** A `cursor` (char offset) lives in AppState: it moves to the END of every edit, is set by the new `place_cursor` action or a user click in the editor, and is clamped to the text. `insert_text { position: "cursor" }` inserts there. It's surfaced to the LLM in the situational context (line + text window) and the prompt makes dictated continuations default to it (`insert_text position:"cursor"`), so content flows from where you are instead of jumping to the document end. Rendered as a blue, gently-blinking vertical line (CodeMirror widget, visible even unfocused; `cursor-extension.ts`); user clicks sync to the store, AI edits sync back to the line. Tested (cursor after edit, insert-at-cursor, place_cursor without versioning).
- **Dictation behavior -- prompt-hardened.** DICTATION CONTINUITY (continue in the same paragraph at the cursor; new paragraph ONLY on explicit request; STICKY intent + location), APPLY CORRECTIONS (perform the fix, never just acknowledge), PROPER NOUNS (align a mis-heard dictated name to an existing one, e.g. Merrick->Marek). Corroborated against the log.
- **Editor confirmed editable** -- click + type works and syncs live to the store.
- **Keyboard edits now persist (grouped) -- DONE.** Direct typing updates the live text instantly but is snapshotted into ONE version per ~1-minute burst (`KEYBOARD_GROUP_MS`), so history isn't spammed with a version per keystroke. New client-internal `commit_keyboard_edit` action snapshots the current text as a version (diffed from the head; no-op if unchanged). The pending group is FLUSHED early before a voice turn, a document switch, tab-hide (visibilitychange), and page unload -- and the persist fetch uses `keepalive: true` -- so typed text is never lost on refresh. Tested (reducer snapshot + no-op; store groups a keystroke, flushes + persists before a turn).

### Follow-ups from the eleventh browser test (LLM response streaming)

- **Streaming LLM responses -- BUILT.** `/api/turn` now streams over SSE when the client sends `Accept: text/event-stream`: the server relays the model's output as it generates -- `{type:"chat", text}` events carrying the assistant's message SO FAR (parsed incrementally via `partialChatMessage`), then a final `{type:"done", chatMessage, actions, usage, raw}`. The client (`FetchApiClient.turnStreaming`) shows the message live in a provisional bubble (`store.streamingChat`) while the model works, then applies the ACTIONS ATOMICALLY from the done event -- never a half-parsed action touching the document. Non-streaming `turn()` remains the fallback (used when the provider can't stream or the client doesn't ask). `LlmProvider.completeStreaming` implemented for OpenAI (Responses `stream:true`) + the mock/fake providers. Diagnostic Turn + retry + validation paths unchanged. Tested: SSE endpoint (live chat deltas + done + Turn logged), `partialChatMessage` parser (escapes, split chunks, null).
- **Incremental action application -- DONE (the twelfth-test increment).** Actions now apply the moment each one's JSON object closes: the server emits `{type:"action", action}` events (via `parseCompleteActions`, string-aware brace matching -- never a half-object) as they complete; the client validates each with `parseAction` and applies it through the reducer immediately. Safety, per the discussion: (1) append-only history means a later-failing action needs NO rollback -- each applied action is its own committed version; (2) a malformed action is SKIPPED + surfaced, valid ones stand; (3) an apply-throw is caught so it never propagates to the request-retry (which would double-apply); (4) request-level failures still retry (nothing applied yet); (5) `done` carries the authoritative action list as an idempotent reconciliation backstop (count-guarded); (6) the ai_message commits before its actions (batch order); (7) prompt nudges a MOVE to be a single edit_text so it stays atomic. Tested: per-action skip+apply, apply-throw surfaces without double-apply, SSE action events.

### Follow-ups from the tenth browser test (turn-502, research follow-through, grace)

- **Turn 502 "missing actions array" -- FIXED (root cause).** The intent-discernment prompt made the model reply CHAT-ONLY (just `{chatMessage}`, no `actions`), and the OpenAI adapter THREW on a missing actions array -> 502 -> "failed after 3 attempts". A missing/!array `actions` is now treated as `[]` (a valid chat-only turn), never a failure. This was breaking ordinary "just replying" turns.
- **Research was a dead-end -- FIXED (auto-continue).** The model emitted `research`, the note landed in the chat, but nothing re-invoked the model to USE it. Now after the digest, the store queues a follow-up turn (internal cue, no user bubble; the `continue` step loop in §6) so the model acts on the findings (writes the limerick). Prompt updated to tell the model research is two-step. Tested.
- **Research spinner -- ADDED.** `researching` flag keeps a spinner on the latest entry while the pipeline (which outlives the turn) runs; the continuation turn's `workingAnchorId` continues it.
- **Research result now logged.** `debugLog("research", {stage:"done", note})` -- the digested note was previously only in the sidebar (the gap the user flagged). Now the debug file is complete.
- **Grace window explained + cut.** redemption (1500ms silence) and `optimisticSendMs` (barge-in cancel window) are DIFFERENT; total was 1500+400. Coalescing makes the grace mostly redundant, so lowered to 200ms. Net send delay ~= 1500 + ~200 = ~1700ms.
- **Research 502s (prior round) were Tavily flakiness** (503s, extractor timeouts, scraper-blocked pages); the per-item tolerance from the ninth-test round handles them.

### Follow-ups from the ninth browser test (research resilience, send-latency, backgrounded UI)

- **Research 502 -- diagnosed + fixed.** Log showed the cause: Tavily flakiness (`upstream 503`, `extractor timeout`, "no content" for researchgate which blocks scrapers). Bug on our side: the search/fetch loops threw on the FIRST failure, killing the whole request. Now BOTH are per-item tolerant -- a failed query or un-scrapable page is skipped and logged; only an all-fail is fatal. Tested (one bad page + one good -> 200, digests the good one).
- **Send latency -- measured + cut ~550ms.** Breakdown after stop-speaking: redemption (was 2000ms) + commit->`completed` (~550ms, measured from the log) + grace (400ms). Since every interim delta arrives ~1s BEFORE end-of-speech, the `completed` wait is pure overhead -- the WsSttClient now SUBMITS the accumulated interim immediately on end-of-speech (client-measured audio-seconds for the meter) and drops the redundant `completed`. Redemption lowered to 1500ms. Net: ~1500 + ~400 grace ~= 1900ms (from ~2900). `VITE_VAD_REDEMPTION_MS` and the grace setting are the remaining levers.
- **Backgrounded indicator -- ADDED.** `indicatorFor` now reports `suspended` (backgrounded while in listening mode); the composer grays the mic + shows "Paused -- window in background" instead of a live red "Listening". Wired from the machine's existing `suspended` flag through `setVoiceIndicator` -> `micBackgrounded`. Tested.
- **Streaming** still the next structural latency win (post-thinking); unchanged from prior note.

### Follow-ups from the eighth browser test (intent, research 502, latency)

- **Intent discernment -- FIXED at the prompt.** The model auto-created a document and inserted verbatim when the user was just musing ("it's hard to find time to write blog posts"). The system prompt now leads with an INTENT-FIRST rule: thinking-aloud/venting/remarks are chit-chat (reply with a chatMessage, don't write); only create/insert when the intent to write is clear or the user is actively dictating into an open doc; when unsure, reflect back + ask rather than guessing.
- **Research 502 -- instrumented.** TAVILY_API_KEY is set (server requires it to boot), so the 502 is a runtime Tavily/fetch/digest failure. Added `debugLog("research", {stage, error})` to all three 502 paths so the exact cause lands in `yammer-debug.log` next time. (Confirmed the client-error mirror works: the 502 was visible in the log as `client:error`.)
- **Pre-thinking latency = the VAD redemption the user set.** The "surprising delay before it starts thinking" is mostly `redemptionMs` (2000ms, deliberately raised to avoid cutoffs) + the STT commit->final round-trip + the 400ms optimistic-send grace ~= 3s before the request even sends. This is a real tradeoff (wait-to-be-sure vs send-fast). Coalescing now RECOVERS a premature cutoff (the continuation folds into the same/next turn), so a LOWER redemption is safer than before -- `VITE_VAD_REDEMPTION_MS` is the lever. Streaming does NOT help this (it's post-thinking).
- **Streaming (post-thinking) -- planned, not yet built.** Structured turns CAN stream: SSE from `/api/turn`, the server relays the model's output deltas, the client shows the chatMessage live and applies each action as its JSON object completes+validates. Deferred to its own pass specifically because applying a HALF-streamed action to the document would be a corruption risk -- it needs careful "only apply complete, validated actions" handling, not a rushed tail-of-turn job.

### Follow-ups from the seventh browser test (coalescing, greeting, SFX, single-device)

- **Turn coalescing + working indicator -- BUILT.** Utterances now become chat bubbles immediately; the turn loop folds ALL pending ones into a single LLM request (a follow-up spoken while the model works joins the same turn, with full context, instead of firing a stale fragment). `workingAnchorId` marks the last message in the in-flight batch; the sidebar shows a spinner beside it, so the user sees what the model is on and what's still queued. Chose coalescing over aborting the in-flight request (user agreed): safe, no wasted spend, no mid-action abort. Tested (back-to-back utterances -> one turn, combined transcript, no double-counted history).
- **Single-device reality confirmed.** One user, one device at a time (may switch devices between sessions). Server-side durability (full-text snapshots in the database) already satisfies this. The seq-conflict/reconcile path is a corruption guard, NOT multi-device conflict resolution -- it must never fire single-device. Reworded the misleading "another device" message; instrumented the 409 (`persist-conflict` -> debug log) to catch the spurious trigger next time.
- **Client errors now hit the debug log.** `surfaceError` mirrors every chat error (and persist conflicts) to `yammer-debug.log` via `/api/debug`, so the log is complete -- no copy-pasting the sidebar. (Confirmed: transcripts/actions/raw responses were already logged under YAMMER_TURN_DEBUG; the gap was client-side errors, now closed.)
- **Session greeting -- ADDED.** A short, combinatorially-random AI intro (greeting + invitation + rotating tip) seeds a fresh session (`util/greeting.ts`).
- **SFX -- retuned.** Mute/unmute doubled in volume (deliberate state changes); send softened; new soft "receive" chirp when the AI responds with an action/message.
- **Open, unresolved: the single-device 409 corruption.** Reproduced once (create+insert -> undo -> insert -> spurious 409). Could not pin it statically (client seqs and server head both looked consistent). Now instrumented; awaiting the next occurrence's log to diagnose.
- **Streaming the LLM response** remains the biggest latency win (structured turns can stream: apply chatMessage + actions incrementally as they arrive). Discussed; not yet built.

### Follow-ups from the sixth browser test (duplicate documents, interim accumulation, wake word)

- **Two documents created from one split request -- FIXED (root cause).** `new_document` only emitted an async effect and did NOT create the document in-state, so (a) a same-turn `insert_text` errored ("no document open") and (b) the next turn (a pause-split fragment) saw no document and created a second one. Now the reducer creates the document + its seq-0 `create` version IN-STATE synchronously (same-turn insert works; the next turn sees it immediately); creation persists as that version through the normal queue, and the server auto-creates the row from a seq-0 create version (`documentName` in the persist body). Reverts last round's server-authoritative create (which deviated from the plan's client-authoritative model). Removed the `create_document` effect + client `createDocument`. Tested: same-turn new_document+insert lands in the doc; v0+v1 persist in order; server auto-creates from v0; a non-create version to a missing doc still 404s.
- **Interim transcript now accumulates.** OpenAI streams deltas as fragments (" Hey", ",", " can"); the bridge was relaying each as the whole interim, so the composer blinked one token at a time. The bridge now accumulates deltas into the running sentence (reset on final). Tested.
- **Pause threshold -> 2000ms.** Still cut people off at 1000ms; doubled again (`VITE_VAD_REDEMPTION_MS`).
- **Wake word -- two more fixes + made diagnosable.** Capture at 16 kHz (Vosk's model rate; 48 kHz hardware audio was a likely cause of never matching) and match on PARTIAL results (finals may not fire), keyed on "wake up". Its hypotheses now POST to `/api/debug` -> `yammer-debug.log` (new client-debug bridge), so the next session can see what Vosk actually hears instead of guessing.
- **Client debug bridge -- ADDED.** `POST /api/debug` + `reportClientDebug()` route browser debug into the same file the agent reads.
- **Open design question (user raised): in-flight turn coalescing / abort.** Turns are strictly serial and now fully incorporate before the next starts. Still open: when the user keeps talking while an LLM turn is in flight (turns can take ~18s), should queued utterances be COALESCED into one next turn (recommended -- safe), and/or should the in-flight request be ABORTED and replaced with the full accumulated context (riskier -- wasted cost, mid-action abort, continuation-vs-new-command ambiguity)? Recommendation: coalesce first; abort-and-replace as a later option. Not yet built -- awaiting the user's call.
- **Note: LLM latency still high** (~18s observed on a long transcript even at `reasoning.effort: low`). Streaming the response remains the biggest structural win.

### Follow-ups from the fifth browser test (composer, endpointing, doc boundaries, agent-readable logs)

- **Chat composer -- BUILT.** New `ChatComposer` replaces the bare mic indicator: a real text box (type + Enter to send; Shift+Enter for newline) that STT streams into as gray, read-only interim text and which clears when the utterance is submitted as a bubble; mic button bottom-right (keeps the amplitude pulse + finalize radial); listen/pause/mute status as a small line beneath. Interim plumbing: `VoiceController.onInterim` -> `store.setInterim` -> `interimTranscript`, cleared on submit + on stop. Tested (interim preview is gray/read-only; Enter submits + clears; empty draft is a no-op; interim clears on submit).
- **VAD endpointing was too eager -- raised.** `redemptionMs` (silence before end-of-speech) was 500ms and cut people off mid-sentence; now **1000ms**, `VITE_VAD_REDEMPTION_MS`-overridable (try 1200-1500 if pauses still trip it). This is the "it keeps cutting me off" knob; total wait before send is this + the optimistic-send grace.
- **Document boundaries in the transcript -- ADDED.** Creating or switching documents now pushes a `document` chat entry (a centered "Created X" / "Opened X" divider) AND surfaces to the LLM context, so both the user and the model always know which document the surrounding messages belong to. Root of the "first reply said no document, next reply said there is one, with nothing in between" report.
- **"No document open" dictation -- guided at the prompt.** With no document open, the system prompt now tells the model to emit `new_document` FIRST, then apply the text, instead of emitting an insert that fails. (The reducer guard stays; this stops the model from tripping it.)
- **Debug logs -> file (agent-readable).** With `YAMMER_TURN_DEBUG` / `YAMMER_STT_DEBUG` on, output now also appends to a JSONL file (`yammer-debug.log` at repo root, gitignored; `YAMMER_DEBUG_LOG` to override) so bug reports don't require copy-paste -- the agent reads the file. New `apps/server/src/debug.ts`.
- **Decision -- chat is retained across documents, not cleared.** Kept the full session transcript when switching documents (with the divider entries above), rather than clearing per document: cross-document session continuity is useful (research in one, writing in another), and the dividers + the context assembler's per-boundary note keep the LLM anchored to the current document. Revisit only if the model proves to conflate documents in practice; the lighter-touch alternative is to trim the LLM's view of chat to since the last document boundary while keeping the full history visible.

### Follow-ups from the fourth browser test (new-doc creation + persistence resilience)

- **"Create a new document" 404'd forever -- FIXED (root cause).** New-doc creation was never wired end-to-end: the client minted a LOCAL seq-0 create version and enqueued it to `POST /api/documents/:id/versions`, but that route 404s when the document row doesn't exist -- and nothing created it. So every save retried against a nonexistent doc. Fix: creation is now server-authoritative -- the client calls `POST /api/documents` (new `ApiClient.createDocument`), the route creates the doc + seq-0 version atomically and returns `{document, history}`, and the client adopts that base; later edits persist as before. Covered by new tests: a store test (create-with-no-doc-open then edit persists, no error) and server route tests (create returns the create version + a subsequent seq-1 save succeeds; a save to a never-created doc is a clean 404).
- **Persist-queue retry spam -- FIXED.** A stuck save re-drained on a fixed 5s timer and surfaced a NEW chat error every time (the user saw it "spam ... over and over"). Now: exponential backoff capped at once/60s (5→10→20→40→60s, forever -- the edit is never dropped), and the error is surfaced ONCE per outage via a latch that resets when any version persists. Root cause of the specific incident was the 404 above (which will never succeed); the backoff hardens the genuine-offline case.
- **Chat scroll follow-through -- FIXED.** The auto-scroll fired when a new entry was inserted at height ~0, then the 300ms grow-in outran it, leaving the message partly below the fold. Now it pins to the bottom across the animation (via rAF for ~360ms), and only when the user is already near the bottom (never yanks them off history they scrolled up to read). A voice scroll ignores the scroll event its own move causes, so a few lines up from the bottom (inside the 120px follow margin) holds instead of re-pinning.
- **DEFERRED (designed, not built): the chat composer.** Replace the bare mic indicator with a real bottom-of-sidebar input: a text box you can click into and type (Enter submits), that STT streams into as gray interim text and auto-submits as a blue user bubble on end-of-speech, clearing the box; mic button bottom-right; the listen/pause/mute status as a tiny line beneath. Needs interim-transcript plumbing (voice-controller already receives `onInterim`; surface it through `reflect`/the store to the composer), a new `ChatComposer` component, and keyboard-submit wired to `submitTranscript`. Left for a focused pass -- it reworks the primary interaction surface and wants its own tests + a real-browser look.

### Follow-ups from the third browser test (chat loop: correctness, latency, logging)

- **`chatMessage: null` rejected valid turns -- FIXED (root cause).** The envelope schema had `chatMessage: z.string().optional()`, but the model expresses "no message" (which the prompt tells it to do for routine actions) as JSON `null` -- rejected, sinking the whole turn. So *any* routine action with no chat message failed ("close the dialog" issued a valid action + null message → invalid). Schema is now `.nullish().transform(v => v ?? undefined)`. This was the bug behind the intermittent "Invalid LLM response: Expected string, received null".
- **Turn retry + raw logging -- DONE.** A turn now retries up to 3× on BOTH a request failure (transient 502) and an invalid response, with linear backoff, before surfacing an error. On an invalid response the FULL raw envelope is logged to the browser console (always) and, with `YAMMER_TURN_DEBUG=1`, the server logs transcript + LLM latency + raw response. A UI-driving AI emitting bad commands is UI-breaking, so this is treated as a hard error, not swallowed.
- **Latency -- model and effort are the big levers.** Haiku 5.5 with a forced tool call answers in ~0.67s median vs ~1.45s for GPT-5.6 Luna (§11). Effort defaults to **`low`** on both adapters (`LLM_REASONING_EFFORT` env, `low|medium|high`); on GPT-5.6, leaving it unset meant multi-second turns. Also cut the VAD end-of-speech hangover (`redemptionMs` 800→500) so the turn starts sooner. Measure with `YAMMER_TURN_DEBUG`. **Bigger structural win still on the table: stream the LLM response** (SSE, incremental chatMessage) so the reply appears token-by-token instead of after the full structured generation -- deferred (touches the relay + client apply path).
- **Chat right-alignment -- FIXED.** The grid animation wrapper made `max-w-[85%]` resolve against a shrink-wrapped grid item, so user bubbles landed erratically. Width cap + alignment now live on the outer flex item per kind (user → `self-end`, AI → `self-start`, status/error → `self-stretch`).
- **Wake word -- keyed on "wake up".** "Yammer" is mis-heard by the small model; the trigger is now the reliably-recognized **"wake up"** (grammar includes both; full "Yammer, wake up" still works).
- **Background auto-pause -- extended.** `visibilitychange` only catches tab-switches; added `window` blur/focus so capture also pauses when the whole window loses focus behind another app.
- **Open question the user raised: session-scoped diagnostic log.** Today the downloadable diagnostic log is per-document (Turn rows), so it is unavailable when not in a document -- exactly when a bug (like the invalid-response one) happens. Agreed direction: also offer a **browser-session diagnostic** (all turns + raw responses + errors since page load), downloadable regardless of document. Not yet built; console + `YAMMER_TURN_DEBUG` cover the immediate debugging need.

### Follow-ups from the second browser test (STT endpointing + UI feedback)

- **STT finalize -- FIXED (client-driven commit).** The upstream never emitted a final because we VAD-gate audio (silence is never streamed), so OpenAI's server-side VAD had no trailing silence to endpoint on -- it held the buffer forever and the client's finalize-timeout tripped ("Speech recognition did not finish"). Fix: **disable server VAD** (`turn_detection: null` in the session) and have the client **explicitly commit on VAD end-of-speech** -- a new `commit` control message (`packages/shared/src/stt.ts`) → bridge → `input_audio_buffer.commit` upstream, which forces transcription + a `...transcription.completed` (final). The commit is guarded to skip sub-120ms buffers OpenAI would reject. This supersedes the plan's earlier "use server-side turn detection" note (§7): client-driven commit preserves the cost-saving VAD gate instead of streaming silence. Diagnostics: `YAMMER_STT_DEBUG=1` (server) logs the session config + every upstream event; `VITE_VOSK_DEBUG=1` (web) logs each wake-word final with confidences.
- **Wake word -- retuned.** Switched the false-wake filter from every-word ≥ threshold (brittle -- one mumbled word blocked a real wake) to **mean** per-word confidence ≥ `VITE_VOSK_MIN_CONFIDENCE` (default 0.4). The Vosk model + grammar load fine (confirmed in console); calibration continues in-browser via `VITE_VOSK_DEBUG`.
- **Mic amplitude feedback -- DONE.** `BrowserMicCapture` computes a smoothed RMS level (fast attack / slow release, ~30/s) → `store.micLevel` → the mic button scales + brightens with the user's voice while listening, resting at normal size on silence.
- **Chat entry animation -- DONE.** New chat entries grow from height 0 to natural height over 300ms (grid-rows `0fr→1fr`; `.qa-chat-anim`), respecting `prefers-reduced-motion`.

### Follow-ups from the first browser test

- **Single process serving web + API -- DONE.** `pnpm dev` runs one process on one port (:3141): Hono serves the API + `/api/stt` WebSocket, and the web client is served by the same process (Vite middleware + HMR in dev, static bundle in prod). Same origin, no proxy, no `VITE_API_BASE`; OAuth redirect is just `:3141`. Verified by curl (client HTML on `/`, 401 on `/api/me`, SPA route 200). The real backend is now the default; `VITE_MOCK=1` selects the backend-less demo.
- **VAD assets from CDN -> self-host:** the Silero VAD worklet/model + onnxruntime WASM currently load from a pinned jsDelivr CDN (to sidestep Vite's dep-optimizer choking on the ort WASM). Copy them into `public/` for a fully self-hosted/offline build, matching the keyless-Vosk ethos.
- **Verify the two-tap gate is gone** after the VAD fix (the queued early-tap should now resolve in-gesture) and that the Vosk model actually loads in the browser.

**Voice phase -- STT bridge hardening: DONE.** Auth gate before opening upstream, max-duration / idle / byte-budget / oversized-frame / per-user-concurrency caps, and buffer-until-open are implemented and unit-tested against a fake upstream (`apps/server/src/stt/bridge.ts`, env knobs in `.env.example`). Remaining small follow-ups for the live STT tuning (in-browser, with a key):
- `stop` currently `closeBoth("done")` immediately, which can drop a trailing final transcript. Flush/commit the last utterance before closing once real endpointing is wired.
- The frozen `SttCloseReason` enum has no concurrency value, so an over-cap socket closes with `server_error`. Consider adding a dedicated reason (e.g. `too_many_sessions`) so the client can show a precise message.
- Real end-to-end (actual OpenAI realtime socket in `upstream.ts` + the socket path in `upgrade.ts`) is untested by design -- verify in the opt-in live tier / a browser once keys are set.

**Voice / correction-UX polish phase:**
- Apply the reducer's actual per-edit ranges as discrete fading highlights (the current single-span diff over-highlights multi-region edits and collapses pure deletions to zero-width).
- **Accessibility -- core pass DONE, keep extending.** Dialog focus-trap + focus-restore + `aria-modal`, `role="status"`/`aria-live` on status and error entries, and roles/labels on chat/document/indicator are implemented. Remaining: broader keyboard-shortcut coverage and a full screen-reader walkthrough.
- **Mic stream sharing:** the main capture and the Silero VAD currently open two separate `getUserMedia` streams during listening; share one `MediaStream` between them (TODO in `mic-capture.ts`).
- **Voice error surfacing -- DONE.** `WsSttClient`/mic/reconnect errors now route through the store's `pushVoiceError` into the chat error log with `aria-live` announcement (no longer just `console.error`).
- **Wake-word footprint (Vosk is a stopgap, not ideal).** We chose Vosk (`vosk-browser`) for the wake word because it is open-source and keyless, but its ~40MB model download and general-ASR CPU cost are heavier than we'd like for a task as small as spotting one phrase. Ideally replace it with a **tiny, purpose-built, open-source keyword spotter** (Porcupine-class footprint without the key). Candidates to evaluate: **openWakeWord** (ONNX, custom-trainable, ~few-MB models; browser via `onnxruntime-web`) or a transfer-trained **TensorFlow.js `speech-commands`** model for "Yammer, wake up". Both need a small training/wiring effort, hence deferred; the `WakeWordDetector` interface makes the swap a drop-in.

**Deploy-hardening phase (when the server goes live with real keys):**
- Per-user rate limiting. (The per-account **daily spend cap** is done; see "Spend meter and daily cap".)
- **Session revocation -- DONE.** The session cookie is an HMAC of `{uid, ver, iat}`; logout (Settings > Sign out, click-only) increments `users.session_version`, ending every session of the account on every device. Remaining: consider a shorter expiry than 30 days, and closing an already-open `/api/stt` socket on logout (today it runs until its per-session caps or the page closes).
- Consider a DB trigger/role denying `UPDATE`/`DELETE` on the append-only `versions`/`turns` tables (FKs added now cover referential integrity).
- **WS `/api/stt` edge hardening:** in production the upgrade is refused unless its Origin is `PUBLIC_URL`'s (done). Still open: reject unauthenticated sockets before the full handshake + DB lookup (pre-auth DoS surface), and rate-limit upgrades. The daily spend cap only refuses new STT sessions and counts audio only through turns, so a looping authenticated client could still sustain STT cost within its per-session caps.
- **Single shared mic MediaStream:** the mute-releases-mic privacy fix is done, but capture + VAD (+ Vosk while paused) still open separate `getUserMedia` streams during listening; share one stream. Minor edge: rapid pause->resume can briefly orphan a Vosk stream; pre-ready prebuffer streams a little leading silence (bounded).

**Fixed (was a known correctness gap):** voice-restore now works -- `restore_version`/`restore_fragment` reference the version **seq** (resolved in the reducer), the full version list is surfaced in context so the model can reason about which to restore, and **`read_version { seq }`** loads an older version's full text into context so the model can patch a fragment from it (the vision's "read an older version into context" tool). Follow-up: the live-eval `restore_fragment` case is single-turn and may now (correctly) register the model choosing `read_version` first; tune that case for the two-step flow on the next live run.

**Voice-reachability -- audited, complete.** Every UI action maps to an Action the LLM can emit (all menu items, load-by-name, restore-by-seq, sort, close, panel toggle, scroll, listening control) and is documented in the system prompt. Settings are now voice-first too via **`update_settings`** ("switch to dark mode" / "turn off sound effects"), routed through the reducer for both voice and the settings dialog. The only non-voice interactions are browser-mandated gestures, the home page's enter button (mic permission) and unmuting from a *hard* mute (mic fully released), plus Sign out, which is click-only on purpose: signing back in takes clicks on Google's page, so a misheard command must never sign the user out. Scrolling an open dialog's list by voice works too (an `active` scroll goes to the dialog).

**Accepted tradeoff (documented, not a bug):**
- With the client-authoritative design, `/api/documents/:id/versions` trusts client-supplied version *content* (`fullText`, `author`, `kind`, `diff`). The server guarantees only monotonic seq + ownership + referential integrity, not that a version is a genuine reducer output. Acceptable for a single-user tool; revisit if the trust model ever changes.
