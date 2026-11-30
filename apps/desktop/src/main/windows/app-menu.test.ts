import type { DesktopLocalStackState } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import type { BrowserWindow, MenuItemConstructorOptions } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desktop } from "../desktop-state.js";
import { applicationMenuInstaller, installUpdate } from "./app-menu.js";

const mocks = vi.hoisted(() => ({
  template: [] as MenuItemConstructorOptions[],
  quit: vi.fn(),
  showMessageBox: vi.fn(),
  showSetupWindow: vi.fn(),
  leftBehindStopSettled: vi.fn<() => Promise<unknown> | null>(),
}));

vi.mock("electron", () => ({
  app: { name: "Rakazo", quit: mocks.quit },
  dialog: { showMessageBox: mocks.showMessageBox },
  Menu: {
    buildFromTemplate: (template: MenuItemConstructorOptions[]) => {
      mocks.template = template;
      return template;
    },
    setApplicationMenu: vi.fn(),
  },
}));

vi.mock("../i18n.js", () => ({ t: (text: string) => text, desktopLocale: () => "en" }));
vi.mock("../setup/setup-window.js", () => ({
  leftBehindStopSettled: mocks.leftBehindStopSettled,
  showSetupWindow: mocks.showSetupWindow,
}));
vi.mock("../system/monitoring.js", () => ({ reportDesktopError: vi.fn() }));
vi.mock("../updates/auto-update.js", () => ({ updaterSupport: () => ({ supported: true }) }));
vi.mock("./app-window.js", () => ({ remoteServerOrigin: () => null }));

function findEntry(
  match: (entry: MenuItemConstructorOptions) => boolean,
  items: readonly MenuItemConstructorOptions[] = mocks.template,
): MenuItemConstructorOptions | undefined {
  for (const entry of items) {
    if (match(entry)) return entry;
    if (Array.isArray(entry.submenu)) {
      const found = findEntry(match, entry.submenu);
      if (found) return found;
    }
  }
  return undefined;
}

const byId = (id: string) => findEntry((entry) => entry.id === id);
const byLabel = (label: string) => findEntry((entry) => entry.label === label);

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
  desktop.mainWindow = null;
  desktop.setupWindow = null;
  desktop.desktopUpdater = undefined as never;
  desktop.quitting = false;
  mocks.leftBehindStopSettled.mockReset();
  mocks.showMessageBox.mockReset();
});

