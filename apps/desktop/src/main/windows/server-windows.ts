import { isDeepStrictEqual } from "node:util";
import type { DesktopSetup } from "@rakazo/contracts";
import type { BrowserWindow, Session, WebContents } from "electron";
import { installSessionPermissions } from "../auth/session-permissions.js";
import {
  appWindowTargets,
  desktop,
  permissionTarget,
  pointAskWindow,
  pointMicrophoneTarget,
} from "../desktop-state.js";
import { normalizeServerUrl, serversAfterSwitch } from "../setup/setup-config.js";

/** Only committed windows participate. A pending switch owns the desktop until it settles. */
const windows = new Map<BrowserWindow, DesktopSetup | null>();
export const warmWindows = new WeakSet<BrowserWindow>();
/** Windows waiting in the tray, on Windows only. */
export const trayWindows = new Set<BrowserWindow>();

export function windowForServer(url: string) {
  return [...windows.keys()].find((win) => !win.isDestroyed() && appWindowTargets.get(win) === url);
}

export function openServerUrls() {
  return [...windows.keys()].flatMap((win) =>
    win.isDestroyed() ? [] : (appWindowTargets.get(win) ?? []),
  );
}

export function matchingServerWindow(setup: DesktopSetup) {
  const win = windowForServer(setup.serverUrl);
  return win && isDeepStrictEqual(windows.get(win), setup) ? win : undefined;
}

export function serverWindowTarget(sender: WebContents) {
  for (const win of windows.keys()) {
    if (win.isDestroyed() || win.webContents !== sender) continue;
    const url = appWindowTargets.get(win);
    if (url) return { webContents: sender, url, setup: windows.get(win) };
  }
  return null;
}

export function notificationTarget(origin: string) {
  const url = normalizeServerUrl(origin);
  const win = url && windowForServer(url);
  return win ? { webContents: win.webContents, url } : null;
}

export function installPermissions(session: Session) {
  installSessionPermissions(session, permissionTarget, notificationTarget, pointMicrophoneTarget);
}

export function hasOtherServerWindow(win: BrowserWindow) {
  return [...windows.keys()].some((other) => other !== win && !other.isDestroyed());
}

/** A pending replacement determines its own renderer even while the old window is live. */
export function usesManagedRenderer(origin: string, immutableAsset = false) {
  if (desktop.currentSetup?.serverUrl === origin) {
    if (desktop.currentSetup.mode === "new") return true;
    // The previous document may still need its content-hashed chunks until the save commits.
    if (!immutableAsset) return false;
  }
  const win = windowForServer(origin);
  return win !== undefined && windows.get(win)?.mode === "new";
}

export function managedWindowOpen() {
  return [...windows].some(([win, setup]) => !win.isDestroyed() && setup?.mode === "new");
}

export function commitServerWindow(
  alongside: boolean,
  reconcile: () => void,
  onClosed: (mode: DesktopSetup["mode"] | undefined, url?: string) => void,
  runClosed: (work: () => void) => void = (work) => work(),
) {
  const win = desktop.mainWindow;
  if (!win || win.isDestroyed()) return;

  const setup = desktop.currentSetup;
  const duplicate = setup && windowForServer(setup.serverUrl);
  windows.set(win, setup);
  win.on("focus", () => reconcile());
  win.once("closed", () => {
    runClosed(() => {
      windows.delete(win);
      if (desktop.mainWindow === win) desktop.mainWindow = null;
      reconcile();
      if (!desktop.quitting && windows.size > 0) onClosed(setup?.mode, appWindowTargets.get(win));
    });
  });
  const previous = desktop.replacedAppWindow;
  desktop.replacedAppWindow = null;
  // A changed configuration replaces its own window only once the new one is saved.
  if (duplicate && duplicate !== win) duplicate.destroy();
  if (previous !== null && !previous.isDestroyed() && previous !== win) {
    if (alongside) {
      clearTimeout(desktop.warmWindowTimer);
      if (warmWindows.has(previous)) previous.destroy();
      else if (desktop.setupWindow && !previous.isVisible() && !previous.isMinimized())
        previous.showInactive();
    } else previous.destroy();
  }
}

/** Roll back to a surviving server if the user closed the source during persistence. */
export function restoreServerWindow(
  previousSetup: DesktopSetup | null,
  previousUrl: string | null,
) {
  const previous = desktop.replacedAppWindow;
  desktop.replacedAppWindow = null;
  const failed = desktop.mainWindow;
  const survivors = [...windows.keys()].filter((win) => win !== failed && !win.isDestroyed());
  const restore =
    previous && !previous.isDestroyed()
      ? previous
      : (survivors.find((win) => win.isFocused()) ?? survivors.at(-1));
  if (!restore) return null;
  if (failed && failed !== restore && !failed.isDestroyed()) failed.destroy();
  desktop.currentSetup = previousSetup;
  desktop.currentTargetUrl = previousUrl;
  if (restore === previous) desktop.mainWindow = previous;
  else {
    desktop.mainWindow = null;
    selectServerWindow(restore);
  }
  return restore;
}

/** Keep global actions bound to the focused server, falling back to the last one used. */
export function selectServerWindow(owner?: BrowserWindow) {
  const live = [...windows.keys()].filter((win) => !win.isDestroyed());
  const next = owner ?? live.find((win) => win.isFocused()) ?? desktop.mainWindow ?? live.at(-1);
  if (!next || next === desktop.mainWindow || !windows.has(next)) return null;
  const url = appWindowTargets.get(next);
  if (!url) return null;
  const setup = windows.get(next) ?? null;
  pointAskWindow.current?.destroy();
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
