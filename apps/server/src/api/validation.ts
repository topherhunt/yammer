// Request-body validation at the HTTP edge. The Action envelope is validated by
// @yammer/core's parseLlmResponse; these schemas cover the plain REST bodies.

import { z } from "zod";
import { situationalContextSchema } from "@yammer/shared";

// POST /api/turn body. The prompt renderer dereferences context.recentChat (and
// other fields) unconditionally, so a malformed context ({}) would 500; validating
// the whole request here turns that into a clean 400. `sttMeta` is opaque diagnostic
// metadata (provider/interim flags) recorded verbatim, so it stays unknown. The ids
// and chatKeep feed the turn log (turn-log.ts).
export const turnRequestSchema = z
  .object({
    transcript: z.string(),
    context: situationalContextSchema,
    turnId: z.string().min(1),
    sessionId: z.string().min(1),
    prevTurnId: z.string().nullable(),
    /** Leading context.recentChat lines unchanged since the previous turn. */
    chatKeep: z.number().int().nonnegative(),
    documentId: z.string().nullable(),
    /** The version the context's document text is (the active document's head). */
    documentVersionId: z.string().nullable(),
    sttSeconds: z.number().optional(),
    sttMeta: z.unknown().optional(),
  })
  .refine((r) => r.chatKeep <= r.context.recentChat.length, {
    message: "chatKeep exceeds context.recentChat.length",
    path: ["chatKeep"],
  });

export type TurnRequest = z.infer<typeof turnRequestSchema>;

export const settingsSchema = z.object({
  theme: z.enum(["system", "light", "dark"]),
  loadDocSort: z.enum(["name", "created", "updated"]),
  sfxEnabled: z.boolean(),
  silenceThresholdMs: z.number().nonnegative(),
  optimisticSendMs: z.number().nonnegative(),
  chatCompactThreshold: z.number().int().positive(),
});

export const sortKeySchema = z.enum(["name", "created", "updated"]);

/** Sanitize a document name into a safe download filename. */
export function sanitizeFilename(name: string): string {
  return (
    name
      .replace(/[^a-zA-Z0-9-_ ]+/g, "")
      .trim()
      .replace(/\s+/g, "_")
      .slice(0, 100) || "document"
  );
}

// POST /api/feedback body. A non-null clientLog (the browser's part of the
// diagnostic log) means the user chose to include the session log.
export const feedbackSchema = z.object({
  message: z.string().trim().min(1).max(20_000),
  sessionId: z.string().min(1),
  documentId: z.string().nullable(),
  clientLog: z.record(z.string(), z.unknown()).nullable(),
});
