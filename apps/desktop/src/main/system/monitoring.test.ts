import { deferred } from "@rakazo/core/test-async";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const transport = vi.hoisted(() => ({
  send: vi.fn(async () => ({ statusCode: 200 })),
  flush: vi.fn(async () => true),
}));
const sdk = vi.hoisted(() => ({
  init: vi.fn(),
  captureException: vi.fn(),
  setUser: vi.fn(),
  IPCMode: { Classic: 1 },
  eventFiltersIntegration: vi.fn(),
  linkedErrorsIntegration: vi.fn(),
  dedupeIntegration: vi.fn(),
  makeElectronTransport: vi.fn(),
  flush: vi.fn(async () => true),
}));
const dialog = vi.hoisted(() => ({ showErrorBox: vi.fn() }));
vi.mock("@sentry/electron/main", () => sdk);
vi.mock("electron", () => ({ dialog }));
vi.mock("./native-crashes.js", () => ({
  configureNativeCrashReporting: vi.fn(),
  disableNativeCrashReporting: vi.fn(),
}));
let uncaughtListeners: NodeJS.UncaughtExceptionListener[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const listener of process.listeners("uncaughtException")) {
    if (!uncaughtListeners.includes(listener)) process.off("uncaughtException", listener);
  }
});
const options = { version: "1.0.0", base: "https://app.example.com", reportsErrors: true };
const config = (body: unknown) => async () => new Response(JSON.stringify(body));

/** The SDK starts with the first report, so tests that inspect its setup send one. */
async function initializedSdk(monitor: typeof import("./monitoring.js")) {
  monitor.reportDesktopError(new Error("first report"), "desktop.startup");
  await vi.waitFor(() => expect(sdk.init).toHaveBeenCalled());
  return sdk.init.mock.calls[0]![0];
}

beforeEach(() => {
  uncaughtListeners = process.listeners("uncaughtException");
  vi.resetModules();
  vi.clearAllMocks();
  sdk.init.mockImplementation((options) => options.transport({ url: "initial" }));
  sdk.makeElectronTransport.mockReturnValue(transport);
});

