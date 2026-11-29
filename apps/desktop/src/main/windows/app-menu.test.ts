import type { BrowserWindow, MenuItemConstructorOptions } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { desktop } from "../desktop-state.js";
import { applicationMenuInstaller } from "./app-menu.js";

const menu = vi.hoisted(() => ({ template: [] as MenuItemConstructorOptions[] }));
vi.mock("electron", () => ({
  app: { name: "Rakazo" },
  dialog: {},
  Menu: {
    buildFromTemplate: (template: MenuItemConstructorOptions[]) => {
      menu.template = template;
      return {};
    },
    setApplicationMenu: () => {},
  },
}));
vi.mock("../i18n.js", () => ({ t: (text: string) => text, desktopLocale: () => "en" }));
vi.mock("../setup/setup-window.js", () => ({ showSetupWindow: vi.fn() }));
vi.mock("../this-computer/stop-local-stack.js", () => ({
  quitAndStopBotsItem: () => ({ visible: false }),
}));
vi.mock("../updates/auto-update.js", () => ({ updaterSupport: () => ({ supported: false }) }));
vi.mock("./app-window.js", () => ({ remoteServerOrigin: () => null }));

function item(label: string, items = menu.template): MenuItemConstructorOptions | undefined {
  for (const entry of items) {
    if (entry.label === label) return entry;
    const found = Array.isArray(entry.submenu) ? item(label, entry.submenu) : undefined;
    if (found) return found;
  }
  return undefined;
}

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

describe("the Settings menu item", () => {
  function choose(win: ReturnType<typeof hiddenWindow>) {
    desktop.mainWindow = win as unknown as BrowserWindow;
    desktop.localStack = { managedStackRunning: () => false } as typeof desktop.localStack;
    applicationMenuInstaller({
      revokeLocalComputerAccess: async () => {},
      updaterEnvironment: {} as never,
    })();
    item("Settings…")!.click!(undefined as never, undefined, {} as never);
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
