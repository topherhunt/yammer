import { z } from "zod";

/** What the client did with one turn's response, reported after applying it. */
export const turnOutcomeSchema = z.object({
  /** One entry per raw action the model returned, in order. "rejected" = valid but
   * the reducer refused it (e.g. an anchor that didn't match); "invalid" = failed
   * schema validation and was never applied. */
  actions: z.array(
    z.object({
      status: z.enum(["applied", "rejected", "invalid"]),
      error: z.string().optional(),
    }),
  ),
  /** Set when the response as a whole was unusable, so nothing was applied. */
  responseError: z.string().optional(),
  documentIdAfter: z.string().nullable(),
  documentVersionIdAfter: z.string().nullable(),
});

export type TurnOutcome = z.infer<typeof turnOutcomeSchema>;
