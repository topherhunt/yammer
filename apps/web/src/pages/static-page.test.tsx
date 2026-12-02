import { afterEach, describe, expect, it, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";
import { defaultSettings } from "@yammer/shared";
import { AboutPage } from "./about";
import { PrivacyPolicy } from "./legal";

function stubSettingsResponse(response: Response) {
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function stubBrowserPrefersDark(dark: boolean) {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({ matches: dark, media: query, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList,
  );
}

const isDark = () => document.documentElement.classList.contains("dark");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.documentElement.classList.remove("dark");
});

describe("static pages", () => {
  it("use the signed-in account's saved theme over the browser's preference", async () => {
    stubBrowserPrefersDark(false);
    const fetchMock = stubSettingsResponse(Response.json({ settings: { ...defaultSettings, theme: "dark" } }));

    render(<PrivacyPolicy />);

    await waitFor(() => expect(isDark()).toBe(true));
    expect(fetchMock).toHaveBeenCalledWith("/api/settings", { credentials: "include" });
  });

  it("follow the browser's dark preference when signed out", async () => {
    stubBrowserPrefersDark(true);
    const fetchMock = stubSettingsResponse(new Response(null, { status: 401 }));

    render(<PrivacyPolicy />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(isDark()).toBe(true);
  });

  it("follow the browser's light preference when signed out", async () => {
    stubBrowserPrefersDark(false);
    const fetchMock = stubSettingsResponse(new Response(null, { status: 401 }));

    render(<PrivacyPolicy />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(isDark()).toBe(false);
  });

  it("have the home page's header, whose brand links home, and a footer that starts with a Home link", () => {
    stubSettingsResponse(new Response(null, { status: 401 }));

    const { container } = render(<PrivacyPolicy />);

    expect(container.querySelector(".qa-home-nav a.qa-nav-home")?.getAttribute("href")).toBe("/");
    const links = [...container.querySelectorAll(".qa-static-page .qa-site-footer > *")].map((el) => el.getAttribute("href"));
    expect(links).toEqual(["/", "/about", "/privacy-policy", "/terms-of-service"]);
  });

  it("About links to the GitHub repo and the author's site", () => {
    stubSettingsResponse(new Response(null, { status: 401 }));

    const { container } = render(<AboutPage />);

    expect(container.querySelector(".qa-about-github")?.getAttribute("href")).toBe("https://github.com/topherhunt/yammer");
    expect(container.querySelector(".qa-about-author")?.getAttribute("href")).toBe("https://topherhunt.com");
  });
});