describe("desktop monitoring", () => {
  it("ignores a closed stdout or stderr pipe but reports other stream failures", async () => {
    const monitor = await import("./monitoring.js");
    const listeners = [process.stdout, process.stderr].map((stream) => stream.listeners("error"));
    monitor.installDesktopEarlyErrorReporting();
    try {
      process.stderr.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      const failure = Object.assign(new Error("write EIO"), { code: "EIO" });
      process.stdout.emit("error", failure);
      await monitor.configureDesktopMonitoring(
        config({ dsn: "https://key@errors.example.com/8" }),
        options,
      );
      await vi.waitFor(() => expect(sdk.captureException).toHaveBeenCalledTimes(1));
      expect(sdk.captureException).toHaveBeenCalledWith(failure, expect.anything());
    } finally {
      for (const [index, stream] of [process.stdout, process.stderr].entries()) {
        for (const listener of stream.listeners("error")) {
          if (!listeners[index]!.includes(listener)) stream.off("error", listener as () => void);
        }
      }
      process.removeAllListeners("uncaughtExceptionMonitor");
    }
  });

  it("reports only from packaged release-workflow builds", async () => {
    const { desktopReportsErrors } = await import("./monitoring.js");
    expect(desktopReportsErrors(true, "1")).toBe(true);
    expect(desktopReportsErrors(true, "")).toBe(false);
    expect(desktopReportsErrors(false, "1")).toBe(false);
  });

  it("initializes observers once, switches transports, and disables reporting with the server", async () => {
    const monitor = await import("./monitoring.js");
    const error = new Error("startup");
    monitor.reportDesktopError(error, "desktop.startup");
    await monitor.configureDesktopMonitoring(
      config({ dsn: "https://key@errors.example.com/8", userId: "a".repeat(64) }),
      options,
    );
    await vi.waitFor(() =>
      expect(sdk.captureException).toHaveBeenCalledWith(error, {
        tags: {
          operation: "desktop.startup",
          surface: "desktop",
          "desktop.platform": process.platform,
          "desktop.arch": process.arch,
          "monitoring.connection": 1,
        },
      }),
    );
    const initialized = sdk.init.mock.calls[0]![0];
    expect(initialized.getSessions()).toEqual([]);
    const hint = { attachments: [{ data: "private memory" }] };
    const event = initialized.beforeSend(
      { platform: "node", tags: { "monitoring.connection": 1, "native.crash": "true" } },
      hint,
    );
    expect(event.user).toEqual({ ip_address: null });
    expect(hint.attachments).toEqual([]);
    initialized.beforeSend(
      { event_id: "old-event", platform: "node", tags: { "monitoring.connection": 1 } },
      {},
    );
    const delegate = sdk.init.mock.results[0]!.value;
    await monitor.configureDesktopMonitoring(
      config({ dsn: "https://other@collector.example.com/9" }),
      { ...options, base: "https://other.example.com" },
    );
    monitor.reportDesktopError(new Error("other connection"), "desktop.startup");
    await vi.waitFor(() => expect(sdk.captureException).toHaveBeenCalledTimes(2));
    expect(sdk.init).toHaveBeenCalledTimes(1);
    await delegate.send([{ event_id: "old-event" }, []]);
    expect(transport.send).not.toHaveBeenCalled();
    expect(sdk.makeElectronTransport).toHaveBeenLastCalledWith(
      expect.objectContaining({
        url: "https://other.example.com/api/monitoring/native/desktop/api/0/envelope/?sentry_key=other",
      }),
    );
    expect(initialized.beforeSend({ tags: { "monitoring.connection": 1 } }, {})).toBeNull();
    await monitor.configureDesktopMonitoring(config({ dsn: null }), options);
    expect(initialized.beforeSend({}, {})).toBeNull();
  });

  it("never starts the SDK for a build that does not report errors", async () => {
    const monitor = await import("./monitoring.js");
    monitor.reportDesktopError(new Error("startup"), "desktop.startup");
    await monitor.configureDesktopMonitoring(config({ dsn: "https://key@errors.example.com/8" }), {
      ...options,
      reportsErrors: false,
    });
    expect(sdk.init).not.toHaveBeenCalled();
    expect(sdk.captureException).not.toHaveBeenCalled();
  });

  it("accepts only the latest identity response when cookies change", async () => {
    const monitor = await import("./monitoring.js");
    await monitor.configureDesktopMonitoring(
      config({ dsn: "https://key@errors.example.com/8", userId: "a".repeat(64) }),
      options,
    );
    const reply = deferred<Response>();
    const pending = monitor.refreshDesktopMonitoringUser(() => reply.promise);
    await monitor.refreshDesktopMonitoringUser(
      config({ dsn: "https://key@errors.example.com/8", userId: "b".repeat(64) }),
    );
    reply.resolve(
      new Response(
        JSON.stringify({ dsn: "https://key@errors.example.com/8", userId: "a".repeat(64) }),
      ),
    );
    await pending;
    const initialized = await initializedSdk(monitor);
    expect(
      initialized.beforeSend({ platform: "node", tags: { "monitoring.connection": 1 } }, {}).user
        .id,
    ).toBe("b".repeat(64));
  });
  it("does not restore an initial identity after cookies changed during startup", async () => {
    const monitor = await import("./monitoring.js");
    const reply = deferred<Response>();
    const fetchConfig = vi.fn(() => reply.promise);
    const initial = monitor.configureDesktopMonitoring(fetchConfig, options);
    await vi.waitFor(() => expect(fetchConfig).toHaveBeenCalled());
    await monitor.refreshDesktopMonitoringUser(
      config({ dsn: "https://key@errors.example.com/8", userId: null }),
    );
    reply.resolve(
      new Response(
        JSON.stringify({ dsn: "https://key@errors.example.com/8", userId: "a".repeat(64) }),
      ),
    );
    await initial;
    const initialized = await initializedSdk(monitor);
    expect(
      initialized.beforeSend({ platform: "node", tags: { "monitoring.connection": 1 } }, {}).user,
    ).toEqual({ ip_address: null });
  });
  it("retries transient launch configuration failures without losing queued reports", async () => {
    vi.useFakeTimers();
    const monitor = await import("./monitoring.js");
    const fetchConfig = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockImplementation(config({ dsn: "https://key@errors.example.com/8" }));
    const error = new Error("queued startup failure");
    monitor.reportDesktopError(error, "desktop.startup");
    await monitor.configureDesktopMonitoring(fetchConfig, options);
    expect(sdk.init).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchConfig).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(sdk.captureException).toHaveBeenCalledWith(error, expect.any(Object));
    expect(fetchConfig).toHaveBeenCalledTimes(3);
    monitor.disableDesktopMonitoring();
  });

  it("cancels retries and pending reports when a connection is replaced or disabled", async () => {
    vi.useFakeTimers();
    const monitor = await import("./monitoring.js");
    const failed = vi.fn(async () => new Response(null, { status: 503 }));
    await monitor.configureDesktopMonitoring(failed, options);
    monitor.reportDesktopError(new Error("old connection"), "desktop.startup");
    await monitor.configureDesktopMonitoring(config({ dsn: null }), {
      ...options,
      base: "https://other.example.com",
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(sdk.init).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await monitor.configureDesktopMonitoring(failed, options);
    monitor.disableDesktopMonitoring();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(failed).toHaveBeenCalledTimes(2);
  });
  it("identifies the current user when a retry recovers after cookie changes", async () => {
    vi.useFakeTimers();
    const monitor = await import("./monitoring.js");
    const fetchConfig = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementation(
        config({ dsn: "https://key@errors.example.com/8", userId: "b".repeat(64) }),
      );
    await monitor.configureDesktopMonitoring(fetchConfig, options);
    await monitor.refreshDesktopMonitoringUser(
      config({ dsn: "https://key@errors.example.com/8", userId: "b".repeat(64) }),
    );
    await vi.advanceTimersByTimeAsync(1000);
    const initialized = await initializedSdk(monitor);
    expect(
      initialized.beforeSend({ platform: "node", tags: { "monitoring.connection": 1 } }, {}).user
        .id,
    ).toBe("b".repeat(64));
    monitor.disableDesktopMonitoring();
  });

  it("loads the SDK only once there is an error to report", async () => {
    const monitor = await import("./monitoring.js");
    await monitor.configureDesktopMonitoring(
      config({ dsn: "https://key@errors.example.com/8" }),
      options,
    );
    expect(sdk.init).not.toHaveBeenCalled();
    monitor.reportDesktopError(new Error("first"), "desktop.startup");
    monitor.reportDesktopError(new Error("second"), "desktop.startup");
    await vi.waitFor(() => expect(sdk.captureException).toHaveBeenCalledTimes(2));
    expect(sdk.init).toHaveBeenCalledTimes(1);
    expect(sdk.init.mock.calls[0]![0].release).toBe("rakazo-desktop@1.0.0");
  });

  it("shows the main-process error dialog only after an uncaught exception is sent", async () => {
    const monitor = await import("./monitoring.js");
    await monitor.configureDesktopMonitoring(
      config({ dsn: "https://key@errors.example.com/8" }),
      options,
    );
    const [handler] = process
      .listeners("uncaughtException")
      .filter((listener) => !uncaughtListeners.includes(listener));
    const error = new Error("uncaught");
    monitor.reportDesktopError(error, "desktop.startup");
    handler!(error, "uncaughtException");
    expect(dialog.showErrorBox).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(dialog.showErrorBox).toHaveBeenCalled());
    expect(sdk.captureException).toHaveBeenCalledWith(error, expect.anything());
    expect(sdk.flush.mock.invocationCallOrder[0]).toBeLessThan(
      dialog.showErrorBox.mock.invocationCallOrder[0]!,
    );
  });

  it("still shows the error dialog when sending the report fails", async () => {
    const monitor = await import("./monitoring.js");
    await monitor.configureDesktopMonitoring(
      config({ dsn: "https://key@errors.example.com/8" }),
      options,
    );
    sdk.captureException.mockImplementationOnce(() => {
      throw new Error("capture failed");
    });
    const [handler] = process
      .listeners("uncaughtException")
      .filter((listener) => !uncaughtListeners.includes(listener));
    const error = new Error("uncaught");
    monitor.reportDesktopError(error, "desktop.startup");
    handler!(error, "uncaughtException");
    await vi.waitFor(() => expect(dialog.showErrorBox).toHaveBeenCalled());
  });
});
