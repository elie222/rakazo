// @vitest-environment jsdom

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
  buildMenu: vi.fn((items: MenuItemConstructorOptions[]) => items),
  onQuit: vi.fn<(event: string, cleanup: () => void) => void>(),
  setBadgeCount: vi.fn(() => true),
  loadImage: vi.fn(),
  imageEmpty: vi.fn(() => false),
  resizeImage: vi.fn(),
  constructTray: vi.fn(),
  getPath: vi.fn<() => string>(),
  quit: vi.fn(),
  handleIpc: vi.fn<(channel: string, handler: IpcHandler<"desktop.badge.set">) => void>(),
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
  native.buildMenu.mockReset().mockImplementation((items) => items);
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
    webContents: { isDestroyed: () => false, executeJavaScript },
  };
  return {
    ...win,
    browserWindow: win as unknown as BrowserWindow,
  };
}

function chooseQuickAsk() {
  const [items] = native.buildMenu.mock.lastCall!;
  const quickAsk = items.find((item) => item.label === "Quick Ask");
  expect(quickAsk?.click).toBeDefined();
  quickAsk?.click?.(null as never, undefined, {} as never);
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
    const [, reportBadge] = native.handleIpc.mock.calls[0]!;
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

  it("focuses the composer when it mounts and coalesces repeated Quick Ask actions while waiting", async () => {
    const execute = vi.fn(async (script: string) => new Function(`return ${script}`)() as unknown);
    const appWindow = testWindow(execute);
    desktop.mainWindow = appWindow.browserWindow;
    registerDesktopTrayQuickAsk(vi.fn())();

    chooseQuickAsk();
    chooseQuickAsk();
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

    chooseQuickAsk();
    expect(setupWindow.focus).toHaveBeenCalledOnce();
    expect(appWindow.focus).not.toHaveBeenCalled();
  });

  it("reopens the app for Quick Ask after its last window closes", () => {
    const reopen = vi.fn();
    registerDesktopTrayQuickAsk(reopen)();

    chooseQuickAsk();
    expect(reopen).toHaveBeenCalledWith(true);
  });

  it("ignores Quick Ask while the app is quitting", () => {
    const reopen = vi.fn();
    registerDesktopTrayQuickAsk(reopen)();
    desktop.quitting = true;

    chooseQuickAsk();
    expect(reopen).not.toHaveBeenCalled();
  });

  it("destroys the tray on quit", () => {
    registerDesktopTrayQuickAsk(vi.fn())();
    expect(desktop.trayAvailable).toBe(true);

    const [event, cleanup] = native.onQuit.mock.calls[0]!;
    expect(event).toBe("will-quit");
    cleanup();
    expect(native.tray.destroy).toHaveBeenCalledOnce();
    expect(desktop.trayAvailable).toBe(false);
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
