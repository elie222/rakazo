import { deferred, flush } from "@rakazo/core/test-async";
import type { BrowserWindow, MenuItem, MenuItemConstructorOptions } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { desktop } from "../desktop-state.js";
import { destroySetupWindow } from "../setup/setup-window.js";
import { applicationMenuInstaller, followUpdateState, installUpdate } from "./app-menu.js";
import { pageAppDeepLink, parseDeepLink } from "./deep-link.js";
import { openClosedPageServer, switchToListedServer } from "./server-switch.js";
import { macosTrafficLightPosition } from "./window-options.js";

const mocks = vi.hoisted(() => ({
  readSetup: vi.fn(),
  template: [] as MenuItemConstructorOptions[],
  menu: { items: [] as MenuItem[] },
  runRole: vi.fn(),
  showMessageBox: vi.fn(),
  leftBehindStopSettled: vi.fn<() => Promise<unknown> | null>(),
  switchToSavedServer: vi.fn(),
  pendingServerOpen: vi.fn<() => Promise<void> | null>(() => null),
}));
vi.mock("electron", () => ({
  app: { name: "Rakazo", getPath: () => "unused" },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: { showMessageBox: mocks.showMessageBox },
  Menu: {
    buildFromTemplate: (template: MenuItemConstructorOptions[]) => {
      // Like Electron, an item with a role ignores its click and runs the role.
      const build = (items: MenuItemConstructorOptions[]): MenuItem[] =>
        items.map(
          (entry) =>
            ({
              ...entry,
              click: entry.role
                ? (...args: unknown[]) => mocks.runRole(entry.role, ...args)
                : entry.click,
              submenu: Array.isArray(entry.submenu) ? { items: build(entry.submenu) } : undefined,
            }) as unknown as MenuItem,
        );
      mocks.template = template;
      mocks.menu = { items: build(template) };
      return mocks.menu;
    },
    setApplicationMenu: () => {},
  },
}));
vi.mock("../i18n.js", () => ({ t: (text: string) => text, desktopLocale: () => "en" }));
vi.mock("../setup/setup-store.js", () => ({ readSetup: mocks.readSetup }));
vi.mock("../setup/setup-window.js", () => ({
  leftBehindStopSettled: mocks.leftBehindStopSettled,
  destroySetupWindow: vi.fn(),
  isSetupSaveInProgress: () => false,
  showSetupWindow: vi.fn(),
  switchToSavedServer: mocks.switchToSavedServer,
  pendingServerOpen: mocks.pendingServerOpen,
}));
vi.mock("../this-computer/stop-local-stack.js", () => ({
  quitAndStopBotsItem: () => ({ visible: false }),
}));
vi.mock("../updates/auto-update.js", () => ({ updaterSupport: () => ({ supported: true }) }));

function item(label: string, items = mocks.template): MenuItemConstructorOptions | undefined {
  for (const entry of items) {
    if (entry.label === label) return entry;
    const found = Array.isArray(entry.submenu) ? item(label, entry.submenu) : undefined;
    if (found) return found;
  }
  return undefined;
}

function windowStub(options: { visible?: boolean; minimized?: boolean } = {}) {
  const { visible = false, minimized = false } = options;
  return {
    isDestroyed: () => false,
    isVisible: () => visible,
    isMinimized: () => minimized,
    show: vi.fn(),
    focus: vi.fn(),
    webContents: {
      send: vi.fn(),
      isDestroyed: () => false,
      isCrashed: () => false,
      executeJavaScript: (_script: string): Promise<string> => Promise.resolve("ready"),
    },
  };
}

afterEach(() => {
  desktop.currentSetup = null;
  desktop.currentTargetUrl = null;
  desktop.savedServers = [];
  desktop.mainWindow = null;
  desktop.setupWindow = null;
  desktop.desktopUpdater = undefined as never;
  desktop.quitting = false;
  mocks.leftBehindStopSettled.mockReset();
  mocks.showMessageBox.mockReset();
  mocks.switchToSavedServer.mockReset();
});

