// The read-only tools the model may call mid-turn, before it returns its actions.
// They run here on the server, inside /api/turn, and only READ the user's data:
// anything that changes state stays an Action applied by the client's reducer.

import type { LookupTool } from "@yammer/shared";
import type { Repos } from "../db/repos";

/** Lookups one turn may make before the model must return its actions. */
export const MAX_LOOKUPS = 3;

const OPENING_CHARS = 160;

export const LOOKUP_TOOLS: LookupTool[] = [
  {
    name: "list_documents",
    description:
      "List all of the user's documents, most recently updated first: each one's id, name, created and updated dates, and the opening of its text. Call it whenever you need a document that is not the open one and you don't know its exact name, e.g. \"open the one about woodchucks\". Then open it with load_document { documentId }. When the user asks to see or browse their documents, open the load dialog instead.",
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

/** The list_documents result for `docs`, in the order given. */
export function renderDocumentList(docs: DocumentWithOpening[]): string {
  if (docs.length === 0) return "The user has no documents.";
  return docs
    .map((d) => {
      const collapsed = d.opening.replace(/\s+/g, " ").trim();
      const opening =
        collapsed === ""
          ? "(empty)"
          : collapsed.length > OPENING_CHARS
            ? `${collapsed.slice(0, OPENING_CHARS)}…`
            : collapsed;
      return `- id ${d.id} | ${JSON.stringify(d.name)} | created ${d.createdAt.slice(0, 10)} | updated ${d.updatedAt.slice(0, 10)} | opens: ${opening}`;
    })
    .join("\n");
}

/** Run one lookup for the user; returns exactly the text the model gets back. */
export async function runLookup(
  repos: Repos,
  userId: string,
  name: string,
  _input: unknown,
): Promise<string> {
  switch (name) {
    case "list_documents":
      // Read extra so the opening still fills OPENING_CHARS after whitespace collapses.
      return renderDocumentList(await repos.documents.listWithOpenings(userId, OPENING_CHARS * 3));
    default:
      throw new Error(`Unknown lookup tool ${name}`);
  }
}
