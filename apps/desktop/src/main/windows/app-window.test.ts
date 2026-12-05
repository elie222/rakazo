import { EventEmitter } from "node:events";
import type { PathLike } from "node:fs";
import path from "node:path";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeToTrayReadyWindows, desktop } from "../desktop-state.js";
import { sessionPartitionForServerUrl } from "../setup/setup-config.js";
import { createWindow, PROBE_TIMEOUT_MS, resolveSessionForTarget } from "./app-window.js";
import { DEFAULT_WARM_WINDOW_TTL_MS } from "./window-options.js";

/** A hidden probe window whose navigation never finishes. */
type ProbeWindow = EventEmitter & {
  webContents: EventEmitter & {
    executeJavaScript: ReturnType<typeof vi.fn<(script: string) => Promise<unknown>>>;
    stop: ReturnType<typeof vi.fn>;
    send: ReturnType<typeof vi.fn>;
    isLoadingMainFrame: ReturnType<typeof vi.fn<() => boolean>>;
    setWindowOpenHandler: ReturnType<typeof vi.fn>;
    session: { webRequest: { onCompleted: ReturnType<typeof vi.fn> } };
    loadURL: ReturnType<typeof vi.fn>;
  };
  loadURL: ReturnType<typeof vi.fn>;
  isDestroyed: () => boolean;
  destroy: ReturnType<typeof vi.fn<() => void>>;
  hide: ReturnType<typeof vi.fn<() => void>>;
  isVisible: ReturnType<typeof vi.fn<() => boolean>>;
  getNormalBounds: () => { x: number; y: number; width: number; height: number };
  isMaximized: () => boolean;
  isFullScreen: () => boolean;
};

const USER_DATA = "/tmp/rakazo-user-data";
const TARGET = "https://app.example.com/chat";
const ORIGIN = "https://app.example.com";

const state = vi.hoisted(() => {
  const partitioned = {
    kind: "partition" as const,
    cookies: { get: vi.fn(async () => [] as { name: string }[]) },
  };
  return {
    probes: [] as ProbeWindow[],
    /** Never resolves and never emits did-finish-load or did-fail-load. */
    load: undefined as Deferred<void> | undefined,
    defaultSession: { cookies: { get: vi.fn(async () => [] as { name: string }[]) } },
    partitioned,
    fromPartition: vi.fn(() => partitioned),
    existsSync: (target: PathLike) => String(target).endsWith("Local Storage"),
    writeFile: vi.fn(async () => undefined),
  };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (target: PathLike) => state.existsSync(target),
    writeFileSync: vi.fn(),
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, writeFile: state.writeFile };
});

vi.mock("electron", () => ({
  app: {
    getPath: () => "/tmp/rakazo-user-data",
    isPackaged: false,
    getAppPath: () => "/tmp/rakazo-app",
  },
  BrowserWindow: vi.fn(function BrowserWindow() {
    let destroyed = false;
    const probe = new EventEmitter() as ProbeWindow;
    probe.webContents = Object.assign(new EventEmitter(), {
      executeJavaScript: vi.fn(() => new Promise(() => {})),
      stop: vi.fn(),
      send: vi.fn(),
      isLoadingMainFrame: vi.fn(() => false),
      setWindowOpenHandler: vi.fn(),
      session: { webRequest: { onCompleted: vi.fn() } },
      loadURL: vi.fn(() => new Promise<void>(() => {})),
    });
    probe.isVisible = vi.fn(() => true);
    probe.hide = vi.fn(() => {
      probe.isVisible.mockReturnValue(false);
    });
    probe.getNormalBounds = () => ({ x: 0, y: 0, width: 800, height: 600 });
    probe.isMaximized = () => false;
    probe.isFullScreen = () => false;
    // The real window resolves this from did-finish-load and rejects it from did-fail-load.
    probe.loadURL = vi.fn(() => state.load?.promise ?? new Promise<void>(() => {}));
    probe.isDestroyed = () => destroyed;
    probe.destroy = vi.fn(() => {
      destroyed = true;
      probe.emit("closed");
    });
    state.probes.push(probe);
    return probe;
  }),
  Menu: { buildFromTemplate: vi.fn() },
  nativeTheme: { shouldUseDarkColors: false },
  net: { fetch: vi.fn() },
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 800, height: 600 } }) },
  session: {
    defaultSession: state.defaultSession,
    fromPartition: state.fromPartition,
  },
  shell: { openExternal: vi.fn() },
  clipboard: {},
  dialog: {},
}));
vi.mock("../system/monitoring.js", () => ({ reportDesktopError: vi.fn() }));

