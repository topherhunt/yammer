import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";
import { ScrollIndicator } from "./ScrollIndicator";

// jsdom lays nothing out and its ResizeObserver never fires: give a scroller a 400px
// view over `content` px by hand, and keep the observer callbacks so a test can fire them.
function setup(content: number, nativeBarWidth = 0) {
  const resized: (() => void)[] = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resized.push(callback);
      }
      observe() {}
      disconnect() {}
    },
  );
  const scroller = document.createElement("div");
  const box = { content, top: 0 };
  Object.defineProperties(scroller, {
    clientHeight: { get: () => 400 },
    scrollHeight: { get: () => box.content },
    scrollTop: { get: () => box.top, set: (v: number) => (box.top = v) },
    offsetWidth: { get: () => 300 },
    clientWidth: { get: () => 300 - nativeBarWidth },
  });
  const { container } = render(<ScrollIndicator scroller={scroller} />);
  const thumb = () => container.querySelector<HTMLElement>(".qa-scroll-indicator .qa-scroll-thumb");
  return { scroller, box, thumb, resized };
}

afterEach(() => vi.unstubAllGlobals());

describe("ScrollIndicator", () => {
  it("sizes the thumb to the share on screen and starts it at the top", () => {
    const { thumb } = setup(2000);
    expect(thumb()!.style.height).toBe("max(1.5rem, 20%)");
    expect(thumb()!.style.top).toBe("0%");
    expect(thumb()!.style.transform).toBe("translateY(-0%)");
  });

  it("moves the thumb to the bottom of its track as the panel scrolls to the end", () => {
    const { scroller, box, thumb } = setup(2000);
    box.top = 1600;
    fireEvent.scroll(scroller);
    expect(thumb()!.style.top).toBe("100%");
    expect(thumb()!.style.transform).toBe("translateY(-100%)");
  });

  it("appears when content grows past the panel without any scroll", () => {
    const { box, thumb, resized } = setup(400);
    expect(thumb()).toBeNull();
    box.content = 800;
    act(() => resized.forEach((fire) => fire()));
    expect(thumb()!.style.height).toBe("max(1.5rem, 50%)");
  });

  it("shows nothing when the content fits", () => {
    const { thumb } = setup(400);
    expect(thumb()).toBeNull();
  });

  it("leaves the job to a desktop scroll bar that takes up width and always shows", () => {
    const { thumb } = setup(2000, 15);
    expect(thumb()).toBeNull();
  });
});