describe("the server menu", () => {
  const cloud = { mode: "existing" as const, serverUrl: "https://cloud.example.test" };
  const selfHosted = { mode: "existing" as const, serverUrl: "https://rakazo.example.test" };

  it("offers Point and Ask once the app has a target and setup is closed", () => {
    desktop.localStack = { managedStackRunning: () => false } as typeof desktop.localStack;
    const activatePointAsk = vi.fn();
    const rebuild = applicationMenuInstaller({
      activatePointAsk,
      isOpening: () => false,
      reopen: vi.fn(),
      revokeLocalComputerAccess: async () => {},
      updaterEnvironment: {} as never,
    });
    desktop.currentTargetUrl = cloud.serverUrl;
    desktop.setupWindow = windowStub() as unknown as BrowserWindow;
    rebuild();
    expect(item("Point and Ask")?.enabled).toBe(false);
    desktop.setupWindow = null;
    rebuild();
    expect(item("Point and Ask")?.enabled).toBe(true);
    item("Point and Ask")!.click!(undefined as never, undefined, {} as never);
    expect(activatePointAsk).toHaveBeenCalledOnce();
  });

  it("switches straight to a saved server and rebuilds to show the outcome", async () => {
    desktop.localStack = { managedStackRunning: () => false } as typeof desktop.localStack;
    desktop.currentSetup = cloud;
    desktop.savedServers = [selfHosted];
    mocks.switchToSavedServer.mockImplementation(async () => {
      desktop.currentSetup = selfHosted;
      desktop.savedServers = [cloud];
      return { ok: true };
    });
    applicationMenuInstaller({
      activatePointAsk: vi.fn(),
      isOpening: () => false,
      reopen: vi.fn(),
      revokeLocalComputerAccess: async () => {},
      updaterEnvironment: {} as never,
    })();
    expect(item("cloud.example.test")?.checked).toBe(true);
    item("rakazo.example.test")!.click!(undefined as never, undefined, {} as never);
    expect(mocks.switchToSavedServer).toHaveBeenCalledExactlyOnceWith(selfHosted, false);
    await vi.waitFor(() => expect(item("rakazo.example.test")?.checked).toBe(true));
    expect(item("cloud.example.test")?.checked).toBe(false);
  });

  it("reports a failed switch against the server picked, leaving the current one open", async () => {
    desktop.localStack = { managedStackRunning: () => false } as typeof desktop.localStack;
    desktop.currentSetup = cloud;
    desktop.savedServers = [selfHosted];
    mocks.switchToSavedServer.mockResolvedValue({
      ok: false,
      error: "Could not reach that address.",
    });
    mocks.showMessageBox.mockResolvedValue({ response: 0, checkboxChecked: false });
    applicationMenuInstaller({
      activatePointAsk: vi.fn(),
      isOpening: () => false,
      reopen: vi.fn(),
      revokeLocalComputerAccess: async () => {},
      updaterEnvironment: {} as never,
    })();
    item("rakazo.example.test")!.click!(undefined as never, undefined, {} as never);
    desktop.setupWindow = windowStub() as unknown as BrowserWindow;
    await vi.waitFor(() =>
      expect(mocks.showMessageBox).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "rakazo.example.test",
          detail: "Could not reach that address.",
        }),
      ),
    );
    expect(destroySetupWindow).not.toHaveBeenCalled();
    expect(item("cloud.example.test")?.checked).toBe(true);
  });
  it("opens a closed page server only after confirmation and only while saved", async () => {
    desktop.savedServers = [selfHosted];
    const link = parseDeepLink(pageAppDeepLink(selfHosted.serverUrl, "bot-1", "page-1"))!;
    mocks.showMessageBox.mockResolvedValueOnce({ response: 0 });
    await openClosedPageServer(link, vi.fn());
    expect(mocks.switchToSavedServer).not.toHaveBeenCalled();
    mocks.showMessageBox.mockImplementationOnce(async () => {
      desktop.savedServers = [];
      return { response: 1 };
    });
    await openClosedPageServer(link, vi.fn());
    expect(mocks.switchToSavedServer).not.toHaveBeenCalled();
    desktop.savedServers = [selfHosted];
    mocks.showMessageBox.mockResolvedValueOnce({ response: 1 });
    mocks.switchToSavedServer.mockResolvedValueOnce({ ok: true });
    const switching = deferred<void>();
    mocks.pendingServerOpen.mockReturnValueOnce(switching.promise);
    const opening = openClosedPageServer(link, vi.fn());
    await flush();
    expect(mocks.switchToSavedServer).not.toHaveBeenCalled();
    switching.resolve();
    await opening;
    expect(mocks.switchToSavedServer).toHaveBeenCalledExactlyOnceWith(selfHosted, true);
  });

  it.each(["current", "startup"])("reopens a closed managed page from %s setup", async (source) => {
    const local = { mode: "new", serverUrl: "http://127.0.0.1:45173" } as const;
    desktop.currentSetup = source === "current" ? local : cloud;
    if (source === "startup")
      mocks.readSetup.mockResolvedValueOnce(local).mockResolvedValueOnce(local);
    const link = parseDeepLink(pageAppDeepLink(local.serverUrl, "bot-1", "page-1"))!;
    mocks.showMessageBox.mockResolvedValueOnce({ response: 1 });
    mocks.switchToSavedServer.mockResolvedValueOnce({ ok: true });
    await openClosedPageServer(link, vi.fn());
    expect(mocks.switchToSavedServer).toHaveBeenCalledExactlyOnceWith(local, true);
  });

  it("refuses a page's switch to a server that is not saved", async () => {
    desktop.savedServers = [selfHosted];
    const rebuildMenu = vi.fn();
    await expect(
      switchToListedServer("https://attacker.example.test", rebuildMenu),
    ).rejects.toThrow();
    await expect(
      switchToListedServer("https://attacker.example.test", rebuildMenu, true),
    ).rejects.toThrow();
    await expect(switchToListedServer({ ...selfHosted }, rebuildMenu)).rejects.toThrow();
    expect(mocks.switchToSavedServer).not.toHaveBeenCalled();
    expect(rebuildMenu).not.toHaveBeenCalled();
  });
});

