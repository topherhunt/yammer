// Per-user data access. EVERY row except `users` is scoped to a userId and every
// query filters on it -- per-user isolation is a hard invariant (plan.md sec 4),
// enforced here and covered by tests. These repository SIGNATURES are the seam
// the API route handlers depend on.

import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import { createVersion } from "@yammer/core";
import {
  defaultSettings,
  type ActiveDocument,
  type DocumentMeta,
  type Settings,
  type SortKey,
  type TurnOutcome,
  type Usage,
  type Version,
} from "@yammer/shared";
import {
  documents,
  promptTexts,
  turns,
  users,
  versions,
  webPages,
  feedback,
} from "./schema";
import type { Database } from "./sqlite";

/**
 * Raised when a create/rename would collide with an existing document name for
 * the same user (case-insensitively). The route layer maps this to a 409 -- voice
 * addressing ("open my journal") depends on names being unambiguous (plan.md sec 4).
 */
export class DuplicateNameError extends Error {
  constructor(public readonly documentName: string) {
    super(`a document named "${documentName}" already exists`);
    this.name = "DuplicateNameError";
  }
}

/** SQLite extended result codes: SQLITE_CONSTRAINT_UNIQUE and SQLITE_CONSTRAINT_PRIMARYKEY. */
const UNIQUE_VIOLATION_CODES = new Set<unknown>([2067, 1555]);

/** True when an error is a unique-index or primary-key collision. */
export function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    UNIQUE_VIOLATION_CODES.has((err as { errcode?: unknown }).errcode)
  );
}

/** One `users` row per account; owns a JSON `settings` bag. The password hash stays
 * out of it, so only the login route ever handles one (`findPasswordLogin`). */
export interface User {
  id: string;
  /** Null for an account that signs in only with a password. */
  googleSub: string | null;
  email: string;
  name: string;
  createdAt: string;
  settings: Settings;
  /** Signed into every session cookie; only cookies carrying the current one are valid. */
  sessionVersion: number;
}

/** One logged LLM request (see the `turns` table in drizzle/0000_init.sql). */
export type Turn = typeof turns.$inferSelect;
export type NewTurn = Omit<Turn, "userId" | "outcome">;
/** A page in the user's web library (see the `web_pages` table). */
export type WebPage = Omit<typeof webPages.$inferSelect, "userId">;

/** A library page as list_sources shows it: its text reduced to size and opening. */
export interface WebPageListing {
  url: string;
  title: string;
  fetchedAt: string;
  lastReadAt: string;
  chars: number;
  opening: string;
}

export interface UsersRepo {
  findById(id: string): Promise<User | null>;
  findByGoogleSub(googleSub: string): Promise<User | null>;
  create(input: {
    googleSub: string;
    email: string;
    name: string;
  }): Promise<User>;
  /** A password account; the email must not be in use (see `emailInUse`). */
  createWithPassword(input: { email: string; passwordHash: string }): Promise<User>;
  /** Whether any account, Google or password, has this email (ignoring case). */
  emailInUse(email: string): Promise<boolean>;
  /** The password account with this email (ignoring case) and its hash, or null. */
  findPasswordLogin(email: string): Promise<{ user: User; passwordHash: string } | null>;
  /** Invalidate every session the user has (logout). */
  endSessions(id: string): Promise<void>;
}

/** A document plus the first characters of its current text. */
export interface DocumentListing extends DocumentMeta {
  opening: string;
}

export interface DocumentsRepo {
  list(userId: string, sort: SortKey): Promise<DocumentMeta[]>;
  /** Every document, most recently updated first, with up to `chars` characters of
   * its current text. */
  listWithOpenings(userId: string, chars: number): Promise<DocumentListing[]>;
  get(userId: string, documentId: string): Promise<ActiveDocument | null>;
  findByName(userId: string, name: string): Promise<DocumentMeta | null>;
  create(userId: string, input: { name?: string }): Promise<ActiveDocument>;
  /** Create a document from the CLIENT's seq-0 "create" version (client-authoritative
   * creation: the client minted the id + version in its reducer). The document id
   * and the version are taken as given; the name is disambiguated on collision so a
   * bare "new document" never fails the unique index. Doc row + version commit
   * atomically. */
  createFromClientVersion(
    userId: string,
    input: { id: string; name?: string; version: Version },
  ): Promise<ActiveDocument>;
  rename(
    userId: string,
    documentId: string,
    name: string,
  ): Promise<DocumentMeta>;
}

