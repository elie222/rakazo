// @vitest-environment jsdom

import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { deferred } from "@rakazo/core/test-async";
import type { BrowserWindow, MenuItem, MenuItemConstructorOptions } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desktop } from "../desktop-state.js";
import { createLocaleHandler, startDesktopLocale } from "../i18n.js";
import type { IpcHandler } from "../ipc/ipc.js";
import { readCloseToTray } from "../setup/setup-store.js";
import { registerDesktopTrayQuickAsk, trayPreferenceSaveSettled } from "./tray-quick-ask.js";

const native = vi.hoisted(() => ({
  buildMenu: vi.fn((items: MenuItemConstructorOptions[]) =>
    Object.assign(new EventEmitter(), {
      getMenuItemById: (id: string) => items.find((item) => item.id === id),
    }),
  ),
  onQuit: vi.fn<(event: string, cleanup: () => void) => void>(),
  setBadgeCount: vi.fn(() => true),
  loadImage: vi.fn(),
  imageEmpty: vi.fn(() => false),
  resizeImage: vi.fn(),
  constructTray: vi.fn(),
  getPath: vi.fn<() => string>(),
  quit: vi.fn(),
  handleIpc: vi.fn<(channel: string, handler: (...args: never[]) => unknown) => void>(),
  tray: {
    on: vi.fn<(event: string, listener: () => void) => void>(),
    setTitle: vi.fn(),
    setToolTip: vi.fn(),
    setContextMenu: vi.fn(),
    destroy: vi.fn(),
  },
}));

vi.mock("electron", () => ({
  app: {
    getAppPath: () => "/fake/desktop",
    getPath: native.getPath,
    name: "Rakazo",
    focus: vi.fn(),
    quit: native.quit,
    once: native.onQuit,
    setBadgeCount: native.setBadgeCount,
  },
  Menu: { buildFromTemplate: native.buildMenu },
  nativeImage: { createFromPath: native.loadImage },
  Tray: class {
    constructor() {
      native.constructTray();
    }
    setTitle = native.tray.setTitle;
    on = native.tray.on;
    setToolTip = native.tray.setToolTip;
    setContextMenu = native.tray.setContextMenu;
    destroy = native.tray.destroy;
  },
}));
vi.mock("../ipc/ipc.js", () => ({ handleIpc: native.handleIpc }));

const currentPlatform = process.platform;
const rename = fs.rename;
let userData: string;
let writes: boolean[];
type HeldWrite = {
  entered: Promise<void>;
  enter: () => void;
  release: (error: Error | undefined) => void;
  result: Promise<Error | undefined>;
  claimed: boolean;
};
let heldWrites: HeldWrite[];

function holdWrite(): HeldWrite {
  const entered = deferred<void>();
  const released = deferred<Error | undefined>();
  const held = {
    entered: entered.promise,
    enter: entered.resolve,
    release: released.resolve,
    result: released.promise,
    claimed: false,
  };
  heldWrites.push(held);
  return held;
}

beforeEach(async () => {
  userData = await fs.mkdtemp(path.join(tmpdir(), "rakazo-tray-"));
  writes = [];
  heldWrites = [];
  vi.clearAllMocks();
  native.getPath.mockReturnValue(userData);
  vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
    expect(to).toBe(path.join(userData, "close-to-tray.txt"));
    const contents = await fs.readFile(from, "utf8");
    expect(["false\n", "true\n"]).toContain(contents);
    writes.push(contents === "true\n");
    const held = heldWrites.find((pending) => !pending.claimed);
    if (held) {
      held.claimed = true;
      // Signal after the real writer has flushed its temporary file.
      held.enter();
      const error = await held.result;
      if (error) throw error;
    }
    await rename(from, to);
  });
  syncBuiltinESMExports();
  native.loadImage.mockReset().mockReturnValue({
    isEmpty: native.imageEmpty,
    resize: native.resizeImage,
  });
  native.imageEmpty.mockReset().mockReturnValue(false);
  native.resizeImage.mockReset().mockReturnValue({});
  native.constructTray.mockReset();
  native.buildMenu.mockReset().mockImplementation((items) =>
    Object.assign(new EventEmitter(), {
      getMenuItemById: (id: string) => items.find((item) => item.id === id),
    }),
  );
  native.tray.setContextMenu.mockReset();
  native.tray.destroy.mockReset();
  desktop.closeToTray = true;
  startDesktopLocale("en", "en-US");
  Object.defineProperty(process, "platform", { value: "darwin" });
});

