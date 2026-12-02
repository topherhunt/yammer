import type {
  ActiveDocument,
  DocumentMeta,
  LlmResult,
  Settings,
  SortKey,
  TurnOutcome,
  Version,
} from "@yammer/shared";
import type { DailySpend } from "@yammer/core";
import { ApiError } from "./client";
import type {
  ApiClient,
  DocumentPayload,
  FeedbackRequest,
  PersistUndo,
  TurnRequest,
  TurnStreamCallbacks,
} from "./client";

// The real backend client: a thin HTTP wrapper over apps/server's routes. The
// server is a THIN RELAY for turns and the authoritative store for documents;
// this client applies nothing itself -- the store owns the reducer and hands the
// resulting Version back via persistVersion. Every call carries the session
// cookie (credentials: "include") and fails explicitly on a non-2xx response.

/** A failed response as an ApiError, carrying the server's `error` text when its body has one. */
async function apiError(label: string, res: Response): Promise<ApiError> {
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  const detail = typeof body?.error === "string" ? body.error : undefined;
  return new ApiError(`${label} failed: ${res.status} ${detail ?? res.statusText}`, res.status, detail);
}

export class FetchApiClient implements ApiClient {
  /** e.g. "https://yammer.example.com" or "" for same-origin. No trailing slash. */
  private readonly base: string;

  constructor(base: string) {
    this.base = base.replace(/\/$/, "");
  }

  private url(path: string): string {
    return `${this.base}${path}`;
  }