export interface VersionsRepo {
  listForDocument(userId: string, documentId: string): Promise<Version[]>;
  get(userId: string, versionId: string): Promise<Version | null>;
  /**
   * Append a version and advance the document head to it. When `undo` is given
   * (the client persists its live undo timeline alongside the version), the
   * document's undoStack/undoCursor are updated too; otherwise they are left
   * untouched (append alone cannot distinguish a forward edit from an undo/redo).
   */
  append(
    userId: string,
    version: Version,
    undo?: { undoStack: string[]; undoCursor: number },
  ): Promise<Version>;
}

export interface TurnsRepo {
  append(userId: string, turn: NewTurn): Promise<Turn>;
  get(userId: string, turnId: string): Promise<Turn | null>;
  /** Record what the client did with the response. False if no such turn. */
  setOutcome(userId: string, turnId: string, outcome: TurnOutcome): Promise<boolean>;
  /** Every session that ran a turn against the document. */
  sessionIdsForDocument(userId: string, documentId: string): Promise<string[]>;
  /** All turns of the given sessions, oldest first. */
  listForSessions(userId: string, sessionIds: string[]): Promise<Turn[]>;
  /** What the turns logged at or after `since` (ISO) consumed: each successful turn's
   * usage, and the web lookups (web_search, read_page) of every turn, failed ones too. */
  spendSince(userId: string, since: string): Promise<{ usages: Usage[]; webLookups: number }>;
}

export interface PromptTextsRepo {
  /** Store a prompt text under its hash (a no-op if already stored). */
  ensure(hash: string, text: string): Promise<void>;
  getMany(hashes: string[]): Promise<Record<string, string>>;
}

export interface FeedbackRepo {
  /** Store a report; `sessionLog` is the diagnostic log as JSON, or null. Returns its id. */
  create(userId: string, report: { message: string; sessionLog: string | null; createdAt: string }): Promise<string>;
}

export interface WebPagesRepo {
  get(userId: string, url: string): Promise<WebPage | null>;
  /** Store a page's text, replacing any earlier copy of the same URL but keeping
   * when it was last read. */
  save(userId: string, page: Omit<WebPage, "id" | "lastReadAt">): Promise<WebPage>;
  /** Record that the model read the page at `url`; throws if it is not stored. */
  markRead(userId: string, url: string, at: string): Promise<void>;
  /** Pages the model has read, most recently read first, `opening` being the first
   * `chars` characters. Each of `words` must appear (case-insensitively) in the
   * page's title, URL or text. */
  listRead(userId: string, words: string[], limit: number, chars: number): Promise<WebPageListing[]>;
}

export interface SettingsRepo {
  get(userId: string): Promise<Settings>;
  update(userId: string, settings: Settings): Promise<Settings>;
}

/** The bundle of per-user repositories the API handlers receive as deps. */
export interface Repos {
  users: UsersRepo;
  documents: DocumentsRepo;
  versions: VersionsRepo;
  turns: TurnsRepo;
  promptTexts: PromptTextsRepo;
  webPages: WebPagesRepo;
  settings: SettingsRepo;
  feedback: FeedbackRepo;
}

// -- Row -> domain mappers -------------------------------------------------

type UserRow = typeof users.$inferSelect;
type DocumentRow = typeof documents.$inferSelect;
type VersionRow = typeof versions.$inferSelect;

function toUser(row: UserRow): User {
  return {
    id: row.id,
    googleSub: row.googleSub,
    email: row.email,
    name: row.name,
    createdAt: row.createdAt,
    settings: row.settings,
    sessionVersion: row.sessionVersion,
  };
}

