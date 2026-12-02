import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent } from "@testing-library/react";
import type { AppState } from "@yammer/shared";
import { createVersion } from "@yammer/core";
import { DialogHost } from "./DialogHost";
import { useStoreApi } from "../store/context";
import { renderWithStore } from "../test/render";
import { AccountContext } from "../account";
import { COMMAND_GROUPS } from "./ThingsToSay";

const v0 = createVersion({
  id: "v0",
  createdAt: "2026-01-01T00:00:00.000Z",
  documentId: "d1",
  parent: null,
  author: "user",
  kind: "create",
  newText: "the cat sat",
  summary: "Created document",
});
const v1 = createVersion({
  id: "v1",
  createdAt: "2026-01-01T00:01:00.000Z",
  documentId: "d1",
  parent: v0,
  author: "ai",
  kind: "edit",
  newText: "the dog sat",
  summary: 'Replaced "cat" with "dog"',
});

const withDoc: Partial<AppState> = {
  activeDocument: { id: "d1", name: "Doc", text: "the dog sat", currentVersionId: "v1", currentSeq: 1 },
  history: [v0, v1],
  undoStack: ["v0", "v1"],
  undoCursor: 1,
};

const flush = () => act(() => new Promise((r) => setTimeout(r, 0)));

afterEach(() => vi.useRealTimers());

describe("DialogHost history dialog", () => {
  it("lists versions newest-first and restores the clicked one", () => {
    const { container, store } = renderWithStore(<DialogHost />, {
      initial: { ...withDoc, openDialog: "history" },
    });

    const items = container.querySelectorAll(".qa-history-item");
    expect(items).toHaveLength(2);
    // Newest first: v1 then v0.
    expect(items[0]!.getAttribute("data-version-id")).toBe("v1");
    expect(items[1]!.getAttribute("data-version-id")).toBe("v0");

    const restoreV0 = items[1]!.querySelector(".qa-history-restore") as HTMLButtonElement;
    fireEvent.click(restoreV0);

    expect(store.getState().app.activeDocument?.text).toBe("the cat sat");
    expect(store.getState().app.history).toHaveLength(3);
  });

  it("labels each version with its number, author and age, not its kind, and keeps the ages current", () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date("2026-01-01T00:08:00.000Z"));
    const { container } = renderWithStore(<DialogHost />, {
      initial: { ...withDoc, openDialog: "history" },
    });
    const meta = () =>
      Array.from(container.querySelectorAll(".qa-history-meta"), (el) => el.textContent);

    expect(meta()).toEqual(["v1 · ai · 7 minutes ago", "v0 · user · 8 minutes ago"]);

    act(() => vi.advanceTimersByTime(60_000));
    expect(meta()).toEqual(["v1 · ai · 8 minutes ago", "v0 · user · 9 minutes ago"]);
  });
});

describe("DialogHost scrolling", () => {
  // jsdom lays nothing out: give the dialog body a 400px view over 1000px of content.
  function openHistory() {
    const harness = renderWithStore(<DialogHost />, {
      initial: { ...withDoc, openDialog: "history", activePanel: "document" },
    });
    const body = harness.container.querySelector<HTMLElement>(".qa-dialog-body")!;
    const box = { top: 0 };
    Object.defineProperties(body, {
      clientHeight: { get: () => 400 },
      scrollHeight: { get: () => 1000 },
      scrollTop: { get: () => box.top, set: (v: number) => (box.top = v) },
    });
    const scrollDown = () =>
      act(() =>
        harness.store.getState().dispatch(
          { type: "scroll", target: "active", direction: "down", amount: "page", count: 1 },
          "ai",
        ),
      );
    return { ...harness, body, scrollDown };
  }

  it("scrolls the open history by voice instead of the document behind it", () => {
    const { body, scrollDown } = openHistory();
    scrollDown();
    expect(body.scrollTop).toBe(360); // 0.9 of the 400px view
  });

  it("shows a narrow, always-visible scroll bar beside a history longer than the dialog", () => {
    const { container, body } = openHistory();
    body.scrollTop = 300; // halfway down 600px of scroll
    fireEvent.scroll(body);

    const indicator = container.querySelector<HTMLElement>(".qa-scroll-indicator")!;
    expect(indicator.classList).toContain("w-0.5");
    expect(indicator.querySelector<HTMLElement>(".qa-scroll-thumb")!.style.top).toBe("50%");
  });
});