afterEach(async () => {
  try {
    for (const held of heldWrites) held.release(undefined);
    await trayPreferenceSaveSettled();
    for (const [, cleanup] of native.onQuit.mock.calls) cleanup();
  } finally {
    Object.defineProperty(process, "platform", { value: currentPlatform });
    desktop.mainWindow = null;
    desktop.currentTargetUrl = null;
    desktop.setupWindow = null;
    desktop.quitting = false;
    desktop.trayAvailable = false;
    desktop.closeToTray = true;
    document.body.replaceChildren();
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    await fs.rm(userData, { recursive: true, force: true });
  }
});

function testWindow(executeJavaScript = vi.fn<(script: string) => Promise<unknown>>()) {
  const win = {
    isDestroyed: () => false,
    isMinimized: () => true,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    hide: vi.fn(),
    close: vi.fn(),
    destroy: vi.fn(),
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
  return registerDesktopTrayQuickAsk(reopen, { platform: "darwin", systemRelease });
}

function closeToTrayItem() {
  return native.buildMenu.mock.lastCall![0].find((item) => item.type === "checkbox");
}

function toggleCloseToTray(checked: boolean) {
  const item = closeToTrayItem();
  expect(item).toBeDefined();
  item!.checked = checked;
  item!.click!(item as unknown as MenuItem, undefined, {} as never);
}

describe("close-to-tray checkbox", () => {
  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "win32" });
  });

  it.each([true, false])("starts checked=%s from the saved preference", (enabled) => {
    desktop.closeToTray = enabled;
    registerDesktopTrayQuickAsk(vi.fn())();
    expect(closeToTrayItem()).toMatchObject({ label: "Close to tray", checked: enabled });
  });

  it.each(["darwin", "linux"])("does not appear on %s", (platform) => {
    Object.defineProperty(process, "platform", { value: platform });
    registerDesktopTrayQuickAsk(vi.fn())();
    expect(closeToTrayItem()).toBeUndefined();
  });

  it("updates memory immediately and persists without window or app lifecycle actions", async () => {
    const win = testWindow();
    desktop.mainWindow = win.browserWindow;
    const reopen = vi.fn();
    registerDesktopTrayQuickAsk(reopen)();
    toggleCloseToTray(false);
    expect(desktop.closeToTray).toBe(false);
    await trayPreferenceSaveSettled();
    expect(writes).toEqual([false]);
    expect(await readCloseToTray(userData)).toBe(false);
    expect(win.restore).not.toHaveBeenCalled();
    expect(win.show).not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();
    expect(win.hide).not.toHaveBeenCalled();
    expect(win.close).not.toHaveBeenCalled();
    expect(win.destroy).not.toHaveBeenCalled();
    expect(native.tray.destroy).not.toHaveBeenCalled();
    expect(native.quit).not.toHaveBeenCalled();
    expect(reopen).not.toHaveBeenCalled();
  });

  it("serializes rapid toggles while preserving the latest selection", async () => {
    const first = holdWrite();
    const mkdir = vi.spyOn(fs, "mkdir");
    syncBuiltinESMExports();
    registerDesktopTrayQuickAsk(vi.fn())();
    toggleCloseToTray(false);
    toggleCloseToTray(true);
    await first.entered;
    expect(mkdir).toHaveBeenCalledExactlyOnceWith(userData, { recursive: true });
    expect(writes).toEqual([false]);
    expect(desktop.closeToTray).toBe(true);
    first.release(undefined);
    await trayPreferenceSaveSettled();
    expect(mkdir).toHaveBeenCalledTimes(2);
    expect(writes).toEqual([false, true]);
    expect(await readCloseToTray(userData)).toBe(true);
    expect(closeToTrayItem()?.checked).toBe(true);
  });

  it("restores the last successful save after the latest failure and allows another save", async () => {
    registerDesktopTrayQuickAsk(vi.fn())();
    toggleCloseToTray(false);
    await trayPreferenceSaveSettled();
    expect(await readCloseToTray(userData)).toBe(false);
    const failed = holdWrite();
    toggleCloseToTray(true);
    await failed.entered;
    failed.release(new Error("disk full"));
    await trayPreferenceSaveSettled();
    expect(desktop.closeToTray).toBe(false);
    expect(closeToTrayItem()?.checked).toBe(false);
    expect(await readCloseToTray(userData)).toBe(false);
    toggleCloseToTray(true);
    await trayPreferenceSaveSettled();
    expect(desktop.closeToTray).toBe(true);
    expect(closeToTrayItem()?.checked).toBe(true);
    expect(writes).toEqual([false, true, true]);
    expect(await readCloseToTray(userData)).toBe(true);
  });

  it("does not let an older failed write overwrite a newer selection", async () => {
    const first = holdWrite();
    const second = holdWrite();
    registerDesktopTrayQuickAsk(vi.fn())();
    toggleCloseToTray(false);
    toggleCloseToTray(true);
    toggleCloseToTray(false);
    await first.entered;
    first.release(new Error("first write failed"));
    await second.entered;
    expect(desktop.closeToTray).toBe(false);
    expect(closeToTrayItem()?.checked).toBe(false);
    second.release(undefined);
    await trayPreferenceSaveSettled();
    expect(writes).toEqual([false, true, false]);
    expect(await readCloseToTray(userData)).toBe(false);
  });

  it("preserves the current preference across unread and locale menu rebuilds", async () => {
    registerDesktopTrayQuickAsk(vi.fn())();
    toggleCloseToTray(false);
    const reportBadge = handler("desktop.badge.set");
    reportBadge({ sender: { once: vi.fn() } } as never, 3);
    expect(closeToTrayItem()?.checked).toBe(false);
    expect(native.buildMenu.mock.lastCall![0][0]?.label).toBe("3 unread chats");
    await createLocaleHandler(async () => undefined, vi.fn())({}, "fr");
    expect(closeToTrayItem()).toMatchObject({
      label: "Réduire dans la zone de notification",
      checked: false,
    });
    await trayPreferenceSaveSettled();
    expect(await readCloseToTray(userData)).toBe(false);
  });

  it.each([false, true])(
    "keeps a shutdown wait pending until the save settles (fails=%s)",
    async (fails) => {
      const saved = holdWrite();
      registerDesktopTrayQuickAsk(vi.fn())();
      expect(trayPreferenceSaveSettled()).toBeNull();
      toggleCloseToTray(false);
      desktop.quitting = true;
      let settled = false;
      const waiting = trayPreferenceSaveSettled()!.then(() => {
        settled = true;
      });
      await saved.entered;
      expect(settled).toBe(false);
      toggleCloseToTray(true);
      expect(desktop.closeToTray).toBe(false);
      expect(closeToTrayItem()?.checked).toBe(false);
      saved.release(fails ? new Error("save failed during quit") : undefined);
      await waiting;
      expect(trayPreferenceSaveSettled()).toBeNull();
      expect(writes).toEqual([false]);
      expect(desktop.closeToTray).toBe(fails);
      expect(await readCloseToTray(userData)).toBe(fails);
    },
  );
});

