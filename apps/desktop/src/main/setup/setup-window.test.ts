import { EventEmitter } from "node:events";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { deferred } from "@rakazo/core/test-async";
import { BrowserWindow } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appWindowTargets, desktop } from "../desktop-state.js";
import type { IpcCaller } from "../ipc/ipc.js";
import { commitServerWindow, selectServerWindow } from "../windows/server-windows.js";
import { readSavedSetup, writeSetup } from "./setup-store.js";
import {
  isSetupSaveInProgress,
  leftBehindStopSettled,
  registerSetupIpc,
  serverWindowClosed,
  showSetupWindow,
  switchToSavedServer,
} from "./setup-window.js";

type Listener = (event: IpcCaller, ...args: unknown[]) => unknown;
const mocks = vi.hoisted(() => ({ invoke: new Map<string, Listener>() }));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, listener: Listener) => mocks.invoke.set(channel, listener),
    on: vi.fn(),
  },
  app: { quit: vi.fn(), isPackaged: true },
  BrowserWindow: vi.fn(),
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1200, height: 800 } }) },
  shell: { openExternal: vi.fn() },
}));
vi.mock("../system/monitoring.js", () => ({ reportDesktopError: vi.fn() }));
vi.mock("./setup-store.js", () => ({
  clearSetup: vi.fn(async () => undefined),
  readSavedSetup: vi.fn(async () => ({ setup: null, servers: [] })),
  writeSetup: vi.fn(async () => []),
}));

const SERVER = "https://rakazo.example";
const FAILURE = "Could not open that server. The server page did not become ready.";

function fakeWindow(url = "file:///resources/dist/setup.html") {
  const frame = { url };
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isCrashed: () => false,
    getURL: () => url,
  });
  return {
    isDestroyed: () => false,
    isFocused: () => false,
    reload: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    hide: vi.fn(),
    webContents,
    event: { sender: webContents, senderFrame: frame } as unknown as IpcCaller,
  };
}

let page: ReturnType<typeof fakeWindow>;
let opening: ReturnType<typeof deferred<boolean>>;
const settleLocalStack = vi.fn<() => Promise<void>>();
const applyPendingLinks = vi.fn();
const commitServerSession = vi.fn();
const stopStackLeftBehind = vi.fn();
const recoverFromCrashedSave = vi.fn<() => Promise<string>>();

beforeEach(() => {
  page = fakeWindow();
  opening = deferred<boolean>();
  settleLocalStack.mockReset().mockResolvedValue(undefined);
  applyPendingLinks.mockReset();
  stopStackLeftBehind.mockReset();
  commitServerSession.mockReset();
  recoverFromCrashedSave.mockReset();
  desktop.setupWindow = page as unknown as BrowserWindow;
  desktop.mainWindow = null;
  desktop.setupError = null;
  desktop.currentSetup = null;
  desktop.currentTargetUrl = null;
  registerSetupIpc({
    userDataDir: "unused",
    appOpener: { busy: () => false, pending: () => null, open: () => opening.promise },
    probeServer: async () => ({ ok: true }),
    reconcileServerWindows: selectServerWindow,
    syncHostComputerAccess: vi.fn(),
    commitPendingAppSwitch: vi.fn(),
    commitServerSession,
    abandonPendingAppSwitch: vi.fn(),
    recoverFromCrashedSave,
    stopStackLeftBehind,
    settleLocalStack,
    applyPendingLinks,
  } as unknown as Parameters<typeof registerSetupIpc>[0]);
});
afterEach(() => {
  desktop.setupWindow = null;
  desktop.setupError = null;
  desktop.mainWindow = null;
  desktop.currentTargetUrl = null;
});

