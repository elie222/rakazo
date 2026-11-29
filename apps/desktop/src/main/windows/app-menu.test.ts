import type { DesktopLocalStackState } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import type { BrowserWindow, MenuItemConstructorOptions } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desktop } from "../desktop-state.js";
import { applicationMenuInstaller } from "./app-menu.js";

const mocks = vi.hoisted(() => ({
  template: [] as MenuItemConstructorOptions[],
  quit: vi.fn(),
  showSetupWindow: vi.fn(),
}));

vi.mock("electron", () => ({
  app: { name: "Rakazo", quit: mocks.quit },
  dialog: { showMessageBox: vi.fn() },
  Menu: {
    buildFromTemplate: (template: MenuItemConstructorOptions[]) => {
      mocks.template = template;
      return template;
    },
    setApplicationMenu: vi.fn(),
  },
}));

vi.mock("../i18n.js", () => ({ t: (text: string) => text, desktopLocale: () => "en" }));
vi.mock("../setup/setup-window.js", () => ({ showSetupWindow: mocks.showSetupWindow }));
vi.mock("../system/monitoring.js", () => ({ reportDesktopError: vi.fn() }));
vi.mock("../updates/auto-update.js", () => ({ updaterSupport: () => ({ supported: false }) }));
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

function hiddenWindow() {
  return {
    isDestroyed: () => false,
    isMinimized: () => false,
    show: vi.fn(),
    focus: vi.fn(),
    webContents: { send: vi.fn() },
  };
}

afterEach(() => {
  desktop.mainWindow = null;
  desktop.setupWindow = null;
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
  function choose(win: ReturnType<typeof hiddenWindow>) {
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
    const win = hiddenWindow();
    choose(win);
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.webContents.send).toHaveBeenCalledWith("desktop.settings.open");
  });

  it("leaves the app window behind an open setup window", () => {
    desktop.setupWindow = { isDestroyed: () => false } as unknown as BrowserWindow;
    const win = hiddenWindow();
    choose(win);
    expect(win.show).not.toHaveBeenCalled();
  });
});
