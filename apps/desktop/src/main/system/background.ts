import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { RakazoDesktopBackgroundSettings } from "@rakazo/contracts";
import { app, BrowserWindow } from "electron";
import { desktop, SIGN_IN_ARGUMENT } from "../desktop-state.js";
import { handleIpc } from "../ipc/ipc.js";
import { revealSecondInstanceWindow, secondInstanceWindow } from "../windows/second-instance.js";
import { hasOtherServerWindow, trayWindows } from "../windows/server-windows.js";
import { reportDesktopError } from "./monitoring.js";

type TraySettings = Omit<RakazoDesktopBackgroundSettings, "startWithWindows">;

/** The uninstaller (assets/installer.nsh) removes the startup entry by this name. */
const STARTUP_ENTRY = "Rakazo";

let settings: TraySettings = { minimizeToTray: false, closeToTray: false };

function settingsFile() {
  return path.join(app.getPath("userData"), "background.json");
}

/** Everything is off when the file is missing or damaged. */
export function loadTraySettings() {
  let saved: Partial<Record<keyof TraySettings, unknown>> | null = null;
  try {
    saved = JSON.parse(readFileSync(settingsFile(), "utf8"));
  } catch {
    // Nothing chosen yet, or unreadable.
  }
  settings = {
    minimizeToTray: saved?.minimizeToTray === true,
    closeToTray: saved?.closeToTray === true,
  };
}

/** Windows' own answer, so an entry turned off in Task Manager reads as off. */
function startsWithWindows() {
  return app
    .getLoginItemSettings()
    .launchItems.some(
      ({ name, scope, enabled }) => name === STARTUP_ENTRY && scope === "user" && enabled,
    );
}

function currentSettings(): RakazoDesktopBackgroundSettings {
  return {
    ...settings,
    ...(app.isPackaged ? { startWithWindows: startsWithWindows() } : {}),
  };
}

export function changeBackgroundSetting(key: unknown, on: unknown) {
  if (typeof on !== "boolean") return null;
  if (key === "startWithWindows") {
    if (!app.isPackaged) return null;
    app.setLoginItemSettings({ openAtLogin: on, name: STARTUP_ENTRY, args: [SIGN_IN_ARGUMENT] });
    return startsWithWindows() === on ? currentSettings() : null;
  }
  if (key !== "minimizeToTray" && key !== "closeToTray") return null;
  const next = { ...settings, [key]: on };
  try {
    // Synchronous, so saves land in order and quitting cannot lose one.
    writeFileSync(settingsFile(), JSON.stringify(next));
  } catch (error) {
    reportDesktopError(error, "desktop.ipc");
    return null;
  }
  settings = next;
  return currentSettings();
}

export function registerBackground() {
  loadTraySettings();
  handleIpc("desktop.background.get", currentSettings, currentSettings);
  handleIpc("desktop.background.set", (_event, key, on) => changeBackgroundSetting(key, on));
  handleIpc("desktop.background.show", (event) => {
    const sender = BrowserWindow.fromWebContents(event.sender);
    // Setup hides the only server window; with several it leaves them usable.
    const win =
      sender && hasOtherServerWindow(sender)
        ? sender
        : secondInstanceWindow(desktop.setupWindow, sender);
    if (win && !desktop.quitting) revealSecondInstanceWindow(win);
  });
}

/** Hides the window instead of minimizing or closing it, only while the tray can bring it back. */
export function keepInTray(win: BrowserWindow) {
  const allowed = (key: keyof TraySettings) =>
    settings[key] && desktop.trayReady && !desktop.quitting;
  const hide = () => {
    trayWindows.add(win);
    win.webContents.send("desktop.background.hidden");
    win.hide();
  };
  // Started hidden at sign-in.
  if (!win.isVisible()) trayWindows.add(win);
  win.on("minimize", () => {
    if (allowed("minimizeToTray")) hide();
  });
  win.on("close", (event) => {
    if (!allowed("closeToTray") || hasOtherServerWindow(win)) return;
    event.preventDefault();
    hide();
  });
  win.on("show", () => trayWindows.delete(win));
  win.once("closed", () => trayWindows.delete(win));
}
