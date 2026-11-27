// The turn log: one row per LLM request, written by the relay. It stores only what
// cannot be rebuilt from other tables (see the `turns` table in drizzle/); the
// diagnostic export (diagnostics.ts) rebuilds the rest and checks the rebuild
// against user_message_hash.

import { createHash } from "node:crypto";
import type { CompactContext, SituationalContext, Usage } from "@yammer/shared";
import { compactContext } from "@yammer/core";
import { yammerTurnJsonSchema } from "@yammer/providers";
import type { Repos } from "../db/repos";
import type { LookupCall } from "../db/schema";
import type { TurnRequest } from "./validation";

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** The envelope schema is part of what the model sees (as the yammer_turn tool's
 * input schema), so it is logged by hash like the system prompt. */
export const ENVELOPE_SCHEMA_TEXT = JSON.stringify(yammerTurnJsonSchema);

/** Everything about the request side of a turn, ready to write once the LLM
 * answers or fails. */
export interface PendingTurnLog {
  id: string;
  sessionId: string;
  prevTurnId: string | null;
  chatKeep: number;
  chatAdded: SituationalContext["recentChat"];
  documentId: string | null;
  documentVersionId: string | null;
  transcript: string;
  sttMeta: unknown;
  context: CompactContext;
  systemPromptHash: string;
  envelopeSchemaHash: string;
  userMessageHash: string;
  llmModel: string;
}

/**
 * Store the prompt texts and work out the chat delta. The client says how many
 * leading chat lines are unchanged since its previous turn (chatKeep); that is
 * only usable if the previous turn was logged in this session, otherwise this
 * turn stores its whole chat and starts a new chain.
 */
export async function prepareTurnLog(
  repos: Repos,
  userId: string,
  req: TurnRequest,
  systemPrompt: string,
  userMessage: string,
  model: string,
): Promise<PendingTurnLog> {
  const systemPromptHash = sha256(systemPrompt);
  const envelopeSchemaHash = sha256(ENVELOPE_SCHEMA_TEXT);
  await repos.promptTexts.ensure(systemPromptHash, systemPrompt);
  await repos.promptTexts.ensure(envelopeSchemaHash, ENVELOPE_SCHEMA_TEXT);

  let prevTurnId: string | null = null;
  let chatKeep = 0;
  if (req.prevTurnId !== null) {
    const prev = await repos.turns.get(userId, req.prevTurnId);
    if (prev && prev.sessionId === req.sessionId) {
      prevTurnId = prev.id;
      chatKeep = req.chatKeep;
    }
  }

  return {
    id: req.turnId,
    sessionId: req.sessionId,
    prevTurnId,
    chatKeep,
    chatAdded: req.context.recentChat.slice(chatKeep),
    documentId: req.documentId,
    documentVersionId: req.documentVersionId,
    transcript: req.transcript,
    sttMeta: req.sttMeta ?? null,
    context: compactContext(req.context),
    systemPromptHash,
    envelopeSchemaHash,
    userMessageHash: sha256(userMessage),
    llmModel: model,
  };
}

/** `lookups` holds the lookups that ran, also when a later step failed the turn. */
export type TurnLogResult = { lookups: LookupCall[] } & (
  | { ok: true; chatMessage: string | null; actions: unknown[]; raw: unknown; usage: Usage }
  | { ok: false; error: string; partialStream?: string }
);

export async function writeTurnLog(
  repos: Repos,
  userId: string,
  pending: PendingTurnLog,
  result: TurnLogResult,
): Promise<void> {
  await repos.turns.append(userId, {
    ...pending,
    createdAt: new Date().toISOString(),
    lookups: result.lookups,
    ...(result.ok
      ? {
          llmRawResponse: result.raw,
          chatMessage: result.chatMessage,
          actions: result.actions,
          usage: result.usage,
          error: null,
        }
      : {
          // What the model had streamed before it failed, if anything.
          llmRawResponse: result.partialStream ? { partialStream: result.partialStream } : null,
          chatMessage: null,
          actions: null,
          usage: null,
          error: result.error,
        }),
  });
}
