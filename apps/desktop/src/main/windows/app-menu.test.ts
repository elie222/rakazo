import { deferred, flush } from "@rakazo/core/test-async";
import type { BrowserWindow, MenuItemConstructorOptions } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { desktop } from "../desktop-state.js";
import { destroySetupWindow } from "../setup/setup-window.js";
import { applicationMenuInstaller, installUpdate } from "./app-menu.js";

const mocks = vi.hoisted(() => ({
  template: [] as MenuItemConstructorOptions[],
  showMessageBox: vi.fn(),
  leftBehindStopSettled: vi.fn<() => Promise<unknown> | null>(),
  switchToSavedServer: vi.fn(),
  trayPreferenceSaveSettled: vi.fn<() => Promise<void> | null>(),
}));
vi.mock("electron", () => ({
  app: { name: "Rakazo" },
  dialog: { showMessageBox: mocks.showMessageBox },
  Menu: {
    buildFromTemplate: (template: MenuItemConstructorOptions[]) => {
      mocks.template = template;
      return {};
    },
    setApplicationMenu: () => {},
  },
}));
vi.mock("../i18n.js", () => ({ t: (text: string) => text, desktopLocale: () => "en" }));
vi.mock("../setup/setup-window.js", () => ({
  leftBehindStopSettled: mocks.leftBehindStopSettled,
  destroySetupWindow: vi.fn(),
  isSetupSaveInProgress: () => false,
  showSetupWindow: vi.fn(),
  switchToSavedServer: mocks.switchToSavedServer,
}));
vi.mock("../this-computer/stop-local-stack.js", () => ({
  quitAndStopBotsItem: () => ({ visible: false }),
}));
vi.mock("../updates/auto-update.js", () => ({ updaterSupport: () => ({ supported: true }) }));
vi.mock("./app-window.js", () => ({ remoteServerOrigin: () => null }));
vi.mock("../system/tray-quick-ask.js", () => ({
  trayPreferenceSaveSettled: mocks.trayPreferenceSaveSettled,
}));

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
    webContents: { send: vi.fn() },
  };
}

afterEach(() => {
  desktop.currentSetup = null;
  desktop.savedServers = [];
  desktop.mainWindow = null;
  desktop.setupWindow = null;
  desktop.desktopUpdater = undefined as never;
  desktop.quitting = false;
  mocks.leftBehindStopSettled.mockReset();
  mocks.showMessageBox.mockReset();
  mocks.trayPreferenceSaveSettled.mockReset();
});

describe("the server menu", () => {
  const cloud = { mode: "existing" as const, serverUrl: "https://cloud.example.test" };
  const selfHosted = { mode: "existing" as const, serverUrl: "https://rakazo.example.test" };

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
      revokeLocalComputerAccess: async () => {},
      updaterEnvironment: {} as never,
    })();
    expect(item("cloud.example.test")?.checked).toBe(true);
    item("rakazo.example.test")!.click!(undefined as never, undefined, {} as never);
    expect(mocks.switchToSavedServer).toHaveBeenCalledExactlyOnceWith(selfHosted);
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
      revokeLocalComputerAccess: async () => {},
      updaterEnvironment: {} as never,
    })();
    item("rakazo.example.test")!.click!(undefined as never, undefined, {} as never);
    await vi.waitFor(() =>
      expect(mocks.showMessageBox).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "rakazo.example.test",
          detail: "Could not reach that address.",
        }),
      ),
    );
    expect(destroySetupWindow).toHaveBeenCalledOnce();
    expect(item("cloud.example.test")?.checked).toBe(true);
  });
});

describe("the Settings menu item", () => {
  function choose(win: ReturnType<typeof windowStub>) {
    desktop.mainWindow = win as unknown as BrowserWindow;
    desktop.localStack = { managedStackRunning: () => false } as typeof desktop.localStack;
    applicationMenuInstaller({
      revokeLocalComputerAccess: async () => {},
      updaterEnvironment: {} as never,
    })();
    item("Settings…")!.click!(undefined as never, undefined, {} as never);
  }

  it("brings a closed app window back before opening Settings in it", () => {
    const win = windowStub();
    choose(win);
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.webContents.send).toHaveBeenCalledWith("desktop.settings.open");
  });

  it("leaves the app window behind an open setup window", () => {
    desktop.setupWindow = { isDestroyed: () => false } as unknown as BrowserWindow;
    const win = windowStub();
    choose(win);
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

it.each(["stack stop", "tray preference"])(
  "waits for a pending %s before installing an update",
  async (pending) => {
    const stopped = deferred<void>();
    const ready = {
      phase: "ready",
      currentVersion: "0.16.0",
      availableVersion: "0.17.0",
      percent: null,
      message: null,
    } as const;
    const install = vi.fn(async () => ready);
    desktop.desktopUpdater = {
      state: () => ready,
      installedElsewhere: () => false,
      install,
    } as unknown as typeof desktop.desktopUpdater;
    if (pending === "stack stop") mocks.leftBehindStopSettled.mockReturnValue(stopped.promise);
    else mocks.trayPreferenceSaveSettled.mockReturnValue(stopped.promise);
    const installing = installUpdate();
    await flush();
    expect(install).not.toHaveBeenCalled();
    stopped.resolve();
    await installing;
    expect(install).toHaveBeenCalledOnce();
  },
);
