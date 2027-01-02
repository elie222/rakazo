import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BrowserWindow } from "electron";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { desktop, SIGN_IN_ARGUMENT } from "../desktop-state.js";
import { revealApp } from "../windows/second-instance.js";
import { commitServerWindow } from "../windows/server-windows.js";
import { changeBackgroundSetting, keepInTray, loadTraySettings } from "./background.js";

const windows = vi.hoisted(() => ({
  userData: "",
  launchItems: [] as object[],
  startArgs: [] as string[],
}));
vi.mock("electron", () => ({
  app: {
    isPackaged: true,
    getPath: () => windows.userData,
    getLoginItemSettings: () => ({ launchItems: windows.launchItems }),
    setLoginItemSettings: (entry: { openAtLogin: boolean; name: string; args: string[] }) => {
      const { openAtLogin, name } = entry;
      windows.startArgs = entry.args;
      windows.launchItems = openAtLogin ? [{ name, scope: "user", enabled: true }] : [];
    },
  },
}));

const opened: BrowserWindow[] = [];

function openWindow(visible = true) {
  let minimized = false;
  let destroyed = false;
  const events = new EventEmitter();
  const win = Object.assign(events, {
    webContents: { send: vi.fn() },
    isDestroyed: () => destroyed,
    isVisible: () => visible && !minimized,
    isMinimized: () => minimized,
    hide: () => {
      visible = false;
    },
    show: () => {
      visible = true;
      events.emit("show");
    },
    restore: () => {
      minimized = false;
    },
    focus: vi.fn(),
    minimize: () => {
      minimized = true;
      events.emit("minimize");
    },
    destroy: () => {
      destroyed = true;
      events.emit("closed");
    },
    close: () => {
      let prevented = false;
      events.emit("close", { preventDefault: () => (prevented = true) });
      if (!prevented) win.destroy();
    },
    onTaskbar: () => visible && !destroyed,
  });
  const browserWindow = win as unknown as BrowserWindow;
  opened.push(browserWindow);
  desktop.mainWindow = browserWindow;
  keepInTray(browserWindow, !visible);
  commitServerWindow(true, vi.fn(), vi.fn());
  return Object.assign(win, { browserWindow });
}

beforeEach(() => {
  windows.userData = mkdtempSync(path.join(tmpdir(), "rakazo-background-"));
  windows.launchItems = [];
  loadTraySettings();
  desktop.trayReady = true;
});

afterEach(() => {
  for (const win of opened.splice(0)) if (!win.isDestroyed()) win.destroy();
  desktop.mainWindow = null;
  desktop.quitting = desktop.trayReady = false;
  rmSync(windows.userData, { recursive: true, force: true });
});

it.each([
  { minimizeToTray: false, closeToTray: false },
  { minimizeToTray: true, closeToTray: false },
  { minimizeToTray: false, closeToTray: true },
  { minimizeToTray: true, closeToTray: true },
])("minimizes and closes as chosen after a restart: %j", (choice) => {
  changeBackgroundSetting("minimizeToTray", choice.minimizeToTray);
  changeBackgroundSetting("closeToTray", choice.closeToTray);
  loadTraySettings();

  const minimized = openWindow();
  minimized.minimize();
  expect(minimized.onTaskbar()).toBe(!choice.minimizeToTray);
  // The page drops an unsent recording on this signal.
  expect(minimized.webContents.send.mock.calls).toEqual(
    choice.minimizeToTray ? [["desktop.background.hidden"]] : [],
  );
  revealApp(minimized.browserWindow);
  expect(minimized.isVisible()).toBe(true);

  minimized.close();
  expect(minimized.isDestroyed()).toBe(!choice.closeToTray);
  expect(minimized.onTaskbar()).toBe(false);
});

it.each([
  ["the app is quitting or installing an update", () => (desktop.quitting = true)],
  ["there is no tray icon", () => (desktop.trayReady = false)],
])("minimizes and closes normally when %s", (_reason, arrange) => {
  changeBackgroundSetting("minimizeToTray", true);
  changeBackgroundSetting("closeToTray", true);
  const win = openWindow();
  arrange();
  win.minimize();
  expect(win.onTaskbar()).toBe(true);
  win.close();
  expect(win.isDestroyed()).toBe(true);
});

it("brings back every server window from the tray and closes one while another is open", () => {
  changeBackgroundSetting("minimizeToTray", true);
  changeBackgroundSetting("closeToTray", true);
  const first = openWindow();
  const second = openWindow();
  first.minimize();
  second.minimize();
  revealApp(second.browserWindow);
  expect([first.isVisible(), second.isVisible()]).toEqual([true, true]);

  second.close();
  expect(second.isDestroyed()).toBe(true);
  first.close();
  expect(first.isDestroyed()).toBe(false);
});

it("brings back a window that started hidden along with one opened after it", () => {
  const atSignIn = openWindow(false);
  const second = openWindow();
  revealApp(second.browserWindow);
  expect(atSignIn.isVisible()).toBe(true);
});

it.each(["{", "null", '{"closeToTray":"yes"}'])(
  "turns everything off for a damaged file: %s",
  (text) => {
    changeBackgroundSetting("closeToTray", true);
    writeFileSync(path.join(windows.userData, "background.json"), text);
    loadTraySettings();
    const win = openWindow();
    win.close();
    expect(win.isDestroyed()).toBe(true);
  },
);

it("reads Start with Windows from Windows, including when Task Manager turned it off", () => {
  expect(changeBackgroundSetting("startWithWindows", true)?.startWithWindows).toBe(true);
  expect(windows.startArgs).toEqual([SIGN_IN_ARGUMENT]);
  windows.launchItems = [{ name: "Rakazo", scope: "user", enabled: false }];
  expect(changeBackgroundSetting("closeToTray", false)?.startWithWindows).toBe(false);
});
