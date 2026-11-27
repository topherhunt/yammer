import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import type { AppState } from "@yammer/shared";
import { createVersion } from "@yammer/core";
import { DocumentPanel } from "./DocumentPanel";
import { renderWithStore } from "../test/render";

const TEXT = "First line.\nSecond line.";
const ADDED = "\nThird line.";

const createV = createVersion({
  id: "v0",
  createdAt: "2026-01-01T00:00:00.000Z",
  documentId: "d1",
  parent: null,
  author: "user",
  kind: "create",
  newText: TEXT,
  summary: "Created document",
});

// jsdom lays nothing out, so each test sets the editor's on-screen height (0 = hidden)
// and the scroller's geometry by hand.
function renderPanel(activePanel: AppState["activePanel"], height: number) {
  const scrollIntoView = vi.spyOn(EditorView, "scrollIntoView");
  const harness = renderWithStore(<DocumentPanel />, {
    initial: {
      activeDocument: { id: "d1", name: "Doc", text: TEXT, currentVersionId: "v0", currentSeq: 0 },
      history: [createV],
      undoStack: ["v0"],
      undoCursor: 0,
      cursor: 0,
      activePanel,
    },
  });
  const scroller = harness.container.querySelector<HTMLElement>(".qa-document-editor .cm-scroller")!;
  const screen = { height, scrollTop: 0 };
  Object.defineProperty(scroller, "clientHeight", { get: () => screen.height });
  Object.defineProperty(scroller, "scrollHeight", { get: () => 1000 });
  Object.defineProperty(scroller, "scrollTop", {
    get: () => screen.scrollTop,
    set: (top: number) => (screen.scrollTop = top),
  });
  return { ...harness, scrollIntoView, screen, view: EditorView.findFromDOM(scroller)! };
}

const addLine = { type: "insert_text", position: "end", text: ADDED } as const;

afterEach(() => vi.restoreAllMocks());

describe("DocumentPanel scrolling to an edit", () => {
  it("scrolls an AI edit and the cursor after it into view, a line and a half from the edge", () => {
    const { store, scrollIntoView, view } = renderPanel("document", 400);

    act(() => store.getState().dispatch(addLine, "ai"));

    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    const [range, options] = scrollIntoView.mock.calls[0]!;
    expect(range).toMatchObject({ from: TEXT.length, to: TEXT.length + ADDED.length });
    expect(store.getState().app.cursor).toBe(TEXT.length + ADDED.length);
    expect(options).toEqual({ y: "nearest", yMargin: 1.5 * view.defaultLineHeight });
  });

  it("lets a voice scroll in the same turn as an edit decide where the document sits", () => {
    const { store, scrollIntoView, screen } = renderPanel("document", 400);

    act(() => {
      store.getState().dispatch(addLine, "ai");
      store.getState().dispatch(
        { type: "scroll", target: "document", direction: "down", amount: "end", count: 1 },
        "ai",
      );
    });

    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(screen.scrollTop).toBe(600);
  });

  it("holds an edit made while the document panel is hidden until the panel shows", () => {
    const { store, scrollIntoView, screen } = renderPanel("chat", 0);

    act(() => store.getState().dispatch(addLine, "ai"));
    expect(scrollIntoView).not.toHaveBeenCalled();

    screen.height = 400;
    act(() => store.getState().dispatch({ type: "set_panel", panel: "document" }, "user"));

    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.calls[0]![0]).toMatchObject({
      from: TEXT.length,
      to: TEXT.length + ADDED.length,
    });
  });
});
