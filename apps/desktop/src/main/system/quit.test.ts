import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { deferred, flush } from "@rakazo/core/test-async";
import type { MenuItem, MenuItemConstructorOptions } from "electron";
import { afterEach, expect, it, vi } from "vitest";
import { desktop } from "../desktop-state.js";
import { readCloseToTray } from "../setup/setup-store.js";
import { registerBeforeQuit } from "./quit.js";
import { registerDesktopTrayQuickAsk, trayPreferenceSaveSettled } from "./tray-quick-ask.js";

const native = vi.hoisted(() => ({
  on: vi.fn<(event: string, handler: (event: { preventDefault(): void }) => void) => void>(),
  quit: vi.fn(),
  hide: vi.fn(),
  getPath: vi.fn<() => string>(),
  buildMenu: vi.fn((items: MenuItemConstructorOptions[]) =>
    Object.assign(new EventEmitter(), {
      getMenuItemById: (id: string) => items.find((item) => item.id === id),
    }),
  ),
  once: vi.fn<(event: string, cleanup: () => void) => void>(),
}));

vi.mock("electron", () => ({
  app: {
    on: native.on,
    quit: native.quit,
    once: native.once,
    getPath: native.getPath,
    getAppPath: () => "/fixture/desktop",
    name: "Rakazo",
  },
  ipcMain: { handle: vi.fn() },
  Menu: { buildFromTemplate: native.buildMenu },
  nativeImage: { createFromPath: () => ({ isEmpty: () => false, resize: () => ({}) }) },
  Tray: class {
    on() {}
    setToolTip() {}
    setContextMenu() {}
    destroy() {}
  },
  BrowserWindow: { getAllWindows: () => [{ hide: native.hide }] },
}));

afterEach(() => {
  desktop.quitting = false;
  desktop.closeToTray = true;
  for (const [, cleanup] of native.once.mock.calls) cleanup();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.resetAllMocks();
});

it("defers ordinary quit until a pending preference save settles", async () => {
  const saved = deferred<void>();
  const writing = deferred<void>();
  const userData = await fs.mkdtemp(path.join(tmpdir(), "rakazo-quit-"));
  native.getPath.mockReturnValue(userData);
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "win32" });
  const rename = fs.rename;
  vi.spyOn(fs, "rename").mockImplementationOnce(async (from, to) => {
    writing.resolve();
    await saved.promise;
    await rename(from, to);
  });
  syncBuiltinESMExports();
  const previousUpdater = desktop.desktopUpdater;
  const previousStack = desktop.localStack;
  const installBeforeQuit = vi.fn(() => null);
  const abort = vi.fn();
  const closeScreen = vi.fn();
  desktop.desktopUpdater = { installBeforeQuit } as unknown as typeof desktop.desktopUpdater;
  desktop.localStack = { abort } as unknown as typeof desktop.localStack;
  try {
    registerDesktopTrayQuickAsk(vi.fn())();
    const checkbox = native.buildMenu.mock.lastCall![0].find((item) => item.type === "checkbox")!;
    checkbox.click!({ checked: false } as MenuItem, undefined, {} as never);
    await writing.promise;
    registerBeforeQuit(closeScreen);
    const [eventName, beforeQuit] = native.on.mock.lastCall!;
    const event = { preventDefault: vi.fn() };
    expect(eventName).toBe("before-quit");
    beforeQuit(event);
    await flush();
    expect(desktop.quitting).toBe(true);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(native.hide).toHaveBeenCalledOnce();
    expect(native.quit).not.toHaveBeenCalled();
    expect(installBeforeQuit).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
    expect(closeScreen).not.toHaveBeenCalled();
    saved.resolve();
    await trayPreferenceSaveSettled();
    expect(await fs.readFile(path.join(userData, "close-to-tray.txt"), "utf8")).toBe("false\n");
    expect(await readCloseToTray(userData)).toBe(false);
    expect(native.quit).toHaveBeenCalledOnce();
    const resumed = { preventDefault: vi.fn() };
    beforeQuit(resumed);
    expect(resumed.preventDefault).not.toHaveBeenCalled();
    expect(installBeforeQuit).toHaveBeenCalledOnce();
    expect(abort).toHaveBeenCalledOnce();
    expect(closeScreen).toHaveBeenCalledOnce();
  } finally {
    saved.resolve();
    await trayPreferenceSaveSettled();
    desktop.desktopUpdater = previousUpdater;
    desktop.localStack = previousStack;
    Object.defineProperty(process, "platform", { value: platform });
    await fs.rm(userData, { recursive: true, force: true });
  }
});
