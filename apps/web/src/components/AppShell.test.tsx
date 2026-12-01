import { describe, expect, it } from "vitest";
import { act, fireEvent } from "@testing-library/react";
import { AppShell } from "./AppShell";
import { renderWithStore } from "../test/render";

describe("AppShell header", () => {
  it("leads the Yammer title with a decorative, rainbow-animated megaphone icon", () => {
    const { container } = renderWithStore(<AppShell />);
    const title = container.querySelector(".qa-app-title") as HTMLElement;
    const icon = title.firstElementChild as HTMLElement;
    expect(icon.classList.contains("qa-app-logo")).toBe(true);
    expect(icon.classList.contains("bi-megaphone-fill")).toBe(true);
    expect(icon.classList.contains("qa-rainbow")).toBe(true);
    expect(icon.getAttribute("aria-hidden")).toBe("true");
    expect(title.textContent?.trim()).toBe("Yammer");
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
