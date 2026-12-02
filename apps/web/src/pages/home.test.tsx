import { describe, expect, it } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";
import type { AppState } from "@yammer/shared";
import { App } from "../App";
import { AccountContext } from "../account";
import { makeTestStore } from "../test/render";
import { ENTER_LABELS } from "./home";
import { COMMAND_GROUPS } from "../components/ThingsToSay";

const openDoc: Partial<AppState> = {
  activeDocument: { id: "d1", name: "Doc", text: "the cat sat", currentVersionId: "v0", currentSeq: 0 },
  history: [],
  undoStack: [],
  undoCursor: -1,
};

describe("home page", () => {
  it("shows the home page first, with an enter button labelled from the pool and no workspace", () => {
    const { store } = makeTestStore({ initial: openDoc, screen: "home" });
    const { container } = render(<App store={store} />);

    expect(container.querySelector(".qa-home-page .qa-commands")).not.toBeNull();
    expect(container.querySelector(".qa-app-shell")).toBeNull();
    expect(ENTER_LABELS).toContain(container.querySelector(".qa-enter-workspace")?.textContent);
  });

  it("lists every group of things you can say, and teaches the wake word", () => {
    const { store } = makeTestStore({ screen: "home" });
    const { container } = render(<App store={store} />);

    const groups = container.querySelectorAll(".qa-home-page .qa-commands .qa-command-group");
    expect(groups).toHaveLength(COMMAND_GROUPS.length);
    groups.forEach((group, i) => {
      expect(group.querySelectorAll(".qa-command-example")).toHaveLength(COMMAND_GROUPS[i]!.examples.length);
    });
    expect(container.querySelector(".qa-home-page .qa-wake-word")?.textContent).toContain("Yammer, wake up");
  });

  it("the footer links to About, Privacy, and Terms, with no Home or Send feedback link", () => {
    const { store } = makeTestStore({ screen: "home" });
    const { container } = render(<App store={store} />);

    const links = [...container.querySelectorAll(".qa-home-page .qa-site-footer > *")].map((el) => el.getAttribute("href"));
    expect(links).toEqual(["/about", "/privacy-policy", "/terms-of-service"]);
  });

  it("the enter button shows the workspace and starts listening", () => {
    const { store } = makeTestStore({ initial: openDoc, screen: "home" });
    const { container } = render(<App store={store} />);

    fireEvent.click(container.querySelector(".qa-enter-workspace") as HTMLButtonElement);

    expect(container.querySelector(".qa-home-page")).toBeNull();
    expect(container.querySelector(".qa-app-shell")).not.toBeNull();
    expect(store.getState().app.listening).toBe("listening");
  });

  it("go_home returns to the home page with the mic off, and re-entering shows the same document", () => {
    const { store } = makeTestStore({ initial: openDoc, screen: "home" });
    const { container } = render(<App store={store} />);
    fireEvent.click(container.querySelector(".qa-enter-workspace") as HTMLButtonElement);

    act(() => store.getState().dispatch({ type: "go_home" }));

    expect(container.querySelector(".qa-home-page")).not.toBeNull();
    expect(container.querySelector(".qa-app-shell")).toBeNull();
    expect(store.getState().app.listening).toBe("muted");

    fireEvent.click(container.querySelector(".qa-enter-workspace") as HTMLButtonElement);
    expect(container.querySelector(".cm-content")?.textContent).toContain("the cat sat");
    expect(store.getState().app.listening).toBe("listening");
  });

  it("opens the menu from the nav, with the workspace items disabled and settings, help, and diagnostics enabled", () => {
    // A document is open behind the home page; its items still don't apply here.
    const { store } = makeTestStore({ initial: openDoc, screen: "home" });
    const { container } = render(<App store={store} />);

    fireEvent.click(container.querySelector(".qa-home-nav .qa-menu-button") as HTMLButtonElement);
    const button = (qa: string) => container.querySelector(`.qa-dialog-menu ${qa}`) as HTMLButtonElement;
    for (const qa of [".qa-menu-new", ".qa-menu-load", ".qa-menu-history", ".qa-menu-copy", ".qa-menu-download-md", ".qa-menu-download-docx", ".qa-menu-home"]) {
      expect(button(qa).disabled).toBe(true);
    }
    for (const qa of [".qa-menu-diagnostics", ".qa-menu-settings", ".qa-menu-help"]) expect(button(qa).disabled).toBe(false);

    fireEvent.click(button(".qa-menu-settings"));
    expect(container.querySelector(".qa-home-page .qa-dialog-settings .qa-settings-signout")).not.toBeNull();
  });

  it("the menu's Send feedback item opens an empty feedback form on the home page, and sending says so", async () => {
    const { store, api } = makeTestStore({ screen: "home" });
    const { container } = render(<App store={store} />);

    fireEvent.click(container.querySelector(".qa-home-nav .qa-menu-button") as HTMLButtonElement);
    fireEvent.click(container.querySelector(".qa-home-page .qa-menu-feedback") as HTMLButtonElement);
    const message = container.querySelector(".qa-home-page .qa-dialog-feedback .qa-feedback-message") as HTMLTextAreaElement;
    expect(message.value).toBe("");
    expect((container.querySelector(".qa-feedback-log") as HTMLInputElement).checked).toBe(false);

    fireEvent.change(message, { target: { value: "Works great." } });
    fireEvent.click(container.querySelector(".qa-feedback-send") as HTMLButtonElement);
    await act(() => new Promise((r) => setTimeout(r, 0)));

    expect(api.feedbackSent.map((f) => f.message)).toEqual(["Works great."]);
    expect(container.querySelector(".qa-home-page .qa-notice")?.textContent).toMatch(/sent/i);
  });

  it("shows the signed-in account's name in the nav, and nothing without an account", () => {
    const { store } = makeTestStore({ screen: "home" });
    const signedIn = render(
      <AccountContext.Provider value={{ email: "pat@example.com", name: "Pat Doe" }}>
        <App store={store} />
      </AccountContext.Provider>,
    );
    expect(signedIn.container.querySelector(".qa-home-nav .qa-nav-account")?.textContent).toBe("Pat Doe");
    signedIn.unmount();

    const { container } = render(<App store={store} />);
    expect(container.querySelector(".qa-home-nav")).not.toBeNull();
    expect(container.querySelector(".qa-nav-account")).toBeNull();
  });
});