describe("DialogHost load dialog", () => {
  it("lists documents and loads the clicked one", async () => {
    const { container, store } = renderWithStore(<DialogHost />, {
      initial: {
        openDialog: "load",
        documents: [{ id: "d1", name: "Doc", createdAt: "2026-01-01", updatedAt: "2026-01-02" }],
      },
      api: {
        documentPayloads: {
          d1: {
            document: { id: "d1", name: "Doc", text: "loaded body", currentVersionId: "v0", currentSeq: 0 },
            history: [v0],
          },
        },
      },
    });

    const item = container.querySelector(".qa-load-item") as HTMLButtonElement;
    expect(item.querySelector(".qa-load-item-name")?.textContent).toBe("Doc");

    fireEvent.click(item);
    await flush();

    expect(store.getState().app.activeDocument?.text).toBe("loaded body");
    // Loading closes the dialog.
    expect(store.getState().app.openDialog).toBeNull();
  });

  it("shows how long ago each document was updated, and keeps it current", () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date("2026-01-01T00:59:30.000Z"));
    const { container } = renderWithStore(<DialogHost />, {
      initial: {
        openDialog: "load",
        documents: [
          { id: "d1", name: "Doc", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
        ],
      },
    });
    const age = () => container.querySelector(".qa-load-item-age")?.textContent;

    expect(age()).toBe("updated 59 minutes ago");
    act(() => vi.advanceTimersByTime(60_000));
    expect(age()).toBe("updated 1 hour ago");
  });
});

describe("DialogHost menu", () => {
  it("leads every menu item with a decorative icon before its label", () => {
    const { container } = renderWithStore(<DialogHost />, { initial: { openDialog: "menu" } });
    const items = Array.from(container.querySelectorAll(".qa-dialog-menu .qa-dialog-body button"));
    expect(items.length).toBe(11);
    for (const item of items) {
      const icon = item.firstElementChild as HTMLElement;
      expect(icon.classList.contains("qa-menu-icon")).toBe(true);
      expect(icon.className).toMatch(/\bbi-[a-z0-9-]+\b/);
      expect(icon.getAttribute("aria-hidden")).toBe("true");
    }
    expect(container.querySelector(".qa-menu-help")?.textContent).toBe("Help");
  });

  it("help lists the same things you can say as the home page, with the wake word", () => {
    const { container } = renderWithStore(<DialogHost />, { initial: { openDialog: "help" } });
    expect(container.querySelectorAll(".qa-dialog-help .qa-command-group")).toHaveLength(COMMAND_GROUPS.length);
    expect(container.querySelector(".qa-dialog-help .qa-wake-word")?.textContent).toContain("Yammer, wake up");
  });

  it("'Back to the home page' shows the home page with the mic muted and the menu closed", () => {
    const { container, store } = renderWithStore(<DialogHost />, { initial: { openDialog: "menu", listening: "listening" } });
    fireEvent.click(container.querySelector(".qa-menu-home") as HTMLButtonElement);
    expect(store.getState().screen).toBe("home");
    expect(store.getState().app.listening).toBe("muted");
    expect(store.getState().app.openDialog).toBeNull();
  });

  it("'Send feedback' swaps the menu for an empty feedback form", () => {
    const { container } = renderWithStore(<DialogHost />, { initial: { openDialog: "menu" } });
    fireEvent.click(container.querySelector(".qa-menu-feedback") as HTMLButtonElement);
    expect(container.querySelector(".qa-dialog-menu")).toBeNull();
    expect((container.querySelector(".qa-dialog-feedback .qa-feedback-message") as HTMLTextAreaElement).value).toBe("");
  });

  const DOC_ITEMS = [".qa-menu-history", ".qa-menu-copy", ".qa-menu-download-md", ".qa-menu-download-docx"];

  it("disables the document-only items while no document is open, and clicking one does nothing", () => {
    const { container, store } = renderWithStore(<DialogHost />, { initial: { openDialog: "menu" } });
    const button = (qa: string) => container.querySelector(qa) as HTMLButtonElement;
    for (const qa of DOC_ITEMS) expect(button(qa).disabled).toBe(true);
    for (const qa of [".qa-menu-new", ".qa-menu-load", ".qa-menu-diagnostics", ".qa-menu-settings", ".qa-menu-help", ".qa-menu-feedback"]) {
      expect(button(qa).disabled).toBe(false);
    }
    fireEvent.click(button(".qa-menu-history"));
    expect(store.getState().app.openDialog).toBe("menu");
  });

  it("enables the document-only items once a document is open", () => {
    const { container } = renderWithStore(<DialogHost />, { initial: { ...withDoc, openDialog: "menu" } });
    for (const qa of DOC_ITEMS) expect((container.querySelector(qa) as HTMLButtonElement).disabled).toBe(false);
  });

  it("says which account is logged in, and says nothing when there is no account", () => {
    const signedIn = renderWithStore(
      <AccountContext.Provider value={{ email: "pat@example.com", name: "Pat Doe" }}>
        <DialogHost />
      </AccountContext.Provider>,
      { initial: { openDialog: "menu" } },
    );
    expect(signedIn.container.querySelector(".qa-dialog-menu .qa-menu-account")?.textContent).toBe("Logged in as pat@example.com");
    signedIn.unmount();

    const { container } = renderWithStore(<DialogHost />, { initial: { openDialog: "menu" } });
    expect(container.querySelector(".qa-dialog-menu")).not.toBeNull();
    expect(container.querySelector(".qa-menu-account")).toBeNull();
  });
});

