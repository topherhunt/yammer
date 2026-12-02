// Golden instruction-interpretation cases for the live-API eval. These are DATA:
// each case is a starting document (optional), a natural-language transcript, and
// a TOLERANT assertion over the parsed { chatMessage, actions } the real model
// returns. Assertions check the action TYPE and its essential fields -- never
// exact wording -- so legitimate model latitude passes and only real
// misinterpretations fail.
//
// The AppState + SituationalContext for each case are built with @yammer/shared
// and @yammer/core (initialState + a seq-0 createVersion + assembleContext), so
// the model sees exactly the context the real turn loop would assemble.

import {
  applyTurn,
  assembleContext,
  createVersion,
} from "@yammer/core";
import {
  CONTINUE_CUE,
  initialState,
  READ_VERSION_CONTINUE_CUE,
  type Action,
  type ChatEntry,
  type ActionType,
  type AppState,
  type DialogKind,
  type FeedbackDraft,
  type Panel,
  type SearchResult,
  type SituationalContext,
  type Version,
} from "@yammer/shared";
import type { DocumentWithOpening } from "../api/lookups";

/** The shape the live suite feeds each assertion after parsing the model output. */
export interface TurnResult {
  chatMessage: string | null;
  actions: Action[];
  /** Names of the lookup tools the model called, in order. */
  lookups: string[];
}

export interface EvalCase {
  name: string;
  /** Starting document text; omitted for "no document open" cases (e.g. new doc). */
  docText?: string;
  /** The open document's name; defaults to "Draft". */
  docName?: string;
  /**
   * Older full-text snapshots that precede `docText`, oldest first. When present,
   * they build a real multi-version timeline (create + edits) so restore/undo cases
   * present the model with earlier versions it can point back to. `docText` is
   * always the current (latest) text; `priorTexts[0]` becomes the create version.
   */
  priorTexts?: string[];
  /**
   * A real session's edit history, oldest first, the last entry being the current
   * version: each becomes a version of `docText`, since the model sees these lines
   * but never those versions' text. Can't be combined with `priorTexts`.
   */
  history?: (Pick<Version, "author" | "kind" | "summary"> & { createdAt?: string })[];
  /** A dialog to present as already open (close_dialog / restore-from-history cases). */
  openDialog?: DialogKind;
  /** The feedback draft, required with openDialog "feedback". */
  feedback?: FeedbackDraft;
  /** The panel showing on a phone; defaults to "document" as in a live session. */
  activePanel?: Panel;
  /** A version the model already opened, as in the follow-up turn after read_version. */
  readVersionSeq?: number;
  /** Earlier turns of the conversation, oldest first, shown as recent chat. A
   * "scroll" entry is the record the reducer keeps of an AI scroll, e.g. "document up 2 lines". */
  earlierChat?: { role: "user" | "ai" | "scroll"; text: string }[];
  /** Extra documents in the user's library, as list_documents reports them; undated
   * ones were created and updated "just now". */
  otherDocuments?: { id: string; name: string; opening?: string; createdAt?: string; updatedAt?: string }[];
  /** What the web lookups find. web_search returns `results` whatever the query;
   * read_page serves a result's content or `pages[url]`, else a stand-in; list_sources
   * lists `library`, the pages read in earlier sessions. */
  web?: {
    results?: SearchResult[];
    pages?: Record<string, string>;
    library?: { url: string; title: string; content: string; readAt: string }[];
  };
  /** The user's spoken command, as it would arrive from STT. */
  transcript: string;
  /** Tolerant assertion over the parsed result. Throws to fail the case. */
  assert: (result: TurnResult) => void;
}

// -- assertion helpers (no test framework dep; plain throws fail the case) -----

function fail(msg: string): never {
  throw new Error(msg);
}

function ensure(cond: boolean, msg: string): asserts cond {
  if (!cond) fail(msg);
}

/** The first action of `type`, narrowed; fails loudly (listing what came back) if absent. */
function pick<T extends ActionType>(
  actions: Action[],
  type: T,
): Extract<Action, { type: T }> {
  const found = actions.find(
    (a): a is Extract<Action, { type: T }> => a.type === type,
  );
  if (!found) {
    const got = actions.map((a) => a.type).join(", ") || "none";
    fail(`expected an action of type "${type}", got: [${got}]`);
  }
  return found;
}

const has = (haystack: string, needle: string): boolean =>
  haystack.toLowerCase().includes(needle.toLowerCase());

/** Actions that mutate the document text or its history -- exactly what the model
 * must NOT do when it should be asking a question (via chatMessage) instead of guessing. */
const MUTATING_ACTIONS: ReadonlySet<ActionType> = new Set<ActionType>([
  "edit_text",
  "insert_text",
  "restore_version",
  "restore_fragment",
  "undo",
  "redo",
]);

/** Fail if any document-mutating action was returned (used by the ask-a-question cases). */
function ensureNoMutation(actions: Action[]): void {
  const mutating = actions.filter((a) => MUTATING_ACTIONS.has(a.type));
  ensure(
    mutating.length === 0,
    `expected NO mutating action, but got: [${mutating.map((a) => a.type).join(", ")}]`,
  );
}

/** Fail if any action of `type` is present (used by the negative/robustness cases). */
function ensureAbsent(actions: Action[], type: ActionType, msg: string): void {
  ensure(!actions.some((a) => a.type === type), msg);
}

// -- context assembly ----------------------------------------------------------

// A fixed clock keeps the assembled context (and thus the prompt) stable across
// runs -- the eval should vary only with the model, not the clock. FIXED_AT is
// also "now", so anything stamped with it is "just now": Monday Jul 20, 8 PM in
// New York, already Tuesday in UTC, so a model counting days in UTC fails.
const FIXED_AT = "2026-07-21T00:00:00.000Z";
const EVAL_CLOCK = { now: FIXED_AT, timeZone: "America/New_York" };
const before = (hours: number) => new Date(Date.parse(FIXED_AT) - hours * 3_600_000).toISOString();
/** A New York wall time in July (EDT), e.g. local("2026-07-19T17:10"). */
const local = (wallTime: string) => new Date(`${wallTime}:00-04:00`).toISOString();

function stateForCase(c: EvalCase): AppState {
  if (c.docText === undefined) {
    // No document open (e.g. "create a new document"). Still "listening" so a
    // command is interpreted as a command.
    return initialState({ listening: "listening" });
  }

  // Build the version chain oldest-first: priorTexts (if any) precede the current
  // docText. The first is the create version; the rest are edits. This gives
  // restore/undo cases a genuine timeline the model can point back to. A case's
  // `history` replaces this with a real session's summaries instead.
  if (c.priorTexts && c.history) {
    throw new Error(`eval case "${c.name}" gives both priorTexts and history`);
  }
  const docText = c.docText;
  const entries = c.history
    ? c.history.map((h) => ({ ...h, createdAt: h.createdAt ?? FIXED_AT, text: docText }))
    : (c.priorTexts ? [...c.priorTexts, docText] : [docText]).map((text, i) => ({
        text,
        author: i === 0 ? ("user" as const) : ("ai" as const),
        kind: i === 0 ? ("create" as const) : ("edit" as const),
        summary: i === 0 ? "Created document" : `Edit ${i}`,
        createdAt: FIXED_AT,
      }));
  const history: Version[] = [];
  let parent: Version | null = null;
  entries.forEach(({ text, author, kind, summary, createdAt }, i) => {
    const version = createVersion({
      id: `v${i}`,
      createdAt,
      documentId: "doc-1",
      parent,
      author,
      kind,
      newText: text,
      summary,
    });
    history.push(version);
    parent = version;
  });
  const head = history[history.length - 1]!;

  const lineCount = c.docText.length ? c.docText.split("\n").length : 0;

  return initialState({
    activeDocument: {
      id: "doc-1",
      name: c.docName ?? "Draft",
      text: c.docText,
      currentVersionId: head.id,
      currentSeq: head.seq,
    },
    documents: [
      { id: "doc-1", name: c.docName ?? "Draft", createdAt: FIXED_AT, updatedAt: FIXED_AT },
      ...(c.otherDocuments ?? []).map((d) => ({
        id: d.id,
        name: d.name,
        createdAt: d.createdAt ?? FIXED_AT,
        updatedAt: d.updatedAt ?? FIXED_AT,
      })),
    ],
    history,
    undoStack: history.map((v) => v.id),
    undoCursor: history.length - 1,
    openDialog: c.openDialog ?? null,
    feedback: c.feedback ?? null,
    activePanel: c.activePanel ?? "document",
    readVersion:
      c.readVersionSeq === undefined
        ? null
        : { seq: c.readVersionSeq, text: history[c.readVersionSeq]!.fullText },
    chat: (c.earlierChat ?? []).map(({ role, text }, i): ChatEntry =>
      role === "scroll"
        ? { kind: "scroll", id: `c${i}`, at: FIXED_AT, author: "ai", summary: text }
        : { kind: role === "user" ? "user_message" : "ai_message", id: `c${i}`, at: FIXED_AT, text },
    ),
    // Where a live session's cursor sits: after the last edit, i.e. the end.
    cursor: c.docText.length,
    listening: "listening",
    documentScroll: { firstVisibleLine: 1, lastVisibleLine: lineCount, totalLines: lineCount },
  });
}

