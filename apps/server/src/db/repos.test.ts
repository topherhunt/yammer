import { describe, it, expect } from "vitest";
import { createVersion } from "@yammer/core";
import { defaultSettings, type Version } from "@yammer/shared";
import { createTestDb, seedUser } from "../test-support";
import { DuplicateNameError, isUniqueViolation, type NewTurn } from "./repos";
import { documents as documentsTable, versions as versionsTable } from "./schema";
import { eq } from "drizzle-orm";

async function nextVersion(
  repos: ReturnType<typeof createTestDb>["repos"],
  userId: string,
  documentId: string,
  newText: string,
): Promise<Version> {
  const parent = await repos.versions
    .listForDocument(userId, documentId)
    .then((vs) => vs[vs.length - 1]!);
  return createVersion({
    id: `v-${newText}`,
    createdAt: new Date().toISOString(),
    documentId,
    parent,
    author: "ai",
    kind: "edit",
    newText,
    summary: `set to ${newText}`,
  });
}

describe("UsersRepo", () => {
  it("creates a user with default settings and finds it by id and googleSub", async () => {
    const { repos } = createTestDb();
    const user = await repos.users.create({
      googleSub: "g-1",
      email: "a@b.c",
      name: "Ada",
    });
    expect(user.settings).toEqual(defaultSettings);
    expect((await repos.users.findById(user.id))?.email).toBe("a@b.c");
    expect((await repos.users.findByGoogleSub("g-1"))?.id).toBe(user.id);
    expect(await repos.users.findByGoogleSub("nope")).toBeNull();
  });
});

describe("DocumentsRepo", () => {
  it("creates a document with an empty seq-0 create version and reads it back", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Notes" });
    expect(doc.text).toBe("");
    expect(doc.currentSeq).toBe(0);

    const versions = await repos.versions.listForDocument(user.id, doc.id);
    expect(versions).toHaveLength(1);
    expect(versions[0]!.kind).toBe("create");
    expect(versions[0]!.seq).toBe(0);

    const fetched = await repos.documents.get(user.id, doc.id);
    expect(fetched?.name).toBe("Notes");
    expect(fetched?.currentVersionId).toBe(doc.currentVersionId);
  });

  it("lists documents sorted by name ascending ignoring case, and updated descending", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const beta = await repos.documents.create(user.id, { name: "Beta" });
    await repos.documents.create(user.id, { name: "Alpha" });
    await repos.documents.create(user.id, { name: "apple" });

    const byName = await repos.documents.list(user.id, "name");
    expect(byName.map((d) => d.name)).toEqual(["Alpha", "apple", "Beta"]);

    // Touch Beta so it becomes most-recently-updated.
    await repos.documents.rename(user.id, beta.id, "Beta2");
    const byUpdated = await repos.documents.list(user.id, "updated");
    expect(byUpdated[0]!.name).toBe("Beta2");
  });

  it("lists only the user's documents, each with the first chars of its CURRENT text", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const chucks = await repos.documents.create(user.id, { name: "Chucks" });
    await repos.versions.append(user.id, await nextVersion(repos, user.id, chucks.id, "How much wood would a woodchuck chuck"));
    await repos.documents.create(user.id, { name: "Blank" });
    const other = await seedUser(repos);
    await repos.documents.create(other.id, { name: "Theirs" });

    const listed = await repos.documents.listWithOpenings(user.id, 12);
    expect(listed.map((d) => [d.name, d.opening]).sort()).toEqual([
      ["Blank", ""],
      ["Chucks", "How much woo"],
    ]);
    expect(listed.find((d) => d.name === "Chucks")!.id).toBe(chucks.id);
  });

  it("finds a document by name and renames it", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Draft" });
    expect((await repos.documents.findByName(user.id, "Draft"))?.id).toBe(doc.id);
    const renamed = await repos.documents.rename(user.id, doc.id, "Final");
    expect(renamed.name).toBe("Final");
    expect(await repos.documents.findByName(user.id, "Draft")).toBeNull();
  });

  it("rejects creating a case-insensitively duplicate name with DuplicateNameError", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    await repos.documents.create(user.id, { name: "Journal" });
    await expect(
      repos.documents.create(user.id, { name: "journal" }),
    ).rejects.toBeInstanceOf(DuplicateNameError);
    // The unique index is per-user: another user may reuse the same name.
    const other = await seedUser(repos);
    const otherDoc = await repos.documents.create(other.id, { name: "Journal" });
    expect(otherDoc.name).toBe("Journal");
  });

  it("auto-disambiguates nameless documents so 'new document' never collides", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const a = await repos.documents.create(user.id, {});
    const b = await repos.documents.create(user.id, {});
    const c = await repos.documents.create(user.id, {});
    expect([a.name, b.name, c.name]).toEqual(["Untitled", "Untitled 2", "Untitled 3"]);
  });

  it("rejects renaming a document onto another document's name (case-insensitively)", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    await repos.documents.create(user.id, { name: "Journal" });
    const notes = await repos.documents.create(user.id, { name: "Notes" });
    await expect(
      repos.documents.rename(user.id, notes.id, "JOURNAL"),
    ).rejects.toBeInstanceOf(DuplicateNameError);
    // A case-only rename of a document onto ITS OWN name is allowed.
    const renamed = await repos.documents.rename(user.id, notes.id, "notes");
    expect(renamed.name).toBe("notes");
  });
});

