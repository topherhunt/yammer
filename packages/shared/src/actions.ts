import { z } from "zod";

// The Action protocol: the LLM never mutates state directly. It returns a
// validated envelope { chatMessage?, actions[] }; the pure reducer applies each
// action. Every schema here is the single source of truth -- TS types are
// inferred from these, never hand-written in parallel.

// -- Editing --------------------------------------------------------------

export const editTextAction = z.object({
  type: z.literal("edit_text"),
  // Anchored find/replace against the current document text. The model always
  // sees the current text, so anchors are stable. Ambiguous/missing anchors
  // fail loudly in the edit engine rather than silently no-op.
  edits: z
    .array(
      z.object({
        find: z.string().min(1),
        replace: z.string(),
        // 1-based; required only to disambiguate when `find` appears more than once.
        occurrence: z.number().int().positive().optional(),
      }),
    )
    .min(1),
});

export const insertTextAction = z.object({
  type: z.literal("insert_text"),
  position: z.union([
    z.literal("start"),
    z.literal("end"),
    // The current cursor (insertion point). Use this for dictated continuations.
    z.literal("cursor"),
    // `occurrence` (1-based) disambiguates when the anchor repeats; without it,
    // a repeated anchor throws rather than silently inserting at the first match.
    z.object({
      afterFind: z.string().min(1),
      occurrence: z.number().int().positive().optional(),
    }),
  ]),
  text: z.string().min(1),
});

/** Commit the current (keyboard-typed) document text as ONE version. Client-internal
 * -- emitted by the store's debounce, never by the LLM (not in the prompt). Groups a
 * burst of typing into a single history snapshot. */
export const commitKeyboardEditAction = z.object({
  type: z.literal("commit_keyboard_edit"),
});

/** Move the insertion cursor (the blue line) without editing text. */
export const placeCursorAction = z.object({
  type: z.literal("place_cursor"),
  position: z.union([
    z.literal("start"),
    z.literal("end"),
    z.object({
      afterFind: z.string().min(1),
      occurrence: z.number().int().positive().optional(),
    }),
  ]),
});

// A version seq -- the number shown in the edit history (v0, v1, ...). The model
// addresses versions by seq (it never sees the opaque version IDs) and usually
// returns a bare number, but sometimes slips and sends a string like "5" or "v5".
// Coerce those to a number so a formatting slip doesn't sink an otherwise-valid
// restore (previously threw "seq: Expected number, received string").
const seqSchema = z.preprocess((v) => {
  if (typeof v === "string") {
    const n = Number(v.replace(/^v/i, "").trim());
    return Number.isNaN(n) ? v : n;
  }
  return v;
}, z.number().int().nonnegative());

export const restoreVersionAction = z.object({
  type: z.literal("restore_version"),
  seq: seqSchema,
});

export const restoreFragmentAction = z.object({
  type: z.literal("restore_fragment"),
  seq: seqSchema, // version seq (see restore_version)
  // `find` locates the fragment in the CURRENT text; `replace` is the text
  // pulled from the older version. Applied like an edit, tagged as a restore.
  find: z.string().min(1),
  replace: z.string(),
});

// Load an older version's full text into context (the vision's "read an older
// version so it can patch a specific part"). The AI reads a version, then on a
// following turn issues restore_fragment / edit_text with the exact old text.
export const readVersionAction = z.object({
  type: z.literal("read_version"),
  seq: seqSchema,
});

// Relative navigation along the undo timeline. `count` supports "undo the last
// three actions". Undo/redo move a cursor over the timeline rather than just
// toggling the two most recent states, so repeated undos walk backward.
export const undoAction = z.object({
  type: z.literal("undo"),
  count: z.number().int().positive().optional(),
});

export const redoAction = z.object({
  type: z.literal("redo"),
  count: z.number().int().positive().optional(),
});

// -- Document management --------------------------------------------------

export const newDocumentAction = z.object({
  type: z.literal("new_document"),
  name: z.string().min(1).optional(),
});

export const renameDocumentAction = z.object({
  type: z.literal("rename_document"),
  name: z.string().min(1),
});

export const loadDocumentAction = z.object({
  type: z.literal("load_document"),
  documentId: z.string().min(1).optional(),
  byName: z.string().min(1).optional(),
  byDate: z.string().min(1).optional(),
});

// -- Navigation / UI ------------------------------------------------------

// Moves `count` lines of text or pages (90% of a screen; fractions allowed), or `end`:
// all the way up to the top or down to the bottom (the latest chat), ignoring count.
// Scrolling a panel also shows it on a phone, where only one panel is visible. An open
// dialog takes an `active` scroll; naming a panel closes the dialog to scroll that panel.
export const scrollAction = z.object({
  type: z.literal("scroll"),
  target: z.enum(["document", "chat", "active"]).default("active"),
  direction: z.enum(["up", "down"]),
  amount: z.enum(["line", "page", "end"]).default("page"),
  count: z.number().positive().default(1),
});

