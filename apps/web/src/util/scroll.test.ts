import { describe, expect, it } from "vitest";
import { scrollCommandTop, scrollThumb } from "./scroll";

const box = { scrollTop: 500, clientHeight: 400, scrollHeight: 2000 }; // max top 1600

describe("scrollCommandTop", () => {
  it("moves a line or 90% of a screen in the given direction", () => {
    expect(scrollCommandTop(box, { direction: "down", amount: "line", count: 1 }, 20)).toBe(520);
    expect(scrollCommandTop(box, { direction: "up", amount: "line", count: 1 }, 20)).toBe(480);
    expect(scrollCommandTop(box, { direction: "down", amount: "page", count: 1 }, 20)).toBe(860);
    expect(scrollCommandTop(box, { direction: "up", amount: "page", count: 1 }, 20)).toBe(140);
  });

  it("moves count lines or pages, fractions included", () => {
    expect(scrollCommandTop(box, { direction: "up", amount: "line", count: 5 }, 20)).toBe(400);
    expect(scrollCommandTop(box, { direction: "down", amount: "page", count: 0.5 }, 20)).toBe(680);
  });

  it("goes all the way to the top or bottom for 'end', whatever the count", () => {
    expect(scrollCommandTop(box, { direction: "up", amount: "end", count: 3 }, 20)).toBe(0);
    expect(scrollCommandTop(box, { direction: "down", amount: "end", count: 1 }, 20)).toBe(1600);
  });

  it("clamps to the scrollable range", () => {
    expect(scrollCommandTop({ ...box, scrollTop: 1500 }, { direction: "down", amount: "page", count: 1 }, 20)).toBe(1600);
    expect(scrollCommandTop({ ...box, scrollTop: 100 }, { direction: "up", amount: "page", count: 1 }, 20)).toBe(0);
    expect(scrollCommandTop({ scrollTop: 0, clientHeight: 400, scrollHeight: 100 }, { direction: "down", amount: "end", count: 1 }, 20)).toBe(0);
  });
});

describe("scrollThumb", () => {
  it("sizes the thumb to the share on screen and places it by how far down the view is", () => {
    expect(scrollThumb(box)).toEqual({ size: 0.2, progress: 500 / 1600 });
    expect(scrollThumb({ ...box, scrollTop: 0 })).toEqual({ size: 0.2, progress: 0 });
    expect(scrollThumb({ ...box, scrollTop: 1600 })).toEqual({ size: 0.2, progress: 1 });
  });

  it("keeps the thumb on its track during iOS overscroll past either end", () => {
    expect(scrollThumb({ ...box, scrollTop: -40 })?.progress).toBe(0);
    expect(scrollThumb({ ...box, scrollTop: 1650 })?.progress).toBe(1);
  });

  it("shows no thumb when the content fits or the panel is hidden", () => {
    expect(scrollThumb({ scrollTop: 0, clientHeight: 400, scrollHeight: 400 })).toBeNull();
    expect(scrollThumb({ scrollTop: 0, clientHeight: 400, scrollHeight: 400.5 })).toBeNull();
    expect(scrollThumb({ scrollTop: 0, clientHeight: 0, scrollHeight: 2000 })).toBeNull();
  });
});
