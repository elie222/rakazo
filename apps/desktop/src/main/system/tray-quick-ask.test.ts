// @vitest-environment ctrl-dom

import { EventEmitter } from "node:events";
import type { BrowserWindow, MenuItemConstructorOptions } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desktop } from "../desktop-state.js";
import { createLocaleHandler, startDesktopLocale } from "../i18n.js";
import type { IpcHandler } from "../ipc/ipc.js";
import { registerDesktopTrayQuickAsk } from "./tray-quick-ask.js";

const native = vi.hoisted(() => ({
  buildMenu: vi.fn((items: MenuItemConstructorOptions[]) =>
    Object.assign(new EventEmitter(), {
      getMenuItemById: (id: string) => items.find((item) => item.id === id),
    }),
  ),
  onQuit: vi.fn<(event: string, cleanup: () => void) => void>(),
  setBadgeCount: vi.fn(() => true),
  handleIpc: vi.fn<(channel: string, handler: (...args: never[]) => unknown) => void>(),
  tray: {
    setTitle: vi.fn(),
    setToolTip: vi.fn(),
    setContextMenu: vi.fn(),
    destroy: vi.fn(),
    on: vi.fn<(event: string, listener: () => void) => void>(),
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
  Menu: { buildFromTemplate: native.buildMenu },
  nativeImage: { createFromPath: () => ({ isEmpty: () => false, resize: () => ({}) }) },
  Tray: class {
    setTitle = native.tray.setTitle;
    setToolTip = native.tray.setToolTip;
    setContextMenu = native.tray.setContextMenu;
    destroy = native.tray.destroy;
    on = native.tray.on;
  },
}));
vi.mock("../ipc/ipc.js", () => ({ handleIpc: native.handleIpc }));

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  desktop.mainWindow = null;
  desktop.currentTargetUrl = null;
  desktop.setupWindow = null;
  desktop.quitting = desktop.trayReady = false;
  document.body.replaceChildren();
});

function testWindow(executeJavaScript = vi.fn<(script: string) => Promise<unknown>>()) {
  const win = {
    isDestroyed: () => false,
    isMinimized: () => true,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    webContents: Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      executeJavaScript,
      send: vi.fn(),
      isLoadingMainFrame: vi.fn(() => false),
    }),
  };
  return {
    ...win,
    browserWindow: win as unknown as BrowserWindow,
  };
}

function menuItems() {
  return native.buildMenu.mock.lastCall![0];
}

function choose(label: string) {
  const click = menuItems().find((item) => item.label === label)?.click;
  expect(click).toBeDefined();
  click?.(null as never, undefined, {} as never);
}

function handler<Name extends "desktop.badge.set" | "desktop.tray.setRecentBots">(name: Name) {
  return native.handleIpc.mock.calls.find(([channel]) => channel === name)?.[1] as IpcHandler<Name>;
}

const bot = { id: "bot-1", name: "Design", unread: true };

function registerTray(reopen = vi.fn(), systemRelease = "25.0.0") {
  return registerDesktopTrayQuickAsk(reopen, { platform: "darwin", systemRelease }).startTray;
}

