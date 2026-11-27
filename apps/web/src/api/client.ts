import type {
  ActiveDocument,
  DocumentMeta,
  LlmResult,
  Settings,
  SituationalContext,
  SortKey,
  TurnOutcome,
  Usage,
  Version,
} from "@yammer/shared";

// The surface the store's edge needs from the backend. Every method is scoped
// to the signed-in user server-side. The frontend slice ships the interface and
// a MockApiClient (below/in mock-client.ts); a fetch-backed implementation is
// wired at integrate time against apps/server's routes.

/** A turn as POST /api/turn takes it. The ids and chatKeep feed the server's turn
 * log (apps/server/src/api/turn-log.ts). */
export interface TurnRequest {
  transcript: string;
  context: SituationalContext;
  /** Fresh per request (each retry is its own turn). */
  turnId: string;
  /** One per page load. */
  sessionId: string;
  /** The previous turn this session sent, whose chat `chatKeep` refers to. */
  prevTurnId: string | null;
  /** How many leading context.recentChat lines the previous turn also sent. */
  chatKeep: number;
  documentId: string | null;
  /** The version the context's document text is (the active document's head). */
  documentVersionId: string | null;
  /** STT audio-seconds for this utterance, folded into the turn's usage. */
  sttSeconds?: number;
  /** Opaque STT provider metadata, persisted to the diagnostic log. */
  sttMeta?: unknown;
}

/** A document plus its append-only version history, as returned by load/create. */
export interface DocumentPayload {
  document: ActiveDocument;
  history: Version[];
}

/** The digested research result: only the notebook note plus its billed usage
 * (raw pages never cross this seam). The usage is folded into the spend meter
 * exactly like a turn's usage. */
export interface ResearchResult {
  note: string;
  usage: Usage;
}

/** Which session and turn a research request belongs to, for the research log. */
export interface ResearchLogIds {
  sessionId: string;
  turnId: string | null;
}

/** The client's undo timeline, persisted alongside each version (N3). */
export interface PersistUndo {
  undoStack: string[];
  undoCursor: number;
}

/**
 * An HTTP failure that carries the numeric status, so the persist queue can
 * branch on 409 (seq-conflict -> reconcile) vs a transient error (retry). Thrown
 * by FetchApiClient on any non-2xx response; MockApiClient conforms by letting
 * tests throw errors that carry a `.status`.
 */
export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/** Live callbacks for a streamed turn. `onChat` gets the assistant's message so far
 * (replace, not append); `onAction` gets each complete, still-UNVALIDATED action as
 * its JSON closes (the store validates + applies each). */
export interface TurnStreamCallbacks {
  /** The server is running a lookup for the model ("Looking at your documents…"). */
  onStatus: (text: string) => void;
  onChat: (text: string) => void;
  onAction: (action: unknown) => void;
}

export interface ApiClient {
  /** POST /api/turn -- transcript + situational context in, structured LLM
   * result (unvalidated actions) out. The store validates with parseLlmResponse. */
  turn(req: TurnRequest): Promise<LlmResult>;
  /** POST /api/turn as an SSE stream: the same final LlmResult as turn(), but the
   * assistant's message (`onChat`) and each COMPLETE action (`onAction`) arrive live
   * as the model generates, so both the reply and the edits appear without waiting
   * for the whole response. Optional -- the store falls back to turn() when absent. */
  turnStreaming?(req: TurnRequest, cb: TurnStreamCallbacks): Promise<LlmResult>;

  listDocuments(sort: SortKey): Promise<DocumentMeta[]>;
  getDocument(
    documentId?: string,
    byName?: string,
    byDate?: string,
  ): Promise<DocumentPayload>;
  renameDocument(documentId: string, name: string): Promise<void>;
  /** Append a version to the doc's history. `undo` carries the client's undo
   * timeline (N3) so the server persists it alongside the snapshot. `documentName`
   * is sent so the server can auto-create the document when this is its seq-0
   * "create" version (client-authoritative creation); ignored otherwise. */
  persistVersion(
    version: Version,
    undo?: PersistUndo,
    documentName?: string,
  ): Promise<void>;
  persistSettings(settings: Settings): Promise<void>;

  /** Runs the server research pipeline; returns only the digested findings note
   * plus the call's billed usage (folded into the spend meter). */
  research(queries: string[], log: ResearchLogIds): Promise<ResearchResult>;
  /** POST /api/turns/:id/outcome -- what the store did with a turn's actions. */
  reportTurnOutcome(turnId: string, outcome: TurnOutcome): Promise<void>;
  /** Server-rendered .docx bytes (marked -> HTML -> html-to-docx). */
  exportDocx(documentId: string): Promise<Blob>;
  /** GET /api/diagnostics -- the server's diagnostic log (apps/server/src/api/
   * diagnostics.ts) for the document's sessions, or just this session with no
   * document open. Parsed, so the store can add its own client section. */
  getDiagnostics(sessionId: string, documentId: string | null): Promise<Record<string, unknown>>;
}
