// GET /api/diagnostics: the downloadable diagnostic log. Gathers every session that
// ran a turn against the document (plus the current one), rebuilds what the model
// saw on each turn from the turn log + stored versions, and checks each rebuild
// against the logged user_message_hash. A turn that cannot be rebuilt or does not
// match says so in its own entry; the export never silently drops one.

import type { Version } from "@yammer/shared";
import { rebuildContext } from "@yammer/core";
import type { Repos, ResearchRun, Turn } from "../db/repos";
import type { ChatLine, LookupCall } from "../db/schema";
import { renderUserMessage } from "./prompt";
import { sha256 } from "./turn-log";

export const DIAGNOSTICS_FORMAT = "yammer-diagnostics/2";

const HOW_TO_READ = [
  "sessions[].timeline is every LLM turn and research run of a session (one page load), oldest first.",
  "What the model saw on a turn = systemPrompts[turn.systemPromptHash] as the system prompt, systemPrompts[turn.envelopeSchemaHash] as the yammer_turn tool's input schema, and a user message rendered from: turn.context (dialog, panel, listening, cursor, chatSummary) + the document text of version turn.documentVersionSeq (in `versions`, numbered by line) + the edit-history list of versions v0..that seq + the chat (the previous turn's chat, first chatKeep lines, then chatAdded) + the opened version (turn.context.openedVersionSeq) + turn.transcript.",
  "turn.lookups lists, in order, the read-only tools the model called after that user message and before it answered; each result is exactly the text it got back. Their definitions are LOOKUP_TOOLS in apps/server/src/api/lookups.ts.",
  "turn.rebuild.verified = true means the server re-rendered that user message from stored data and it hashes identically to what was sent. Anything else (false, or an error) means the rebuild is NOT what the model saw.",
  "turn.response is the model's raw answer (actions are unvalidated). llmRawResponse is included only when the turn did not apply cleanly. turn.outcome is what the client did with each action, by position: applied, rejected by the reducer (error), or invalid (failed the schema). A missing outcome means the client never reported one (e.g. the tab closed).",
  "Research runs store result URLs and page sizes, never page text; the digested note is what the model later saw.",
  "`versions` holds the full text of every version of `document`. Turns on other documents are verified but their versions are not included.",
].join("\n");

interface TurnEntry {
  kind: "turn";
  id: string;
  createdAt: string;
  documentId: string | null;
  documentVersionSeq: number | null;
  transcript: string;
  sttMeta: unknown;
  context: Turn["context"];
  chatKeep: number;
  chatAdded: ChatLine[];
  llmModel: string;
  systemPromptHash: string;
  envelopeSchemaHash: string;
  rebuild: { verified: boolean } | { error: string };
  lookups: LookupCall[];
  response: {
    chatMessage: string | null;
    actions: unknown[] | null;
    usage: unknown;
    error: string | null;
    llmRawResponse?: unknown;
  };
  outcome: Turn["outcome"];
}

interface ResearchEntry {
  kind: "research";
  id: string;
  createdAt: string;
  turnId: string | null;
  queries: string[];
  trace: ResearchRun["trace"];
  promptHash: string | null;
  llmModel: string | null;
  note: string | null;
  usage: unknown;
  error: string | null;
}

