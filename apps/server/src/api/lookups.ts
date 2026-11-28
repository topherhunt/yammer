// The read-only tools the model may call mid-turn, before it returns its actions.
// They run here on the server, inside /api/turn, and only READ the user's data:
// anything that changes state stays an Action applied by the client's reducer.

import { formatDayAge, formatNow, formatStamp } from "@yammer/core";
import type { Clock, LookupTool } from "@yammer/shared";
import type { Repos } from "../db/repos";

/** Lookups one turn may make before the model must return its actions. */
export const MAX_LOOKUPS = 3;

const OPENING_CHARS = 160;

export const LOOKUP_TOOLS: LookupTool[] = [
  {
    name: "list_documents",
    description:
      "List all of the user's documents, most recently updated first: each one's id, name, when it was created and last updated (the user's local time), and the opening of its text. Call it whenever you need a document that is not the open one and you don't know its exact name, e.g. \"open the one about woodchucks\" or \"the one I worked on yesterday\". Then open it with load_document { documentId }. When the user asks to see or browse their documents, open the load dialog instead.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

/** The chat status shown while a lookup runs. */
export function lookupStatus(name: string): string {
  switch (name) {
    case "list_documents":
      return "Looking at your documents…";
    default:
      throw new Error(`No status text for lookup ${name}`);
  }
}

export interface DocumentWithOpening {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  opening: string;
}

const dated = (iso: string, clock: Clock) => `${formatStamp(iso, clock)} (${formatDayAge(iso, clock)})`;

/** The list_documents result for `docs`, in the order given, dated in the user's
 * local time by `clock`. The current time heads this list rather than every turn's
 * message: there it swayed Haiku's choices on turns that never use the date. */
export function renderDocumentList(docs: DocumentWithOpening[], clock: Clock): string {
  if (docs.length === 0) return "The user has no documents.";
  const lines = docs.map((d) => {
    const collapsed = d.opening.replace(/\s+/g, " ").trim();
    const opening =
      collapsed === ""
        ? "(empty)"
        : collapsed.length > OPENING_CHARS
          ? `${collapsed.slice(0, OPENING_CHARS)}…`
          : collapsed;
    return `- id ${d.id} | ${JSON.stringify(d.name)} | created ${dated(d.createdAt, clock)} | updated ${dated(d.updatedAt, clock)} | opens: ${opening}`;
  });
  return [`Current date and time (the user's local time): ${formatNow(clock)}`, ...lines].join("\n");
}

/** Run one lookup for the user; returns exactly the text the model gets back. */
export async function runLookup(
  repos: Repos,
  userId: string,
  name: string,
  _input: unknown,
  clock: Clock,
): Promise<string> {
  switch (name) {
    case "list_documents":
      // Read extra so the opening still fills OPENING_CHARS after whitespace collapses.
      return renderDocumentList(await repos.documents.listWithOpenings(userId, OPENING_CHARS * 3), clock);
    default:
      throw new Error(`Unknown lookup tool ${name}`);
  }
}