function track(pending: Promise<unknown>) {
  let settled = false;
  void pending.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  return () => settled;
}

async function openProbe() {
  await vi.advanceTimersByTimeAsync(0);
  expect(state.probes).toHaveLength(1);
  return state.probes[0]!;
}

function serverPartition() {
  const partition = sessionPartitionForServerUrl(TARGET);
  if (partition === null) throw new Error("expected a partition for the target");
  return partition;
}

function isolatedChoice() {
  return { partition: serverPartition(), value: state.partitioned };
}

function legacyFlagPath() {
  const partition = serverPartition().replace(/[^a-zA-Z0-9_-]/g, "_");
  return path.join(USER_DATA, `legacy-default-${partition}.flag`);
}

const defaultChoice = { partition: null, value: state.defaultSession };

describe("app window close handler", () => {
  const currentPlatform = process.platform;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("RAKAZO_DISABLE_WARM_WINDOW", "0");
    Object.defineProperty(process, "platform", { value: "win32" });
    desktop.mainWindow = null;
    desktop.quitting = false;
    desktop.trayAvailable = true;
    desktop.closeToTray = true;
    desktop.warmWindowTimer = undefined;
    desktop.launchUpdateCheckScheduled = true;
    state.probes.length = 0;
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    Object.defineProperty(process, "platform", { value: currentPlatform });
    desktop.mainWindow = null;
    desktop.quitting = false;
    desktop.trayAvailable = false;
    desktop.closeToTray = true;
    desktop.warmWindowTimer = undefined;
    desktop.launchUpdateCheckScheduled = false;
  });

  function openWindow() {
    createWindow(TARGET, null);
    const win = state.probes.at(-1)!;
    closeToTrayReadyWindows.add(win as never);
    return win;
  }

  it("closes normally with an older web version that cannot cancel composer recording", () => {
    const win = openWindow();
    closeToTrayReadyWindows.delete(win as never);
    const event = { preventDefault: vi.fn() };
    win.emit("close", event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(win.webContents.send).not.toHaveBeenCalled();
    expect(win.hide).not.toHaveBeenCalled();
  });

  it("requires the next document to register again after full navigation or reload", () => {
    const win = openWindow();
    win.webContents.emit("did-navigate-in-page");
    expect(closeToTrayReadyWindows.has(win as never)).toBe(true);
    win.webContents.emit("did-frame-navigate");
    expect(closeToTrayReadyWindows.has(win as never)).toBe(true);
    win.webContents.emit("did-navigate");
    expect(closeToTrayReadyWindows.has(win as never)).toBe(false);
    const event = { preventDefault: vi.fn() };
    win.emit("close", event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(win.hide).not.toHaveBeenCalled();
  });

  it("keeps readiness with the live window during server-switch rollback", () => {
    const previous = openWindow();
    createWindow("https://next.example.com", null);
    const replacement = state.probes.at(-1)!;
    expect(closeToTrayReadyWindows.has(replacement as never)).toBe(false);
    expect(closeToTrayReadyWindows.has(previous as never)).toBe(true);
    desktop.mainWindow = previous as never;
    replacement.destroy();
    expect(closeToTrayReadyWindows.has(previous as never)).toBe(true);
  });

  it("closes normally after a renderer crash, before recovery has reloaded it", async () => {
    const { loaded, win: nativeWindow } = createWindow(TARGET, null);
    const win = state.probes.at(-1)!;
    closeToTrayReadyWindows.add(nativeWindow);
    const failed = expect(loaded).rejects.toThrow("Renderer stopped (crashed).");
    win.webContents.emit("render-process-gone", {}, { reason: "crashed" });
    await failed;
    const event = { preventDefault: vi.fn() };
    win.emit("close", event);
    expect(closeToTrayReadyWindows.has(win as never)).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(win.webContents.send).not.toHaveBeenCalled();
    expect(win.hide).not.toHaveBeenCalled();
  });

  it("closes normally when a main-frame reload fails", async () => {
    const { loaded, win: nativeWindow } = createWindow(TARGET, null);
    const win = state.probes.at(-1)!;
    closeToTrayReadyWindows.add(nativeWindow);
    const failed = expect(loaded).rejects.toThrow("ERR_CONNECTION_RESET");
    win.webContents.emit("did-fail-load", {}, -101, "ERR_CONNECTION_RESET", TARGET, true);
    await failed;
    const event = { preventDefault: vi.fn() };
    win.emit("close", event);
    expect(closeToTrayReadyWindows.has(nativeWindow)).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(win.hide).not.toHaveBeenCalled();
  });

  it("closes normally while a main-frame reload is still settling", () => {
    const win = openWindow();
    win.webContents.isLoadingMainFrame.mockReturnValue(true);
    const event = { preventDefault: vi.fn() };
    win.emit("close", event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(win.hide).not.toHaveBeenCalled();
    expect(win.webContents.send).not.toHaveBeenCalled();
  });

  it("keeps readiness after a cancelled navigation or a failed subframe", async () => {
    const { loaded, win: nativeWindow } = createWindow(TARGET, null);
    const win = state.probes.at(-1)!;
    closeToTrayReadyWindows.add(nativeWindow);
    const failed = expect(loaded).rejects.toThrow("ERR_ABORTED");
    win.webContents.emit("did-fail-load", {}, -3, "ERR_ABORTED", TARGET, true);
    await failed;
    expect(closeToTrayReadyWindows.has(win as never)).toBe(true);
    win.webContents.emit("did-fail-load", {}, -101, "ERR_CONNECTION_RESET", TARGET, false);
    expect(closeToTrayReadyWindows.has(win as never)).toBe(true);
  });

  it("hides a Windows window without closing it or scheduling a warm-window timer", () => {
    const win = openWindow();
    const event = { preventDefault: vi.fn() };
    win.emit("close", event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(win.hide).toHaveBeenCalledOnce();
    expect(win.webContents.send).toHaveBeenCalledWith("desktop.window.closeToTray");
    expect(win.webContents.send.mock.invocationCallOrder[0]).toBeLessThan(
      win.hide.mock.invocationCallOrder[0]!,
    );
    expect(win.destroy).not.toHaveBeenCalled();
    expect(desktop.mainWindow).toBe(win);
    expect(desktop.warmWindowTimer).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("allows normal Windows closing when close-to-tray is disabled", () => {
    const win = openWindow();
    desktop.closeToTray = false;
    const event = { preventDefault: vi.fn() };
    win.emit("close", event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(win.hide).not.toHaveBeenCalled();
    expect(win.webContents.send).not.toHaveBeenCalled();
    expect(desktop.warmWindowTimer).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    win.emit("closed");
    expect(desktop.mainWindow).toBeNull();
  });

  it.each([
    { platform: "win32", quitting: false, trayAvailable: false, disableWarmWindow: "0" },
    { platform: "win32", quitting: true, trayAvailable: true, disableWarmWindow: "0" },
    { platform: "darwin", quitting: false, trayAvailable: true, disableWarmWindow: "1" },
    { platform: "darwin", quitting: true, trayAvailable: true, disableWarmWindow: "0" },
    { platform: "linux", quitting: false, trayAvailable: true, disableWarmWindow: "0" },
  ])(
    "allows normal close with $platform, quitting=$quitting, trayAvailable=$trayAvailable, disableWarmWindow=$disableWarmWindow",
    ({ platform, quitting, trayAvailable, disableWarmWindow }) => {
      Object.defineProperty(process, "platform", { value: platform });
      const win = openWindow();
      desktop.quitting = quitting;
      desktop.trayAvailable = trayAvailable;
      vi.stubEnv("RAKAZO_DISABLE_WARM_WINDOW", disableWarmWindow);
      const event = { preventDefault: vi.fn() };
      win.emit("close", event);
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(win.hide).not.toHaveBeenCalled();
      expect(win.webContents.send).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      win.emit("closed");
      expect(desktop.mainWindow).toBeNull();
    },
  );

  it("keeps a macOS window warm and destroys it only after the existing timeout", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    const win = openWindow();
    const event = { preventDefault: vi.fn() };
    win.emit("close", event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(win.hide).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(1);
    expect(win.webContents.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_WINDOW_TTL_MS - 1);
    expect(win.destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(win.destroy).toHaveBeenCalledOnce();
    expect(desktop.mainWindow).toBeNull();
  });

  it.each(["visible", "replaced"])("does not expire a warm window that is %s", async (state) => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    const win = openWindow();
    win.emit("close", { preventDefault: vi.fn() });
    if (state === "visible") win.isVisible.mockReturnValue(true);
    else desktop.mainWindow = null;
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_WINDOW_TTL_MS);
    expect(win.destroy).not.toHaveBeenCalled();
  });

  it("allows internal destruction to bypass Windows close-to-tray", () => {
    const win = openWindow();
    win.destroy();
    expect(win.hide).not.toHaveBeenCalled();
    expect(desktop.mainWindow).toBeNull();
    expect(closeToTrayReadyWindows.has(win as never)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("legacy session probe", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    state.probes.length = 0;
    state.load = deferred<void>();
    state.defaultSession.cookies.get.mockReset();
    state.defaultSession.cookies.get.mockResolvedValue([]);
    state.partitioned.cookies.get.mockReset();
    state.partitioned.cookies.get.mockResolvedValue([]);
    state.fromPartition.mockClear();
    desktop.liveProbeWindows = 0;
    state.writeFile.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("finishes a hung load within the limit and does not treat that as no legacy data", async () => {
    const pending = resolveSessionForTarget(TARGET);
    const settled = track(pending);

    const probe = await openProbe();
    expect(probe.loadURL).toHaveBeenCalledWith(ORIGIN);
    expect(desktop.liveProbeWindows).toBe(1);
    expect(settled()).toBe(false);

    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS - 1);
    expect(settled()).toBe(false);
    expect(probe.destroy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(settled()).toBe(true);
    await expect(pending).resolves.toEqual(defaultChoice);
    expect(state.partitioned.cookies.get).toHaveBeenCalledWith({ url: ORIGIN });
    expect(state.fromPartition).toHaveBeenCalledOnce();
    expect(state.fromPartition).toHaveBeenCalledWith(serverPartition());
    expect(probe.webContents.stop).toHaveBeenCalledOnce();
    expect(probe.destroy).toHaveBeenCalledOnce();
    expect(desktop.liveProbeWindows).toBe(0);
    expect(state.writeFile).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    // Destroying the window aborts the navigation. That rejection must stay handled.
    state.load?.reject(new Error("ERR_ABORTED"));
    await vi.advanceTimersByTimeAsync(0);
  });

  it("keeps an isolated partition that already has cookies when the probe times out", async () => {
    state.partitioned.cookies.get.mockResolvedValue([{ name: "session" }]);
    const pending = resolveSessionForTarget(TARGET);
    const settled = track(pending);
    const probe = await openProbe();

    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS - 1);
    expect(settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await expect(pending).resolves.toEqual(isolatedChoice());
    expect(state.partitioned.cookies.get).toHaveBeenCalledWith({ url: ORIGIN });
    expect(state.fromPartition).toHaveBeenCalledOnce();
    expect(state.fromPartition).toHaveBeenCalledWith(serverPartition());
    expect(state.writeFile).not.toHaveBeenCalled();
    expect(probe.webContents.stop).toHaveBeenCalledOnce();
    expect(probe.destroy).toHaveBeenCalledOnce();
    expect(desktop.liveProbeWindows).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    state.load?.reject(new Error("ERR_ABORTED"));
    await vi.advanceTimersByTimeAsync(0);
  });

  it("stays on the default session when the partition cookies cannot be read", async () => {
    state.partitioned.cookies.get.mockRejectedValue(new Error("profile locked"));
    const pending = resolveSessionForTarget(TARGET);
    await openProbe();
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);

    await expect(pending).resolves.toEqual(defaultChoice);
    expect(state.partitioned.cookies.get).toHaveBeenCalledWith({ url: ORIGIN });
    expect(state.writeFile).not.toHaveBeenCalled();
    expect(desktop.liveProbeWindows).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    state.load?.reject(new Error("ERR_ABORTED"));
    await vi.advanceTimersByTimeAsync(0);
  });

  it("covers a stalled storage script with the time left on the load deadline", async () => {
    const pending = resolveSessionForTarget(TARGET);
    const settled = track(pending);
    const probe = await openProbe();

    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS - 1);
    expect(settled()).toBe(false);
    expect(probe.webContents.executeJavaScript).not.toHaveBeenCalled();

    state.load?.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(probe.webContents.executeJavaScript).toHaveBeenCalledOnce();
    expect(settled()).toBe(false);

    // A second, fresh probe limit would still be running. One shared deadline has 1ms left.
    await vi.advanceTimersByTimeAsync(1);
    expect(settled()).toBe(true);
    await expect(pending).resolves.toEqual(defaultChoice);
    expect(state.partitioned.cookies.get).toHaveBeenCalledWith({ url: ORIGIN });
    expect(state.writeFile).not.toHaveBeenCalled();
    expect(probe.webContents.stop).toHaveBeenCalledOnce();
    expect(probe.destroy).toHaveBeenCalledOnce();
    expect(desktop.liveProbeWindows).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("settles a closed probe as unknown without waiting out the deadline", async () => {
    const pending = resolveSessionForTarget(TARGET);
    const settled = track(pending);
    const probe = await openProbe();

    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS - 1);
    expect(settled()).toBe(false);
    probe.destroy();
    await vi.advanceTimersByTimeAsync(0);

    expect(settled()).toBe(true);
    await expect(pending).resolves.toEqual(defaultChoice);
    expect(probe.webContents.stop).not.toHaveBeenCalled();
    expect(probe.destroy).toHaveBeenCalledOnce();
    expect(state.partitioned.cookies.get).toHaveBeenCalledWith({ url: ORIGIN });
    expect(state.writeFile).not.toHaveBeenCalled();
    expect(desktop.liveProbeWindows).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    state.load?.reject(new Error("ERR_ABORTED"));
    await vi.advanceTimersByTimeAsync(0);
  });

  it("treats a refused navigation as no legacy storage", async () => {
    const pending = resolveSessionForTarget(TARGET);
    const probe = await openProbe();
    state.load?.reject(new Error("ERR_CONNECTION_REFUSED"));
    await vi.advanceTimersByTimeAsync(0);

    await expect(pending).resolves.toEqual(isolatedChoice());
    expect(state.partitioned.cookies.get).not.toHaveBeenCalled();
    expect(state.fromPartition).toHaveBeenCalledOnce();
    expect(state.writeFile).not.toHaveBeenCalled();
    expect(probe.webContents.stop).toHaveBeenCalledOnce();
    expect(probe.destroy).toHaveBeenCalledOnce();
    expect(desktop.liveProbeWindows).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("records the legacy flag when the probe finds storage", async () => {
    const pending = resolveSessionForTarget(TARGET);
    const probe = await openProbe();
    probe.webContents.executeJavaScript.mockResolvedValueOnce(true);
    state.load?.resolve();
    await vi.advanceTimersByTimeAsync(0);

    await expect(pending).resolves.toEqual(defaultChoice);
    expect(state.writeFile).toHaveBeenCalledOnce();
    expect(state.writeFile).toHaveBeenCalledWith(
      legacyFlagPath(),
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      "utf8",
    );
    expect(state.fromPartition).not.toHaveBeenCalled();
    expect(probe.destroy).toHaveBeenCalledOnce();
    expect(desktop.liveProbeWindows).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses the isolated partition when storage is empty", async () => {
    const pending = resolveSessionForTarget(TARGET);
    const probe = await openProbe();
    probe.webContents.executeJavaScript.mockResolvedValueOnce(false);
    state.load?.resolve();
    await vi.advanceTimersByTimeAsync(0);

    await expect(pending).resolves.toEqual(isolatedChoice());
    expect(state.partitioned.cookies.get).not.toHaveBeenCalled();
    expect(state.fromPartition).toHaveBeenCalledOnce();
    expect(state.writeFile).not.toHaveBeenCalled();
    expect(probe.webContents.stop).toHaveBeenCalledOnce();
    expect(probe.destroy).toHaveBeenCalledOnce();
    expect(desktop.liveProbeWindows).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