function toDocumentMeta(row: DocumentRow): DocumentMeta {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toVersion(row: VersionRow): Version {
  const version: Version = {
    id: row.id,
    documentId: row.documentId,
    seq: row.seq,
    parentVersionId: row.parentVersionId,
    author: row.author,
    kind: row.kind,
    summary: row.summary,
    fullText: row.fullText,
    diff: row.diff,
    createdAt: row.createdAt,
  };
  if (row.restoredFromVersionId !== null) {
    version.restoredFromVersionId = row.restoredFromVersionId;
  }
  return version;
}

// -- Repository construction ----------------------------------------------

/** Build the repository bundle over a Drizzle database handle. */
export function createRepos(db: Database): Repos {
  const usersRepo: UsersRepo = {
    async findById(id) {
      const rows = await db.select().from(users).where(eq(users.id, id));
      return rows[0] ? toUser(rows[0]) : null;
    },
    async findByGoogleSub(googleSub) {
      const rows = await db
        .select()
        .from(users)
        .where(eq(users.googleSub, googleSub));
      return rows[0] ? toUser(rows[0]) : null;
    },
    async create(input) {
      const row: UserRow = {
        id: randomUUID(),
        googleSub: input.googleSub,
        passwordHash: null,
        email: input.email,
        name: input.name,
        createdAt: new Date().toISOString(),
        settings: { ...defaultSettings },
        sessionVersion: 0,
      };
      const inserted = await db.insert(users).values(row).returning();
      return toUser(inserted[0]!);
    },
    async createWithPassword(input) {
      const row: UserRow = {
        id: randomUUID(),
        googleSub: null,
        passwordHash: input.passwordHash,
        email: input.email,
        name: input.email,
        createdAt: new Date().toISOString(),
        settings: { ...defaultSettings },
        sessionVersion: 0,
      };
      const inserted = await db.insert(users).values(row).returning();
      return toUser(inserted[0]!);
    },
    async emailInUse(email) {
      const rows = await db
        .select({ id: users.id })
        .from(users)
        .where(sql`lower(${users.email}) = lower(${email})`);
      return rows.length > 0;
    },
    async findPasswordLogin(email) {
      const rows = await db
        .select()
        .from(users)
        .where(and(sql`lower(${users.email}) = lower(${email})`, isNotNull(users.passwordHash)));
      const row = rows[0];
      if (!row) return null;
      return { user: toUser(row), passwordHash: row.passwordHash! };
    },
    async endSessions(id) {
      await db
        .update(users)
        .set({ sessionVersion: sql`${users.sessionVersion} + 1` })
        .where(eq(users.id, id));
    },
  };

  // Case-insensitive name lookup, the primitive behind duplicate-name detection.
  // Returns the ids of the user's documents whose name matches `name` ignoring case.
  // Both sides fold with SQLite's lower() so this agrees with the unique index.
  async function idsWithName(userId: string, name: string): Promise<string[]> {
    const rows = await db
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.userId, userId),
          sql`lower(${documents.name}) = lower(${name})`,
        ),
      );
    return rows.map((r) => r.id);
  }

  const documentsRepo: DocumentsRepo = {
    async list(userId, sort) {
      // Date sorts render descending (plan.md sec 4); name sorts ascending.
      const order =
        sort === "name"
          ? asc(sql`${documents.name} COLLATE NOCASE`)
          : sort === "created"
            ? desc(documents.createdAt)
            : desc(documents.updatedAt);
      const rows = await db
        .select()
        .from(documents)
        .where(eq(documents.userId, userId))
        .orderBy(order);
      return rows.map(toDocumentMeta);
    },

    async listWithOpenings(userId, chars) {
      const rows = await db
        .select({
          doc: documents,
          opening: sql<string | null>`substr(${versions.fullText}, 1, ${chars})`,
        })
        .from(documents)
        .leftJoin(
          versions,
          and(eq(versions.userId, userId), eq(versions.id, documents.currentVersionId)),
        )
        .where(eq(documents.userId, userId))
        .orderBy(desc(documents.updatedAt));
      return rows.map(({ doc, opening }) => {
        if (opening === null) {
          throw new Error(`Document ${doc.id} has no current version -- data invariant broken.`);
        }
        return { ...toDocumentMeta(doc), opening };
      });
    },

    async get(userId, documentId) {
      const docRows = await db
        .select()
        .from(documents)
        .where(and(eq(documents.userId, userId), eq(documents.id, documentId)));
      const doc = docRows[0];
      if (!doc) return null;
      if (doc.currentVersionId === null) {
        throw new Error(
          `Document ${documentId} has no current version -- data invariant broken.`,
        );
      }
      const verRows = await db
        .select()
        .from(versions)
        .where(
          and(
            eq(versions.userId, userId),
            eq(versions.id, doc.currentVersionId),
          ),
        );
      const current = verRows[0];
      if (!current) {
        throw new Error(
          `Current version ${doc.currentVersionId} missing for document ${documentId}.`,
        );
      }
      return {
        id: doc.id,
        name: doc.name,
        text: current.fullText,
        currentVersionId: current.id,
        currentSeq: current.seq,
      };
    },

    async findByName(userId, name) {
      const rows = await db
        .select()
        .from(documents)
        .where(and(eq(documents.userId, userId), eq(documents.name, name)));
      return rows[0] ? toDocumentMeta(rows[0]) : null;
    },

    async create(userId, input) {
      const now = new Date().toISOString();
      const documentId = randomUUID();

      // Names are case-insensitively unique per user (plan.md sec 4). An explicit
      // colliding name is a caller error -> DuplicateNameError (the route -> 409).
      // A nameless "new document" auto-disambiguates ("Untitled", "Untitled 2", ...)
      // so the bare voice command never fails against the unique index.
      let name: string;
      if (input.name !== undefined) {
        if ((await idsWithName(userId, input.name)).length > 0) {
          throw new DuplicateNameError(input.name);
        }
        name = input.name;
      } else {
        name = "Untitled";
        let n = 1;
        while ((await idsWithName(userId, name)).length > 0) {
          n += 1;
          name = `Untitled ${n}`;
        }
      }

      const initial = createVersion({
        id: randomUUID(),
        createdAt: now,
        documentId,
        parent: null,
        author: "user",
        kind: "create",
        newText: "",
        summary: "Created document",
      });
      // The document row and its seq-0 create version must commit together: a doc
      // row without its create version dangles currentVersionId (reads 500), and a
      // version without its doc row violates the FK. One transaction keeps the pair
      // atomic. Insert the document BEFORE the version: versions.document_id is an FK
      // to documents(id), so the parent row must exist first. (current_version_id has
      // no FK, so pointing it at the not-yet-inserted version id is fine.)
      await db.transaction(async (tx) => {
        await tx.insert(documents).values({
          id: documentId,
          userId,
          name,
          createdAt: now,
          updatedAt: now,
          currentVersionId: initial.id,
          undoStack: [initial.id],
          undoCursor: 0,
        });
        await tx.insert(versions).values({
          id: initial.id,
          userId,
          documentId,
          seq: initial.seq,
          parentVersionId: initial.parentVersionId,
          author: initial.author,
          kind: initial.kind,
          summary: initial.summary,
          fullText: initial.fullText,
          diff: initial.diff,
          createdAt: initial.createdAt,
          restoredFromVersionId: null,
        });
      });
      return {
        id: documentId,
        name,
        text: "",
        currentVersionId: initial.id,
        currentSeq: initial.seq,
      };
    },

    async createFromClientVersion(userId, input) {
      const now = new Date().toISOString();
      const { id, version } = input;
      // Disambiguate the requested name (or "Untitled") so a bare new document never
      // trips the unique index -- "Untitled", "Untitled 2", ...
      let name = input.name && input.name.trim() ? input.name : "Untitled";
      if ((await idsWithName(userId, name)).length > 0) {
        const base = name;
        let n = 1;
        do {
          n += 1;
          name = `${base} ${n}`;
        } while ((await idsWithName(userId, name)).length > 0);
      }
      // Doc row + its seq-0 version commit together (see create() for why); here both
      // the id and the version are the client's, taken as given.
      await db.transaction(async (tx) => {
        await tx.insert(documents).values({
          id,
          userId,
          name,
          createdAt: now,
          updatedAt: now,
          currentVersionId: version.id,
          undoStack: [version.id],
          undoCursor: 0,
        });
        await tx.insert(versions).values({
          id: version.id,
          userId,
          documentId: id,
          seq: version.seq,
          parentVersionId: version.parentVersionId,
          author: version.author,
          kind: version.kind,
          summary: version.summary,
          fullText: version.fullText,
          diff: version.diff,
          createdAt: version.createdAt,
          restoredFromVersionId: version.restoredFromVersionId ?? null,
        });
      });
      return {
        id,
        name,
        text: version.fullText,
        currentVersionId: version.id,
        currentSeq: version.seq,
      };
    },

    async rename(userId, documentId, name) {
      // Reject a case-insensitive collision with a DIFFERENT document (renaming a
      // doc to its own current name, or a case-only change, is allowed).
      const clashing = (await idsWithName(userId, name)).filter(
        (id) => id !== documentId,
      );
      if (clashing.length > 0) throw new DuplicateNameError(name);

      const now = new Date().toISOString();
      const updated = await db
        .update(documents)
        .set({ name, updatedAt: now })
        .where(and(eq(documents.userId, userId), eq(documents.id, documentId)))
        .returning();
      if (!updated[0]) {
        throw new Error(
          `Cannot rename: document ${documentId} not found for this user.`,
        );
      }
      return toDocumentMeta(updated[0]);
    },
  };

  const versionsRepo: VersionsRepo = {
    async listForDocument(userId, documentId) {
      const rows = await db
        .select()
        .from(versions)
        .where(
          and(
            eq(versions.userId, userId),
            eq(versions.documentId, documentId),
          ),
        )
        .orderBy(asc(versions.seq));
      return rows.map(toVersion);
    },

    async get(userId, versionId) {
      const rows = await db
        .select()
        .from(versions)
        .where(and(eq(versions.userId, userId), eq(versions.id, versionId)));
      return rows[0] ? toVersion(rows[0]) : null;
    },

    async append(userId, version, undo) {
      // The version INSERT and the head-advance UPDATE must be all-or-nothing.
      // Committed separately, a crash between them either bricks the doc (the
      // version took but head never moved -> future appends hit UNIQUE(doc,seq)
      // forever) or dangles currentVersionId (head moved but the version was rolled
      // back -> reads 500 forever). One transaction keeps them atomic; the
      // ownership assertion, the UNIQUE(doc,seq) seq check, and the 0-row head-
      // advance guard all live inside it so any failure rolls the whole pair back.
      const inserted = await db.transaction(async (tx) => {
        // Ownership backstop: never insert a version against a document the caller
        // does not own (do not trust the route to have checked). A version's userId
        // FK alone would accept a foreign document; this asserts the pairing.
        const ownerRows = await tx
          .select({ id: documents.id })
          .from(documents)
          .where(
            and(
              eq(documents.userId, userId),
              eq(documents.id, version.documentId),
            ),
          );
        if (!ownerRows[0]) {
          throw new Error(
            `Cannot append version: document ${version.documentId} not found for this user.`,
          );
        }

        // Insert the version. A UNIQUE(document_id, seq) violation from a truly
        // concurrent append surfaces here for the route to map to a 409.
        const insertedRows = await tx
          .insert(versions)
          .values({
            id: version.id,
            userId,
            documentId: version.documentId,
            seq: version.seq,
            parentVersionId: version.parentVersionId,
            author: version.author,
            kind: version.kind,
            summary: version.summary,
            fullText: version.fullText,
            diff: version.diff,
            createdAt: version.createdAt,
            restoredFromVersionId: version.restoredFromVersionId ?? null,
          })
          .returning();
        // The newly appended version becomes the document head (documents has no
        // text column -- the ActiveDocument text is read from the head version's
        // fullText). When the client supplies its undo timeline we persist it too;
        // otherwise undoStack/undoCursor are left untouched (a bare append cannot
        // tell a forward edit from an undo/redo navigation).
        const advanced = await tx
          .update(documents)
          .set({
            currentVersionId: version.id,
            updatedAt: version.createdAt,
            ...(undo
              ? { undoStack: undo.undoStack, undoCursor: undo.undoCursor }
              : {}),
          })
          .where(
            and(
              eq(documents.userId, userId),
              eq(documents.id, version.documentId),
            ),
          )
          .returning({ id: documents.id });
        // A head advance that matched no row means the version "took" but the
        // document head did not move -- an edit that silently did not persist.
        // Throw so the transaction rolls the version insert back too, rather than
        // returning a version that isn't actually the head.
        if (advanced.length !== 1) {
          throw new Error(
            `Head advance for document ${version.documentId} affected ${advanced.length} rows, expected 1.`,
          );
        }
        return insertedRows;
      });
      return toVersion(inserted[0]!);
    },
  };

  const turnsRepo: TurnsRepo = {
    async append(userId, turn) {
      const inserted = await db
        .insert(turns)
        .values({ ...turn, userId, outcome: null })
        .returning();
      return inserted[0]!;
    },

    async get(userId, turnId) {
      const rows = await db
        .select()
        .from(turns)
        .where(and(eq(turns.userId, userId), eq(turns.id, turnId)));
      return rows[0] ?? null;
    },

    async setOutcome(userId, turnId, outcome) {
      const updated = await db
        .update(turns)
        .set({ outcome })
        .where(and(eq(turns.userId, userId), eq(turns.id, turnId)))
        .returning({ id: turns.id });
      return updated.length === 1;
    },

    async sessionIdsForDocument(userId, documentId) {
      const rows = await db
        .selectDistinct({ sessionId: turns.sessionId })
        .from(turns)
        .where(and(eq(turns.userId, userId), eq(turns.documentId, documentId)));
      return rows.map((r) => r.sessionId);
    },

    async listForSessions(userId, sessionIds) {
      if (sessionIds.length === 0) return [];
      return db
        .select()
        .from(turns)
        .where(and(eq(turns.userId, userId), inArray(turns.sessionId, sessionIds)))
        .orderBy(asc(turns.createdAt));
    },

    async spendSince(userId, since) {
      const rows = await db
        .select({
          usage: turns.usage,
          webLookups: sql<number>`(SELECT count(*) FROM json_each(${turns.lookups}) WHERE json_extract(value, '$.name') IN ('web_search', 'read_page'))`,
        })
        .from(turns)
        .where(and(eq(turns.userId, userId), gte(turns.createdAt, since)));
      return {
        usages: rows.flatMap((r) => (r.usage ? [r.usage] : [])),
        webLookups: rows.reduce((n, r) => n + Number(r.webLookups), 0),
      };
    },
  };

  const promptTextsRepo: PromptTextsRepo = {
    async ensure(hash, text) {
      await db
        .insert(promptTexts)
        .values({ hash, text, createdAt: new Date().toISOString() })
        .onConflictDoNothing();
    },

    async getMany(hashes) {
      if (hashes.length === 0) return {};
      const rows = await db.select().from(promptTexts).where(inArray(promptTexts.hash, hashes));
      return Object.fromEntries(rows.map((r) => [r.hash, r.text]));
    },
  };

  const webPagesRepo: WebPagesRepo = {
    async get(userId, url) {
      const rows = await db
        .select()
        .from(webPages)
        .where(and(eq(webPages.userId, userId), eq(webPages.url, url)));
      if (!rows[0]) return null;
      const { userId: _owner, ...page } = rows[0];
      return page;
    },

    async save(userId, page) {
      const rows = await db
        .insert(webPages)
        .values({ id: randomUUID(), userId, ...page, lastReadAt: null })
        .onConflictDoUpdate({
          target: [webPages.userId, webPages.url],
          set: { title: page.title, content: page.content, fetchedAt: page.fetchedAt },
        })
        .returning();
      const { userId: _owner, ...saved } = rows[0]!;
      return saved;
    },

    async markRead(userId, url, at) {
      const updated = await db
        .update(webPages)
        .set({ lastReadAt: at })
        .where(and(eq(webPages.userId, userId), eq(webPages.url, url)))
        .returning({ id: webPages.id });
      if (updated.length !== 1) {
        throw new Error(`Cannot mark ${url} read: it is not in the user's web library.`);
      }
    },

    async listRead(userId, words, limit, chars) {
      const haystack = sql`lower(${webPages.title} || ' ' || ${webPages.url} || ' ' || ${webPages.content})`;
      const rows = await db
        .select({
          url: webPages.url,
          title: webPages.title,
          fetchedAt: webPages.fetchedAt,
          lastReadAt: webPages.lastReadAt,
          chars: sql<number>`length(${webPages.content})`,
          opening: sql<string>`substr(${webPages.content}, 1, ${chars})`,
        })
        .from(webPages)
        .where(
          and(
            eq(webPages.userId, userId),
            sql`${webPages.lastReadAt} IS NOT NULL`,
            ...words.map((w) => sql`instr(${haystack}, ${w.toLowerCase()}) > 0`),
          ),
        )
        .orderBy(desc(webPages.lastReadAt))
        .limit(limit);
      return rows.map((r) => ({ ...r, lastReadAt: r.lastReadAt! }));
    },
  };

  const settingsRepo: SettingsRepo = {
    async get(userId) {
      const rows = await db
        .select({ settings: users.settings })
        .from(users)
        .where(eq(users.id, userId));
      if (!rows[0]) {
        throw new Error(`Cannot read settings: user ${userId} not found.`);
      }
      return rows[0].settings;
    },
    async update(userId, settings) {
      const updated = await db
        .update(users)
        .set({ settings })
        .where(eq(users.id, userId))
        .returning({ settings: users.settings });
      if (!updated[0]) {
        throw new Error(`Cannot update settings: user ${userId} not found.`);
      }
      return updated[0].settings;
    },
  };

  const feedbackRepo: FeedbackRepo = {
    async create(userId, report) {
      const id = randomUUID();
      await db.insert(feedback).values({ id, userId, ...report });
      return id;
    },
  };

  return {
    users: usersRepo,
    documents: documentsRepo,
    versions: versionsRepo,
    turns: turnsRepo,
    promptTexts: promptTextsRepo,
    webPages: webPagesRepo,
    settings: settingsRepo,
    feedback: feedbackRepo,
  };
}