describe("VersionsRepo append advances the document head", () => {
  it("appending a version updates the document's current text and seq", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Doc" });

    const v1 = await nextVersion(repos, user.id, doc.id, "hello");
    await repos.versions.append(user.id, v1);

    const after = await repos.documents.get(user.id, doc.id);
    expect(after?.text).toBe("hello");
    expect(after?.currentSeq).toBe(1);
    expect(after?.currentVersionId).toBe(v1.id);

    const history = await repos.versions.listForDocument(user.id, doc.id);
    expect(history.map((v) => v.seq)).toEqual([0, 1]);
  });

  it("refuses to append a version to a document owned by another user", async () => {
    const { repos } = createTestDb();
    const alice = await seedUser(repos);
    const bob = await seedUser(repos);
    const aliceDoc = await repos.documents.create(alice.id, { name: "Alice Doc" });

    const v = await nextVersion(repos, alice.id, aliceDoc.id, "hijack");
    // Bob tries to append against Alice's document -- the ownership assert throws
    // before any row is written.
    await expect(repos.versions.append(bob.id, v)).rejects.toThrow(/not found for this user/);
    expect((await repos.versions.listForDocument(alice.id, aliceDoc.id)).map((x) => x.seq)).toEqual([0]);
  });

  it("rejects a second version reusing a seq with a UNIQUE(document_id, seq) violation", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Doc" });

    const first = await nextVersion(repos, user.id, doc.id, "one");
    await repos.versions.append(user.id, first);

    // A different id reusing seq 1 (the concurrent-append race) must be rejected by
    // the unique constraint, detectable for the route to map to 409.
    const collision: Version = { ...first, id: "v-collision", fullText: "two" };
    let caught: unknown;
    try {
      await repos.versions.append(user.id, collision);
    } catch (e) {
      caught = e;
    }
    expect(isUniqueViolation(caught)).toBe(true);
    // The losing append wrote nothing: history + head are unchanged.
    expect((await repos.versions.listForDocument(user.id, doc.id)).map((v) => v.seq)).toEqual([0, 1]);
    expect((await repos.documents.get(user.id, doc.id))?.currentVersionId).toBe(first.id);
  });
});

describe("write atomicity (version append + document create)", () => {
  it("append is atomic: a fault on the head-advance rolls the version insert back too (no bricked doc)", async () => {
    // Fail ONLY the head-advance UPDATE. The version INSERT runs first inside the
    // same transaction; if the pair were not atomic the version would persist while
    // the head never moved -- bricking the doc (every future seq-1 append would then
    // hit UNIQUE(doc,seq) forever). The transaction must roll the insert back too.
    const { db, repos } = createTestDb({
      failOn: (sql) =>
        sql.toLowerCase().includes('update "documents"') &&
        sql.includes("current_version_id"),
    });
    const user = await seedUser(repos);
    const doc = await repos.documents.create(user.id, { name: "Doc" });
    const v1 = await nextVersion(repos, user.id, doc.id, "hello");

    await expect(repos.versions.append(user.id, v1)).rejects.toThrow(
      /injected write fault/,
    );

    // Neither write survived: no seq-1 version row, and the head still points at the
    // seq-0 create version -- the document is intact, not bricked.
    expect(
      (await repos.versions.listForDocument(user.id, doc.id)).map((v) => v.seq),
    ).toEqual([0]);
    expect(await repos.versions.get(user.id, v1.id)).toBeNull();
    const head = await repos.documents.get(user.id, doc.id);
    expect(head?.currentSeq).toBe(0);
    expect(head?.currentVersionId).toBe(doc.currentVersionId);
  });

  it("document create is atomic: a fault on the seq-0 version insert rolls the document row back", async () => {
    // Fail the version INSERT (the second write). The document row is inserted first;
    // if the pair were not atomic a doc row would survive with a currentVersionId
    // pointing at a version that was never written -- reads would 500 forever.
    const { db, repos } = createTestDb({
      failOn: (sql) => sql.toLowerCase().includes('insert into "versions"'),
    });
    const user = await seedUser(repos);

    await expect(
      repos.documents.create(user.id, { name: "Doc" }),
    ).rejects.toThrow(/injected write fault/);

    // Neither the document row nor its seq-0 version persisted -- rolled back together.
    expect(await repos.documents.list(user.id, "updated")).toEqual([]);
    expect(await repos.documents.findByName(user.id, "Doc")).toBeNull();
    expect(
      await db.select().from(documentsTable).where(eq(documentsTable.name, "Doc")),
    ).toEqual([]);
    expect(await db.select().from(versionsTable)).toEqual([]);
  });
});