describe("desktop tray quick ask", () => {
  it("restores and focuses the main window when the Windows tray is clicked", () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    const win = testWindow();
    desktop.mainWindow = win.browserWindow;
    const reopen = vi.fn();
    registerDesktopTrayQuickAsk(reopen)();
    const click = native.tray.on.mock.calls.find(([event]) => event === "click")?.[1];
    expect(click).toBeDefined();
    click!();
    expect(win.restore).toHaveBeenCalledOnce();
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
    expect(reopen).not.toHaveBeenCalled();
    desktop.quitting = true;
    click!();
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
    expect(reopen).not.toHaveBeenCalled();
  });

  it.each(["darwin", "linux"])("does not register a tray click handler on %s", (platform) => {
    Object.defineProperty(process, "platform", { value: platform });
    registerDesktopTrayQuickAsk(vi.fn())();
    expect(native.tray.on).not.toHaveBeenCalled();
  });

  it("is unavailable before the tray starts", () => {
    expect(desktop.trayAvailable).toBe(false);
    registerDesktopTrayQuickAsk(vi.fn());
    expect(desktop.trayAvailable).toBe(false);
  });

  it.each(["darwin", "win32"])("becomes available after initial menu setup on %s", (platform) => {
    Object.defineProperty(process, "platform", { value: platform });
    native.tray.setContextMenu.mockImplementationOnce(() => {
      expect(desktop.trayAvailable).toBe(false);
    });
    registerDesktopTrayQuickAsk(vi.fn())();
    expect(native.tray.setContextMenu).toHaveBeenCalledOnce();
    expect(desktop.trayAvailable).toBe(true);
  });

  it("stays unavailable for an empty or invalid tray image", () => {
    native.imageEmpty.mockReturnValue(true);
    registerDesktopTrayQuickAsk(vi.fn())();
    expect(desktop.trayAvailable).toBe(false);
    expect(native.constructTray).not.toHaveBeenCalled();
  });

  it.each(["loadImage", "imageEmpty", "constructTray", "buildMenu", "setContextMenu"] as const)(
    "clears early recent-bot ownership when %s fails",
    (operation) => {
      const window = testWindow();
      const start = registerTray();
      handler("desktop.tray.setRecentBots")({ sender: window.webContents } as never, [bot]);
      expect(window.webContents.listenerCount("did-navigate")).toBe(1);
      if (operation === "imageEmpty") native.imageEmpty.mockReturnValue(true);
      else {
        const boundary =
          operation === "setContextMenu" ? native.tray.setContextMenu : native[operation];
        boundary.mockImplementationOnce(() => {
          throw new Error("tray initialization failed");
        });
      }
      start();
      expect(desktop.trayAvailable).toBe(false);
      for (const event of ["did-navigate", "render-process-gone", "destroyed"])
        expect(window.webContents.listenerCount(event)).toBe(0);
    },
  );

  it("stays unavailable if loading the tray image throws", () => {
    native.loadImage.mockImplementationOnce(() => {
      throw new Error("image loading failed");
    });
    registerDesktopTrayQuickAsk(vi.fn())();
    expect(desktop.trayAvailable).toBe(false);
    expect(native.constructTray).not.toHaveBeenCalled();
  });

  it("stays unavailable if Tray construction fails", () => {
    native.constructTray.mockImplementationOnce(() => {
      throw new Error("Tray construction failed");
    });
    registerDesktopTrayQuickAsk(vi.fn())();
    expect(desktop.trayAvailable).toBe(false);
    expect(native.tray.destroy).not.toHaveBeenCalled();
  });

  it.each(["buildMenu", "setContextMenu"] as const)(
    "cleans up and stays unavailable if initial %s fails",
    (operation) => {
      const mock = operation === "buildMenu" ? native.buildMenu : native.tray.setContextMenu;
      mock.mockImplementationOnce(() => {
        throw new Error("menu setup failed");
      });
      registerDesktopTrayQuickAsk(vi.fn())();
      expect(desktop.trayAvailable).toBe(false);
      expect(native.tray.destroy).toHaveBeenCalledOnce();
    },
  );

  it("resets availability even if tray destruction fails", () => {
    registerDesktopTrayQuickAsk(vi.fn())();
    expect(desktop.trayAvailable).toBe(true);
    native.tray.destroy.mockImplementationOnce(() => {
      throw new Error("tray destruction failed");
    });
    const [, cleanup] = native.onQuit.mock.calls[0]!;
    expect(cleanup).toThrow("tray destruction failed");
    expect(desktop.trayAvailable).toBe(false);
  });

  it("does not start a tray while quitting", () => {
    desktop.quitting = true;
    registerDesktopTrayQuickAsk(vi.fn())();
    expect(desktop.trayAvailable).toBe(false);
    expect(native.loadImage).not.toHaveBeenCalled();
    expect(native.constructTray).not.toHaveBeenCalled();
  });

  it("preserves an early unread count and caps the macOS menu bar title", () => {
    const start = registerTray();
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
    registerTray(vi.fn(), "22.0.0")();
    handler("desktop.tray.setRecentBots")({ sender: testWindow().webContents } as never, [bot]);
    expect(menuItems()[1]).toMatchObject({
      label: "● Design",
      accessibilityLabel: "Design, unread",
      badge: undefined,
    });
  });

  it.each([false, true])(
    "clears recent-bot ownership on quit when tray destruction fails=%s",
    (fails) => {
      const window = testWindow();
      registerTray()();
      handler("desktop.tray.setRecentBots")({ sender: window.webContents } as never, [bot]);
      for (const event of ["did-navigate", "render-process-gone", "destroyed"])
        expect(window.webContents.listenerCount(event)).toBe(1);
      if (fails)
        native.tray.destroy.mockImplementationOnce(() => {
          throw new Error("tray destruction failed");
        });
      const [, cleanup] = native.onQuit.mock.calls[0]!;
      if (fails) expect(cleanup).toThrow("tray destruction failed");
      else cleanup();
      expect(desktop.trayAvailable).toBe(false);
      for (const event of ["did-navigate", "render-process-gone", "destroyed"])
        expect(window.webContents.listenerCount(event)).toBe(0);
    },
  );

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
    registerDesktopTrayQuickAsk(vi.fn(), { platform: "win32" })();
    handler("desktop.tray.setRecentBots")({ sender: testWindow().webContents } as never, [bot]);
    expect(menuItems().map(({ label }) => label)).toEqual([
      "Quick Ask",
      "Open Rakazo",
      undefined,
      "Close to tray",
      undefined,
      "Quit Rakazo",
    ]);
    expect(native.tray.on).toHaveBeenCalledWith("click", expect.any(Function));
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
    expect(desktop.trayAvailable).toBe(true);

    const [event, cleanup] = native.onQuit.mock.calls[0]!;
    expect(event).toBe("will-quit");
    cleanup();
    expect(native.tray.destroy).toHaveBeenCalledOnce();
    expect(desktop.trayAvailable).toBe(false);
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
});
