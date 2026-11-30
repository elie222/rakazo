// @vitest-environment jsdom

import type { BrowserWindow, MenuItemConstructorOptions } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desktop } from "../desktop-state.js";
import { createLocaleHandler, startDesktopLocale } from "../i18n.js";
import type { IpcHandler } from "../ipc/ipc.js";
import { registerDesktopTrayQuickAsk } from "./tray-quick-ask.js";

const native = vi.hoisted(() => ({
  register: vi.fn<(accelerator: string, action: () => void) => boolean>(),
  unregister: vi.fn(),
  buildMenu: vi.fn((items: MenuItemConstructorOptions[]) => items),
  onQuit: vi.fn<(event: string, cleanup: () => void) => void>(),
  setBadgeCount: vi.fn(() => true),
  handleIpc: vi.fn<(channel: string, handler: IpcHandler<"desktop.badge.set">) => void>(),
  tray: {
    setTitle: vi.fn(),
    setToolTip: vi.fn(),
    setContextMenu: vi.fn(),
    on: vi.fn(),
    destroy: vi.fn(),
  },
}));

vi.mock("electron", () => ({
  app: {
    getAppPath: () => "/fake/desktop",
    name: "Rakazo",
    focus: vi.fn(),
    once: native.onQuit,
    setBadgeCount: native.setBadgeCount,
  },
  globalShortcut: { register: native.register, unregister: native.unregister },
  Menu: { buildFromTemplate: native.buildMenu },
  nativeImage: { createFromPath: () => ({ isEmpty: () => false }) },
  Tray: class {
    setTitle = native.tray.setTitle;
    setToolTip = native.tray.setToolTip;
    setContextMenu = native.tray.setContextMenu;
    on = native.tray.on;
    destroy = native.tray.destroy;
  },
}));
vi.mock("../ipc/ipc.js", () => ({ handleIpc: native.handleIpc }));

const currentPlatform = process.platform;

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(process, "platform", { value: "darwin" });
  native.register.mockReturnValue(true);
});

afterEach(() => {
  Object.defineProperty(process, "platform", { value: currentPlatform });
  desktop.mainWindow = null;
  desktop.setupWindow = null;
  desktop.quitting = false;
  document.body.replaceChildren();
});

function testWindow(executeJavaScript = vi.fn<(script: string) => Promise<unknown>>()) {
  const win = {
    isDestroyed: () => false,
    isMinimized: () => true,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    webContents: { isDestroyed: () => false, executeJavaScript },
  };
  return {
    ...win,
    browserWindow: win as unknown as BrowserWindow,
  };
}

function pressShortcut() {
  const [, action] = native.register.mock.calls[0]!;
  action();
}

describe("desktop tray quick ask", () => {
  it("preserves an early unread count and caps the macOS menu bar title", () => {
    const start = registerDesktopTrayQuickAsk(vi.fn());
    const [, reportBadge] = native.handleIpc.mock.calls[0]!;
    const event = { sender: { once: vi.fn() } } as never;
    reportBadge(event, 4);
    expect(native.tray.setTitle).not.toHaveBeenCalled();

    start();
    expect(native.tray.setTitle).toHaveBeenLastCalledWith("4");

    reportBadge(event, 120);
    expect(native.tray.setTitle).toHaveBeenLastCalledWith("99+");
    expect(native.setBadgeCount).toHaveBeenLastCalledWith(120);

    reportBadge(event, 0);
    expect(native.tray.setTitle).toHaveBeenLastCalledWith("");
  });

  it("focuses the composer when it mounts and coalesces repeated shortcut presses while waiting", async () => {
    const execute = vi.fn(async (script: string) => new Function(`return ${script}`)() as unknown);
    const appWindow = testWindow(execute);
    desktop.mainWindow = appWindow.browserWindow;
    registerDesktopTrayQuickAsk(vi.fn())();

    expect(native.register).toHaveBeenCalledWith(
      "CommandOrControl+Shift+Space",
      expect.any(Function),
    );
    pressShortcut();
    pressShortcut();
    expect(appWindow.focus).toHaveBeenCalled();
    expect(execute).toHaveBeenCalledOnce();

    const composer = document.createElement("textarea");
    composer.name = "chat-message";
    document.body.append(composer);
    await execute.mock.results[0]?.value;
    expect(document.activeElement).toBe(composer);
  });

  it("raises setup when setup and the app window are both open", () => {
    const appWindow = testWindow();
    const setupWindow = testWindow();
    desktop.mainWindow = appWindow.browserWindow;
    desktop.setupWindow = setupWindow.browserWindow;
    registerDesktopTrayQuickAsk(vi.fn())();

    pressShortcut();
    expect(setupWindow.focus).toHaveBeenCalledOnce();
    expect(appWindow.focus).not.toHaveBeenCalled();
  });

  it("reopens the app for Quick Ask after its last window closes", () => {
    const reopen = vi.fn();
    registerDesktopTrayQuickAsk(reopen)();

    pressShortcut();
    expect(reopen).toHaveBeenCalledWith(true);
  });

  it("ignores the shortcut while the app is quitting", () => {
    const reopen = vi.fn();
    registerDesktopTrayQuickAsk(reopen)();
    desktop.quitting = true;

    pressShortcut();
    expect(reopen).not.toHaveBeenCalled();
  });

  it("unregisters the shortcut and destroys the tray on quit", () => {
    registerDesktopTrayQuickAsk(vi.fn())();

    const [event, cleanup] = native.onQuit.mock.calls[0]!;
    expect(event).toBe("will-quit");
    cleanup();
    expect(native.unregister).toHaveBeenCalledWith("CommandOrControl+Shift+Space");
    expect(native.tray.destroy).toHaveBeenCalledOnce();
  });

  it("rebuilds the tray menu when the desktop locale changes", async () => {
    startDesktopLocale("en", "en-US");
    registerDesktopTrayQuickAsk(vi.fn())();
    native.tray.setContextMenu.mockClear();

    const setLocale = createLocaleHandler(async () => undefined, vi.fn());
    await setLocale({}, "fr");
    expect(native.tray.setContextMenu).toHaveBeenCalledOnce();

    const [, cleanup] = native.onQuit.mock.calls.at(-1)!;
    cleanup();
    startDesktopLocale("en", "en-US");
  });
});