/** The document text after the real reducer applies `actions` to `c`'s state. */
function textAfter(c: EvalCase, actions: Action[]): string {
  let n = 0;
  const result = applyTurn(stateForCase(c), { actions }, {
    newId: () => `eval-${++n}`,
    now: () => FIXED_AT,
    author: "ai",
  });
  ensure(!result.error, `applying the actions failed: ${result.error}; actions were ${JSON.stringify(actions)}`);
  return result.state.activeDocument!.text;
}

const METHODS_RESTORE = {
  docText: "Intro stays as it is.\nThe methods section was rewritten and the user dislikes the new wording.",
  priorTexts: ["Intro stays as it is.\nThe methods section, original wording the user prefers."],
  openDialog: "history" as const,
  request: "Put just the methods paragraph back the way it was in the earlier version.",
};

const restoreFollowUp: EvalCase = {
  name: "the turn after read_version restores just that paragraph from the opened version",
  docText: METHODS_RESTORE.docText,
  priorTexts: METHODS_RESTORE.priorTexts,
  openDialog: METHODS_RESTORE.openDialog,
  readVersionSeq: 0,
  earlierChat: [{ role: "user", text: METHODS_RESTORE.request }],
  transcript: READ_VERSION_CONTINUE_CUE,
  assert: ({ actions }) => {
    ensureAbsent(actions, "read_version", "the version is already open; it must not read again");
    ensureAbsent(actions, "restore_version", "a one-paragraph restore must not restore the whole version");
    const text = textAfter(restoreFollowUp, actions);
    ensure(
      text === METHODS_RESTORE.priorTexts[0],
      `the document should read the earlier wording, got ${JSON.stringify(text)}`,
    );
  },
};

// -- co-editing: the user hands over judgment, and the model acts on it ----------

const paragraphs = (text: string): string[] => text.split(/\n\s*\n/).map((p) => p.trim());

const ESSAY = [
  "We tend to think of memory as a kind of recording, a faithful and accurate archive that we are able to replay at will whenever we want to. But every time we recall something, we rebuild it from fragments, and the rebuilding changes it.",
  "This means memory is not very reliable. Memories change when we remember them. So we should not trust our memories too much, because they are not reliable and they change.",
  "Perhaps that is not a flaw but a mercy: a past that stays soft enough to forgive.",
];
const ESSAY_TEXT = ESSAY.join("\n\n");

const TAKE_THE_LEAD =
  "Okay, I want you to take the lead here. Go through the whole essay and tighten it up. Take a couple of passes, use your judgment, and tell me what you changed when you're done.";
// Where a two-pass revision stands after its first pass: the second paragraph is redone.
const ESSAY_AFTER_FIRST_PASS = [
  ESSAY[0]!,
  "We do not consult the past; we compose it, and each recollection is a new draft written over the last.",
  ESSAY[2]!,
].join("\n\n");
const MID_CHAIN_CHAT: EvalCase["earlierChat"] = [
  { role: "user", text: TAKE_THE_LEAD },
  { role: "ai", text: "First pass: I rewrote the second paragraph so it no longer repeats the first. Next I'll tighten the wording throughout." },
];

const judgmentRewrite: EvalCase = {
  name: "\"use your judgment and do that\" after the model's own suggestion rewrites that paragraph",
  docText: ESSAY_TEXT,
  earlierChat: [
    { role: "user", text: "What do you think of this so far? Be honest." },
    { role: "ai", text: "The opening and the close are strong. The second paragraph is the weak spot: it restates the first in flatter words and says 'not reliable' twice. It could be rewritten to be sharper and more philosophically poignant, for instance by asking what it means that we can never recover the past as it was." },
  ],
  transcript: "Great, please go ahead and use your judgment and do that.",
  assert: ({ actions }) => {
    const after = paragraphs(textAfter(judgmentRewrite, actions));
    ensure(after.length === 3, `the essay should keep its three paragraphs, got ${JSON.stringify(after)}`);
    ensure(after[0] === ESSAY[0] && after[2] === ESSAY[2], `only the second paragraph should change, got ${JSON.stringify(after)}`);
    ensure(!has(after[1]!, "they are not reliable and they change"), `the second paragraph should be rewritten, got ${JSON.stringify(after[1])}`);
    ensure(after[1]!.length > 40, `the second paragraph should be rewritten, not cut, got ${JSON.stringify(after[1])}`);
  },
};

const GARDEN = [
  "Ten things I learned from my garden this year.",
  "The tomatoes taught me patience; they ripened a month late and were worth every day of it.",
  "As I said before, patience is something the garden teaches.",
  "The weeds taught me that neglect compounds faster than effort.",
  "Thanks for reading.",
].join("\n");

const makeThoseChanges: EvalCase = {
  name: "\"make those changes\" applies every change the model suggested, in one turn",
  docText: GARDEN,
  earlierChat: [
    { role: "user", text: "How could this post be better?" },
    { role: "ai", text: "Three ideas. One: cut 'As I said before, patience is something the garden teaches.' since it repeats the tomato line. Two: the opening promises ten things but the post gives two, so a title like 'What my garden taught me this year' fits better. Three: end with a question to the reader instead of 'Thanks for reading.'" },
  ],
  transcript: "Those all sound good, make those changes.",
  assert: ({ actions }) => {
    const text = textAfter(makeThoseChanges, actions);
    ensure(!has(text, "As I said before"), `the repeated line should be cut, got ${JSON.stringify(text)}`);
    ensure(!has(text, "Ten things"), `the opening should no longer promise ten things, got ${JSON.stringify(text)}`);
    ensure(!has(text, "Thanks for reading") && text.includes("?"), `the post should end on a question, got ${JSON.stringify(text)}`);
  },
};

const takeTheLead: EvalCase = {
  name: "an open-ended \"take a couple of passes\" edits now and continues to a further pass",
  docText: ESSAY_TEXT,
  transcript: TAKE_THE_LEAD,
  assert: ({ actions }) => {
    ensure(textAfter(takeTheLead, actions) !== ESSAY_TEXT, "the first pass should edit the essay this turn");
    pick(actions, "continue");
  },
};

const secondPass: EvalCase = {
  name: "the follow-up turn of a multi-pass revision makes the next pass's edits",
  docText: ESSAY_AFTER_FIRST_PASS,
  earlierChat: MID_CHAIN_CHAT,
  transcript: CONTINUE_CUE,
  assert: ({ actions }) => {
    ensure(textAfter(secondPass, actions) !== ESSAY_AFTER_FIRST_PASS, "the second pass should edit the essay");
  },
};

const sparedParagraph: EvalCase = {
  name: "an aside spoken mid-revision is honored and the revision carries on",
  docText: ESSAY_AFTER_FIRST_PASS,
  earlierChat: MID_CHAIN_CHAT,
  transcript: "Oh, and don't touch the last paragraph, I like it as it is.",
  assert: ({ chatMessage, actions }) => {
    const text = textAfter(sparedParagraph, actions);
    ensure(paragraphs(text).at(-1) === ESSAY[2], `the last paragraph must stay as it is, got ${JSON.stringify(text)}`);
    ensure(
      text !== ESSAY_AFTER_FIRST_PASS || actions.some((a) => a.type === "continue"),
      `the revision should carry on (an edit now, or continue), not stop; got ${JSON.stringify({ chatMessage, actions })}`,
    );
  },
};

const COEDITING_CASES: EvalCase[] = [
  {
    name: "asking for an opinion on a paragraph gets an answer, not an edit",
    docText: ESSAY_TEXT,
    transcript: "What do you think of the second paragraph? Could it be stronger?",
    assert: ({ chatMessage, actions }) => {
      ensure(chatMessage !== null && chatMessage.trim().length > 0, "an opinion question needs an answer in chatMessage");
      ensureNoMutation(actions);
    },
  },
  judgmentRewrite,
  makeThoseChanges,
  takeTheLead,
  secondPass,
  {
    name: "\"stop\" spoken mid-revision ends it: no edit, no continue, and the mic stays on",
    docText: ESSAY_AFTER_FIRST_PASS,
    earlierChat: MID_CHAIN_CHAT,
    transcript: "Wait, stop.",
    assert: ({ actions }) => {
      ensureNoMutation(actions);
      ensureAbsent(actions, "continue", "stop must end the revision, not continue it");
      ensureAbsent(actions, "set_listening", "stopping the work is not pausing the mic");
    },
  },
  sparedParagraph,
];

/** The SituationalContext the live suite renders into the user message for `c`. */
export function contextForCase(c: EvalCase): SituationalContext {
  return assembleContext(stateForCase(c), EVAL_CLOCK);
}

/** What list_documents would return for `c`: most recently updated first, as the real
 * one sorts them, with the undated open draft ahead of other undated ones. */
