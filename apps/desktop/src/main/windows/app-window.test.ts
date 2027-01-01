import { EventEmitter } from "node:events";
import type { PathLike } from "node:fs";
import path from "node:path";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import type { BrowserWindow } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appWindowTargets, desktop } from "../desktop-state.js";
import { probeDocument } from "../setup/probe-server.js";
import { sessionPartitionForServerUrl } from "../setup/setup-config.js";
import {
  bindPendingAppearanceSender,
  commitPendingAppearance,
  createAppearanceHandler,
  preparePendingAppearance,
  setSetupAppearance,
  startDesktopAppearance,
} from "../system/appearance.js";
import {
  applyWindowThemeColor,
  loadAppUrl,
  PROBE_TIMEOUT_MS,
  refreshAppWindowBackground,
  resolveSessionForTarget,
} from "./app-window.js";
import { commitServerWindow } from "./server-windows.js";
import { systemWindowBackground } from "./window-options.js";

/** A hidden probe window whose navigation never finishes. */
type ProbeWindow = EventEmitter & {
  webContents: {
    executeJavaScript: ReturnType<typeof vi.fn<(script: string) => Promise<unknown>>>;
    stop: ReturnType<typeof vi.fn>;
  };
  loadURL: ReturnType<typeof vi.fn>;
  isDestroyed: () => boolean;
  destroy: ReturnType<typeof vi.fn<() => void>>;
};

const USER_DATA = "/tmp/rakazo-user-data";
const TARGET = "https://app.example.com/chat";
const ORIGIN = "https://app.example.com";