describe("the Settings menu item", () => {
  function choose(win: ReturnType<typeof windowStub>) {
    desktop.mainWindow = win as unknown as BrowserWindow;
    desktop.localStack = { managedStackRunning: () => false } as typeof desktop.localStack;
    applicationMenuInstaller({
      activatePointAsk: vi.fn(),
      isOpening: () => false,
      reopen: vi.fn(),
      revokeLocalComputerAccess: async () => {},
      updaterEnvironment: {} as never,
    })();
    item("Settings…")!.click!(undefined as never, undefined, {} as never);
  }

  it("brings a closed app window back before opening Settings in it", async () => {
    const win = windowStub();
    choose(win);
    expect(win.show).toHaveBeenCalledOnce();
    await flush();
    expect(win.webContents.send).toHaveBeenCalledWith("desktop.settings.open");
  });

  it("leaves the app window behind an open setup window", () => {
    desktop.setupWindow = { isDestroyed: () => false } as unknown as BrowserWindow;
    const win = windowStub();
    choose(win);
    expect(win.show).not.toHaveBeenCalled();
  });
});

describe("a menu command with the app window closed", () => {
  function install(isOpening = false) {
    const reopen = vi.fn<(focus: boolean, afterOpen?: (win: BrowserWindow) => void) => void>();
    desktop.localStack = { managedStackRunning: () => false } as typeof desktop.localStack;
    applicationMenuInstaller({
      activatePointAsk: vi.fn(),
      isOpening: () => isOpening,
      reopen,
      revokeLocalComputerAccess: async () => {},
      updaterEnvironment: {} as never,
    })();
    return reopen;
  }
  const choose = (label: string, focused?: unknown) =>
    item(label)!.click!(undefined as never, focused as never, {} as never);

  it("brings the hidden window back and runs the command once its page listens", async () => {
    const win = windowStub();
    const mounted = deferred<string>();
    win.webContents.executeJavaScript = () => mounted.promise;
    desktop.mainWindow = win as unknown as BrowserWindow;
    const reopen = install();
    choose("New…");
    expect(win.show).toHaveBeenCalledOnce();
    await flush();
    expect(win.webContents.send).not.toHaveBeenCalled();
    mounted.resolve("ready");
    await flush();
    expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith("desktop.menu.command", "new");
    expect(reopen).not.toHaveBeenCalled();
  });

  it("does nothing while setup has the screen", () => {
    const win = windowStub();
    const setup = windowStub({ visible: true });
    desktop.mainWindow = win as unknown as BrowserWindow;
    desktop.setupWindow = setup as unknown as BrowserWindow;
    const reopen = install();
    choose("New…", setup);
    choose("New…");
    expect(win.show).not.toHaveBeenCalled();
    expect(win.webContents.send).not.toHaveBeenCalled();
    desktop.mainWindow = null;
    choose("Settings…");
    expect(reopen).not.toHaveBeenCalled();
  });

  function mountingWindow() {
    const mounted = deferred<string>();
    const win = windowStub();
    win.webContents.executeJavaScript = () => mounted.promise;
    return { mounted, send: win.webContents.send, win: win as unknown as BrowserWindow };
  }

  it.each([
    ["New…", ["desktop.menu.command", "new"]],
    ["Settings…", ["desktop.settings.open"]],
  ])("opens a destroyed window again, then sends %s once its page is up", async (label, sent) => {
    const reopen = install();
    choose(label);
    expect(reopen).toHaveBeenCalledOnce();
    const { mounted, send, win } = mountingWindow();
    desktop.mainWindow = win;
    reopen.mock.calls[0]![1]!(win);
    await flush();
    expect(send).not.toHaveBeenCalled();
    mounted.resolve("ready");
    await vi.waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith(...sent));
  });

  it("waits for a window that is still opening, and drops the command if another replaced it", async () => {
    const { mounted, send, win } = mountingWindow();
    desktop.mainWindow = win;
    const reopen = install(true);
    choose("New…");
    expect(reopen).toHaveBeenCalledOnce();
    reopen.mock.calls[0]![1]!(win);
    desktop.mainWindow = windowStub() as unknown as BrowserWindow;
    mounted.resolve("ready");
    await flush();
    expect(send).not.toHaveBeenCalled();
  });

  it("only passes the command on when the app window has focus", () => {
    const win = windowStub({ visible: true });
    desktop.mainWindow = win as unknown as BrowserWindow;
    install();
    choose("New…", win);
    choose("New…", windowStub({ visible: true }));
    expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith("desktop.menu.command", "new");
    expect(win.show).not.toHaveBeenCalled();
  });
});