  /** Fetch JSON, failing loudly on a non-2xx status (never silently degrade). */
  private async requestJson<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(this.url(path), {
      credentials: "include",
      ...init,
    });
    if (!res.ok) throw await apiError(`${init?.method ?? "GET"} ${path}`, res);
    return (await res.json()) as T;
  }

  /** Shorthand for a JSON-body request (sets the content-type + serializes). */
  private jsonInit(method: string, body: unknown): RequestInit {
    return {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    };
  }

  async turn(req: TurnRequest): Promise<LlmResult> {
    return this.requestJson<LlmResult>("/api/turn", this.jsonInit("POST", req));
  }

  async turnStreaming(
    req: TurnRequest,
    cb: TurnStreamCallbacks,
  ): Promise<LlmResult> {
    const res = await fetch(this.url("/api/turn"), {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify(req),
    });
    if (!res.ok) throw await apiError("POST /api/turn", res);
    // The server may decline to stream (no SSE content-type) -- fall back to JSON.
    if (!res.body || !(res.headers.get("content-type") ?? "").includes("event-stream")) {
      return (await res.json()) as LlmResult;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let final: LlmResult | null = null;
    let errorMessage: string | null = null;

    const handle = (dataLine: string) => {
      if (!dataLine) return;
      const evt = JSON.parse(dataLine) as {
        type: string;
        text?: string;
        action?: unknown;
        chatMessage?: string | null;
        actions?: unknown[];
        usage?: LlmResult["usage"];
        raw?: unknown;
        message?: string;
      };
      if (evt.type === "status") {
        if (evt.text === undefined) throw new ApiError("turn stream sent a status with no text", 502);
        cb.onStatus(evt.text);
      } else if (evt.type === "chat") cb.onChat(evt.text ?? "");
      else if (evt.type === "action") cb.onAction(evt.action);
      else if (evt.type === "done") {
        final = {
          ...(evt.chatMessage != null ? { chatMessage: evt.chatMessage } : {}),
          actions: evt.actions ?? [],
          usage: evt.usage!,
          raw: evt.raw,
        };
      } else if (evt.type === "error") errorMessage = evt.message ?? "stream error";
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let sep: number;
      // SSE events are separated by a blank line; each carries one `data:` field.
      while ((sep = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        const data = frame.replace(/^data: ?/, "");
        handle(data);
      }
    }
    if (errorMessage) throw new ApiError(`turn stream failed: ${errorMessage}`, 502);
    if (!final) throw new ApiError("turn stream ended with no result", 502);
    return final;
  }

  async listDocuments(sort: SortKey): Promise<DocumentMeta[]> {
    const { documents } = await this.requestJson<{ documents: DocumentMeta[] }>(
      `/api/documents?sort=${encodeURIComponent(sort)}`,
    );
    return documents;
  }

  async getDocument(
    documentId?: string,
    byName?: string,
    byDate?: string,
  ): Promise<DocumentPayload> {
    const id = documentId ?? (await this.resolveDocumentId(byName, byDate));
    const [{ document }, { versions }] = await Promise.all([
      this.requestJson<{ document: ActiveDocument }>(`/api/documents/${id}`),
      this.requestJson<{ versions: Version[] }>(`/api/documents/${id}/versions`),
    ]);
    return { document, history: versions };
  }

  /** Resolve a name/date reference to a document id via the list endpoint. */
  private async resolveDocumentId(byName?: string, byDate?: string): Promise<string> {
    const { documents } = await this.requestJson<{ documents: DocumentMeta[] }>(
      "/api/documents",
    );
    if (byName) {
      // Spoken names carry no reliable casing, so case is the only thing ignored.
      const wanted = byName.toLowerCase();
      const matches = documents.filter((d) => d.name.toLowerCase() === wanted);
      if (matches.length === 0) throw new Error(`No document named "${byName}".`);
      if (matches.length > 1) {
        throw new Error(`${matches.length} documents are named "${byName}"; open one by its id.`);
      }
      return matches[0]!.id;
    }
    if (byDate) {
      // Match a document created or updated on the given date (ISO prefix).
      const match = documents.find(
        (d) => d.createdAt.startsWith(byDate) || d.updatedAt.startsWith(byDate),
      );
      if (!match) throw new Error(`No document dated "${byDate}".`);
      return match.id;
    }
    throw new Error("getDocument requires a documentId, byName, or byDate.");
  }

  async renameDocument(documentId: string, name: string): Promise<void> {
    await this.requestJson(
      `/api/documents/${documentId}`,
      this.jsonInit("PATCH", { name }),
    );
  }

  async persistVersion(
    version: Version,
    undo?: PersistUndo,
    documentName?: string,
  ): Promise<void> {
    const body: Record<string, unknown> = { version };
    if (undo) {
      body.undoStack = undo.undoStack;
      body.undoCursor = undo.undoCursor;
    }
    if (documentName !== undefined) body.documentName = documentName;
    await this.requestJson(`/api/documents/${version.documentId}/versions`, {
      ...this.jsonInit("POST", body),
      // Survive a page unload (e.g. a keyboard-edit flush on refresh), so the version
      // still reaches the server. Bodies are small snapshots, within the keepalive cap.
      keepalive: true,
    });
  }

  async persistSettings(settings: Settings): Promise<void> {
    await this.requestJson("/api/settings", this.jsonInit("PUT", { settings }));
  }

  async reportTurnOutcome(turnId: string, outcome: TurnOutcome): Promise<void> {
    await this.requestJson(
      `/api/turns/${encodeURIComponent(turnId)}/outcome`,
      this.jsonInit("POST", outcome),
    );
  }

  async exportDocx(documentId: string): Promise<Blob> {
    const res = await fetch(
      this.url(`/api/documents/${documentId}/export?format=docx`),
      { credentials: "include" },
    );
    if (!res.ok) {
      throw new Error(`export docx failed: ${res.status} ${res.statusText}`);
    }
    return res.blob();
  }

  async getDiagnostics(
    sessionId: string,
    documentId: string | null,
  ): Promise<Record<string, unknown>> {
    const query = new URLSearchParams({ sessionId });
    if (documentId) query.set("documentId", documentId);
    return this.requestJson<Record<string, unknown>>(`/api/diagnostics?${query}`);
  }

  async sendFeedback(req: FeedbackRequest): Promise<void> {
    await this.requestJson("/api/feedback", this.jsonInit("POST", req));
  }

  async getSpend(): Promise<DailySpend> {
    return this.requestJson<DailySpend>("/api/spend");
  }

  async logout(): Promise<void> {
    await this.requestJson<{ ok: true }>("/auth/logout", { method: "POST" });
  }
}