describe("applicationMenuInstaller quit and stop bots", () => {
  const previousSetup = desktop.currentSetup;
  const previousHostComputer = desktop.hostComputer;
  const previousLocalStack = desktop.localStack;

  beforeEach(() => {
    mocks.template = [];
    mocks.quit.mockReset();
    mocks.showSetupWindow.mockReset();
    desktop.currentSetup = { mode: "new", serverUrl: "http://127.0.0.1:45173" };
  });

  afterEach(() => {
    desktop.currentSetup = previousSetup;
    desktop.hostComputer = previousHostComputer;
    desktop.localStack = previousLocalStack;
  });

  it("restores host computer access via syncHostComputerAccess when stopping fails", async () => {
    const activate = vi.fn();
    let enabled = true;
    activate.mockImplementation((value: boolean) => {
      enabled = value;
    });
    const failedState: DesktopLocalStackState = {
      phase: "failed",
      failedOperation: "stop",
      message: "Could not stop the local stack. Check that Docker is running, then try again.",
      output: [],
      layerBytes: {},
      layerTotals: {},
      imageTag: "v1.0.0",
    };
    desktop.hostComputer = {
      isEnabled: () => enabled,
      activate,
    } as unknown as typeof desktop.hostComputer;
    desktop.localStack = {
      managedStackRunning: () => true,
      stop: vi.fn(async () => failedState),
    } as unknown as typeof desktop.localStack;

    const syncHostComputerAccess = vi.fn(() => {
      desktop.hostComputer?.activate(desktop.currentSetup?.mode === "new");
    });
    const install = applicationMenuInstaller({
      revokeLocalComputerAccess: vi.fn(async () => undefined),
      syncHostComputerAccess,
      updaterEnvironment: { packaged: false, version: "1.0.0" },
    });
    install();

    const item = byId("quit-and-stop-bots");
    expect(item?.visible).toBe(true);
    item!.click?.(undefined as never, undefined as never, undefined as never);
    await flush();

    expect(activate).toHaveBeenNthCalledWith(1, false);
    expect(syncHostComputerAccess).toHaveBeenCalledOnce();
    expect(activate).toHaveBeenLastCalledWith(true);
    expect(mocks.showSetupWindow).toHaveBeenCalledWith(failedState.message, {
      quitAfterStop: true,
    });
    expect(mocks.quit).not.toHaveBeenCalled();
  });

  it("restores host computer access when stopping rejects", async () => {
    const activate = vi.fn();
    desktop.hostComputer = {
      isEnabled: () => true,
      activate,
    } as unknown as typeof desktop.hostComputer;
    desktop.localStack = {
      managedStackRunning: () => true,
      state: () => ({
        phase: "failed" as const,
        failedOperation: "stop" as const,
        message: "Could not stop the local stack. Check that Docker is running, then try again.",
        output: [],
        layerBytes: {},
        layerTotals: {},
        imageTag: "v1.0.0",
      }),
      stop: vi.fn(async () => {
        throw new Error("docker disappeared");
      }),
    } as unknown as typeof desktop.localStack;

    const syncHostComputerAccess = vi.fn(() => {
      desktop.hostComputer?.activate(desktop.currentSetup?.mode === "new");
    });
    const install = applicationMenuInstaller({
      revokeLocalComputerAccess: vi.fn(async () => undefined),
      syncHostComputerAccess,
      updaterEnvironment: { packaged: false, version: "1.0.0" },
    });
    install();

    byId("quit-and-stop-bots")!.click?.(undefined as never, undefined as never, undefined as never);
    await flush();

    expect(activate).toHaveBeenNthCalledWith(1, false);
    expect(syncHostComputerAccess).toHaveBeenCalledOnce();
    expect(activate).toHaveBeenLastCalledWith(true);
    expect(mocks.showSetupWindow).toHaveBeenCalledWith(
      "Could not stop the local stack. Check that Docker is running, then try again.",
      { quitAfterStop: true },
    );
    expect(mocks.quit).not.toHaveBeenCalled();
  });

  it("quits without re-enabling host computer access when stopping succeeds", async () => {
    const activate = vi.fn();
    desktop.hostComputer = {
      isEnabled: () => true,
      activate,
    } as unknown as typeof desktop.hostComputer;
    desktop.localStack = {
      managedStackRunning: () => true,
      stop: vi.fn(async () => ({
        phase: "idle",
        message: null,
        output: [],
        layerBytes: {},
        layerTotals: {},
        imageTag: "v1.0.0",
      })),
    } as unknown as typeof desktop.localStack;

    const syncHostComputerAccess = vi.fn();
    const install = applicationMenuInstaller({
      revokeLocalComputerAccess: vi.fn(async () => undefined),
      syncHostComputerAccess,
      updaterEnvironment: { packaged: false, version: "1.0.0" },
    });
    install();

    byId("quit-and-stop-bots")!.click?.(undefined as never, undefined as never, undefined as never);
    await flush();

    expect(activate).toHaveBeenCalledTimes(1);
    expect(activate).toHaveBeenCalledWith(false);
    expect(syncHostComputerAccess).not.toHaveBeenCalled();
    expect(mocks.showSetupWindow).not.toHaveBeenCalled();
    expect(mocks.quit).toHaveBeenCalledOnce();
  });
});

describe("the Settings menu item", () => {
  function choose(win: ReturnType<typeof windowStub>) {
    desktop.mainWindow = win as unknown as BrowserWindow;
    desktop.localStack = { managedStackRunning: () => false } as typeof desktop.localStack;
    applicationMenuInstaller({
      revokeLocalComputerAccess: async () => {},
      syncHostComputerAccess: () => {},
      updaterEnvironment: {} as never,
    })();
    byLabel("Settings…")!.click!(undefined as never, undefined, {} as never);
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
      syncHostComputerAccess: () => {},
      updaterEnvironment: {} as never,
    })();
    byLabel("Check for Updates…")!.click!(undefined as never, undefined, {} as never);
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

it("waits for a pending stack stop before installing an update", async () => {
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
  mocks.leftBehindStopSettled.mockReturnValue(stopped.promise);
  const installing = installUpdate();
  expect(install).not.toHaveBeenCalled();
  stopped.resolve();
  await installing;
  expect(install).toHaveBeenCalledOnce();
});