// The single way to open any dialog. `sort` is only meaningful for the load
// dialog, where it sets and persists the document sort order.
export const openDialogAction = z.object({
  type: z.literal("open_dialog"),
  dialog: z.enum(["menu", "help", "load", "history", "settings"]),
  sort: z.enum(["name", "created", "updated"]).optional(),
});

export const closeDialogAction = z.object({ type: z.literal("close_dialog") });

export const setPanelAction = z.object({
  type: z.literal("set_panel"),
  panel: z.enum(["chat", "document"]),
});

export const copyDocumentAction = z.object({
  type: z.literal("copy_document"),
  // Copies the full document to the clipboard. The edge writes both a
  // plaintext and a rendered-HTML flavor; the core only carries the text.
});

// Download the document as a file, titled with its name as an H1. ".md" is the text; ".docx" is converted
// at the edge (marked tokens -> docx, no system binary needed).
export const downloadDocumentAction = z.object({
  type: z.literal("download_document"),
  format: z.enum(["md", "docx"]),
});

// -- Listening control ----------------------------------------------------

export const setListeningAction = z.object({
  type: z.literal("set_listening"),
  state: z.enum(["listening", "paused", "muted"]),
});

// Leave the workspace for the home page and release the microphone, so the phone's
// own voice assistant can hear the user again. The session (chat, open document)
// stays in memory for when they come back.
export const goHomeAction = z.object({ type: z.literal("go_home") });

// Reload the page (which opens on the home page). Ends the in-memory session, but
// only once every edit has saved.
export const reloadPageAction = z.object({ type: z.literal("reload_page") });

// Change a user preference by voice ("switch to dark mode", "turn off sound
// effects"). Every field is optional -- only the provided ones are updated.
export const updateSettingsAction = z.object({
  type: z.literal("update_settings"),
  theme: z.enum(["system", "light", "dark"]).optional(),
  loadDocSort: z.enum(["name", "created", "updated"]).optional(),
  sfxEnabled: z.boolean().optional(),
  silenceThresholdMs: z.number().int().nonnegative().optional(),
  optimisticSendMs: z.number().int().nonnegative().optional(),
  chatCompactThreshold: z.number().int().positive().optional(),
});

// -- Meta -----------------------------------------------------------------

export const downloadDiagnosticsAction = z.object({
  type: z.literal("download_diagnostics"),
});

// Open the feedback dialog, setting whichever fields are given. Sending is a
// separate action the AI may only take in reply to a later message.
export const draftFeedbackAction = z.object({
  type: z.literal("draft_feedback"),
  message: z.string().optional(),
  includeSessionLog: z.boolean().optional(),
});

export const sendFeedbackAction = z.object({ type: z.literal("send_feedback") });

// Re-invoke the model once this turn's actions (and their loads) have landed, so
// one spoken command can take several steps ("open X, then add Y").
export const continueAction = z.object({ type: z.literal("continue") });

// NOTE: there is no `clarify` action. To ask a question instead of guessing, the
// model uses `chatMessage` with no mutating actions -- a single output channel for
// user-facing text, so one turn can never produce two near-duplicate bubbles.

export const actionSchema = z.discriminatedUnion("type", [
  editTextAction,
  insertTextAction,
  commitKeyboardEditAction,
  placeCursorAction,
  restoreVersionAction,
  restoreFragmentAction,
  readVersionAction,
  undoAction,
  redoAction,
  newDocumentAction,
  renameDocumentAction,
  loadDocumentAction,
  scrollAction,
  openDialogAction,
  closeDialogAction,
  setPanelAction,
  copyDocumentAction,
  downloadDocumentAction,
  setListeningAction,
  goHomeAction,
  reloadPageAction,
  updateSettingsAction,
  downloadDiagnosticsAction,
  draftFeedbackAction,
  sendFeedbackAction,
  continueAction,
]);

export type Action = z.infer<typeof actionSchema>;
export type ActionType = Action["type"];

/** The action types the model may emit: all but the client-internal commit_keyboard_edit. */
export const llmActionTypes: ActionType[] = actionSchema.options
  .map((o) => o.shape.type.value)
  .filter((t) => t !== "commit_keyboard_edit");

/** The full envelope the LLM must return every turn.
 *
 * chatMessage is nullish, not just optional: the model is told to use it sparingly
 * (no message for routine scroll/menu/edit turns), and it expresses "no message"
 * as an explicit JSON `null` -- which a bare `.optional()` would REJECT, sinking an
 * otherwise-valid turn ("close the dialog" issues a valid action + null message).
 * Normalize null -> undefined so downstream only ever sees `string | undefined`. */
export const llmResponseSchema = z.object({
  chatMessage: z
    .string()
    .nullish()
    .transform((v) => v ?? undefined),
  actions: z.array(actionSchema),
});
export type LlmResponse = z.infer<typeof llmResponseSchema>;
