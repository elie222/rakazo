import { EventEmitter } from "node:events";
import type { BrowserWindow, WebContents } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RAKAZO_CLOUD_URL } from "../setup/setup-config.js";
import {
  cancelOfflineRecovery,
  enterOfflineRecovery,
  fromOfflineFrame,
  isOfflineRecovering,
  OFFLINE_MAX_AUTO_RETRIES,
  OFFLINE_RETRY_BASE_MS,
  OFFLINE_RETRY_MAX_MS,
  offlinePageUrl,
  offlineStateFor,
  retryOfflineWindow,
} from "./offline-recovery.js";

function createFakeWindow() {
  const winEvents = new EventEmitter();
  const contentsEvents = new EventEmitter();
  let destroyed = false;
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const mainFrame = { url: offlinePageUrl() };
  const webContents = Object.assign(contentsEvents, {
    mainFrame,
    isDestroyed: () => destroyed,
    send: vi.fn((channel: string, payload: unknown) => {
      sent.push({ channel, payload });
    }),
  }) as unknown as WebContents & EventEmitter;

  const win = Object.assign(winEvents, {
    webContents,
    isDestroyed: () => destroyed,
    loadFile: vi.fn(async () => undefined),
    destroy: () => {
      destroyed = true;
      winEvents.emit("closed");
    },
  }) as unknown as BrowserWindow & {
    loadFile: ReturnType<typeof vi.fn>;
    destroy: () => void;
  };

  return { win, webContents, mainFrame, sent };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("offline recovery", () => {
  it("releases the window close listener on replacement and cancellation", () => {
    const { win } = createFakeWindow();
    const deps = {
      probe: async () => null,
      load: async () => undefined,
      onRecovered: vi.fn(),
      isQuitting: () => false,
    };
    const initial = win.listenerCount("closed");
    enterOfflineRecovery(win, RAKAZO_CLOUD_URL, "Offline", deps);
    enterOfflineRecovery(win, RAKAZO_CLOUD_URL, "Offline", deps);
    expect(win.listenerCount("closed")).toBe(initial + 1);
    cancelOfflineRecovery(win);
    expect(win.listenerCount("closed")).toBe(initial);
  });

  it("keeps the window on the offline page and auto-reconnects with backoff until the server answers", async () => {
    const { win, webContents, sent } = createFakeWindow();
    const probe = vi
      .fn<(url: string) => Promise<Error | null>>()
      .mockResolvedValueOnce(new Error("ECONNREFUSED"))
      .mockResolvedValueOnce(null);
    const load = vi.fn(async () => undefined);
    const onRecovered = vi.fn();

    enterOfflineRecovery(win, RAKAZO_CLOUD_URL, "Timed out reaching that address.", {
      probe,
      load,
      onRecovered,
      isQuitting: () => false,
    });

    expect(isOfflineRecovering(win)).toBe(true);
    expect(win.loadFile).toHaveBeenCalledTimes(1);
    expect(offlineStateFor(webContents)).toMatchObject({
      isCloud: true,
      host: "app.rakazo.com",
      detail: "Timed out reaching that address.",
      retrying: false,
    });

    // First scheduled retry fails and advances backoff.
    await vi.advanceTimersByTimeAsync(OFFLINE_RETRY_BASE_MS);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(load).not.toHaveBeenCalled();
    expect(isOfflineRecovering(win)).toBe(true);
    expect(sent.at(-1)?.payload).toMatchObject({
      retrying: false,
      detail: "Nothing is listening at that address yet.",
    });

    // Second scheduled retry succeeds and hands the window back to the app.
    await vi.advanceTimersByTimeAsync(OFFLINE_RETRY_BASE_MS * 2);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenCalledWith(win, RAKAZO_CLOUD_URL);
    expect(onRecovered).toHaveBeenCalledTimes(1);
    expect(isOfflineRecovering(win)).toBe(false);
    expect(offlineStateFor(webContents)).toBeNull();
  });

  it("caps automatic retries so a long outage does not poll indefinitely, and reloads on crash", async () => {
    const { win, webContents } = createFakeWindow();
    const probe = vi
      .fn<(url: string) => Promise<Error | null>>()
      .mockResolvedValue(new Error("ECONNREFUSED"));

    enterOfflineRecovery(
      win,
      "http://127.0.0.1:4123",
      "Nothing is listening at that address yet.",
      {
        probe,
        load: vi.fn(async () => undefined),
        onRecovered: vi.fn(),
        isQuitting: () => false,
      },
    );

    await vi.advanceTimersByTimeAsync(OFFLINE_RETRY_MAX_MS * (OFFLINE_MAX_AUTO_RETRIES + 5));
    expect(probe).toHaveBeenCalledTimes(OFFLINE_MAX_AUTO_RETRIES);

    // Reloading the offline page recovers the controls if the renderer crashes while offline,
    // capped so a persistently crashing renderer cannot loop indefinitely.
    webContents.emit("render-process-gone");
    webContents.emit("render-process-gone");
    webContents.emit("render-process-gone");
    expect(win.loadFile).toHaveBeenCalledTimes(3);

    // Explicit Retry still works after automatic retries stop, and closing cleans up.
    await retryOfflineWindow(webContents);
    expect(probe).toHaveBeenCalledTimes(OFFLINE_MAX_AUTO_RETRIES + 1);

    win.destroy();
    await vi.advanceTimersByTimeAsync(OFFLINE_RETRY_MAX_MS * 2);
    expect(probe).toHaveBeenCalledTimes(OFFLINE_MAX_AUTO_RETRIES + 1);
  });

  it("accepts offline IPC only from the bundled offline page main frame", () => {
    const { win, webContents, mainFrame } = createFakeWindow();
    enterOfflineRecovery(win, RAKAZO_CLOUD_URL, "Could not reach that address.", {
      probe: vi.fn(async () => new Error("ECONNREFUSED")),
      load: vi.fn(async () => undefined),
      onRecovered: vi.fn(),
      isQuitting: () => false,
    });

    expect(fromOfflineFrame({ sender: webContents, senderFrame: mainFrame as never })).toBe(true);
    expect(
      fromOfflineFrame({
        sender: webContents,
        senderFrame: { url: "https://app.rakazo.com/" } as never,
      }),
    ).toBe(false);
    expect(fromOfflineFrame({ sender: webContents, senderFrame: null })).toBe(false);

    cancelOfflineRecovery(win);
    expect(fromOfflineFrame({ sender: webContents, senderFrame: mainFrame as never })).toBe(false);
  });
});
