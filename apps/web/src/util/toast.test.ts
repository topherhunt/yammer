import { describe, expect, it } from "vitest";
import type { ChatEntry } from "@yammer/shared";
import { latestReply, replyHoldMs, teleprompterTop } from "./toast";

const user = (id: string): ChatEntry => ({ kind: "user_message", id, at: "t", text: "hi" });
const ai = (id: string, text = "reply"): ChatEntry => ({ kind: "ai_message", id, at: "t", text });
const err = (id: string): ChatEntry => ({ kind: "error", id, at: "t", message: "boom" });
const edit = (id: string): ChatEntry => ({ kind: "edit", id, at: "t", author: "ai", summary: "x", versionId: "v" });

describe("latestReply", () => {
  it("returns the newest AI reply or error after the last user message, skipping status lines", () => {
    expect(latestReply([user("u1"), ai("a1"), ai("a2"), edit("e1")])!.id).toBe("a2");
    expect(latestReply([user("u1"), ai("a1"), err("x1")])!.id).toBe("x1");
  });

  it("returns null once the user has spoken after the last reply", () => {
    expect(latestReply([ai("a1"), user("u1")])).toBeNull();
    expect(latestReply([user("u1"), edit("e1")])).toBeNull();
    expect(latestReply([])).toBeNull();
  });
});

describe("replyHoldMs", () => {
  it("grows with the reply's word count from a 4s floor", () => {
    expect(replyHoldMs("Done.")).toBe(4250);
    expect(replyHoldMs("one two  three\nfour")).toBe(5000);
    expect(replyHoldMs(Array(100).fill("word").join(" "))).toBe(29000);
  });
});

describe("teleprompterTop", () => {
  it("holds at the top for the lead-in, scrolls linearly, and reaches the end before the hold ends", () => {
    const hold = 15000; // scroll window: 3000ms .. 13000ms
    expect(teleprompterTop(0, hold, 400)).toBe(0);
    expect(teleprompterTop(3000, hold, 400)).toBe(0);
    expect(teleprompterTop(8000, hold, 400)).toBe(200);
    expect(teleprompterTop(13000, hold, 400)).toBe(400);
    expect(teleprompterTop(15000, hold, 400)).toBe(400);
  });

  it("jumps to the end after the lead-in when the hold is too short to scroll", () => {
    expect(teleprompterTop(3001, 4250, 80)).toBe(80);
  });
});
