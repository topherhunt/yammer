import { describe, expect, it } from "vitest";
import { defaultSettings } from "@yammer/shared";
import { applyMigrations, readMigrations } from "./migrate";
import { users } from "./schema";
import { drizzleOver, openSqlite } from "./sqlite";

const user = (id: string) => ({
  id,
  googleSub: `sub-${id}`,
  email: `${id}@example.com`,
  name: id,
  createdAt: "2026-01-01T00:00:00.000Z",
  settings: defaultSettings,
});

describe("drizzleOver", () => {
  it("holds a statement from outside an open transaction until it ends, so a rollback cannot take it along", async () => {
    const sqlite = openSqlite(":memory:");
    applyMigrations(sqlite, readMigrations());
    const db = drizzleOver(sqlite);

    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => (openGate = resolve));
    let txStarted!: () => void;
    const started = new Promise<void>((resolve) => (txStarted = resolve));

    const tx = db.transaction(async (t) => {
      await t.insert(users).values(user("in-tx"));
      txStarted();
      await gate;
      throw new Error("roll back");
    });
    await started;

    let outsideDone = false;
    const outside = db.insert(users).values(user("outside")).then(() => (outsideDone = true));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(outsideDone).toBe(false);

    openGate();
    await expect(tx).rejects.toThrow("roll back");
    await outside;
    expect((await db.select({ id: users.id }).from(users)).map((r) => r.id)).toEqual(["outside"]);
  });
});
