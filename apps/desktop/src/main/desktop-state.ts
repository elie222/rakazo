import type { DesktopSetup } from "@rakazo/contracts";
import { secureHttpOrigin } from "@rakazo/contracts/network-host";
import type { WebContents } from "electron";
import { BrowserWindow } from "electron";
import type { UserDeviceAccess } from "./devices/user-device.js";
import type { MacAppConsent } from "./mac-apps/mac-app-consent.js";
import type { prepareHostComputer } from "./this-computer/host-computer.js";
import type { StackController } from "./this-computer/local-stack.js";
import type { DesktopUpdateController } from "./updates/auto-update.js";
import type { AppTarget } from "./windows/app-frame.js";

export const POINT_ASK_ARGUMENT = "--point-ask";
/** Windows passes it when it starts Rakazo at sign-in, to open in the tray. */
export const SIGN_IN_ARGUMENT = "--opened-at-sign-in";

export const desktop = {
  mainWindow: null,
  replacedAppWindow: null,
  setupWindow: null,
  pageAppWindow: null,
  currentSetup: null,
  savedServers: [] as DesktopSetup[],
  currentTargetUrl: null,
  setupError: null,
  quitting: false,
  installingUpdate: false,
  warmWindowTimer: undefined,
  // Number of short-lived hidden probe windows currently alive. On Windows/Linux,
  // destroying the last window fires "window-all-closed" -> app.quit(); a probe
  // that runs before the first real window exists must not count as "all closed".
  liveProbeWindows: 0,
  launchUpdateCheckScheduled: false,
  launchHidden:
    process.argv.includes(POINT_ASK_ARGUMENT) || process.argv.includes(SIGN_IN_ARGUMENT),
  trayReady: false,
  hostComputer: undefined,
  userDevices: undefined,
  macAppConsent: undefined,
} as {
  mainWindow: BrowserWindow | null;
  /**
   * The app window a server switch is replacing, from the moment the next window takes its
   * place until the switch is committed (this window is destroyed) or abandoned (it is the
   * app window again).
   */
  replacedAppWindow: BrowserWindow | null;
  setupWindow: BrowserWindow | null;
  /** In an installed page app, its one window. */
  pageAppWindow: BrowserWindow | null;
  currentSetup: DesktopSetup | null;
  /** Servers used before the current one, most recent first, for the app menu to switch back to. */
  savedServers: DesktopSetup[];
  currentTargetUrl: string | null;
  setupError: string | null;
  quitting: boolean;
  installingUpdate: boolean;
  warmWindowTimer: NodeJS.Timeout | undefined;
  liveProbeWindows: number;
  /** Created once the app's language is known, so its first message is in it. */
  desktopUpdater: DesktopUpdateController;
  launchUpdateCheckScheduled: boolean;
  launchHidden: boolean;
  /** The tray icon exists, so a hidden window can be brought back. */
  trayReady: boolean;
  localStack: StackController;
  hostComputer: Awaited<ReturnType<typeof prepareHostComputer>> | undefined;
  userDevices: UserDeviceAccess | undefined;
  /** macOS only. */
  macAppConsent: MacAppConsent | undefined;
};

export const appWindowTargets = new WeakMap<BrowserWindow, string>();

function appTarget(win: BrowserWindow | null): AppTarget | null {
  if (win === null || win.isDestroyed()) return null;
  const url = appWindowTargets.get(win);
  return url === undefined ? null : { webContents: win.webContents, url };
}

/** The app window and the server it was opened for. */
export function permissionTarget(): AppTarget | null {
  return appTarget(desktop.mainWindow);
}

/** Direct host execution already exposes the screen through the local computer bridge. */
export function deviceServerOrigin() {
  const url = permissionTarget()?.url;
  if (
    desktop.currentSetup?.mode === "new" &&
    (url !== desktop.localStack.webUrl() || desktop.hostComputer?.isEnabled())
  )
    return null;
  return secureHttpOrigin(url);
}

export const pointAskWindow: { current: BrowserWindow | null } = { current: null };

export function pointAskTarget(): AppTarget | null {
  const target = appTarget(pointAskWindow.current);
  if (
    !target ||
    desktop.replacedAppWindow ||
    target.url !== desktop.currentTargetUrl ||
    !secureHttpOrigin(target.url)
  )
    return null;
  if (desktop.mainWindow && permissionTarget()?.url !== target.url) return null;
  return isPointPage(target.webContents.mainFrame.url, new URL(target.url).origin) ? target : null;
}

export function pointMicrophoneTarget(): AppTarget | null {
  return pointAskWindow.current?.isVisible() ? pointAskTarget() : null;
}

export function isPointPage(address: string, origin: string) {
  const url = URL.parse(address);
  return url?.origin === origin && (url.pathname === "/app" || url.pathname.startsWith("/app/"));
}

/** The window a server switch is replacing and the server it was opened for; null outside a switch. */
export function replacedAppTarget(): AppTarget | null {
  return appTarget(desktop.replacedAppWindow);
}

/** Server URLs the desktop app is running or displaying for `sender`. */
export function serverUrlsForSender(sender: WebContents): string[] {
  const urls: string[] = [];
  const win = BrowserWindow.fromWebContents(sender);
  const target = win ? appWindowTargets.get(win) : undefined;
  if (target) urls.push(target);
  if (desktop.currentTargetUrl) urls.push(desktop.currentTargetUrl);
  const localWebUrl = desktop.localStack?.webUrl();
  if (localWebUrl) urls.push(localWebUrl);
  return urls;
}