/** A logged turn with neutral defaults. */
function newTurn(overrides: Partial<NewTurn> & { id: string; sessionId: string }): NewTurn {
  return {
    prevTurnId: null,
    documentId: null,
    documentVersionId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    transcript: "hello",
    sttMeta: null,
    lookups: [],
    context: {
      clock: { now: "2026-01-01T00:00:00.000Z", timeZone: "UTC" },
      document: null,
      visible: null,
      openDialog: null,
      activePanel: "document",
      listening: "listening",
      chatSummary: "",
      openedVersionSeq: null,
    },
    chatKeep: 0,
    chatAdded: [],
    systemPromptHash: "sys",
    envelopeSchemaHash: "env",
    userMessageHash: "msg",
    llmModel: "claude-haiku-5-5",
    llmRawResponse: null,
    chatMessage: null,
    actions: [],
    usage: null,
    error: null,
    ...overrides,
  };
}

describe("TurnsRepo", () => {
  it("lists the turns of the given sessions oldest-first", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    await repos.turns.append(user.id, newTurn({ id: "t2", sessionId: "s1", createdAt: "2026-01-01T00:00:02.000Z" }));
    await repos.turns.append(user.id, newTurn({ id: "t1", sessionId: "s1", createdAt: "2026-01-01T00:00:01.000Z" }));
    await repos.turns.append(user.id, newTurn({ id: "t3", sessionId: "s2" }));
    await repos.turns.append(user.id, newTurn({ id: "t4", sessionId: "s3" }));

    const turns = await repos.turns.listForSessions(user.id, ["s1", "s2"]);
    expect(turns.map((t) => t.id)).toEqual(["t3", "t1", "t2"]);
    expect(turns[0]!.context.listening).toBe("listening");
  });

  it("finds every session that ran a turn against a document", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    await repos.turns.append(user.id, newTurn({ id: "t1", sessionId: "s1", documentId: "d1" }));
    await repos.turns.append(user.id, newTurn({ id: "t2", sessionId: "s1", documentId: "d1" }));
    await repos.turns.append(user.id, newTurn({ id: "t3", sessionId: "s2", documentId: "d1" }));
    await repos.turns.append(user.id, newTurn({ id: "t4", sessionId: "s3", documentId: "d2" }));

    expect((await repos.turns.sessionIdsForDocument(user.id, "d1")).sort()).toEqual(["s1", "s2"]);
  });

  it("records an outcome on an existing turn and reports a missing one", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    await repos.turns.append(user.id, newTurn({ id: "t1", sessionId: "s1" }));
    const outcome = { actions: [{ status: "applied" as const }], documentIdAfter: null, documentVersionIdAfter: null };

    expect(await repos.turns.setOutcome(user.id, "t1", outcome)).toBe(true);
    expect((await repos.turns.get(user.id, "t1"))!.outcome).toEqual(outcome);
    expect(await repos.turns.setOutcome(user.id, "nope", outcome)).toBe(false);
  });
});

describe("PromptTextsRepo", () => {
  it("stores each text once under its hash", async () => {
    const { repos } = createTestDb();
    await repos.promptTexts.ensure("h1", "first");
    await repos.promptTexts.ensure("h1", "first");
    await repos.promptTexts.ensure("h2", "second");
    expect(await repos.promptTexts.getMany(["h1", "h2", "h3"])).toEqual({ h1: "first", h2: "second" });
  });
});

describe("SettingsRepo", () => {
  it("reads defaults and persists an update", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    expect(await repos.settings.get(user.id)).toEqual(defaultSettings);

    const updated = { ...defaultSettings, theme: "dark" as const, sfxEnabled: false };
    await repos.settings.update(user.id, updated);
    expect((await repos.settings.get(user.id)).theme).toBe("dark");
    expect((await repos.settings.get(user.id)).sfxEnabled).toBe(false);
  });
});

