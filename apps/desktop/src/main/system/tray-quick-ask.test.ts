// @vitest-environment jsdom

import { EventEmitter } from "node:events";
import type * as os from "node:os";
import type { BrowserWindow, MenuItemConstructorOptions } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desktop } from "../desktop-state.js";
import { createLocaleHandler, startDesktopLocale } from "../i18n.js";
import type { IpcHandler } from "../ipc/ipc.js";
import { registerDesktopTrayQuickAsk } from "./tray-quick-ask.js";

const native = vi.hoisted(() => ({
  buildMenu: vi.fn((items: MenuItemConstructorOptions[]) => items),
  osRelease: vi.fn(() => "25.0.0"),
  onQuit: vi.fn<(event: string, cleanup: () => void) => void>(),
  setBadgeCount: vi.fn(() => true),
  handleIpc: vi.fn<(channel: string, handler: (...args: never[]) => unknown) => void>(),
  tray: {
    setTitle: vi.fn(),
    setToolTip: vi.fn(),
    setContextMenu: vi.fn(),
    destroy: vi.fn(),
  },
}));

vi.mock("node:os", async (original) => ({
  ...(await original<typeof os>()),
  release: native.osRelease,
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
  },
}));
vi.mock("../ipc/ipc.js", () => ({ handleIpc: native.handleIpc }));

const currentPlatform = process.platform;

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(process, "platform", { value: "darwin" });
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
    webContents: Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      executeJavaScript,
      send: vi.fn(),
      getURL: () => "https://example.test/app",
      isLoadingMainFrame: () => false,
      loadURL: vi.fn(async () => undefined),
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

describe("desktop tray quick ask", () => {
  it("preserves an early unread count and caps the macOS menu bar title", () => {
    const start = registerDesktopTrayQuickAsk(vi.fn());
    const reportBadge = handler("desktop.badge.set");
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

  it("opens an unread recent bot and removes private rows when the app window leaves", () => {
    const window = testWindow();
    desktop.mainWindow = window.browserWindow;
    const start = registerDesktopTrayQuickAsk(vi.fn());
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

    window.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
    expect(menuItems().some(({ label }) => label === "Design")).toBe(true);
    window.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    expect(menuItems().some(({ label }) => label === "Recent Bots")).toBe(false);
  });

  it("marks unread bots in the label on macOS versions without native menu badges", () => {
    native.osRelease.mockReturnValueOnce("22.0.0");
    registerDesktopTrayQuickAsk(vi.fn())();
    handler("desktop.tray.setRecentBots")({ sender: testWindow().webContents } as never, [bot]);
    expect(menuItems()[1]).toMatchObject({
      label: "● Design",
      accessibilityLabel: "Design, unread",
      badge: undefined,
    });
  });

  it("ignores stale menu actions from a replaced window and keeps its replacement's rows", () => {
    registerDesktopTrayQuickAsk(vi.fn())();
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

  it("opens settings in the warm window or on the configured server after reopening", () => {
    const reopen = vi.fn();
    registerDesktopTrayQuickAsk(reopen)();
    const window = testWindow();
    desktop.mainWindow = window.browserWindow;
    choose("Settings…");
    expect(window.webContents.send).toHaveBeenCalledWith("desktop.settings.open");

    desktop.mainWindow = null;
    desktop.currentTargetUrl = "https://example.test";
    try {
      choose("Settings…");
      expect(reopen).toHaveBeenCalledWith(false, expect.any(Function));
      reopen.mock.calls[0]?.[1](window.browserWindow);
      expect(window.webContents.loadURL).toHaveBeenCalledWith(
        "https://example.test/app?settings=general",
      );
    } finally {
      desktop.currentTargetUrl = null;
    }
  });

  it("does not show the macOS section or Settings in the Windows tray", () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    registerDesktopTrayQuickAsk(vi.fn())();
    handler("desktop.tray.setRecentBots")({ sender: testWindow().webContents } as never, [bot]);
    expect(menuItems().map(({ label }) => label)).toEqual([
      "Quick Ask",
      "Open Rakazo",
      undefined,
      "Quit Rakazo",
    ]);
  });

  it("focuses the composer when it mounts and coalesces repeated Quick Ask actions while waiting", async () => {
    const execute = vi.fn(async (script: string) => new Function(`return ${script}`)() as unknown);
    const appWindow = testWindow(execute);
    desktop.mainWindow = appWindow.browserWindow;
    registerDesktopTrayQuickAsk(vi.fn())();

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
    registerDesktopTrayQuickAsk(vi.fn())();

    choose("Quick Ask");
    expect(setupWindow.focus).toHaveBeenCalledOnce();
    expect(appWindow.focus).not.toHaveBeenCalled();
  });

  it("reopens the app for Quick Ask after its last window closes", () => {
    const reopen = vi.fn();
    registerDesktopTrayQuickAsk(reopen)();

    choose("Quick Ask");
    expect(reopen).toHaveBeenCalledWith(true);
  });

  it("ignores Quick Ask while the app is quitting", () => {
    const reopen = vi.fn();
    registerDesktopTrayQuickAsk(reopen)();
    desktop.quitting = true;

    choose("Quick Ask");
    expect(reopen).not.toHaveBeenCalled();
  });

  it("destroys the tray on quit", () => {
    registerDesktopTrayQuickAsk(vi.fn())();

    const [event, cleanup] = native.onQuit.mock.calls[0]!;
    expect(event).toBe("will-quit");
    cleanup();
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
