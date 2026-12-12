import type { DesktopSetup } from "@rakazo/contracts";
import type { BrowserWindow, WebContents } from "electron";
import { appWindowTargets, desktop } from "../desktop-state.js";
import { normalizeServerUrl, serversAfterSwitch } from "../setup/setup-config.js";

/** Only committed windows participate. A pending switch owns the desktop until it settles. */
const windows = new Map<BrowserWindow, DesktopSetup | null>();

export function windowForServer(url: string) {
  return [...windows.keys()].find((win) => !win.isDestroyed() && appWindowTargets.get(win) === url);
}

export function serverWindowTarget(sender: WebContents) {
  for (const win of windows.keys()) {
    if (win.isDestroyed() || win.webContents !== sender) continue;
    const url = appWindowTargets.get(win);
    if (url) return { webContents: sender, url };
  }
  return null;
}

export function notificationTarget(origin: string) {
  const url = normalizeServerUrl(origin);
  const win = url && windowForServer(url);
  return win ? { webContents: win.webContents, url } : null;
}

export function hasOtherServerWindow(win: BrowserWindow) {
  return [...windows.keys()].some((other) => other !== win && !other.isDestroyed());
}

export function managedWindowOpen() {
  return [...windows].some(([win, setup]) => !win.isDestroyed() && setup?.mode === "new");
}

export function commitServerWindow(alongside: boolean, reconcile: () => void) {
  const win = desktop.mainWindow;
  if (!win || win.isDestroyed()) return;

  windows.set(win, desktop.currentSetup);
  win.on("focus", reconcile);
  win.once("closed", () => {
    windows.delete(win);
    if (desktop.mainWindow === win) desktop.mainWindow = null;
    reconcile();
  });
  const previous = desktop.replacedAppWindow;
  desktop.replacedAppWindow = null;
  if (previous !== null && !previous.isDestroyed() && previous !== win) {
    if (alongside) {
      clearTimeout(desktop.warmWindowTimer);
      if (!previous.isVisible()) previous.showInactive();
    } else previous.destroy();
  }
}

/** Keep global actions bound to the focused server, falling back to the last one used. */
export function selectServerWindow() {
  const live = [...windows.keys()].filter((win) => !win.isDestroyed());
  const next = live.find((win) => win.isFocused()) ?? desktop.mainWindow ?? live.at(-1);
  if (!next || next === desktop.mainWindow || !windows.has(next)) return null;
  const url = appWindowTargets.get(next);
  if (!url) return null;
  const setup = windows.get(next) ?? null;
  desktop.savedServers = serversAfterSwitch(
    desktop.currentSetup,
    desktop.savedServers,
    setup ?? { mode: "existing", serverUrl: url },
  );
  desktop.currentSetup = setup;
  desktop.currentTargetUrl = url;
  desktop.mainWindow = next;
  windows.delete(next);
  windows.set(next, setup);
  clearTimeout(desktop.warmWindowTimer);
  return { webContents: next.webContents, url };
}
