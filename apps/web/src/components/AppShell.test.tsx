import { describe, expect, it } from "vitest";
import { act, fireEvent } from "@testing-library/react";
import { AppShell } from "./AppShell";
import { renderWithStore } from "../test/render";
import { AccountContext } from "../account";

describe("AppShell header", () => {
  it("leads the Yammer title with the decorative favicon, then the name as rainbow letters staggered by index", () => {
    const { container } = renderWithStore(<AppShell />);
    const title = container.querySelector(".qa-app-title") as HTMLElement;
    const icon = title.firstElementChild as HTMLImageElement;
    expect(icon.classList.contains("qa-brand-icon")).toBe(true);
    expect(icon.getAttribute("src")).toBe("/favicon.svg");
    expect(icon.getAttribute("alt")).toBe("");
    const letters = [...title.querySelectorAll(".qa-brand-name .qa-rainbow-letter")] as HTMLElement[];
    expect(letters.map((l) => l.textContent).join("")).toBe("Yammer");
    expect(letters.map((l) => l.style.getPropertyValue("--i"))).toEqual(["0", "1", "2", "3", "4", "5"]);
    expect(title.textContent?.trim()).toBe("Yammer");
  });

  it("shows the signed-in account's name, and nothing without an account", () => {
    const signedIn = renderWithStore(
      <AccountContext.Provider value={{ email: "pat@example.com", name: "Pat Doe" }}>
        <AppShell />
      </AccountContext.Provider>,
    );
    expect(signedIn.container.querySelector(".qa-app-header .qa-nav-account")?.textContent).toBe("Pat Doe");
    signedIn.unmount();

    const { container } = renderWithStore(<AppShell />);
    expect(container.querySelector(".qa-nav-account")).toBeNull();
  });
});

describe("AppShell floating mic", () => {
  it("floats a mic over the document panel, where the sidebar's is hidden on a phone", () => {
    const { container, store } = renderWithStore(<AppShell />, { initial: { activePanel: "document" } });
    expect(container.querySelector(".qa-floating-mic")).not.toBeNull();

    act(() => store.getState().dispatch({ type: "set_panel", panel: "chat" }));
    expect(container.querySelector(".qa-floating-mic")).toBeNull();
  });

  it("pulses with speech like the sidebar's mic, and pauses listening when tapped", () => {
    const { container, store } = renderWithStore(<AppShell />, {
      initial: { activePanel: "document", listening: "listening" },
    });
    const mic = container.querySelector<HTMLButtonElement>(".qa-floating-mic")!;
    expect(mic.getAttribute("aria-pressed")).toBe("true");

    act(() => store.getState().setVoiceIndicator({ vad: true, finalizing: false }));
    expect(mic.classList.contains("qa-mic-pulsing")).toBe(true);

    fireEvent.click(mic);
    expect(store.getState().app.listening).toBe("paused");
    expect(mic.getAttribute("aria-pressed")).toBe("false");
  });
});