it.each(["closed", "crashed"])(
  "restores startup when the running destination is %s during a switch",
  async (failure) => {
    const target = { mode: "existing", serverUrl: SERVER } as const;
    const other = { mode: "existing", serverUrl: "https://other.example" } as const;
    const events = Object.assign(new EventEmitter(), fakeWindow(), { isMinimized: () => false });
    const win = events as unknown as BrowserWindow;
    desktop.currentSetup = target;
    desktop.mainWindow = win;
    appWindowTargets.set(win, SERVER);
    commitServerWindow(
      false,
      () => {},
      () => {},
    );
    desktop.mainWindow = fakeWindow() as unknown as BrowserWindow;
    desktop.currentSetup = other;
    desktop.savedServers = [target];
    vi.mocked(writeSetup).mockClear();
    try {
      expect(await switchToSavedServer(target, true)).toEqual({ ok: true });
      expect(writeSetup).not.toHaveBeenCalled();
      expect(events.focus).toHaveBeenCalledOnce();
      expect(desktop.setupWindow).toBe(page);
      expect(await switchToSavedServer(target)).toEqual({ ok: true });
      expect(writeSetup).toHaveBeenCalledExactlyOnceWith("unused", target, [other]);
      expect(events.focus).toHaveBeenCalledTimes(2);
      expect(desktop.setupWindow).toBe(page);

      const startup = { mode: "existing", serverUrl: "https://startup.example" } as const;
      vi.mocked(readSavedSetup).mockResolvedValueOnce({ setup: startup, servers: [other, target] });
      vi.mocked(writeSetup).mockImplementationOnce(async () => {
        if (failure === "closed") {
          events.isDestroyed = () => true;
          events.emit("closed");
        } else events.webContents.emit("render-process-gone");
        return [other];
      });
      opening.resolve(false);
      expect(await switchToSavedServer(target)).toMatchObject({ ok: false });
      expect(writeSetup).toHaveBeenLastCalledWith("unused", startup, [other, target]);
    } finally {
      events.emit("closed");
      desktop.savedServers = [];
    }
  },
);

it("restores desktop actions to the focused server after a failed save with setup still open", async () => {
  const focused = Object.assign(new EventEmitter(), fakeWindow());
  const win = focused as unknown as BrowserWindow;
  desktop.mainWindow = win;
  desktop.currentSetup = { mode: "existing", serverUrl: SERVER };
  appWindowTargets.set(win, SERVER);
  commitServerWindow(
    false,
    () => {},
    () => {},
  );
  try {
    desktop.mainWindow = fakeWindow() as unknown as BrowserWindow;
    desktop.currentSetup = { mode: "existing", serverUrl: "https://other.example" };
    const save = switchToSavedServer({ mode: "existing", serverUrl: "https://third.example" });
    focused.isFocused = () => true;
    opening.resolve(false);
    await expect(save).resolves.toMatchObject({ ok: false });
    expect(desktop.setupWindow).toBe(page);
    expect(desktop.mainWindow).toBe(win);
    expect(desktop.currentSetup?.serverUrl).toBe(SERVER);
    expect(applyPendingLinks).toHaveBeenCalledOnce();
  } finally {
    focused.emit("closed");
    desktop.savedServers = [];
  }
});

it("leaves a local start alone when an unrelated remote window closes", () => {
  const previous = desktop.localStack;
  desktop.localStack = { ...previous, webUrl: () => "http://localhost:5173" };
  try {
    serverWindowClosed("existing", "https://remote.example");
    expect(stopStackLeftBehind).not.toHaveBeenCalled();
    serverWindowClosed("existing", "http://127.0.0.1:5173");
    expect(stopStackLeftBehind).toHaveBeenCalledOnce();
  } finally {
    desktop.localStack = previous;
  }
});