describe("the Check for Updates menu item", () => {
  const idleState = {
    phase: "idle" as const,
    currentVersion: "0.16.0",
    availableVersion: null,
    percent: null,
    message: null,
  };

  async function checkForUpdates() {
    desktop.localStack = { managedStackRunning: () => false } as typeof desktop.localStack;
    desktop.desktopUpdater = {
      state: () => idleState,
      check: vi.fn(async () => idleState),
    } as unknown as typeof desktop.desktopUpdater;
    mocks.showMessageBox.mockResolvedValue({ response: 0, checkboxChecked: false });
    applicationMenuInstaller({
      activatePointAsk: vi.fn(),
      isOpening: () => false,
      reopen: vi.fn(),
      revokeLocalComputerAccess: async () => {},
      updaterEnvironment: {} as never,
    })();
    item("Check for Updates…")!.click!(undefined as never, undefined, {} as never);
    await vi.waitFor(() => expect(mocks.showMessageBox).toHaveBeenCalledOnce());
    // Let runMenuUpdateCheck clear its in-flight guard before the next test.
    await flush();
  }

  it("shows a standalone alert when the app window is hidden after closing on macOS", async () => {
    desktop.mainWindow = windowStub({ visible: false }) as unknown as BrowserWindow;
    await checkForUpdates();
    expect(mocks.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "Rakazo is up to date." }),
    );
  });

  it("attaches the alert to an open setup window instead of the hidden app window", async () => {
    const setup = windowStub({ visible: true }) as unknown as BrowserWindow;
    desktop.setupWindow = setup;
    desktop.mainWindow = windowStub({ visible: false }) as unknown as BrowserWindow;
    await checkForUpdates();
    expect(mocks.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      setup,
      expect.objectContaining({ message: "Rakazo is up to date." }),
    );
  });

  it("shows a standalone alert when the app window is minimized", async () => {
    desktop.mainWindow = windowStub({
      visible: true,
      minimized: true,
    }) as unknown as BrowserWindow;
    await checkForUpdates();
    expect(mocks.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "Rakazo is up to date." }),
    );
  });

  it("attaches the alert to the visible app window", async () => {
    const main = windowStub({ visible: true }) as unknown as BrowserWindow;
    desktop.mainWindow = main;
    await checkForUpdates();
    expect(mocks.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      main,
      expect.objectContaining({ message: "Rakazo is up to date." }),
    );
  });
});

