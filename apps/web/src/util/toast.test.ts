import { describe, expect, it } from "vitest";
import type { ChatEntry } from "@yammer/shared";
import { toastFor } from "./toast";

const user = (id: string): ChatEntry => ({ kind: "user_message", id, at: "t", text: "hi" });
const ai = (id: string, text = "reply"): ChatEntry => ({ kind: "ai_message", id, at: "t", text });
const err = (id: string): ChatEntry => ({ kind: "error", id, at: "t", message: "boom" });
const edit = (id: string): ChatEntry => ({ kind: "edit", id, at: "t", author: "ai", summary: "x", versionId: "v" });

describe("toastFor", () => {
  it("joins every AI reply since the user last spoke into one toast, skipping status lines", () => {
    expect(toastFor([ai("a0", "old"), user("u1"), ai("a1", "One."), edit("e1"), ai("a2", "Two.")], null)).toEqual({
      kind: "reply",
      key: "a1",
      lastId: "a2",
      text: "One.\n\nTwo.",
    });
  });

  it("shows the newest error alone", () => {
    expect(toastFor([user("u1"), ai("a1"), err("x1")], null)).toEqual({ kind: "error", key: "x1", lastId: "x1", text: "boom" });
  });

  it("shows only entries after the one it was last dismissed at", () => {
    const chat = [user("u1"), ai("a1", "One."), edit("e1"), ai("a2", "Later.")];
    expect(toastFor(chat, "a1")).toMatchObject({ key: "a2", text: "Later." });
    expect(toastFor(chat, "a2")).toBeNull();
  });

  it("returns null once the user has spoken after the last reply", () => {
    expect(toastFor([ai("a1"), user("u1")], null)).toBeNull();
    expect(toastFor([user("u1"), edit("e1")], null)).toBeNull();
    expect(toastFor([], null)).toBeNull();
  });
});