it("checks the selected stack before saving a local connection", async () => {
  const previousStack = desktop.localStack;
  const selected = deferred<void>();
  const serverUrl = "http://127.0.0.1:47000";
  const matchesDesiredStack = vi.fn().mockResolvedValue(false);
  settleLocalStack.mockImplementationOnce(async () => {
    await selected.promise;
    desktop.localStack = {
      webUrl: () => serverUrl,
      matchesDesiredStack,
      servesAddress: vi.fn(),
      state: vi.fn(),
      managedStackRunning: () => false,
      start: vi.fn(),
      stop: vi.fn(),
      abort: vi.fn(),
    };
  });

  try {
    const save = mocks.invoke.get("desktop.setup.save")?.(page.event, { mode: "new", serverUrl });
    expect(settleLocalStack).toHaveBeenCalledOnce();
    expect(matchesDesiredStack).not.toHaveBeenCalled();
    selected.resolve();
    await expect(save).resolves.toMatchObject({ ok: false });
    expect(matchesDesiredStack).toHaveBeenCalledOnce();
    expect(desktop.localStack.start).not.toHaveBeenCalled();
    const resume = switchToSavedServer({ mode: "new", serverUrl }, true);
    await expect(resume).resolves.toMatchObject({ ok: false });
    expect(desktop.localStack.start).toHaveBeenCalledOnce();
    expect(matchesDesiredStack).toHaveBeenCalledTimes(3);
  } finally {
    desktop.localStack = previousStack;
  }
});

describe("showSetupWindow", () => {
  it("reloads the open setup page to show a launch failure", () => {
    showSetupWindow("Could not reach the server.");
    expect(page.reload).toHaveBeenCalledOnce();
    expect(desktop.setupError).toBe("Could not reach the server.");
  });

  it("keeps the page and answers its pending save when the server fails to open", async () => {
    const save = mocks.invoke.get("desktop.setup.save")?.(page.event, {
      mode: "existing",
      serverUrl: SERVER,
      headers: { "X-Gate": "one" },
    });
    // The opener reports the failure through the setup window while the save waits.
    showSetupWindow(FAILURE);
    opening.resolve(false);

    await expect(save).resolves.toEqual({ ok: false, error: FAILURE });
    expect(page.reload).not.toHaveBeenCalled();
    expect(desktop.setupError).toBeNull();
  });

  it("reloads again once the save has finished", async () => {
    const save = mocks.invoke.get("desktop.setup.save")?.(page.event, {
      mode: "existing",
      serverUrl: SERVER,
      headers: {},
    });
    opening.resolve(false);
    await save;
    expect(applyPendingLinks).toHaveBeenCalledOnce();
    showSetupWindow("Could not reach the server.");
    expect(page.reload).toHaveBeenCalledOnce();
  });
});

