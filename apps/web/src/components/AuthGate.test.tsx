import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { AuthGate } from "./AuthGate";
import { useAccountEmail } from "../account";

afterEach(() => vi.unstubAllGlobals());

function AccountProbe() {
  return <div className="qa-app-content">{useAccountEmail()}</div>;
}

const jsonResponse = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });

function renderGate() {
  return render(
    <AuthGate>
      <AccountProbe />
    </AuthGate>,
  );
}

async function openForm(container: HTMLElement, nav: "login" | "signup") {
  await waitFor(() => expect(container.querySelector(".qa-home-nav")).not.toBeNull());
  fireEvent.click(container.querySelector(`.qa-nav-${nav}`)!);
  fireEvent.change(container.querySelector(".qa-auth-email")!, { target: { value: "pat@example.com" } });
  fireEvent.change(container.querySelector(".qa-auth-password")!, { target: { value: "pw" } });
  fireEvent.submit(container.querySelector(`.qa-${nav}-form`)!);
}

describe("AuthGate", () => {
  it("shows the homepage with Google sign-in and a navbar to log in or sign up (not the app) when /api/me is unauthenticated", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401 }));
    const { container } = renderGate();
    await waitFor(() => expect(container.querySelector(".qa-signin")).not.toBeNull());
    expect(container.querySelector(".qa-app-content")).toBeNull();
    expect((container.querySelector(".qa-signin") as HTMLAnchorElement).getAttribute("href")).toBe("/auth/google");
    expect(container.querySelector(".qa-home-nav .qa-nav-login")).not.toBeNull();
    expect(container.querySelector(".qa-home-nav .qa-nav-signup")).not.toBeNull();
  });

  it("renders the app, providing the signed-in account's email, when /api/me is authenticated", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(200, { user: { email: "pat@example.com" } })));
    const { container } = renderGate();
    await waitFor(() => expect(container.querySelector(".qa-app-content")?.textContent).toBe("pat@example.com"));
  });

  it.each(["login", "signup"] as const)("%s posts the email and password, then renders the app as that account", async (mode) => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 401 })
      .mockResolvedValueOnce(jsonResponse(200, { user: { email: "pat@example.com" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { container } = renderGate();
    await openForm(container, mode);

    await waitFor(() => expect(container.querySelector(".qa-app-content")?.textContent).toBe("pat@example.com"));
    const [url, init] = fetchMock.mock.calls[1]!;
    expect(url).toBe(`/auth/${mode}`);
    expect(init.headers).toEqual({ "content-type": "application/json" });
    expect(JSON.parse(init.body)).toEqual({ email: "pat@example.com", password: "pw" });
  });

  it("shows the server's error and stays on the form when log in is refused", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce({ ok: false, status: 401 })
        .mockResolvedValueOnce(jsonResponse(401, { error: "Wrong email or password." })),
    );
    const { container } = renderGate();
    await openForm(container, "login");

    await waitFor(() => expect(container.querySelector(".qa-auth-error")?.textContent).toBe("Wrong email or password."));
    expect(container.querySelector(".qa-app-content")).toBeNull();
    expect(container.querySelector(".qa-login-form")).not.toBeNull();
  });
});
