import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { expect, it } from "vitest";
import { appWindowTargets, desktop, permissionTarget } from "../desktop-state.js";
import {
  commitServerWindow,
  hasOtherServerWindow,
  notificationTarget,
  selectServerWindow,
  windowForServer,
} from "./server-windows.js";

it("keeps servers independent across focus, replacement and close", () => {
  let focused: BrowserWindow | null = null;
  function open(serverUrl: string, alongside: boolean) {
    let destroyed = false;
    const events = new EventEmitter();
    const win = Object.assign(events, {
      webContents: {},
      isFocused: () => focused === win,
      isVisible: () => true,
      isDestroyed: () => destroyed,
      destroy: () => {
        destroyed = true;
        focused = null;
        events.emit("closed");
      },
      focus: () => {
        focused = win;
        events.emit("focus");
      },
    }) as unknown as BrowserWindow;
    desktop.replacedAppWindow = desktop.mainWindow;
    desktop.mainWindow = win;
    desktop.currentSetup = { mode: "existing", serverUrl };
    desktop.currentTargetUrl = serverUrl;
    appWindowTargets.set(win, serverUrl);
    focused = win;
    commitServerWindow(alongside, selectServerWindow);
    return win;
  }

  const first = open("https://one.example", false);
  const second = open("https://two.example", true);
  try {
    expect(windowForServer("https://one.example")).toBe(first);
    expect(hasOtherServerWindow(second)).toBe(true);
    expect(notificationTarget("https://one.example/chat")?.webContents).toBe(first.webContents);
    expect(permissionTarget()?.webContents).toBe(second.webContents);
    first.focus();
    expect(permissionTarget()?.webContents).toBe(first.webContents);
    expect(desktop.currentSetup?.serverUrl).toBe("https://one.example");
    expect(desktop.savedServers.map((server) => server.serverUrl)).toEqual(["https://two.example"]);

    const third = open("https://three.example", false);
    expect(first.isDestroyed()).toBe(true);
    expect(second.isDestroyed()).toBe(false);
    expect(notificationTarget("https://one.example")).toBeNull();
    third.destroy();
    expect(desktop.mainWindow).toBe(second);
    expect(desktop.currentTargetUrl).toBe("https://two.example");
    expect(hasOtherServerWindow(second)).toBe(false);
  } finally {
    second.destroy();
    desktop.currentSetup = null;
    desktop.currentTargetUrl = null;
    desktop.savedServers = [];
  }
});