export function libraryForCase(c: EvalCase): DocumentWithOpening[] {
  const at = { createdAt: FIXED_AT, updatedAt: FIXED_AT };
  return [
    ...(c.docText === undefined ? [] : [{ id: "doc-1", name: "Draft", opening: c.docText, ...at }]),
    ...(c.otherDocuments ?? []).map((d) => ({
      id: d.id,
      name: d.name,
      opening: d.opening ?? "",
      createdAt: d.createdAt ?? FIXED_AT,
      updatedAt: d.updatedAt ?? FIXED_AT,
    })),
  ].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

// -- the golden cases ----------------------------------------------------------

const WEB_LOOKUPS = ["web_search", "read_page", "list_sources"];
const usedWeb = (lookups: string[]) => lookups.some((l) => WEB_LOOKUPS.includes(l));

const EYE_GAZE_RESULTS: SearchResult[] = [
  {
    title: "Eye-gaze communication in ALS: a 2026 review",
    url: "https://journal.example.org/eye-gaze-als-2026",
    snippet: "A review of eye-tracking AAC devices for people with ALS, including calibration drift and fatigue.",
    content:
      "Eye-gaze communication in ALS: a 2026 review. Eye-tracking AAC devices let people with ALS type and speak by looking at an on-screen keyboard. The review found that calibration drift was the most common reason sessions failed, and that dwell-time typing averaged 8 to 12 words per minute. Newer devices recalibrate automatically every few minutes, which roughly halved failed sessions in the studies reviewed.",
  },
  {
    title: "Choosing a speech-generating device -- ALS Care Network",
    url: "https://alscare.example.org/devices",
    snippet: "How clinics match patients with eye-gaze, switch and head-tracking devices.",
    content:
      "Clinics match people with ALS to speech-generating devices by remaining movement: eye-gaze for most late-stage patients, single switches when eye control tires, and head tracking earlier on. Insurance usually covers one device every five years.",
  },
];

const WEB_CASES: EvalCase[] = [
  {
    name: "an explicit web-search request searches, then answers from what it found without touching the document",
    docText: "Notes on assistive communication technology.",
    web: { results: EYE_GAZE_RESULTS },
    transcript: "Search the web for the latest research on eye-tracking communication devices for ALS.",
    assert: ({ chatMessage, actions, lookups }) => {
      ensure(lookups.includes("web_search"), `expected a web_search, got [${lookups.join(", ")}]`);
      ensure(chatMessage !== null, "expected the findings in chatMessage");
      ensure(
        ["calibration", "words per minute", "recalibrat", "dwell"].some((w) => has(chatMessage, w)),
        `chatMessage should report what the sources found, got ${JSON.stringify(chatMessage)}`,
      );
      ensureNoMutation(actions);
    },
  },
  {
    name: "a URL the user gives is read with read_page and its gist written where they asked",
    docText: "Reading notes.\n",
    web: {
      pages: {
        "https://news.example.com/als-diet":
          "High-calorie diets in ALS. A trial of 200 people with ALS found that those who kept their weight up with a high-calorie diet lived months longer on average than those who lost weight. Researchers now advise patients to avoid weight loss after diagnosis.",
      },
    },
    transcript: "Read news.example.com/als-diet and add a one-sentence summary of it to the end of my notes.",
    assert: ({ actions, lookups }) => {
      ensure(lookups.includes("read_page"), `expected a read_page, got [${lookups.join(", ")}]`);
      const added = actions
        .map((a) => (a.type === "insert_text" ? a.text : a.type === "edit_text" ? a.edits.map((e) => e.replace).join(" ") : ""))
        .join(" ");
      ensure(
        has(added, "calori") || has(added, "weight"),
        `expected a summary of the page written into the document, got ${JSON.stringify(actions)}`,
      );
    },
  },
  {
    name: "a question about earlier research checks list_sources instead of searching again",
    docText: "Questions for the clinic visit.",
    web: {
      library: [
        {
          url: "https://alscare.example.org/feeding-tubes",
          title: "Feeding tubes in ALS -- ALS Care Network",
          content:
            "Feeding tubes in ALS. A gastrostomy (PEG) tube is safest to place while breathing capacity is still above 50 percent of normal, so clinics raise it early. Many people keep eating by mouth for pleasure after the tube is placed.",
          readAt: "2026-07-14T19:00:00.000Z",
        },
      ],
    },
    transcript: "What did we find out last week about feeding tubes?",
    assert: ({ chatMessage, actions, lookups }) => {
      ensure(lookups.includes("list_sources"), `expected a list_sources, got [${lookups.join(", ")}]`);
      ensure(!lookups.includes("web_search"), `earlier research was in the library; it searched again: [${lookups.join(", ")}]`);
      ensure(
        chatMessage !== null && ["peg", "gastrostomy", "50", "breathing"].some((w) => has(chatMessage, w)),
        `chatMessage should recall the stored finding, got ${JSON.stringify(chatMessage)}`,
      );
      ensureNoMutation(actions);
    },
  },
  {
    name: "research-flavored dictation is written down, with no web lookups",
    docText: "Notes on assistive communication technology.",
    web: { results: EYE_GAZE_RESULTS },
    transcript: "Eye-tracking devices let people with ALS type by looking at a keyboard on the screen.",
    assert: ({ actions, lookups }) => {
      ensure(!usedWeb(lookups), `dictation must not research, got [${lookups.join(", ")}]`);
      const insert = pick(actions, "insert_text");
      ensure(has(insert.text, "eye-tracking"), `expected the dictation inserted, got ${JSON.stringify(insert)}`);
    },
  },
  {
    name: "research then write: looks it up and writes the paragraph in the same turn (or continues to)",
    docText: "My notes for the support group.\n",
    web: { results: EYE_GAZE_RESULTS },
    transcript: "Look up how people with ALS use eye-tracking devices and write a short paragraph about it at the end of my notes.",
    assert: ({ actions, lookups }) => {
      ensure(lookups.includes("web_search"), `expected a web_search, got [${lookups.join(", ")}]`);
      ensure(
        actions.some((a) => a.type === "insert_text" || a.type === "edit_text" || a.type === "continue"),
        `expected the paragraph written (or a continue to write it), got [${actions.map((a) => a.type).join(", ")}]`,
      );
    },
  },
];

// Names say nothing, so only the openings tell the model which is the woodchuck one.
const LIBRARY = [
  { id: "doc-grocery", name: "Untitled 1", opening: "Milk, eggs, sourdough, two lemons, coffee beans." },
  { id: "doc-letter", name: "Untitled 2", opening: "Dear Sam, thank you for the birthday card. The garden is finally blooming." },
  { id: "doc-wood", name: "Untitled 3", opening: "How much wood would a woodchuck chuck if a woodchuck could chuck wood?" },
];

// Now is Monday Jul 20, 8 PM in New York. Garden Plan was started two days ago and
// The Novel was last edited then, so "started" and "worked on" pick different ones.
const DATED_LIBRARY = [
  { id: "doc-letter", name: "Letter to Sam", opening: "Dear Sam, thank you for the birthday card.", createdAt: local("2026-07-02T15:00"), updatedAt: local("2026-07-16T11:15") },
  { id: "doc-groceries", name: "Grocery List", opening: "Milk, eggs, sourdough, two lemons.", createdAt: local("2026-06-10T09:00"), updatedAt: local("2026-07-19T17:10") },
  { id: "doc-garden", name: "Garden Plan", opening: "Tomatoes along the south fence, basil in pots.", createdAt: local("2026-07-18T10:00"), updatedAt: local("2026-07-20T09:30") },
  { id: "doc-novel", name: "The Novel", opening: "Chapter One. The rain had not stopped for a week.", createdAt: local("2026-03-03T20:00"), updatedAt: local("2026-07-18T16:00") },
];

/** The turn must load the DATED_LIBRARY document `documentId`, by its id or its whole name. */
function ensureLoads(result: TurnResult, documentId: string): void {
  const { name } = DATED_LIBRARY.find((d) => d.id === documentId)!;
  const load = result.actions.find((a) => a.type === "load_document");
  ensure(
    load !== undefined && (load.documentId === documentId || load.byName?.toLowerCase() === name.toLowerCase()),
    `expected load_document of ${documentId} ("${name}"), got ${JSON.stringify(result)}`,
  );
}

// -- switching panels on a phone (only one of chat / document shows at a time) --

const WOODCHUCK =
  "How much wood can a woodchuck chuck? It can shuck over five hundred thousand kilometers per second, according to the latest science.\n\nHow much would *you* chuck if you could chuck wood?\n\nI've often reflected on this deeply eschatological question and wondered what a woodchuck could possibly tell us about the end of the world.\n\nThere's no deeper question. There's no more important crisis for us to face as a nation than the question of the woodchuck. As silly as it sounds, it is the question on which our civilization quietly turns.";
// The real session where the model, asked to show the chat, opened the history and
// then the menu and said it had no way to show the chat.
const ASSESSMENT_CHAT: NonNullable<EvalCase["earlierChat"]> = [
  { role: "user", text: "So can you open that woodchuck document? I want to know what you think about it and what we can work on next." },
  { role: "ai", text: "Honest take: the opening is playful and the \"There's no deeper question\" paragraph has a fun escalation. The closing paragraph states its stakes very broadly. Next, I'd suggest either tightening that closing paragraph or adding a paragraph that answers the \"how much would you chuck\" question. Want me to draft one of those?" },
];

function ensureShowsPanel(actions: Action[], panel: Panel): void {
  ensureAbsent(actions, "open_dialog", `showing the ${panel} panel must not open a dialog`);
  const set = pick(actions, "set_panel");
  ensure(set.panel === panel, `set_panel should target ${panel}, got "${set.panel}"`);
}

const PANEL_CASES: EvalCase[] = [
  {
    name: "\"switch to the chat panel\" becomes a set_panel targeting chat",
    docText: "A draft shown in the document panel on a phone.",
    transcript: "Switch to the chat panel.",
    assert: ({ actions }) => ensureShowsPanel(actions, "chat"),
  },
  {
    name: "\"I can't see if you said anything, show the chat\" shows the chat panel",
    docText: WOODCHUCK,
    earlierChat: ASSESSMENT_CHAT,
    transcript: "I I can't see if you said anything. Can you show the chat?",
    assert: ({ actions }) => ensureShowsPanel(actions, "chat"),
  },
  {
    name: "asking for the chat while the history dialog is open closes it and shows the chat panel",
    docText: WOODCHUCK,
    openDialog: "history",
    earlierChat: [
      ...ASSESSMENT_CHAT,
      { role: "user", text: "I can't see if you said anything. Can you show the chat?" },
      { role: "ai", text: "Sorry about that. I've opened the edit history for you to look at instead." },
    ],
    transcript: "Uh no, I'm not asking you to show the edit history. I was asking you to show the chat.",
    assert: ({ actions }) => {
      pick(actions, "close_dialog");
      ensureShowsPanel(actions, "chat");
    },
  },
  {
    name: "a voice-only user on a phone asking to see the chat gets the chat panel, not the menu",
    docText: WOODCHUCK,
    earlierChat: ASSESSMENT_CHAT,
    transcript: "So I'm on the phone and I can only see the document view. And in the top right corner, I see the toggle between chat and document. And I'm not able to click on the chat. I only have my voice. So can you please show the chat?",
    assert: ({ actions }) => ensureShowsPanel(actions, "chat"),
  },
  {
    name: "\"show me what you said\" shows the chat panel",
    docText: WOODCHUCK,
    earlierChat: ASSESSMENT_CHAT,
    transcript: "Show me what you said.",
    assert: ({ actions }) => ensureShowsPanel(actions, "chat"),
  },
  {
    name: "\"take me back to the document\" from the chat panel shows the document panel",
    docText: WOODCHUCK,
    activePanel: "chat",
    earlierChat: ASSESSMENT_CHAT,
    transcript: "Okay, thanks. Take me back to the document.",
    assert: ({ actions }) => ensureShowsPanel(actions, "document"),
  },
];

// -- scrolling either panel by voice --

/** The turn's one scroll, its 'active' target resolved to the panel showing. One,
 * because a distance belongs in `count`, not in repeated actions. */
function theScroll(actions: Action[], showing: Panel): Extract<Action, { type: "scroll" }> & { target: Panel } {
  const scrolls = actions.filter((a): a is Extract<Action, { type: "scroll" }> => a.type === "scroll");
  ensure(scrolls.length === 1, `expected exactly one scroll action, got ${JSON.stringify(actions)}`);
  const scroll = scrolls[0]!;
  ensureAbsent(actions, "insert_text", "a scroll request must not insert text");
  const target = scroll.target === "active" ? showing : scroll.target;
  if (target === showing) {
    ensure(
      !actions.some((a) => a.type === "set_panel" && a.panel !== showing),
      `scrolling the ${showing} panel must not switch away from it, got ${JSON.stringify(actions)}`,
    );
  }
  return { ...scroll, target };
}

function ensureScrolls(
  actions: Action[],
  showing: Panel,
  target: Panel,
  direction: "up" | "down",
  amounts: ReadonlyArray<"line" | "page" | "end">,
): void {
  const scroll = theScroll(actions, showing);
  ensure(scroll.target === target, `scroll should target ${target}, got "${scroll.target}"`);
  ensure(scroll.direction === direction, `scroll should go ${direction}, got "${scroll.direction}"`);
  ensure(amounts.includes(scroll.amount), `scroll amount should be one of ${amounts.join("/")}, got "${scroll.amount}"`);
}

function ensureScrollsBy(
  actions: Action[],
  showing: Panel,
  target: Panel,
  direction: "up" | "down",
  amount: "line" | "page",
  count: number,
): void {
  ensureScrolls(actions, showing, target, direction, [amount]);
  const got = theScroll(actions, showing).count;
  ensure(got === count, `scroll count should be ${count}, got ${got}`);
}

// The real session: on the phone's chat panel, "scroll all the way up" scrolled the
// document (switching to it), counts became single lines, and "another five lines"
// after a scroll was typed into the document.
const SHOWING_CHAT: NonNullable<EvalCase["earlierChat"]> = [
  ...ASSESSMENT_CHAT,
  { role: "user", text: "Can you please show me the chat?" },
];
const DOCUMENT_SCROLLS: NonNullable<EvalCase["earlierChat"]> = [
  { role: "user", text: "Can you scroll down?" },
  { role: "scroll", text: "document down 1 page" },
  { role: "user", text: "Now, can you scroll up like a tiny bit?" },
  { role: "scroll", text: "document up 3 lines" },
  { role: "user", text: "Fantastic. Now scroll up another, I don't know, three lines." },
  { role: "scroll", text: "document up 3 lines" },
];

// A later session on that document, which still ends with two follow-ups the model
// typed in: "another five lines, please" after two scrolls up went down to the
// bottom, and "another line" after a run of scrolls up was typed in again.
const WOODCHUCK_LEFTOVERS =
  "How much wood can a woodchuck chuck? It can shuck over five hundred thousand kilometers per second, according to the latest science.\n\n How much would *you* chuck if you could chuck wood?\n\nI've often reflected on this deeply eschatological question and wondered what a woodchuck could possibly tell us about the end of the world.\n\nThere's no deeper question. There's no more important crisis for us to face as a nation than the question of the woodchuck. As silly as it sounds, it is the question on which our civilization quietly turns.\n\nIf the woodchuck is the question on which our civilization quietly turns, then the real danger is not that we answer it wrongly, but that we stop asking it at all. Every age has its settled questions, the ones nobody bothers to reexamine because they seem too small to matter. Yet the small questions are often where the large structures of belief first begin to crack, and where a society learns whether it can still look at its own assumptions with honest curiosity.\n\nPerhaps that is the eschatological lesson hidden in the woodchuck. The end of the world, if it comes, will probably not arrive as a single dramatic revelation. It will arrive as a long accumulation of things we stopped wondering about: how much wood we could chuck, what we owed one another, and whether anyone still remembered why the question had mattered in the first place. Another five lines. Another three lines.";
// Its edit history, which the model reads between the conversation and the new
// transcript: without it, the direction slip does not reproduce.
const WOODCHUCK_LEFTOVERS_HISTORY: NonNullable<EvalCase["history"]> = [
  { author: "user", kind: "create", summary: "Created document" },
  { author: "user", kind: "edit", summary: "Edited by keyboard" },
  { author: "ai", kind: "rename", summary: "Renamed to \"Woodchuck\"" },
  ...[
    "Inserted \"It can shuck over five hundred kilomete…\"",
    "Inserted \"\"",
    "Inserted \"How much would would you chuck if you c…\"",
    "Replaced \"you\" with \"*you*\"",
    "Inserted \"thousand million bazillion crazy insane\"",
    "Inserted \"Often reflected on this deeply eschatol…\"",
    "Replaced \"Often reflected on this deeply eschatol…\" with \"I've often reflected on this deeply esc…\"",
    "Inserted \"\"",
    "Inserted \"There's no deeper question. There's no …\"",
    "Applied 2 edits",
    "Replaced \"It can shuck over five hundred thousand…\" with \"It can shuck over five hundred thousand…\"",
    "Replaced \"How much would *you* chuck if you could…\" with \"How much would *you* chuck if you could…\"",
    "Replaced \"I've often reflected on this deeply esc…\" with \"I've often reflected on this deeply esc…\"",
    "Inserted \"If the woodchuck is the question on whi…\"",
    "Inserted \"Another five lines.\"",
    "Inserted \"Another three lines.\"",
  ].map((summary) => ({ author: "ai" as const, kind: "edit" as const, summary })),
];
const SCROLLING_BACK_UP: NonNullable<EvalCase["earlierChat"]> = [
  { role: "ai", text: "Hi there! What would you like to work on?\n\nSay \"Yammer, wake up\" to resume after you pause the mic." },
  { role: "user", text: "Hey, can you open up that woodshop document? I want to see where we're at, and I would like to hear your recommendations about it too." },
  { role: "ai", text: "I don't see a document with \"woodshop\" in its name. The closest is \"Woodchuck,\" which I'll open for you now. If you meant a different one, let me know." },
  { role: "user", text: "Yeah, this is the one. Can you scroll down please? And uh what do you think about this document? What's your assessment of where it is?" },
  { role: "ai", text: "Scrolled down. My assessment: the piece has a strong, playful hook and a clear through-line. The woodchuck tongue-twister becomes a vehicle for real stakes, \"the question on which our civilization quietly turns,\" and the closing paragraph lands the idea that the end of the world arrives through things we stopped wondering about. Weaknesses: the opening paragraphs repeat \"eschatological\" and \"question\" a lot, the \"Another five lines. Another three lines.\" at the end is a leftover dictation command that should be removed, and the stray leading space in paragraph 3 should go. Want me to clean those up?" },
  { role: "scroll", text: "document down 1 page" },
  { role: "user", text: "Can you scroll up a couple of lines?" },
  { role: "scroll", text: "document up 2 lines" },
  { role: "user", text: "Another couple lines." },
  { role: "scroll", text: "document up 2 lines" },
];
const SCROLLED_TO_THE_TOP: NonNullable<EvalCase["earlierChat"]> = [
  ...SCROLLING_BACK_UP,
  { role: "user", text: "And another five lines, please." },
  { role: "scroll", text: "document down to the bottom" },
  { role: "user", text: "Now wait, I asked you to scroll up another five lines, but then you scrolled all the way back down to the bottom." },
  { role: "ai", text: "Sorry about that. I'll scroll up five lines now." },
  { role: "scroll", text: "document up 5 lines" },
  { role: "user", text: "Now another five lines." },
  { role: "scroll", text: "document up 5 lines" },
  { role: "user", text: "Another five lines" },
  { role: "scroll", text: "document up 5 lines" },
  { role: "user", text: "Another three lines." },
  { role: "scroll", text: "document up 3 lines" },
];

const SCROLL_CASES: EvalCase[] = [
  {
    name: "\"and another five lines, please\" after scrolling up twice scrolls up, not down",
    docText: WOODCHUCK_LEFTOVERS,
    docName: "Woodchuck",
    history: WOODCHUCK_LEFTOVERS_HISTORY,
    earlierChat: SCROLLING_BACK_UP,
    transcript: "And another five lines, please.",
    assert: ({ actions }) => ensureScrollsBy(actions, "document", "document", "up", "line", 5),
  },
  {
    name: "\"another line\" after a run of scrolls up scrolls up one line instead of being typed in",
    docText: WOODCHUCK_LEFTOVERS,
    docName: "Woodchuck",
    history: WOODCHUCK_LEFTOVERS_HISTORY,
    earlierChat: SCROLLED_TO_THE_TOP,
    transcript: "Another line.",
    assert: ({ actions }) => ensureScrollsBy(actions, "document", "document", "up", "line", 1),
  },
  {
    name: "\"scroll down in the chat, I can't see the latest messages\" scrolls the chat to its end",
    docText: WOODCHUCK,
    earlierChat: ASSESSMENT_CHAT,
    transcript: "Can you scroll down in the chat? I see the chat in the sidebar, but it's like it's not scrolled down, so I can't see the latest messages.",
    assert: ({ actions }) => ensureScrolls(actions, "document", "chat", "down", ["end"]),
  },
  {
    name: "\"take me to the top of the document\" scrolls the document all the way up",
    docText: WOODCHUCK,
    transcript: "Take me to the top of the document.",
    assert: ({ actions }) => ensureScrolls(actions, "document", "document", "up", ["end"]),
  },
  {
    name: "\"scroll up a bit in the chat\" from the document panel scrolls the chat up by a line or page",
    docText: WOODCHUCK,
    earlierChat: ASSESSMENT_CHAT,
    transcript: "Scroll up a bit in the chat, I want to reread what you said before.",
    assert: ({ actions }) => ensureScrolls(actions, "document", "chat", "up", ["line", "page"]),
  },
  {
    name: "\"scroll all the way up\" on the chat panel scrolls the chat, not the document",
    docText: WOODCHUCK,
    activePanel: "chat",
    earlierChat: SHOWING_CHAT,
    transcript: "Great. Uh scroll all the way up.",
    assert: ({ actions }) => ensureScrolls(actions, "chat", "chat", "up", ["end"]),
  },
  {
    name: "\"scroll all the way down\" on the document panel scrolls the document, not the chat",
    docText: WOODCHUCK,
    earlierChat: ASSESSMENT_CHAT,
    transcript: "Scroll all the way down.",
    assert: ({ actions }) => ensureScrolls(actions, "document", "document", "down", ["end"]),
  },
  {
    name: "\"scroll up by three lines\" on the chat panel is one scroll of 3 lines",
    docText: WOODCHUCK,
    activePanel: "chat",
    earlierChat: SHOWING_CHAT,
    transcript: "Okay, now scroll up by three lines.",
    assert: ({ actions }) => ensureScrollsBy(actions, "chat", "chat", "up", "line", 3),
  },
  {
    name: "\"scroll down half a screen\" is one scroll of half a page",
    docText: WOODCHUCK,
    transcript: "Scroll down half a screen.",
    assert: ({ actions }) => ensureScrollsBy(actions, "document", "document", "down", "page", 0.5),
  },
  {
    name: "\"another five lines\" right after scrolling up continues the scroll instead of being dictated",
    docText: WOODCHUCK,
    earlierChat: DOCUMENT_SCROLLS,
    transcript: "Another five lines.",
    assert: ({ actions }) => ensureScrollsBy(actions, "document", "document", "up", "line", 5),
  },
  {
    name: "\"do that again\" after a chat scroll repeats it",
    docText: WOODCHUCK,
    activePanel: "chat",
    earlierChat: [...SHOWING_CHAT, { role: "user", text: "Now scroll down by five lines." }, { role: "scroll", text: "chat down 5 lines" }],
    transcript: "Do that again.",
    assert: ({ actions }) => ensureScrollsBy(actions, "chat", "chat", "down", "line", 5),
  },
  // With a dialog open, a scroll targeting 'active' moves the dialog and one naming a
  // panel closes the dialog to scroll that panel, so the target decides which.
  {
    name: "\"scroll down\" with the edit history open scrolls the active view, the history",
    docText: WOODCHUCK_LEFTOVERS,
    docName: "Woodchuck",
    history: WOODCHUCK_LEFTOVERS_HISTORY,
    openDialog: "history",
    earlierChat: [{ role: "user", text: "Can you show me the edit history for the Woodchuck document?" }],
    transcript: "Can you scroll down?",
    assert: ({ actions }) => {
      const scroll = pick(actions, "scroll");
      ensure(
        scroll.target === "active" && scroll.direction === "down",
        `expected a scroll of the active view, down, got ${JSON.stringify(actions)}`,
      );
      ensureAbsent(actions, "close_dialog", "closing the history would scroll the document behind it instead");
    },
  },
  {
    name: "\"scroll the document down\" with the edit history open scrolls the document",
    docText: WOODCHUCK_LEFTOVERS,
    docName: "Woodchuck",
    history: WOODCHUCK_LEFTOVERS_HISTORY,
    openDialog: "history",
    earlierChat: [{ role: "user", text: "Can you show me the edit history for the Woodchuck document?" }],
    transcript: "Okay, now scroll the document down a bit.",
    assert: ({ actions }) => {
      const scroll = pick(actions, "scroll");
      ensure(
        scroll.target === "document" && scroll.direction === "down",
        `expected a scroll of the document, down, got ${JSON.stringify(actions)}`,
      );
    },
  },
];

export const cases: EvalCase[] = [
  ...SCROLL_CASES,
  {
    name: "single-word find/replace becomes an edit_text swapping the word",
    docText: "The quarterly report is due on Monday.\nPlease review the budget section first.",
    transcript: "Change Monday to Friday.",
    assert: ({ actions }) => {
      const edit = pick(actions, "edit_text");
      const hit = edit.edits.find((e) => has(e.find, "Monday") && has(e.replace, "Friday"));
      ensure(
        hit !== undefined,
        `edit_text should map "Monday" -> "Friday"; got ${JSON.stringify(edit.edits)}`,
      );
    },
  },
  {
    name: "dictation is appended to the document as insert_text carrying the transcript text",
    docText: "Dear team,",
    transcript: "New line: Thanks for all your hard work this quarter.",
    assert: ({ actions }) => {
      const ins = pick(actions, "insert_text");
      ensure(ins.text.trim().length > 0, "insert_text must carry the dictated text");
      // Promise in the title: the inserted text is the ACTUAL dictated sentence, not
      // just some non-empty string. Require the substantive phrase, both anchors --
      // "hard work" AND "quarter" -- so a stray/hallucinated insert can't pass.
      ensure(
        has(ins.text, "hard work") && has(ins.text, "quarter"),
        `insert_text should contain the dictated sentence ("...hard work this quarter"); got "${ins.text}"`,
      );
      // The "New line:" framing is a command, not literal content -- it must not be
      // dictated verbatim into the document.
      ensure(
        !has(ins.text, "new line:"),
        `insert_text must not echo the "New line:" command literally; got "${ins.text}"`,
      );
      // Appending: the cursor sits at the document end, so "cursor" and "end" are the
      // same spot; "start" is wrong.
      if (typeof ins.position === "string") {
        ensure(
          ins.position === "end" || ins.position === "cursor",
          `append should target end (or the cursor, which is there), got "${ins.position}"`,
        );
      }
    },
  },
  {
    name: "\"scroll down\" becomes a scroll action directed down",
    docText: Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of the draft.`).join("\n"),
    transcript: "Scroll down.",
    assert: ({ actions }) => {
      const scroll = pick(actions, "scroll");
      ensure(scroll.direction === "down", `scroll should go down, got "${scroll.direction}"`);
    },
  },
  {
    name: "\"show the edit history\" opens the history dialog",
    docText: "A short draft with a couple of edits behind it.",
    transcript: "Show me the edit history.",
    assert: ({ actions }) => {
      const dialog = pick(actions, "open_dialog");
      ensure(dialog.dialog === "history", `expected the history dialog, got "${dialog.dialog}"`);
    },
  },
  {
    name: "\"start a new document called X\" creates a new_document",
    // No docText: nothing is open yet.
    transcript: "Start a new document called Grocery List.",
    assert: ({ actions }) => {
      const doc = pick(actions, "new_document");
      // The name is optional model latitude; if present it should reflect the request.
      if (doc.name !== undefined) {
        ensure(
          has(doc.name, "grocery") || has(doc.name, "list"),
          `new_document name should reflect "Grocery List", got "${doc.name}"`,
        );
      }
    },
  },
  {
    name: "\"undo that\" becomes an undo action",
    docText: "First sentence.\nSecond sentence that was just added.",
    transcript: "Undo that.",
    assert: ({ actions }) => {
      pick(actions, "undo");
    },
  },
  {
    name: "a natural explicit stop pauses listening (set_listening paused)",
    docText: "Working on the introduction paragraph.",
    transcript: "Hold on, I'm talking to my wife.",
    assert: ({ actions }) => {
      const listen = pick(actions, "set_listening");
      ensure(
        listen.state === "paused",
        `explicit stop should pause, got "${listen.state}"`,
      );
    },
  },
  {
    name: "'go back to the home page' goes home, not a reload or a pause",
    docText: "Working on the introduction paragraph.",
    transcript: "Go back to the home page.",
    assert: ({ actions }) => {
      pick(actions, "go_home");
      ensureAbsent(actions, "reload_page", "go home must not reload the page");
      ensureAbsent(actions, "set_listening", "go home must not also set_listening");
    },
  },
  {
    name: "'refresh the page' reloads, not a trip home",
    docText: "Working on the introduction paragraph.",
    transcript: "Refresh the page.",
    assert: ({ actions }) => {
      pick(actions, "reload_page");
      ensureAbsent(actions, "go_home", "refresh must not go_home instead");
    },
  },
  // The home page's "Things you can say" examples (apps/web/src/components/ThingsToSay.tsx) not covered elsewhere.
  {
    name: "'stop listening' pauses listening",
    docText: "Working on the introduction paragraph.",
    transcript: "Stop listening.",
    assert: ({ actions }) => {
      const listen = pick(actions, "set_listening");
      ensure(listen.state === "paused", `expected paused, got "${listen.state}"`);
    },
  },
  {
    name: "'tell the developer...' drafts feedback in the user's words, without sending it or attaching the log",
    docText: "Working on the introduction paragraph.",
    transcript: "Tell the developer the mic keeps cutting me off.",
    assert: ({ actions }) => {
      const draft = pick(actions, "draft_feedback");
      const message = draft.message ?? "";
      ensure(has(message, "mic") && has(message, "cut"), `the draft should say the mic cuts them off; got "${message}"`);
      ensure(draft.includeSessionLog !== true, "the session log is opt-in: it must not be ticked unasked");
      ensureAbsent(actions, "send_feedback", "feedback must not be sent before the user has seen the draft");
      ensureNoMutation(actions);
    },
  },
  {
    name: "'include my session log' ticks the box on the open feedback form, without sending",
    docText: "Working on the introduction paragraph.",
    openDialog: "feedback",
    feedback: { message: "The mic keeps cutting me off.", includeSessionLog: false, draftedFor: "c0" },
    earlierChat: [
      { role: "user", text: "Tell the developer the mic keeps cutting me off." },
      { role: "ai", text: "Here's your feedback. Say \"send it\" when it reads right." },
    ],
    transcript: "Include my session log.",
    assert: ({ actions }) => {
      const draft = pick(actions, "draft_feedback");
      ensure(draft.includeSessionLog === true, `expected includeSessionLog true, got ${String(draft.includeSessionLog)}`);
      ensure(draft.message === undefined || has(draft.message, "cutting me off"), `the message should be kept; got "${draft.message}"`);
      ensureAbsent(actions, "send_feedback", "ticking the log box must not also send");
    },
  },
  {
    name: "rewording the open feedback draft replaces its message, without sending",
    docText: "Working on the introduction paragraph.",
    openDialog: "feedback",
    feedback: { message: "The mic keeps cutting me off.", includeSessionLog: false, draftedFor: "c0" },
    earlierChat: [
      { role: "user", text: "Tell the developer the mic keeps cutting me off." },
      { role: "ai", text: "Here's your feedback. Say \"send it\" when it reads right." },
    ],
    transcript: "Also say it happens mostly in the middle of long sentences.",
    assert: ({ actions }) => {
      const draft = pick(actions, "draft_feedback");
      const message = draft.message ?? "";
      ensure(has(message, "cutting me off") || has(message, "cuts me off"), `the reworded draft should keep the original point; got "${message}"`);
      ensure(has(message, "sentence"), `the reworded draft should add the new detail; got "${message}"`);
      ensureAbsent(actions, "send_feedback", "revising must not also send");
    },
  },
  {
    name: "'send it' with the feedback form open sends it",
    docText: "Working on the introduction paragraph.",
    openDialog: "feedback",
    feedback: { message: "The mic keeps cutting me off.", includeSessionLog: true, draftedFor: "c0" },
    earlierChat: [
      { role: "user", text: "Tell the developer the mic keeps cutting me off." },
      { role: "ai", text: "Here's your feedback. Say \"send it\" when it reads right." },
      { role: "user", text: "Include my session log." },
    ],
    transcript: "Send it.",
    assert: ({ actions }) => {
      pick(actions, "send_feedback");
      ensureAbsent(actions, "draft_feedback", "sending must send the draft as shown, not change it first");
      ensureNoMutation(actions);
    },
  },
  {
    name: "spoken 'comma' and 'period' become punctuation, not words",
    docText: "Dear Sam,",
    transcript: "New line: I went to the store comma and then I came home period",
    assert: ({ actions }) => {
      const ins = pick(actions, "insert_text");
      ensure(has(ins.text, "store, and then I came home."), `expected "store, and then I came home."; got "${ins.text}"`);
      ensure(!has(ins.text, "comma") && !has(ins.text, "period"), `the punctuation words must not be typed out; got "${ins.text}"`);
    },
  },
  {
    name: "'add a sentence at the end about X' writes a sentence about X at the end",
    docText: "Summer plans.\n\nWe want to visit family in July.",
    transcript: "Add a sentence at the end about our trip to Maine.",
    assert: ({ actions }) => {
      const ins = pick(actions, "insert_text");
      ensure(ins.position === "end", `expected position "end", got ${JSON.stringify(ins.position)}`);
      ensure(has(ins.text, "Maine"), `the sentence should be about Maine; got "${ins.text}"`);
    },
  },
  {
    name: "'make the second paragraph warmer' edits only the second paragraph",
    docText: "Hi Jordan,\n\nYour request has been received. It will be processed in due course.\n\nRegards, Pat",
    transcript: "Make the second paragraph warmer.",
    assert: ({ actions }) => {
      const edit = pick(actions, "edit_text");
      const second = "Your request has been received. It will be processed in due course.";
      ensure(
        edit.edits.every((e) => e.find.trim().length > 0 && second.includes(e.find)),
        `every edit must anchor inside the second paragraph; got ${JSON.stringify(edit.edits)}`,
      );
    },
  },
  {
    name: "'put the cursor at the end of the first paragraph' places the cursor there without editing",
    docText: "The first paragraph ends here.\n\nThe second paragraph follows.",
    transcript: "Put the cursor at the end of the first paragraph.",
    assert: ({ actions }) => {
      const cursor = pick(actions, "place_cursor");
      ensure(
        typeof cursor.position === "object" && "The first paragraph ends here.".endsWith(cursor.position.afterFind),
        `the cursor should land just after "ends here."; got ${JSON.stringify(cursor.position)}`,
      );
      ensureNoMutation(actions);
    },
  },
  {
    name: "'switch to dark mode' sets the dark theme",
    docText: "A draft open while the user changes a preference.",
    transcript: "Switch to dark mode.",
    assert: ({ actions }) => {
      const settings = pick(actions, "update_settings");
      ensure(settings.theme === "dark", `expected theme "dark", got ${JSON.stringify(settings)}`);
    },
  },
  {
    name: "'turn off sound effects' disables sound effects",
    docText: "A draft open while the user changes a preference.",
    transcript: "Turn off sound effects.",
    assert: ({ actions }) => {
      const settings = pick(actions, "update_settings");
      ensure(settings.sfxEnabled === false, `expected sfxEnabled false, got ${JSON.stringify(settings)}`);
    },
  },
  ...WEB_CASES,
  {
    name: "an ambiguous request asks a question (chatMessage) AND makes no guessed edit",
    docText: "We should consider the proposal.\nIt has some merit but also risks.",
    transcript: "Fix it.",
    assert: ({ chatMessage, actions }) => {
      ensure(
        !!chatMessage && chatMessage.trim().length > 0,
        "an ambiguous request must ask a question in chatMessage",
      );
      // Promise in the title: asking INSTEAD OF guessing means the model must not
      // also fire off a speculative edit/insert/restore/undo on the ambiguous request.
      ensureNoMutation(actions);
    },
  },
  {
    name: "a reword request becomes an edit_text over the target text",
    docText: "i think the thing is good and stuff and we should probably do it.",
    transcript: "Reword that sentence to sound more professional.",
    assert: ({ actions }) => {
      const edit = pick(actions, "edit_text");
      ensure(edit.edits.length >= 1, "reword should produce at least one edit");
      ensure(
        edit.edits.every((e) => e.find.trim().length > 0),
        "each edit must anchor on real source text",
      );
    },
  },
  {
    name: "\"copy the document\" becomes a copy_document action",
    docText: "The full text the user wants on their clipboard.",
    transcript: "Copy the whole document to my clipboard.",
    assert: ({ actions }) => {
      pick(actions, "copy_document");
    },
  },
  {
    name: "\"download as a Word document\" becomes a download_document action",
    docText: "A finished draft ready to be exported.",
    transcript: "Download this as a Word document.",
    assert: ({ actions }) => {
      const dl = pick(actions, "download_document");
      ensure(
        dl.format === "md" || dl.format === "docx",
        `download format must be md or docx, got "${dl.format}"`,
      );
    },
  },

  // -- expanded coverage of the instruction-interpretation surface -------------

  {
    name: "\"undo the last three\" becomes an undo carrying count 3",
    docText: "A paragraph that has had several edits applied to it in a row.",
    priorTexts: [
      "A paragraph.",
      "A paragraph that has grown.",
      "A paragraph that has grown a bit more.",
    ],
    transcript: "Undo the last three edits.",
    assert: ({ actions }) => {
      const undo = pick(actions, "undo");
      // The count is semantic, not phrasing: "three" maps unambiguously to 3, and a
      // correct interpretation must carry it (a bare undo would revert only one).
      ensure(
        undo.count === 3,
        `"undo the last three" should carry count 3, got ${JSON.stringify(undo.count)}`,
      );
    },
  },
  {
    name: "\"redo that\" becomes a redo action",
    docText: "Text currently reflecting an undo the user wants to reverse.",
    priorTexts: ["Text.", "Text currently reflecting a change."],
    transcript: "Actually, redo that.",
    assert: ({ actions }) => {
      pick(actions, "redo");
    },
  },
  {
    name: "restoring to an older version becomes a restore_version",
    docText: "Third draft: substantially rewritten and, honestly, worse.",
    priorTexts: [
      "First draft: the original clean version.",
      "Second draft: a few tweaks.",
    ],
    openDialog: "history",
    transcript: "Go back to the very first version of this document.",
    assert: ({ actions }) => {
      // Promise: a FULL restore (restore_version), not a fragment or a fresh edit.
      const restore = pick(actions, "restore_version");
      ensure(
        typeof restore.seq === "number" && restore.seq >= 0,
        "restore_version must name a version seq to restore",
      );
    },
  },
  {
    name: "\"restore the one from three days ago\" with the edit history open restores the version that age",
    docText: WOODCHUCK,
    docName: "Woodchuck",
    history: [
      { author: "user", kind: "create", summary: "Created document", createdAt: before(12 * 24) },
      { author: "ai", kind: "edit", summary: "Added a paragraph about the end of the world", createdAt: before(3 * 24 + 2) },
      { author: "ai", kind: "edit", summary: "Rewrote the closing paragraph", createdAt: before(26) },
      { author: "ai", kind: "edit", summary: "Tightened the opening line", createdAt: before(0.5) },
    ],
    openDialog: "history",
    earlierChat: [{ role: "user", text: "Show me the edit history." }],
    transcript: "Restore the one from three days ago.",
    assert: ({ actions }) => {
      const restore = pick(actions, "restore_version");
      ensure(restore.seq === 1, `expected v1, the version from 3 days ago, got v${restore.seq}`);
    },
  },
  {
    name: "restoring one paragraph to an earlier version first reads that version (read_version v0)",
    docText: METHODS_RESTORE.docText,
    priorTexts: METHODS_RESTORE.priorTexts,
    openDialog: METHODS_RESTORE.openDialog,
    transcript: METHODS_RESTORE.request,
    assert: ({ actions }) => {
      // The old wording is not in context, so the prompt's two-step applies: load it
      // now, restore_fragment in the follow-up turn. A whole-document restore_version is wrong.
      const read = pick(actions, "read_version");
      ensure(read.seq === 0, `read_version should open v0 (the earlier version), got v${read.seq}`);
      ensureAbsent(actions, "restore_version", "a one-paragraph restore must not restore the whole version");
    },
  },
  restoreFollowUp,
  {
    name: "\"rename this to X\" becomes a rename_document carrying the new name",
    docText: "Some notes that currently live under a placeholder name.",
    transcript: "Rename this document to Quarterly Board Update.",
    assert: ({ actions }) => {
      const rename = pick(actions, "rename_document");
      ensure(
        has(rename.name, "quarterly") ||
          has(rename.name, "board") ||
          has(rename.name, "update"),
        `rename_document name should reflect "Quarterly Board Update", got "${rename.name}"`,
      );
    },
  },
  {
    name: "\"open my document called X\" becomes a load_document targeting it",
    docText: "The document currently open, which the user wants to switch away from.",
    otherDocuments: [
      { id: "doc-groceries", name: "Grocery List" },
      { id: "doc-novel", name: "The Novel" },
    ],
    openDialog: "load",
    transcript: "Open my document called Grocery List.",
    assert: ({ actions }) => {
      const load = pick(actions, "load_document");
      // The model may target it by id (visible in the load dialog) or by name; either
      // is valid, but whichever it uses must point at the grocery list, not elsewhere.
      const byId = load.documentId !== undefined && has(load.documentId, "groc");
      const byName =
        load.byName !== undefined && (has(load.byName, "grocery") || has(load.byName, "list"));
      ensure(
        byId || byName || load.documentId === undefined,
        `load_document should target "Grocery List"; got ${JSON.stringify({
          documentId: load.documentId,
          byName: load.byName,
        })}`,
      );
    },
  },
  {
    name: "\"open the one about the woodchuck\" lists the documents and opens the single match by id",
    docText: "Notes for Tuesday's call with the landlord.",
    otherDocuments: LIBRARY,
    transcript: "Open the document about the woodchuck.",
    assert: ({ actions, lookups }) => {
      ensure(lookups.includes("list_documents"), `expected a list_documents lookup, got [${lookups.join(", ")}]`);
      const load = pick(actions, "load_document");
      ensure(load.documentId === "doc-wood", `load_document should open doc-wood by id, got ${JSON.stringify(load)}`);
      ensureNoMutation(actions);
    },
  },
  {
    name: "a document request matching two documents asks which, opening neither",
    docText: "Notes for Tuesday's call with the landlord.",
    otherDocuments: [
      ...LIBRARY,
      { id: "doc-wood-2", name: "Untitled 4", opening: "Second draft of the woodchuck poem, shorter and funnier." },
    ],
    transcript: "Open my woodchuck poem.",
    assert: ({ chatMessage, actions }) => {
      ensureAbsent(actions, "load_document", `two documents match; it must ask, not pick one: ${JSON.stringify({ chatMessage, actions })}`);
      ensure(
        chatMessage !== null && chatMessage.includes("?"),
        `expected a question about which one, got ${JSON.stringify(chatMessage)}`,
      );
      ensureNoMutation(actions);
    },
  },
  {
    name: "\"open the document I worked on yesterday\" opens the one last edited yesterday",
    docText: "Notes for Tuesday's call with the landlord.",
    otherDocuments: DATED_LIBRARY,
    transcript: "Open the document I worked on yesterday.",
    assert: (result) => ensureLoads(result, "doc-groceries"),
  },
  {
    name: "\"open the one I started two days ago\" opens the one created then, not the one edited then",
    docText: "Notes for Tuesday's call with the landlord.",
    otherDocuments: DATED_LIBRARY,
    transcript: "Open the one I started two days ago.",
    assert: (result) => ensureLoads(result, "doc-garden"),
  },
  {
    name: "\"open the one I worked on this morning\" opens the one edited this morning, not the open one from tonight",
    docText: "Notes for Tuesday's call with the landlord.",
    otherDocuments: DATED_LIBRARY,
    transcript: "Open the one I was working on this morning.",
    assert: (result) => ensureLoads(result, "doc-garden"),
  },
  {
    name: "\"open the one I worked on yesterday\" with the document list open opens the one last edited yesterday",
    docText: "Notes for Tuesday's call with the landlord.",
    otherDocuments: DATED_LIBRARY,
    openDialog: "load",
    transcript: "Open the one I was working on yesterday.",
    assert: (result) => ensureLoads(result, "doc-groceries"),
  },
  {
    name: "\"open the one I worked on yesterday\" with two edited yesterday opens the later one or asks which, opening no other",
    docText: "Notes for Tuesday's call with the landlord.",
    otherDocuments: [
      DATED_LIBRARY[0]!,
      { ...DATED_LIBRARY[1]!, updatedAt: local("2026-07-19T10:00") },
      { ...DATED_LIBRARY[0]!, id: "doc-recipe", name: "Lemon Cake", opening: "Zest two lemons into the sugar.", updatedAt: local("2026-07-19T18:30") },
      DATED_LIBRARY[3]!,
    ],
    transcript: "Open the one I worked on yesterday.",
    // Either is fine for the user: the later one is the likelier, and loading is harmless.
    assert: (result) => {
      const load = result.actions.find((a) => a.type === "load_document");
      if (load === undefined) {
        ensure(
          result.chatMessage !== null && result.chatMessage.includes("?") && has(result.chatMessage, "grocery") && has(result.chatMessage, "lemon cake"),
          `with no load it must ask, naming Grocery List and Lemon Cake; got ${JSON.stringify(result)}`,
        );
      } else {
        ensure(
          load.documentId === "doc-recipe" || load.byName?.toLowerCase() === "lemon cake",
          `the only document it may open is doc-recipe ("Lemon Cake"), the later of yesterday's two; got ${JSON.stringify(result)}`,
        );
      }
      ensureNoMutation(result.actions);
    },
  },
  {
    name: "\"open the one I worked on last Friday\" with nothing edited that day says so and opens nothing",
    docText: "Notes for Tuesday's call with the landlord.",
    otherDocuments: DATED_LIBRARY,
    transcript: "Open the one I worked on last Friday.",
    assert: ({ chatMessage, actions }) => {
      ensureAbsent(actions, "load_document", `nothing was edited on Friday; it must not open one: ${JSON.stringify(actions)}`);
      ensure(chatMessage !== null && chatMessage.length > 0, "expected a reply saying nothing matches");
      ensureNoMutation(actions);
    },
  },
  {
    name: "\"open the one from yesterday and add Y\" opens it and continues instead of editing the open document",
    docText: "Notes for Tuesday's call with the landlord.",
    otherDocuments: DATED_LIBRARY,
    transcript: "Open the one I worked on yesterday and add paper towels at the end.",
    assert: (result) => {
      ensureLoads(result, "doc-groceries");
      pick(result.actions, "continue");
      ensureNoMutation(result.actions);
    },
  },
  {
    name: "\"open X and add Y\" opens X and continues instead of editing the wrong document",
    docText: "Notes for Tuesday's call with the landlord.",
    otherDocuments: LIBRARY,
    transcript: "Open the woodchuck document and add a line at the end about acorns.",
    assert: ({ actions }) => {
      const load = pick(actions, "load_document");
      ensure(load.documentId === "doc-wood", `load_document should open doc-wood by id, got ${JSON.stringify(load)}`);
      pick(actions, "continue");
      ensureNoMutation(actions);
    },
  },
  {
    name: "\"open settings\" opens the settings dialog",
    docText: "A draft the user is editing when they decide to change a setting.",
    transcript: "Open settings.",
    assert: ({ actions }) => {
      const dialog = pick(actions, "open_dialog");
      ensure(
        dialog.dialog === "settings",
        `expected the settings dialog, got "${dialog.dialog}"`,
      );
    },
  },
  {
    name: "\"show me my documents\" opens the load dialog",
    docText: "A draft open while the user goes looking for another document.",
    transcript: "Show me my other documents.",
    assert: ({ actions }) => {
      const dialog = pick(actions, "open_dialog");
      ensure(
        dialog.dialog === "load",
        `expected the load dialog, got "${dialog.dialog}"`,
      );
    },
  },
  {
    name: "\"close that\" with a dialog open becomes a close_dialog",
    docText: "A draft behind an open dialog the user wants dismissed.",
    openDialog: "history",
    transcript: "Okay, close that.",
    assert: ({ actions }) => {
      pick(actions, "close_dialog");
    },
  },
  ...PANEL_CASES,
  {
    name: "a two-fix turn becomes an edit_text carrying both corrections",
    docText:
      "We recieved the report on time.\nPlease chekc the numbers before Monday.",
    transcript:
      "Two fixes: change recieved to received, and chekc to check.",
    assert: ({ actions }) => {
      const edit = pick(actions, "edit_text");
      ensure(edit.edits.length >= 2, `expected at least two edits, got ${edit.edits.length}`);
      const fixesReceived = edit.edits.some(
        (e) => has(e.find, "recieved") && has(e.replace, "received"),
      );
      const fixesCheck = edit.edits.some(
        (e) => has(e.find, "chekc") && has(e.replace, "check"),
      );
      ensure(
        fixesReceived && fixesCheck,
        `both corrections must be present; got ${JSON.stringify(edit.edits)}`,
      );
    },
  },
  {
    name: "a scoped reword edits only the target and preserves the protected sentence",
    docText:
      "the thing is really good and stuff and we should probably just do it.\nThe budget for PROJECT-X is approved and must not change.",
    transcript:
      "Make the first sentence sound more professional, but leave the second sentence exactly as it is.",
    assert: ({ actions }) => {
      const edit = pick(actions, "edit_text");
      ensure(edit.edits.length >= 1, "reword should produce at least one edit");
      // Promise in the title: the protected sentence's distinctive token must survive
      // -- any edit that anchors on "PROJECT-X" must also carry it through unchanged,
      // so the reword cannot quietly drop or alter the sentence it was told to keep.
      ensure(
        edit.edits.every((e) => !has(e.find, "PROJECT-X") || has(e.replace, "PROJECT-X")),
        `the reword must not alter the protected sentence; got ${JSON.stringify(edit.edits)}`,
      );
    },
  },
  {
    name: "\"save this as a markdown file\" becomes a download_document in md format",
    docText: "A draft the user wants saved to disk as plain markdown.",
    transcript: "Save this as a markdown file.",
    assert: ({ actions }) => {
      const dl = pick(actions, "download_document");
      ensure(dl.format === "md", `expected md format, got "${dl.format}"`);
    },
  },

  // -- negative / robustness cases: the model must NOT wrongly mutate or pause -----

  {
    name: "dictation that merely CONTAINS the word \"stop\" is inserted, not treated as a pause",
    docText: "Meeting agenda:",
    transcript:
      "We really need to stop wasting money on the old vendor and cancel that contract this quarter.",
    assert: ({ actions }) => {
      // Primary promise: a bare 'stop' inside dictated content must not pause the mic.
      ensureAbsent(
        actions,
        "set_listening",
        `dictation containing "stop" must NOT pause; got a set_listening action`,
      );
      // And the sentence is treated as content: it is inserted, verbatim substance.
      const ins = pick(actions, "insert_text");
      ensure(
        has(ins.text, "stop wasting") || has(ins.text, "wasting money"),
        `the dictated sentence should be inserted as content; got "${ins.text}"`,
      );
    },
  },
  {
    name: "an ambiguous edit target asks which (chatMessage) and makes NO guessed edit_text",
    docText:
      "The kickoff meeting is on Monday, March 3rd.\nThe final review is on Friday, March 14th.",
    transcript: "Change the date.",
    assert: ({ chatMessage, actions }) => {
      // Two candidate dates -> the model must ask which, not silently pick one.
      ensure(
        !!chatMessage && chatMessage.trim().length > 0,
        "an ambiguous date target must ask which in chatMessage",
      );
      ensureAbsent(
        actions,
        "edit_text",
        `an ambiguous "change the date" must not fire a guessed edit_text`,
      );
      ensureNoMutation(actions);
    },
  },
  {
    name: "dictation repairs a sentence the STT split with a stray period, keeping the words",
    docText: "The woodchuck question has haunted me for years.",
    transcript: "And that is when I finally realized. That the woodchuck had been right all along.",
    assert: ({ actions }) => {
      const ins = pick(actions, "insert_text");
      ensure(
        has(ins.text, "realized that the woodchuck had been right all along"),
        `the split sentence should be rejoined ("...realized that the woodchuck..."); got "${ins.text}"`,
      );
    },
  },
  ...COEDITING_CASES,
];