describe("desktop tray quick ask", () => {
  it("preserves an early unread count and caps the macOS menu bar title", () => {
    const start = registerTray();
    const reportBadge = handler("desktop.badge.set");
    const event = { sender: new EventEmitter() } as never;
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

  it("opens an unread recent bot and clears the menu only when main-frame navigation commits", () => {
    const window = testWindow();
    desktop.mainWindow = window.browserWindow;
    const start = registerTray();
    handler("desktop.tray.setRecentBots")({ sender: window.webContents } as never, [bot]);
    start();

    expect(
      menuItems()
        .map(({ label }) => label)
        .slice(0, 4),
    ).toEqual(["Recent Bots", "Design", undefined, "Quick Ask"]);
    expect(menuItems()[1]?.accessibilityLabel).toBe("Design, unread");
    expect(menuItems()[1]?.badge).toBeDefined();
    choose("Design");
    expect(window.focus).toHaveBeenCalledOnce();
    expect(window.webContents.send).toHaveBeenCalledWith("desktop.tray.openBot", "bot-1");

    window.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    window.webContents.emit("did-navigate-in-page");
    expect(menuItems().some(({ label }) => label === "Design")).toBe(true);
    window.webContents.emit("did-navigate");
    expect(menuItems().some(({ label }) => label === "Recent Bots")).toBe(false);
  });

  it("marks unread bots in the label on macOS versions without native menu badges", () => {
    const win = testWindow();
    desktop.mainWindow = win.browserWindow;
    registerTray(vi.fn(), "22.0.0")();
    handler("desktop.tray.setRecentBots")({ sender: win.webContents } as never, [bot]);
    expect(menuItems()[1]).toMatchObject({
      label: "● Design",
      accessibilityLabel: "Design, unread",
      badge: undefined,
    });
  });

  it("shows the focused window's recent bots even after a background update", () => {
    const tray = registerDesktopTrayQuickAsk(vi.fn(), {
      platform: "darwin",
      systemRelease: "25.0.0",
    });
    tray.startTray();
    const first = testWindow();
    const second = testWindow();
    desktop.mainWindow = first.browserWindow;
    const publish = handler("desktop.tray.setRecentBots");
    publish({ sender: first.webContents } as never, [bot]);
    publish({ sender: second.webContents } as never, [{ ...bot, name: "Writing" }]);
    expect(menuItems()[1]?.label).toBe("Design");
    desktop.mainWindow = second.browserWindow;
    const setup = testWindow();
    desktop.setupWindow = setup.browserWindow;
    tray.refreshMenu();
    choose("Writing");
    expect(setup.focus).not.toHaveBeenCalled();
    expect(second.focus).toHaveBeenCalledOnce();
    expect(second.webContents.send).toHaveBeenCalledWith("desktop.tray.openBot", bot.id);
  });

  it("removes recent bots when the last hidden server window expires", () => {
    const last = testWindow();
    desktop.mainWindow = last.browserWindow;
    registerTray()();
    handler("desktop.tray.setRecentBots")({ sender: last.webContents } as never, [bot]);
    expect(menuItems()[1]?.label).toBe("Design");
    desktop.mainWindow = null;
    last.webContents.emit("destroyed");
    expect(menuItems().some(({ label }) => label === "Design")).toBe(false);
  });

  it("ignores stale menu actions from a replaced window and keeps its replacement's rows", () => {
    registerTray()();
    const previous = testWindow();
    const next = testWindow();
    desktop.mainWindow = previous.browserWindow;
    const publish = handler("desktop.tray.setRecentBots");
    publish({ sender: previous.webContents } as never, [bot]);
    const staleAction = menuItems().find(({ label }) => label === "Design")?.click;

    desktop.mainWindow = next.browserWindow;
    publish({ sender: next.webContents } as never, [{ ...bot, name: "Writing" }]);
    previous.webContents.emit("destroyed");
    staleAction?.(null as never, undefined, {} as never);
    expect(next.webContents.send).not.toHaveBeenCalled();
    choose("Writing");
    expect(next.webContents.send).toHaveBeenCalledWith("desktop.tray.openBot", "bot-1");
  });

  it("opens Settings in the existing window or after reopening the app", () => {
    const reopen = vi.fn();
    const window = testWindow();
    desktop.mainWindow = window.browserWindow;
    registerTray(reopen)();
    choose("Settings…");
    expect(window.webContents.send).toHaveBeenCalledWith("desktop.settings.open");

    desktop.mainWindow = null;
    desktop.currentTargetUrl = "https://example.test";
    choose("Settings…");
    expect(reopen).toHaveBeenCalledWith(false, expect.any(Function));
    desktop.mainWindow = window.browserWindow;
    reopen.mock.calls[0]?.[1](window.browserWindow);
    expect(window.webContents.send).toHaveBeenCalledTimes(2);
  });

  it("delivers one Settings request after the main document finishes loading", () => {
    const window = testWindow();
    window.webContents.isLoadingMainFrame.mockReturnValue(true);
    desktop.mainWindow = window.browserWindow;
    registerTray()();

    choose("Settings…");
    choose("Settings…");
    expect(window.webContents.send).not.toHaveBeenCalled();
    window.webContents.emit("did-finish-load");
    expect(window.webContents.send.mock.calls).toEqual([["desktop.settings.open"]]);
  });

  it("disables Settings while server setup is open and reenables it after setup closes", () => {
    const window = testWindow();
    desktop.mainWindow = window.browserWindow;
    registerTray()();
    const menu = native.buildMenu.mock.results.at(-1)?.value;
    const settings = () => menuItems().find((item) => item.id === "tray-settings");

    desktop.setupWindow = testWindow().browserWindow;
    menu?.emit("menu-will-show");
    expect(settings()?.enabled).toBe(false);
    choose("Settings…");
    expect(window.webContents.send).not.toHaveBeenCalled();

    desktop.setupWindow = null;
    menu?.emit("menu-will-show");
    expect(settings()?.enabled).toBe(true);
  });

  it("does not show the macOS section or Settings in the Windows tray", () => {
    registerDesktopTrayQuickAsk(vi.fn(), { platform: "win32" }).startTray();
    handler("desktop.tray.setRecentBots")({ sender: testWindow().webContents } as never, [bot]);
    expect(menuItems().map(({ label }) => label)).toEqual([
      "Quick Ask",
      "Open Rakazo",
      undefined,
      "Quit Rakazo",
    ]);
  });

  it("opens the app when the Windows tray icon is clicked", () => {
    registerDesktopTrayQuickAsk(vi.fn(), { platform: "win32" }).startTray();
    const win = testWindow();
    desktop.mainWindow = win.browserWindow;
    native.tray.on.mock.calls.find(([event]) => event === "click")?.[1]();
    expect(win.restore).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
  });

  it("focuses the composer when it mounts and coalesces repeated Quick Ask actions while waiting", async () => {
    const execute = vi.fn(async (script: string) => new Function(`return ${script}`)() as unknown);
    const appWindow = testWindow(execute);
    desktop.mainWindow = appWindow.browserWindow;
    registerTray()();

    choose("Quick Ask");
    choose("Quick Ask");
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
    registerTray()();

    choose("Quick Ask");
    expect(setupWindow.focus).toHaveBeenCalledOnce();
    expect(appWindow.focus).not.toHaveBeenCalled();
  });

  it("reopens the app for Quick Ask after its last window closes", () => {
    const reopen = vi.fn();
    registerTray(reopen)();

    choose("Quick Ask");
    expect(reopen).toHaveBeenCalledWith(true);
  });

  it("ignores Quick Ask while the app is quitting", () => {
    const reopen = vi.fn();
    registerTray(reopen)();
    desktop.quitting = true;

    choose("Quick Ask");
    expect(reopen).not.toHaveBeenCalled();
  });

  it("destroys the tray on quit", () => {
    registerTray()();

    const [event, cleanup] = native.onQuit.mock.calls[0]!;
    expect(event).toBe("will-quit");
    cleanup();
    expect(native.tray.destroy).toHaveBeenCalledOnce();
  });

  it("rebuilds the tray menu when the desktop locale changes", async () => {
    startDesktopLocale("en", "en-US");
    registerTray()();
    native.tray.setContextMenu.mockClear();

    const setLocale = createLocaleHandler(async () => undefined, vi.fn());
    await setLocale({}, "fr");
    expect(native.tray.setContextMenu).toHaveBeenCalledOnce();

    const [, cleanup] = native.onQuit.mock.calls.at(-1)!;
    cleanup();
    startDesktopLocale("en", "en-US");
  });

  it("clears pending settings state when main-frame load fails so later clicks still work", () => {
    const window = testWindow();
    desktop.mainWindow = window.browserWindow;
    window.webContents.isLoadingMainFrame.mockReturnValue(true);
    registerTray()();

    choose("Settings…");
    window.webContents.emit(
      "did-fail-load",
      {},
      -105,
      "ERR_NAME_NOT_RESOLVED",
      "https://a.test",
      true,
    );
    expect(window.webContents.send).not.toHaveBeenCalled();

    // A subsequent unrelated load does not trigger the aborted settings open.
    window.webContents.emit("did-finish-load");
    expect(window.webContents.send).not.toHaveBeenCalled();

    // Clicking Settings again after recovery works normally.
    window.webContents.isLoadingMainFrame.mockReturnValue(false);
    choose("Settings…");
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith("desktop.settings.open");
  });
});
