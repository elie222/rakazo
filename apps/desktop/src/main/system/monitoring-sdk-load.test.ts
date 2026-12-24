import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ dialog: { showErrorBox: vi.fn() } }));
vi.mock("./native-crashes.js", () => ({
  configureNativeCrashReporting: vi.fn(),
  disableNativeCrashReporting: vi.fn(),
}));

describe("desktop monitoring lazy SDK loading", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("@sentry/electron/main");
  });

  it("clears the cached SDK promise when loading fails so later error reports can retry", async () => {
    let attempts = 0;
    const captureException = vi.fn();
    vi.doMock("@sentry/electron/main", () => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient load failure");
      return {
        init: vi.fn(),
        captureException,
        setUser: vi.fn(),
        IPCMode: { Classic: 1 },
        eventFiltersIntegration: vi.fn(),
        linkedErrorsIntegration: vi.fn(),
        dedupeIntegration: vi.fn(),
        makeElectronTransport: vi.fn(),
        flush: vi.fn(async () => true),
      };
    });

    const { configureDesktopMonitoring, reportDesktopError } = await import("./monitoring.js");
    await configureDesktopMonitoring(
      async () =>
        new Response(
          JSON.stringify({
            dsn: "https://key@example.ingest.sentry.io/1",
            environment: "test",
          }),
        ),
      {
        version: "1.0.0",
        base: "https://app.example.com",
        reportsErrors: true,
      },
    );

    reportDesktopError(new Error("first"), "desktop.startup");
    await vi.waitFor(() => expect(attempts).toBe(1));

    reportDesktopError(new Error("second"), "desktop.startup");
    await vi.waitFor(() => expect(attempts).toBe(2));
    await vi.waitFor(() => expect(captureException).toHaveBeenCalledOnce());
  });
});