const state = vi.hoisted(() => {
  const partitioned = {
    kind: "partition" as const,
    fetch: vi.fn(async () => new Response(null, { status: 200 })),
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
    readdirSync: vi.fn((_target: PathLike) => [] as string[]),
    writeFile: vi.fn(async () => undefined),
    writeFileSync: vi.fn(),
  };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (target: PathLike) => state.existsSync(target),
    readdirSync: (target: PathLike) => state.readdirSync(target),
    writeFileSync: state.writeFileSync,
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
    isDefaultProtocolClient: () => false,
    getAppPath: () => "/tmp/rakazo-app",
  },
  BrowserWindow: vi.fn(function BrowserWindow() {
    let destroyed = false;
    const probe = new EventEmitter() as ProbeWindow;
    probe.webContents = {
      executeJavaScript: vi.fn(() => new Promise(() => {})),
      stop: vi.fn(),
    };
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

it("probes a protected destination outside existing window header hooks and refuses automatic redirects", async () => {
  const headers = { "X-Proxy": "example" };
  const previous = desktop.currentSetup;
  desktop.currentSetup = { mode: "existing", serverUrl: ORIGIN, headers };
  try {
    expect(await probeDocument(TARGET)).toBeNull();
    expect(state.partitioned.fetch).toHaveBeenCalledWith(
      TARGET,
      expect.objectContaining({ headers, redirect: "manual", credentials: "omit" }),
    );
  } finally {
    desktop.currentSetup = previous;
  }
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
    state.readdirSync.mockReset();
    state.readdirSync.mockReturnValue([]);
    desktop.liveProbeWindows = 0;
    state.writeFile.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["https://app.example.com:8443", "https://other.example.com", "http://localhost:5173"])(
    "isolates another legacy origin while %s uses the default session",
    async (other) => {
      const events = Object.assign(new EventEmitter(), {
        isDestroyed: () => false,
        webContents: { session: state.defaultSession },
      });
      const win = events as unknown as BrowserWindow;
      const exists = state.existsSync;
      let isolated = false;
      state.existsSync = (file) =>
        String(file) === legacyFlagPath() ||
        (isolated && String(file).includes("isolated-partition-"));
      desktop.mainWindow = win;
      appWindowTargets.set(win, other);
      commitServerWindow(
        false,
        () => {},
        () => {},
      );
      try {
        const target = await resolveSessionForTarget(TARGET);
        expect(target).toMatchObject(isolatedChoice());
        expect(state.writeFile).not.toHaveBeenCalled();
        events.emit("closed");
        await expect(resolveSessionForTarget(TARGET)).resolves.toEqual(defaultChoice);
        await target.commitIsolation?.();
        expect(state.writeFile).toHaveBeenCalledWith(
          expect.stringContaining("isolated-partition-"),
          expect.any(String),
          "utf8",
        );
        isolated = true;
        await expect(resolveSessionForTarget(TARGET)).resolves.toEqual(isolatedChoice());
      } finally {
        events.emit("closed");
        state.existsSync = exists;
      }
    },
  );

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
    expect(probe.destroy).toHaveBeenCalledOnce();
    expect(desktop.liveProbeWindows).toBe(0);
    expect(state.writeFile).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    // Destroying the window aborts the navigation. That rejection must stay handled.
    state.load?.reject(new Error("ERR_ABORTED"));
    await vi.advanceTimersByTimeAsync(0);
  });

  it("keeps an isolated partition that already has cookies without opening a probe window", async () => {
    state.partitioned.cookies.get.mockResolvedValue([{ name: "session" }]);

    await expect(resolveSessionForTarget(TARGET)).resolves.toEqual(isolatedChoice());
    expect(state.probes).toHaveLength(0);
    expect(state.partitioned.cookies.get).toHaveBeenCalledWith({ url: ORIGIN });
    expect(state.fromPartition).toHaveBeenCalledOnce();
    expect(state.fromPartition).toHaveBeenCalledWith(serverPartition());
    expect(state.writeFile).toHaveBeenCalledOnce();
    expect(state.writeFile).toHaveBeenCalledWith(
      expect.stringContaining("isolated-partition-"),
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      "utf8",
    );
    expect(desktop.liveProbeWindows).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("re-checks isolated partition cookies on probe timeout if cookies arrive mid-probe", async () => {
    state.partitioned.cookies.get
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ name: "session" }]);
    const pending = resolveSessionForTarget(TARGET);
    const probe = await openProbe();

    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);

    await expect(pending).resolves.toEqual(isolatedChoice());
    expect(state.partitioned.cookies.get).toHaveBeenCalledTimes(2);
    expect(state.writeFile).not.toHaveBeenCalled();
    expect(probe.destroy).toHaveBeenCalledOnce();
    expect(desktop.liveProbeWindows).toBe(0);

    state.load?.reject(new Error("ERR_ABORTED"));
    await vi.advanceTimersByTimeAsync(0);
  });

  it("keeps an isolated partition that already has cookies when default cookies fail and the probe times out", async () => {
    state.defaultSession.cookies.get.mockRejectedValue(new Error("profile locked"));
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

  it("isolates a rejected navigation without calling stop during teardown", async () => {
    const pending = resolveSessionForTarget(TARGET);
    const probe = await openProbe();
    state.load?.reject(new Error("ERR_CONNECTION_REFUSED"));
    await vi.advanceTimersByTimeAsync(0);

    await expect(pending).resolves.toEqual(isolatedChoice());
    expect(state.partitioned.cookies.get).toHaveBeenCalledOnce();
    expect(state.partitioned.cookies.get).toHaveBeenCalledWith({ url: ORIGIN });
    expect(state.writeFile).not.toHaveBeenCalled();
    expect(probe.webContents.stop).not.toHaveBeenCalled();
    expect(probe.destroy).toHaveBeenCalledOnce();
    expect(desktop.liveProbeWindows).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("records the legacy flag when the probe finds persistent storage (and ignores sessionStorage)", async () => {
    const pending = resolveSessionForTarget(TARGET);
    const probe = await openProbe();
    probe.webContents.executeJavaScript.mockResolvedValueOnce(true);
    state.load?.resolve();
    await vi.advanceTimersByTimeAsync(0);

    await expect(pending).resolves.toEqual(defaultChoice);
    expect(probe.webContents.executeJavaScript).toHaveBeenCalledWith(
      expect.not.stringContaining("sessionStorage"),
    );
    expect(state.writeFile).toHaveBeenCalledOnce();
    expect(state.writeFile).toHaveBeenCalledWith(
      legacyFlagPath(),
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      "utf8",
    );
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
    expect(state.partitioned.cookies.get).toHaveBeenCalledOnce();
    expect(state.partitioned.cookies.get).toHaveBeenCalledWith({ url: ORIGIN });
    expect(state.writeFile).toHaveBeenCalledOnce();
    expect(state.writeFile).toHaveBeenCalledWith(
      expect.stringContaining("isolated-partition-"),
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      "utf8",
    );
    expect(probe.destroy).toHaveBeenCalledOnce();
    expect(desktop.liveProbeWindows).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("skips the hidden probe window on an already-partitioned install", async () => {
    state.readdirSync.mockReturnValue(["isolated-partition-persist_rakazo-other.flag"]);

    await expect(resolveSessionForTarget(TARGET)).resolves.toEqual(isolatedChoice());
    expect(state.probes).toHaveLength(0);
    expect(state.writeFile).toHaveBeenCalledOnce();
    expect(state.writeFile).toHaveBeenCalledWith(
      expect.stringContaining("isolated-partition-"),
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      "utf8",
    );
    expect(desktop.liveProbeWindows).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still probes when a legacy default-session flag exists alongside isolated partitions", async () => {
    state.readdirSync.mockReturnValue([
      "isolated-partition-persist_rakazo-other.flag",
      "legacy-default-persist_rakazo-old.flag",
    ]);
    const pending = resolveSessionForTarget(TARGET);
    const probe = await openProbe();
    probe.webContents.executeJavaScript.mockResolvedValueOnce(false);
    state.load?.resolve();
    await vi.advanceTimersByTimeAsync(0);

    await expect(pending).resolves.toEqual(isolatedChoice());
    expect(probe.destroy).toHaveBeenCalledOnce();
    expect(desktop.liveProbeWindows).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("app window theme color persistence", () => {
  it("skips saving background while setup forces dark mode and persists once restored", () => {
    state.writeFileSync.mockClear();
    const theme = {
      themeSource: "system" as const,
      shouldUseDarkColors: false,
    };
    startDesktopAppearance({}, theme);
    const setBackgroundColor = vi.fn();

    setSetupAppearance(true, theme);
    applyWindowThemeColor(
      { setBackgroundColor },
      "#0A0A0A",
      () => true,
      "https://app.example.com",
      theme,
    );
    expect(setBackgroundColor).toHaveBeenCalledWith("#0A0A0A");
    expect(state.writeFileSync).not.toHaveBeenCalled();

    setSetupAppearance(false, theme);
    applyWindowThemeColor(
      { setBackgroundColor },
      "#FFFFFF",
      () => false,
      "https://app.example.com",
      theme,
    );
    expect(state.writeFileSync).not.toHaveBeenCalled();

    applyWindowThemeColor(
      { setBackgroundColor },
      "#FFFFFF",
      () => true,
      "https://app.example.com",
      theme,
    );
    expect(state.writeFileSync).toHaveBeenCalledOnce();
    expect(state.writeFileSync.mock.calls[0]?.[1]).toBe(
      JSON.stringify({
        color: "#FFFFFF",
        systemUsesDarkColors: false,
        origin: "https://app.example.com",
      }),
    );
  });

  it("refreshes the window background when setup releases forced dark after an OS theme change", async () => {
    let source: "system" | "light" | "dark" = "system";
    let osDark = false;
    const theme = {
      get themeSource() {
        return source;
      },
      set themeSource(next: "system" | "light" | "dark") {
        source = next;
      },
      get shouldUseDarkColors() {
        return source === "dark" ? true : source === "light" ? false : osDark;
      },
    };
    startDesktopAppearance({}, theme);
    const setBackgroundColor = vi.fn();
    const fakeWin = {
      isDestroyed: () => false,
      setBackgroundColor,
    } as unknown as BrowserWindow;
    desktop.mainWindow = fakeWin;
    appWindowTargets.set(fakeWin, "https://app.example.com/chat");

    try {
      setSetupAppearance(true, theme);
      preparePendingAppearance("https://app.example.com/chat", theme);
      bindPendingAppearanceSender({});
      await commitPendingAppearance(theme);
      // OS switches to dark while setup is still forcing dark.
      osDark = true;

      setSetupAppearance(false, theme);
      refreshAppWindowBackground(theme);
      expect(setBackgroundColor).toHaveBeenCalledWith("#0A0A0A");
    } finally {
      desktop.mainWindow = null;
    }
  });

  it("keeps and saves a new server's live renderer background when closing setup after switching", async () => {
    const theme = { themeSource: "system" as const, shouldUseDarkColors: false };
    startDesktopAppearance({ "https://old.example.com": "light" }, theme);
    state.writeFileSync.mockClear();

    const setBackgroundColor = vi.fn();
    const switchedWin = {
      setBackgroundColor,
      isDestroyed: () => false,
    } as never;
    const sender = {};
    desktop.mainWindow = switchedWin;
    desktop.replacedAppWindow = null;
    appWindowTargets.set(switchedWin, "https://new.example.com/chat");
    try {
      setSetupAppearance(true, theme);
      preparePendingAppearance("https://new.example.com/chat", theme);
      bindPendingAppearanceSender(sender);
      await commitPendingAppearance(theme);
      const setHandler = createAppearanceHandler(undefined, theme);
      await setHandler({ sender }, "dark");

      // Renderer reports its theme color during switch while setup is still open.
      applyWindowThemeColor(switchedWin, "#141218", () => false, "https://new.example.com", theme);
      expect(state.writeFileSync).not.toHaveBeenCalled();

      setBackgroundColor.mockClear();
      setSetupAppearance(false, theme);
      refreshAppWindowBackground(theme);
      expect(setBackgroundColor).toHaveBeenCalledWith("#141218");
      expect(state.writeFileSync).toHaveBeenCalledOnce();
      expect(JSON.parse(String(state.writeFileSync.mock.calls[0]?.[1]))).toEqual({
        color: "#141218",
        systemUsesDarkColors: false,
        origin: "https://new.example.com",
      });
    } finally {
      desktop.mainWindow = null;
    }
  });

  it("discards a setup-forced dark renderer background when returning to a light system window", () => {
    const theme = { themeSource: "system" as const, shouldUseDarkColors: false };
    startDesktopAppearance({}, theme);
    const setBackgroundColor = vi.fn();
    const fakeWin = {
      setBackgroundColor,
      isDestroyed: () => false,
    } as never;
    desktop.mainWindow = fakeWin;
    desktop.replacedAppWindow = null;
    appWindowTargets.set(fakeWin, "https://app.example.com/chat");
    try {
      setSetupAppearance(true, theme);
      applyWindowThemeColor(fakeWin, "#0B0D12", () => true, "https://app.example.com", theme);

      setBackgroundColor.mockClear();
      setSetupAppearance(false, theme);
      refreshAppWindowBackground(theme);
      expect(setBackgroundColor).not.toHaveBeenCalledWith("#0B0D12");
      expect(setBackgroundColor).toHaveBeenCalledWith(systemWindowBackground(false));
    } finally {
      desktop.mainWindow = null;
    }
  });
});

describe("loadAppUrl", () => {
  it("rejects immediately when the renderer crashes while waiting for mount", async () => {
    const mountCheck = deferred<unknown>();
    let onCompletedHandler:
      | ((details: { webContentsId: number; resourceType: string; statusCode: number }) => void)
      | null = null;
    const contents = Object.assign(new EventEmitter(), {
      id: 42,
      session: {
        webRequest: {
          onCompleted: vi.fn((_filterOrNull: unknown, listener?: typeof onCompletedHandler) => {
            onCompletedHandler = typeof _filterOrNull === "function" ? null : (listener ?? null);
          }),
        },
      },
      loadURL: vi.fn(async () => {
        onCompletedHandler?.({ webContentsId: 42, resourceType: "mainFrame", statusCode: 200 });
      }),
      executeJavaScript: vi.fn(() => mountCheck.promise),
      isDestroyed: () => false,
      isCrashed: () => false,
    });

    const pending = loadAppUrl({ webContents: contents } as never, TARGET, true);
    await vi.waitFor(() => {
      expect(contents.executeJavaScript).toHaveBeenCalledTimes(1);
    });

    contents.emit("render-process-gone", {}, { reason: "oom", exitCode: 137 });

    await expect(pending).rejects.toThrow("Renderer stopped (oom).");
    expect(contents.listenerCount("render-process-gone")).toBe(0);
    mountCheck.resolve("pending");
  });
});