describe("WebPagesRepo", () => {
  const at = (day: number) => `2026-01-0${day}T00:00:00.000Z`;

  it("replaces a page's text on a second save but keeps when it was last read", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const url = "https://example.com/a";
    await repos.webPages.save(user.id, { url, title: "A", content: "old text", fetchedAt: at(1) });
    await repos.webPages.markRead(user.id, url, at(2));
    await repos.webPages.save(user.id, { url, title: "A2", content: "new text", fetchedAt: at(3) });

    expect(await repos.webPages.get(user.id, url)).toMatchObject({
      url,
      title: "A2",
      content: "new text",
      fetchedAt: at(3),
      lastReadAt: at(2),
    });
  });

  it("lists only pages that were read, most recently read first, filtered by every word", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    const save = (url: string, title: string, content: string) =>
      repos.webPages.save(user.id, { url, title, content, fetchedAt: at(1) });
    await save("https://a.test/eye", "Eye gaze devices", "Eye tracking lets ALS patients type.");
    await save("https://b.test/bci", "Brain implants", "BCI research for ALS speech.");
    await save("https://c.test/unread", "Unread ALS page", "Returned by a search, never read.");
    await repos.webPages.markRead(user.id, "https://a.test/eye", at(2));
    await repos.webPages.markRead(user.id, "https://b.test/bci", at(3));

    const all = await repos.webPages.listRead(user.id, [], 10, 12);
    expect(all.map((p) => p.url)).toEqual(["https://b.test/bci", "https://a.test/eye"]);
    expect(all[0]).toMatchObject({ title: "Brain implants", lastReadAt: at(3), chars: 28, opening: "BCI research" });

    // Words match case-insensitively across title, URL and text, and all must match.
    const filtered = await repos.webPages.listRead(user.id, ["als", "EYE"], 10, 12);
    expect(filtered.map((p) => p.url)).toEqual(["https://a.test/eye"]);
    expect(await repos.webPages.listRead(user.id, ["als", "zebra"], 10, 12)).toEqual([]);
    expect(await repos.webPages.listRead(user.id, [], 1, 12)).toHaveLength(1);
  });

  it("refuses to mark a page read that is not stored", async () => {
    const { repos } = createTestDb();
    const user = await seedUser(repos);
    await expect(repos.webPages.markRead(user.id, "https://nowhere.test", at(1))).rejects.toThrow(/not in the user's web library/);
  });
});

describe("per-user isolation (a hard invariant)", () => {
  it("scopes documents, versions, turns, and web pages to their owner", async () => {
    const { repos } = createTestDb();
    const alice = await seedUser(repos, { name: "Alice" });
    const bob = await seedUser(repos, { name: "Bob" });

    const aliceDoc = await repos.documents.create(alice.id, { name: "Alice Doc" });
    await repos.versions.append(
      alice.id,
      await nextVersion(repos, alice.id, aliceDoc.id, "secret text"),
    );
    await repos.turns.append(alice.id, newTurn({ id: "at1", sessionId: "as1", documentId: aliceDoc.id }));
    const url = "https://example.com/secret";
    await repos.webPages.save(alice.id, { url, title: "Secret", content: "secret page", fetchedAt: "2026-01-01T00:00:00.000Z" });
    await repos.webPages.markRead(alice.id, url, "2026-01-01T00:00:00.000Z");

    // Bob sees none of Alice's data.
    expect(await repos.documents.list(bob.id, "updated")).toEqual([]);
    expect(await repos.documents.get(bob.id, aliceDoc.id)).toBeNull();
    expect(await repos.documents.findByName(bob.id, "Alice Doc")).toBeNull();
    expect(await repos.versions.listForDocument(bob.id, aliceDoc.id)).toEqual([]);
    expect(await repos.turns.sessionIdsForDocument(bob.id, aliceDoc.id)).toEqual([]);
    expect(await repos.turns.listForSessions(bob.id, ["as1"])).toEqual([]);
    expect(await repos.turns.get(bob.id, "at1")).toBeNull();
    expect(await repos.webPages.get(bob.id, url)).toBeNull();
    expect(await repos.webPages.listRead(bob.id, [], 10, 100)).toEqual([]);
    await expect(repos.webPages.markRead(bob.id, url, "2026-01-02T00:00:00.000Z")).rejects.toThrow();
    expect(await repos.versions.get(bob.id, `v-secret text`)).toBeNull();

    // Alice still sees her own.
    expect((await repos.documents.get(alice.id, aliceDoc.id))?.text).toBe("secret text");
    expect(await repos.turns.listForSessions(alice.id, ["as1"])).toHaveLength(1);
    expect(await repos.webPages.listRead(alice.id, [], 10, 100)).toHaveLength(1);
  });

  it("does not let one user rename another user's document", async () => {
    const { repos } = createTestDb();
    const alice = await seedUser(repos);
    const bob = await seedUser(repos);
    const doc = await repos.documents.create(alice.id, { name: "Alice Doc" });

    await expect(repos.documents.rename(bob.id, doc.id, "Hijacked")).rejects.toThrow();
    expect((await repos.documents.get(alice.id, doc.id))?.name).toBe("Alice Doc");
  });
});