describe("app readiness after setup", () => {
  function openSetup({ crashOnClose = false, owner = null as BrowserWindow | null } = {}) {
    let closed: (() => void) | undefined;
    let crashed = false;
    desktop.mainWindow =
      owner ??
      ({
        ...fakeWindow(),
        webContents: { once: vi.fn(), removeListener: vi.fn(), isCrashed: () => crashed },
      } as unknown as BrowserWindow);
    desktop.currentTargetUrl = SERVER;
    desktop.setupWindow = null;
    const setup = Object.assign(fakeWindow(), {
      once: (_event: "closed", listener: () => void) => {
        closed = listener;
      },
      destroy: () => {
        closed?.();
        crashed = crashOnClose;
      },
      loadFile: vi.fn().mockResolvedValue(undefined),
    });
    Object.assign(setup.webContents, { setWindowOpenHandler: vi.fn() });
    vi.mocked(BrowserWindow).mockImplementationOnce(function mockWindow() {
      return setup as unknown as BrowserWindow;
    });
    showSetupWindow();
    return {
      setup,
      close: setup.destroy,
      save: () =>
        mocks.invoke.get("desktop.setup.save")?.(setup.event, {
          mode: "existing",
          serverUrl: SERVER,
          headers: {},
        }),
    };
  }

  it("blocks navigation away from the local setup page", () => {
    const { setup } = openSetup();
    const samePage = vi.fn();
    const away = vi.fn();
    for (const event of ["will-navigate", "will-frame-navigate"] as const) {
      const listener = setup.webContents.listeners(event)[0] as
        | ((event: { preventDefault: () => void }, url: string) => void)
        | undefined;
      expect(listener, event).toBeTypeOf("function");
      listener?.(
        { preventDefault: samePage },
        pathToFileURL(path.join(import.meta.dirname, "setup.html")).href,
      );
      listener?.({ preventDefault: away }, "https://evil.example.test");
    }
    expect(samePage).not.toHaveBeenCalled();
    expect(away).toHaveBeenCalledTimes(2);
  });

  it("resumes a local start only when setup reopens from the window that started it", async () => {
    const previous = desktop.localStack;
    const running = deferred<ReturnType<typeof previous.state>>();
    desktop.localStack = {
      ...previous,
      start: () => running.promise,
      state: vi.fn(),
      webUrl: () => "http://localhost:5173",
    };
    const saved = { mode: "existing", serverUrl: SERVER } as const;
    desktop.currentSetup = saved;
    try {
      const first = openSetup();
      const owner = desktop.mainWindow;
      await mocks.invoke.get("desktop.setup.stack.start")?.(first.setup.event);
      first.close();
      const other = openSetup();
      expect(await mocks.invoke.get("desktop.setup.state")?.(other.setup.event)).toMatchObject({
        saved,
      });
      other.close();
      const reopened = openSetup({ owner });
      expect(await mocks.invoke.get("desktop.setup.state")?.(reopened.setup.event)).toMatchObject({
        saved: null,
      });
    } finally {
      running.resolve(desktop.localStack.state());
      desktop.localStack = previous;
    }
  });

  it("loads the opening server's settings even if focus changes before setup reads them", async () => {
    const previous = desktop.localStack;
    desktop.localStack = { ...previous, webUrl: () => "http://localhost:5173" };
    try {
      const saved = { mode: "existing", serverUrl: SERVER, headers: { "X-Proxy": "one" } } as const;
      desktop.currentSetup = saved;
      const { setup } = openSetup();
      desktop.currentSetup = { mode: "existing", serverUrl: "https://other.example" };
      expect(await mocks.invoke.get("desktop.setup.state")?.(setup.event)).toMatchObject({ saved });
    } finally {
      desktop.localStack = previous;
    }
  });

  it.each([true, false])(
    "keeps an unrelated setup draft and local start when switching saved servers (alongside %s)",
    async (alongside) => {
      const { setup } = openSetup();
      vi.mocked(writeSetup).mockClear();
      const result = switchToSavedServer(
        { mode: "existing", serverUrl: "https://other.example" },
        alongside,
      );
      opening.resolve(true);
      await expect(result).resolves.toEqual({ ok: true });
      expect(desktop.setupWindow).toBe(setup);
      expect(writeSetup).toHaveBeenCalledTimes(alongside ? 0 : 1);
      expect(applyPendingLinks).toHaveBeenCalledOnce();
      expect(stopStackLeftBehind).not.toHaveBeenCalled();
    },
  );

  it("checks for a local stack left behind when a loopback window closes during an alongside open", async () => {
    const previous = desktop.localStack;
    desktop.localStack = { ...previous, webUrl: () => "http://localhost:5173" };
    try {
      const { setup } = openSetup();
      const result = switchToSavedServer(
        { mode: "existing", serverUrl: "https://other.example" },
        true,
      );
      serverWindowClosed("existing", "http://127.0.0.1:5173");
      opening.resolve(true);
      await expect(result).resolves.toEqual({ ok: true });
      expect(desktop.setupWindow).toBe(setup);
      expect(stopStackLeftBehind).toHaveBeenCalledExactlyOnceWith("existing");
    } finally {
      desktop.localStack = previous;
    }
  });

  it("notifies after saving the server and closing setup", async () => {
    const { save } = openSetup();
    const result = save();
    expect(isSetupSaveInProgress()).toBe(true);
    opening.resolve(true);
    await expect(result).resolves.toEqual({ ok: true });
    expect(applyPendingLinks).toHaveBeenCalledOnce();
    expect(commitServerSession).toHaveBeenCalledWith(desktop.mainWindow);
    expect(desktop.setupWindow).toBeNull();
    expect(isSetupSaveInProgress()).toBe(false);
  });

  it("waits for the left-behind decision before starting the stack again", async () => {
    const deciding = deferred<void>();
    stopStackLeftBehind.mockReturnValue({ decided: deciding.promise, settled: deciding.promise });
    const result = openSetup().save();
    opening.resolve(true);
    await expect(result).resolves.toEqual({ ok: true });

    const previousStack = desktop.localStack;
    const start = vi.fn();
    desktop.localStack = { ...previousStack, start, state: vi.fn() };
    try {
      desktop.setupWindow = page as unknown as BrowserWindow;
      const starting = mocks.invoke.get("desktop.setup.stack.start")?.(page.event);
      expect(start).not.toHaveBeenCalled();
      deciding.resolve();
      await starting;
      expect(start).toHaveBeenCalledOnce();
    } finally {
      deciding.resolve();
      await leftBehindStopSettled();
      desktop.localStack = previousStack;
    }
  });

  it("waits through a pending switch and the stack stop it registers", async () => {
    const stopped = deferred<void>();
    stopStackLeftBehind.mockReturnValue({ decided: Promise.resolve(), settled: stopped.promise });
    const saving = openSetup().save();
    let quitReady = false;
    const quitting = leftBehindStopSettled()?.then(() => {
      quitReady = true;
    });
    try {
      expect(quitting).toBeDefined();
      opening.resolve(true);
      await expect(saving).resolves.toEqual({ ok: true });
      expect(quitReady).toBe(false);
    } finally {
      opening.resolve(false);
      stopped.resolve();
      await saving;
      await quitting;
    }
    expect(quitReady).toBe(true);
  });

  it("waits for a failed save before notifying when setup closed during the save", async () => {
    const { save, close } = openSetup();
    const result = save();
    close();
    expect(applyPendingLinks).not.toHaveBeenCalled();

    opening.resolve(false);
    await expect(result).resolves.toMatchObject({ ok: false });
    expect(applyPendingLinks).toHaveBeenCalledOnce();
  });

  it("restores the disk selection when the pending window closes during the write", async () => {
    const { save } = openSetup();
    const startup = { mode: "existing", serverUrl: "https://startup.example" } as const;
    const focused = { mode: "existing", serverUrl: "https://focused.example" } as const;
    desktop.currentSetup = focused;
    vi.mocked(readSavedSetup).mockResolvedValueOnce({ setup: startup, servers: [focused] });
    vi.mocked(writeSetup).mockImplementationOnce(async () => {
      desktop.mainWindow!.isDestroyed = () => true;
      desktop.mainWindow = null;
      return [focused];
    });
    const result = save();
    opening.resolve(true);
    await expect(result).resolves.toMatchObject({ ok: false });
    expect(commitServerSession).not.toHaveBeenCalled();
    expect(writeSetup).toHaveBeenLastCalledWith("unused", startup, [focused]);
  });

  it("keeps the session uncommitted when a renderer crash reopens setup", async () => {
    const { setup, save } = openSetup({ crashOnClose: true });
    recoverFromCrashedSave.mockImplementation(async () => {
      desktop.setupWindow = setup as unknown as BrowserWindow;
      return "Renderer stopped.";
    });
    const result = save();
    opening.resolve(true);
    await expect(result).resolves.toMatchObject({ ok: false });
    expect(commitServerSession).not.toHaveBeenCalled();
    expect(applyPendingLinks).toHaveBeenCalledOnce();
  });
});
