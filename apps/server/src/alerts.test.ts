import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureAlerts, reportError, reportFeedback } from "./alerts";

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
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    warnLog.mockRestore();
  });

  it("logs a 'Feedback received' warning with the id and POSTs the same line to the check's /fail URL", async () => {
    const fetchMock = vi.fn(async () => new Response("OK"));
    vi.stubGlobal("fetch", fetchMock);
    configureAlerts("https://hc-ping.com/abc-123");

    await reportFeedback("f1");

    expect(warnLog).toHaveBeenCalledWith("Feedback received: f1. Read it with npm run feedback.");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://hc-ping.com/abc-123/fail");
    expect(init.body).toBe("Feedback received: f1. Read it with npm run feedback.");
  });

  it("marks the line as a warning for journald when running under systemd", async () => {
    vi.stubEnv("JOURNAL_STREAM", "8:12345");
    await reportFeedback("f1");
    expect(warnLog).toHaveBeenCalledWith("<4>Feedback received: f1. Read it with npm run feedback.");
  });
});
