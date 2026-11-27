import { describe, expect, it } from "vitest";
import { scrollCommandTop } from "./scroll";

const box = { scrollTop: 500, clientHeight: 400, scrollHeight: 2000 }; // max top 1600

describe("scrollCommandTop", () => {
  it("moves a line or 90% of a screen in the given direction", () => {
    expect(scrollCommandTop(box, { direction: "down", amount: "line" }, 20)).toBe(520);
    expect(scrollCommandTop(box, { direction: "up", amount: "line" }, 20)).toBe(480);
    expect(scrollCommandTop(box, { direction: "down", amount: "page" }, 20)).toBe(860);
    expect(scrollCommandTop(box, { direction: "up", amount: "page" }, 20)).toBe(140);
  });

  it("goes all the way to the top or bottom for 'end'", () => {
    expect(scrollCommandTop(box, { direction: "up", amount: "end" }, 20)).toBe(0);
    expect(scrollCommandTop(box, { direction: "down", amount: "end" }, 20)).toBe(1600);
  });

  it("clamps to the scrollable range", () => {
    expect(scrollCommandTop({ ...box, scrollTop: 1500 }, { direction: "down", amount: "page" }, 20)).toBe(1600);
    expect(scrollCommandTop({ ...box, scrollTop: 100 }, { direction: "up", amount: "page" }, 20)).toBe(0);
    expect(scrollCommandTop({ scrollTop: 0, clientHeight: 400, scrollHeight: 100 }, { direction: "down", amount: "end" }, 20)).toBe(0);
  });
});
