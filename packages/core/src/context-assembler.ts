import type {
  AppState,
  ChatEntry,
  CompactContext,
  SituationalContext,
  Version,
} from "@yammer/shared";
import { formatAge } from "./age";

// Turns AppState into the situational-context payload sent to the LLM each turn.
// Pure and data-only so it is trivially unit-testable; the server renders it
// into the user message.

export function numberLines(text: string): string {
  const lines = text.length ? text.split("\n") : [""];
  const width = String(lines.length).length;
  return lines
    .map((line, i) => `${String(i + 1).padStart(width, " ")} | ${line}`)
    .join("\n");
}

function chatText(entry: ChatEntry): { role: string; text: string } {
  switch (entry.kind) {
    case "user_message":
      return { role: "user", text: entry.text };
    case "ai_message":
      return { role: "assistant", text: entry.text };
    case "thinking":
      return { role: "status", text: entry.status };
    case "edit":
      return { role: entry.author, text: `[edit] ${entry.summary}` };
    case "restore":
      return { role: entry.author, text: `[restore] ${entry.summary}` };
    case "research":
      return { role: "assistant", text: `[research] ${entry.summary}` };
    case "document":
      return {
        role: "system",
        text: `[document ${entry.event}] The session ${entry.event} the document "${entry.name}". Messages below this line concern it.`,
      };
    case "error":
      return { role: "system", text: `[error] ${entry.message}` };
  }
}

// Cap on how many versions to list verbatim. The lines are short (~one per
// version), so this is cheap; older versions beyond it are summarized by count.
// The model needs this full-ish list to reason about which version to restore
// ("the version before I edited this paragraph") and to reference it by seq.
const MAX_HISTORY_LINES = 100;

// No ages here: rebuildContext re-derives this from the stored versions, and a
// rebuild cannot reproduce the client's clock. The open dialog carries them instead.
export function summarizeHistory(history: Version[]): string {
  if (history.length === 0) return "No edits yet.";
  const shown = history.slice(-MAX_HISTORY_LINES);
  const omitted = history.length - shown.length;
  const lines = shown.map(
    (v) => `v${v.seq} (${v.author}, ${v.kind}): ${v.summary}`,
  );
  const prefix =
    omitted > 0
      ? `${history.length} versions total; the ${omitted} oldest are omitted. Restore any listed version by its seq:\n`
      : `${history.length} version(s). Restore any by its seq:\n`;
  return prefix + lines.join("\n");
}

// The ages read as the dialog shows them, so "the one from three days ago" matches.
function dialogContents(state: AppState, now: Date): string {
  switch (state.openDialog) {
    case "load":
      return state.documents.length
        ? state.documents
            .map(
              (d) =>
                `- ${d.name} (created ${formatAge(d.createdAt, now)}, updated ${formatAge(d.updatedAt, now)})`,
            )
            .join("\n")
        : "No documents yet.";
    case "history":
      return state.history.length
        ? state.history
            .map((v) => `- v${v.seq} (${v.author}, ${formatAge(v.createdAt, now)}): ${v.summary}`)
            .join("\n")
        : "No history yet.";
    case "menu":
      return "Menu: New document, Load document, Rename, Edit history, Help, Download diagnostic log.";
    case "help":
      return "Help: speak naturally to write, edit, navigate, or research. Say an explicit phrase like \"stop listening\" to pause; say \"Yammer, wake up\" to resume.";
    case "settings":
      return `Settings: theme (${state.settings.theme}), sound effects ${state.settings.sfxEnabled ? "on" : "off"}. The user can change these here or by voice.`;
    case null:
      return "";
  }
}

/** The cursor's line + a short window of text on either side of it, so the model
 * can see exactly where dictated content will land. */
function cursorContext(
  text: string,
  cursor: number,
): { line: number; before: string; after: string } {
  const at = Math.max(0, Math.min(cursor, text.length));
  const line = text.slice(0, at).split("\n").length; // 1-based
  const before = text.slice(Math.max(0, at - 40), at);
  const after = text.slice(at, at + 40);
  return { line, before, after };
}

/** `now` dates the open dialog's ages; pass the client's clock. */
export function assembleContext(state: AppState, now: Date): SituationalContext {
  const doc = state.activeDocument;
  return {
    document: doc
      ? {
          name: doc.name,
          lineCount: doc.text.length ? doc.text.split("\n").length : 0,
          numberedText: numberLines(doc.text),
          cursor: cursorContext(doc.text, state.cursor),
        }
      : null,
    visible: doc
      ? {
          firstLine: state.documentScroll.firstVisibleLine,
          lastLine: state.documentScroll.lastVisibleLine,
        }
      : null,
    openDialog: state.openDialog
      ? { kind: state.openDialog, contents: dialogContents(state, now) }
      : null,
    activePanel: state.activePanel,
    listening: state.listening,
    chatSummary: state.chatSummary,
    // Everything since the checkpoint, verbatim. The checkpoint (chatSummarizedCount)
    // advances as the edge folds older chat into chatSummary, bounding this window.
    recentChat: state.chat.slice(state.chatSummarizedCount).map(chatText),
    historySummary: summarizeHistory(state.history),
    openedVersion: state.readVersion
      ? {
          seq: state.readVersion.seq,
          numberedText: numberLines(state.readVersion.text),
        }
      : null,
  };
}

/** Drop the parts of a context that are derivable from stored versions + the
 * turn log's chat chain, so a logged turn does not copy the document every time. */
export function compactContext(context: SituationalContext): CompactContext {
  const { document, recentChat: _chat, historySummary: _history, openedVersion, ...rest } = context;
  return {
    ...rest,
    document: document
      ? { name: document.name, lineCount: document.lineCount, cursor: document.cursor }
      : null,
    openedVersionSeq: openedVersion ? openedVersion.seq : null,
  };
}

/** Inverse of compactContext. `history` is the document's versions up to and
 * including the one the turn was based on (empty when no document was open). */
export function rebuildContext(
  compact: CompactContext,
  history: Version[],
  recentChat: { role: string; text: string }[],
): SituationalContext {
  const { document, openedVersionSeq, ...rest } = compact;
  const head = history.at(-1);
  if (document && !head) {
    throw new Error("rebuildContext: the turn had a document open but no versions were given");
  }
  let openedVersion: SituationalContext["openedVersion"] = null;
  if (openedVersionSeq !== null) {
    const opened = history.find((v) => v.seq === openedVersionSeq);
    if (!opened) {
      throw new Error(`rebuildContext: opened version v${openedVersionSeq} is not in the history`);
    }
    openedVersion = { seq: opened.seq, numberedText: numberLines(opened.fullText) };
  }
  return {
    ...rest,
    document: document ? { ...document, numberedText: numberLines(head!.fullText) } : null,
    recentChat,
    historySummary: summarizeHistory(history),
    openedVersion,
  };
}

/** How many leading chat lines two snapshots share, so a turn logs only the lines
 * added since the previous turn. */
export function commonChatPrefix(
  a: { role: string; text: string }[],
  b: { role: string; text: string }[],
): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i]!.role === b[i]!.role && a[i]!.text === b[i]!.text) i++;
  return i;
}