export async function buildDiagnostics(
  repos: Repos,
  userId: string,
  documentId: string | null,
  currentSessionId: string,
) {
  const document = documentId ? await repos.documents.get(userId, documentId) : null;
  if (documentId && !document) return null;

  const sessionIds = documentId
    ? await repos.turns.sessionIdsForDocument(userId, documentId)
    : [];
  if (!sessionIds.includes(currentSessionId)) sessionIds.push(currentSessionId);
  const [turns, research] = await Promise.all([
    repos.turns.listForSessions(userId, sessionIds),
    repos.researchRuns.listForSessions(userId, sessionIds),
  ]);

  // Versions of every document the turns were based on, for the rebuild.
  const versionsByDoc = new Map<string, Version[]>();
  for (const t of turns) {
    if (t.documentId && !versionsByDoc.has(t.documentId)) {
      versionsByDoc.set(t.documentId, await repos.versions.listForDocument(userId, t.documentId));
    }
  }

  const chatById = new Map<string, ChatLine[]>();
  const entries = new Map<string, (TurnEntry | ResearchEntry)[]>(sessionIds.map((s) => [s, []]));
  for (const t of turns) {
    const chat = turnChat(t, chatById);
    chatById.set(t.id, chat);
    entries.get(t.sessionId)!.push(turnEntry(t, chat, versionsByDoc));
  }
  for (const r of research) {
    entries.get(r.sessionId)!.push({
      kind: "research",
      id: r.id,
      createdAt: r.createdAt,
      turnId: r.turnId,
      queries: r.queries,
      trace: r.trace,
      promptHash: r.promptHash,
      llmModel: r.llmModel,
      note: r.note,
      usage: r.usage,
      error: r.error,
    });
  }

  const hashes = new Set<string>();
  for (const t of turns) hashes.add(t.systemPromptHash).add(t.envelopeSchemaHash);
  for (const r of research) if (r.promptHash) hashes.add(r.promptHash);

  return {
    generatedAt: new Date().toISOString(),
    format: DIAGNOSTICS_FORMAT,
    howToRead: HOW_TO_READ,
    currentSessionId,
    document,
    systemPrompts: await repos.promptTexts.getMany([...hashes]),
    sessions: sessionIds.map((sessionId) => ({
      sessionId,
      timeline: entries
        .get(sessionId)!
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    })),
    versions: documentId ? await repos.versions.listForDocument(userId, documentId) : [],
  };
}

/** The full chat a turn sent: its predecessor's first chatKeep lines + its own. */
function turnChat(t: Turn, chatById: Map<string, ChatLine[]>): ChatLine[] {
  if (t.prevTurnId === null) return t.chatAdded;
  const prev = chatById.get(t.prevTurnId);
  if (!prev) {
    throw new Error(`turn ${t.id}: previous turn ${t.prevTurnId} is not in its session`);
  }
  return [...prev.slice(0, t.chatKeep), ...t.chatAdded];
}

function turnEntry(
  t: Turn,
  chat: ChatLine[],
  versionsByDoc: Map<string, Version[]>,
): TurnEntry {
  let documentVersionSeq: number | null = null;
  let rebuild: TurnEntry["rebuild"];
  try {
    let history: Version[] = [];
    if (t.context.document) {
      if (!t.documentId || !t.documentVersionId) {
        throw new Error("a document was open but the turn names no document version");
      }
      const all = versionsByDoc.get(t.documentId)!;
      const base = all.find((v) => v.id === t.documentVersionId);
      if (!base) {
        throw new Error(`version ${t.documentVersionId} of document ${t.documentId} is not stored`);
      }
      documentVersionSeq = base.seq;
      history = all.filter((v) => v.seq <= base.seq);
    }
    const message = renderUserMessage(rebuildContext(t.context, history, chat), t.transcript);
    rebuild = { verified: sha256(message) === t.userMessageHash };
  } catch (err) {
    rebuild = { error: err instanceof Error ? err.message : String(err) };
  }

  const clean =
    t.error === null &&
    t.outcome !== null &&
    t.outcome.responseError === undefined &&
    t.outcome.actions.every((a) => a.status === "applied");

  return {
    kind: "turn",
    id: t.id,
    createdAt: t.createdAt,
    documentId: t.documentId,
    documentVersionSeq,
    transcript: t.transcript,
    sttMeta: t.sttMeta,
    context: t.context,
    chatKeep: t.chatKeep,
    chatAdded: t.chatAdded,
    llmModel: t.llmModel,
    systemPromptHash: t.systemPromptHash,
    envelopeSchemaHash: t.envelopeSchemaHash,
    rebuild,
    lookups: t.lookups,
    response: {
      chatMessage: t.chatMessage,
      actions: t.actions,
      usage: t.usage,
      error: t.error,
      ...(clean ? {} : { llmRawResponse: t.llmRawResponse }),
    },
    outcome: t.outcome,
  };
}
