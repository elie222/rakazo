import { app, BrowserWindow } from "electron";
import { desktop } from "../desktop-state.js";
import { leftBehindStopSettled } from "../setup/setup-window.js";
import { NativeStackController } from "../this-computer/native-stack.js";
import { trayPreferenceSaveSettled } from "./tray-quick-ask.js";

export function registerBeforeQuit(closeHostScreen: () => void) {
  app.on("before-quit", (event) => {
    desktop.quitting = true;
    // Preference writes and server-switch stops must settle before the updater takes over the quit.
    const waiting =
      trayPreferenceSaveSettled() ??
      leftBehindStopSettled() ??
      desktop.desktopUpdater?.installBeforeQuit() ??
      (desktop.localStack instanceof NativeStackController
        ? desktop.localStack.stopBeforeQuit()
        : null);
    if (waiting) {
      event.preventDefault();
      for (const window of BrowserWindow.getAllWindows()) window.hide();
      void waiting.then(() => app.quit());
      return;
    }
    clearTimeout(desktop.warmWindowTimer);
    // Containers keep running; only an in-flight pull/up is cut short.
    desktop.hostComputer?.activate(false);
    void desktop.hostComputer?.close();
    desktop.userDevices?.close();
    void closeHostScreen();
    desktop.localStack?.abort();
  });
}
