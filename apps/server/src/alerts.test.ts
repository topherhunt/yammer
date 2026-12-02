import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureAdminEmail, configureAlerts, emailAdmin, reportError, reportFeedback } from "./alerts";
import { debugLog } from "./debug";

vi.mock("./debug", () => ({ debugLog: vi.fn() }));

const MAILGUN_URL = "https://api.mailgun.net/v3/topherhunt.com/messages";

describe("reportError", () => {
  let errorLog: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    configureAlerts(undefined);
    vi.unstubAllGlobals();
    errorLog.mockRestore();
  });

  it("POSTs where and the stack to the check's /fail URL, and logs the error", async () => {
    const fetchMock = vi.fn(async () => new Response("OK"));
    vi.stubGlobal("fetch", fetchMock);
    configureAlerts("https://hc-ping.com/abc-123/");
    const err = new Error("db locked");

    await reportError("Request failed", err);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://hc-ping.com/abc-123/fail");
    expect(init.method).toBe("POST");
    expect(init.body).toMatch(/^Request failed: Error: db locked\n\s+at /);
    expect(errorLog).toHaveBeenCalledWith("Request failed:", err);
  });

  it("only logs when no healthcheck URL is configured", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    configureAlerts("");

    await reportError("Request failed", new Error("x"));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalledTimes(1);
  });

  it("logs a ping that fails or gets a non-2xx answer instead of rejecting", async () => {
    configureAlerts("https://hc-ping.com/abc-123");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 404 })));
    await expect(reportError("A", new Error("x"))).resolves.toBeUndefined();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    await expect(reportError("B", new Error("y"))).resolves.toBeUndefined();

    const pingFailures = errorLog.mock.calls.filter((c) => c[0] === "Healthcheck fail ping failed:");
    expect(pingFailures.map((c) => String(c[1]))).toEqual(["Error: HTTP 404", "Error: offline"]);
  });
});

describe("reportFeedback", () => {
  let warnLog: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warnLog = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    configureAlerts(undefined);
    configureAdminEmail(undefined, undefined);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    warnLog.mockRestore();
  });

  it("logs a 'Feedback received' warning with the id and emails the same line to the admin, without a healthcheck ping", async () => {
    const fetchMock = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    configureAlerts("https://hc-ping.com/abc-123");
    configureAdminEmail("key-1", "admin@example.com");

    await reportFeedback("f1");

    expect(warnLog).toHaveBeenCalledWith("Feedback received: f1. Read it with npm run feedback.");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(MAILGUN_URL);
    const form = init.body as URLSearchParams;
    expect(form.get("subject")).toBe("Yammer feedback received");
    expect(form.get("text")).toBe("Feedback received: f1. Read it with npm run feedback.");
  });

  it("marks the line as a warning for journald when running under systemd", async () => {
    vi.stubEnv("JOURNAL_STREAM", "8:12345");
    await reportFeedback("f1");
    expect(warnLog).toHaveBeenCalledWith("<4>Feedback received: f1. Read it with npm run feedback.");
  });
});

describe("emailAdmin", () => {
  let errorLog: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(debugLog).mockClear();
  });
  afterEach(() => {
    configureAlerts(undefined);
    configureAdminEmail(undefined, undefined);
    vi.unstubAllGlobals();
    errorLog.mockRestore();
  });

  it("POSTs from, to, subject and text to Mailgun with the key as basic auth for user 'api'", async () => {
    const fetchMock = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    configureAdminEmail("key-1", "admin@example.com");

    await emailAdmin("Sign-up request", "jo@example.com asked to sign up.");

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(MAILGUN_URL);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from("api:key-1").toString("base64")}`);
    expect(Object.fromEntries(init.body as URLSearchParams)).toEqual({
      from: "Yammer <noreply-yammer@topherhunt.com>",
      to: "admin@example.com",
      subject: "Sign-up request",
      text: "jo@example.com asked to sign up.",
    });
    expect(debugLog).not.toHaveBeenCalled();
  });

  it("only debug-logs the email when admin email is not configured", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await emailAdmin("Subject", "Body");

    expect(fetchMock).not.toHaveBeenCalled();
    expect(debugLog).toHaveBeenCalledWith("admin-email", { subject: "Subject", text: "Body" });
  });

  it("reports a Mailgun refusal as a server error, with Mailgun's reply, instead of rejecting", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url === MAILGUN_URL ? new Response("Forbidden", { status: 401 }) : new Response("OK"),
    );
    vi.stubGlobal("fetch", fetchMock);
    configureAlerts("https://hc-ping.com/abc-123");
    configureAdminEmail("bad-key", "admin@example.com");

    await expect(emailAdmin("Subject", "Body")).resolves.toBeUndefined();

    const [where, err] = errorLog.mock.calls[0]!;
    expect(where).toBe('Admin email "Subject" failed:');
    expect(String(err)).toBe("Error: Mailgun HTTP 401: Forbidden");
    const [pingUrl, pingInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(pingUrl).toBe("https://hc-ping.com/abc-123/fail");
    expect(pingInit.body).toMatch(/^Admin email "Subject" failed: Error: Mailgun HTTP 401: Forbidden/);
  });

  it("refuses a Mailgun key without an admin address, and the reverse", () => {
    expect(() => configureAdminEmail("key-1", undefined)).toThrow("Set both MAILGUN_API_KEY and ADMIN_EMAIL, or neither");
    expect(() => configureAdminEmail("", "admin@example.com")).toThrow("Set both MAILGUN_API_KEY and ADMIN_EMAIL, or neither");
  });
});