it("moves the macOS window buttons after every zoom item has zoomed", () => {
  vi.stubGlobal("process", { ...process, platform: "darwin" });
  desktop.localStack = { managedStackRunning: () => false } as typeof desktop.localStack;
  let zoom = 1;
  mocks.runRole.mockImplementation(() => {
    zoom += 0.5;
  });
  const setWindowButtonPosition = vi.fn();
  desktop.mainWindow = {
    ...windowStub(),
    isFullScreen: () => false,
    setWindowButtonPosition,
    webContents: { getZoomFactor: () => zoom },
  } as unknown as BrowserWindow;
  applicationMenuInstaller({
    activatePointAsk: vi.fn(),
    isOpening: () => false,
    reopen: vi.fn(),
    revokeLocalComputerAccess: async () => {},
    updaterEnvironment: {} as never,
  })();
  vi.unstubAllGlobals();

  const roles = ["resetZoom", "zoomIn", "zoomIn", "zoomOut"];
  const items = mocks.menu.items
    .flatMap((entry) => entry.submenu?.items ?? [])
    .filter((entry) => roles.includes(entry.role ?? ""));
  for (const entry of items) entry.click("event", "window", "page");
  expect(mocks.runRole.mock.calls).toEqual(roles.map((role) => [role, "event", "window", "page"]));
  expect(setWindowButtonPosition.mock.calls).toEqual(
    [1.5, 2, 2.5, 3].map((factor) => [macosTrafficLightPosition(factor)]),
  );
});

it("waits for a pending stack stop before installing an update", async () => {
  const stopped = deferred<void>();
  const ready = {
    phase: "ready",
    currentVersion: "0.16.0",
    availableVersion: "0.17.0",
    percent: null,
    message: null,
  } as const;
  const install = vi.fn(async () => ({ ...ready, phase: "installing" as const }));
  desktop.desktopUpdater = {
    state: () => ready,
    installedElsewhere: () => false,
    install,
  } as unknown as typeof desktop.desktopUpdater;
  mocks.leftBehindStopSettled.mockReturnValue(stopped.promise);
  const installing = installUpdate();
  expect(install).not.toHaveBeenCalled();
  stopped.resolve();
  await installing;
  expect(install).toHaveBeenCalledOnce();
  expect(desktop.quitting).toBe(true);
});

it("clears the download progress from a window that stops being the app window", () => {
  let publish = (_state: { phase: string; percent: number | null }) => {};
  desktop.desktopUpdater = {
    state: () => ({ phase: "idle" }),
    subscribe: (listener: typeof publish) => {
      publish = listener;
      return () => {};
    },
  } as unknown as typeof desktop.desktopUpdater;
  const progressWindow = () => ({ isDestroyed: () => false, setProgressBar: vi.fn() });
  const first = progressWindow();
  const second = progressWindow();
  followUpdateState(() => {});
  desktop.mainWindow = first as unknown as BrowserWindow;
  publish({ phase: "downloading", percent: 40 });
  desktop.mainWindow = second as unknown as BrowserWindow;
  publish({ phase: "downloading", percent: 60 });
  expect(first.setProgressBar).toHaveBeenLastCalledWith(-1);
  expect(second.setProgressBar).toHaveBeenLastCalledWith(0.6);
  publish({ phase: "installing", percent: 100 });
  expect(second.setProgressBar).toHaveBeenLastCalledWith(2);
});