describe("DialogHost keyboard", () => {
  it("closes on Escape", () => {
    const { store } = renderWithStore(<DialogHost />, { initial: { openDialog: "menu" } });
    expect(store.getState().app.openDialog).toBe("menu");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(store.getState().app.openDialog).toBeNull();
  });
});

// A trigger button next to the dialog host, so we can assert focus moves INTO the
// dialog on open and is RESTORED to the trigger on close.
function TrapHarness() {
  const api = useStoreApi();
  return (
    <>
      <button
        type="button"
        className="qa-trigger"
        onClick={() => api.getState().dispatch({ type: "open_dialog", dialog: "menu" })}
      >
        Open menu
      </button>
      <DialogHost />
    </>
  );
}

describe("DialogHost accessibility", () => {
  it("moves focus into the dialog on open", () => {
    const { container } = renderWithStore(<TrapHarness />);
    const trigger = container.querySelector(".qa-trigger") as HTMLButtonElement;
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = container.querySelector(".qa-dialog-menu") as HTMLElement;
    // Focus is now inside the dialog, not left on the (inert) page behind it.
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it("traps Tab within the dialog (wraps last -> first and first -> last)", () => {
    const { container } = renderWithStore(<TrapHarness />);
    const trigger = container.querySelector(".qa-trigger") as HTMLButtonElement;
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = container.querySelector(".qa-dialog-menu") as HTMLElement;
    const focusables = Array.from(
      dialog.querySelectorAll<HTMLElement>("button"),
    );
    const first = focusables[0]!; // the close (✕) button
    const last = focusables[focusables.length - 1]!; // the last menu item

    // Tab off the last element wraps back to the first.
    last.focus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(document.activeElement).toBe(first);

    // Shift+Tab off the first element wraps to the last.
    first.focus();
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it("restores focus to the trigger when the dialog closes", () => {
    const { store, container } = renderWithStore(<TrapHarness />);
    const trigger = container.querySelector(".qa-trigger") as HTMLButtonElement;
    trigger.focus();
    fireEvent.click(trigger);
    expect(store.getState().app.openDialog).toBe("menu");
    // Focus was pulled into the dialog.
    expect(document.activeElement).not.toBe(trigger);

    fireEvent.keyDown(window, { key: "Escape" });

    expect(store.getState().app.openDialog).toBeNull();
    // ...and handed back to whatever opened it.
    expect(document.activeElement).toBe(trigger);
  });
});

describe("DialogHost feedback dialog", () => {
  const draft = (message: string, includeSessionLog = false) => ({
    openDialog: "feedback" as const,
    feedback: { message, includeSessionLog, draftedFor: null },
  });

  it("shows the draft and the log choice, and typing and ticking update the draft", () => {
    const { container, store } = renderWithStore(<DialogHost />, { initial: draft("The mic") });
    const message = container.querySelector(".qa-dialog-feedback .qa-feedback-message") as HTMLTextAreaElement;
    const log = container.querySelector(".qa-dialog-feedback .qa-feedback-log") as HTMLInputElement;
    expect(message.value).toBe("The mic");
    expect(log.checked).toBe(false);

    fireEvent.change(message, { target: { value: "The mic cuts me off." } });
    fireEvent.click(log);

    expect(store.getState().app.feedback).toMatchObject({ message: "The mic cuts me off.", includeSessionLog: true });
    expect(message.value).toBe("The mic cuts me off.");
    expect(log.checked).toBe(true);
  });

  it("Send is disabled while the message is blank, and sends the draft once written", async () => {
    const { container, store, api } = renderWithStore(<DialogHost />, { initial: draft("  ") });
    const send = () => container.querySelector(".qa-feedback-send") as HTMLButtonElement;
    expect(send().disabled).toBe(true);

    fireEvent.change(container.querySelector(".qa-feedback-message")!, { target: { value: "Love it." } });
    fireEvent.click(send());
    await flush();

    expect(api.feedbackSent.map((f) => f.message)).toEqual(["Love it."]);
    expect(store.getState().app.openDialog).toBeNull();
  });

  it("closing keeps the draft for next time", () => {
    const { container, store } = renderWithStore(<DialogHost />, { initial: draft("Half a thought") });
    fireEvent.click(container.querySelector(".qa-dialog-close") as HTMLButtonElement);
    act(() => store.getState().dispatch({ type: "draft_feedback" }));
    expect((container.querySelector(".qa-feedback-message") as HTMLTextAreaElement).value).toBe("Half a thought");
  });
});
