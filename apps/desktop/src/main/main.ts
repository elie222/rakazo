import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HostScreen } from "@rakazo/adapters/host-screen";
import { startUserDeviceClient } from "@rakazo/adapters/user-device-client";
import type { DesktopLocalStackState, DesktopSetup } from "@rakazo/contracts";
import { setForkNode } from "@rakazo/core/node/node-process";
import { bestEffort } from "@rakazo/logging";
import type { Session } from "electron";
import {
  app,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  dialog,
  nativeImage,
  net,
  powerMonitor,
  session,
  shell,
  systemPreferences,
} from "electron";
import { registerBrowserSignIns } from "./auth/browser-sign-ins.js";
import { chooseLinuxKeyring, deviceTokenCipher } from "./auth/device-token-cipher.js";
import { associatedPasskeyRpIds } from "./auth/passkeys.js";
import { desktop, deviceServerOrigin, permissionTarget, pointAskWindow } from "./desktop-state.js";
import { deviceName, remoteComputerRoot } from "./devices/user-device.js";
import { confirmBrowserEgress, registerUserDeviceIpc } from "./devices/user-device-ipc.js";
import { createWindowDevices } from "./devices/window-devices.js";
import { createLocaleHandler, errorDetail, startDesktopLocale, t, withDetail } from "./i18n.js";
import { handleIpc } from "./ipc/ipc.js";
import { registerMacApps, revokeHostAccess } from "./mac-apps/mac-apps-ipc.js";
import { registerPageApps } from "./page-apps/page-apps-ipc.js";
import { registerTrayAndPointAsk } from "./point-ask/point-ask.js";
import { probeDocument, probeServer } from "./setup/probe-server.js";
import {
  DEFAULT_LOCAL_WEB_URL,
  desktopStackImageTag,
  managedLocalOpenUrl,
  maySendDesktopStackToken,
  normalizeServerUrl,
  openCheckout,
  probeFailureMessage,
  readProbeJson,
  serverHeadersFor,
} from "./setup/setup-config.js";
import {
  readSavedSetup,
  readUiLocale,
  savedStartupTarget,
  writeUiLocale,
} from "./setup/setup-store.js";
import {
  destroySetupWindow,
  isSetupSaveInProgress,
  leftBehindStopSettled,
  registerSetupIpc,
  serverWindowClosed,
  showSetupWindow,
} from "./setup/setup-window.js";
import { withDeferredThemeSync } from "./system/appearance.js";
import { createClipboardHandler } from "./system/clipboard.js";
import "./system/desktop-push-install.js";
import { liveWindowFrames, macControlHelper } from "./point-ask/point-backend.js";
import { liveWindowTarget } from "./point-ask/point-controller.js";
import { installGpuCrashFallback } from "./system/gpu-fallback.js";
import {
  configureDesktopMonitoring,
  desktopReportsErrors,
  disableDesktopMonitoring,
  installDesktopEarlyErrorReporting,
  refreshDesktopMonitoringUser,
  reportDesktopError,
} from "./system/monitoring.js";
import { createSystemSpeech } from "./system/system-speech.js";
import { focusDesktopComposer } from "./system/tray-quick-ask.js";
import { forkUtility } from "./system/utility-process.js";
import {
  confirmRemoteComputerAccess,
  createComputerAccessHandler,
  isManagedComputerRequest,
} from "./this-computer/computer-access.js";
import {
  createComputerPermissionSetup,
  waitForComputerSetupReturn,
} from "./this-computer/computer-permissions.js";
import { launchDockerApp, resolveDockerBinary, runDocker } from "./this-computer/docker-cli.js";
import type { StackChoice } from "./this-computer/docker-move.js";
import {
  chooseStack,
  dockerRunning,
  moveAccepted,
  moveDockerStack,
  readStackChoice,
  settleStackWhenNeeded,
  stackExists,
  writeStackChoice,
} from "./this-computer/docker-move.js";
import { prepareHostComputer } from "./this-computer/host-computer.js";
import type { ScreenPermissionApi } from "./this-computer/host-screen.js";
import { desktopScreenFactory } from "./this-computer/host-screen.js";
import {
  createLocalComputerChoice,
  saveLocalComputerHost,
} from "./this-computer/local-settings.js";
import { prepareLocalSignup } from "./this-computer/local-signup.js";
import {
  defaultSleep,
  LocalStackController,
  readStackToken,
  readStackWebUrl,
  resolveImageTag,
  stackDir,
  stackResourceDir,
} from "./this-computer/local-stack.js";
import type { ServerBundle } from "./this-computer/mac-runtime.js";
import { nativeStackEligible, readServerBundle } from "./this-computer/mac-runtime.js";
import { NativeStackController, prefetchForUpdate } from "./this-computer/native-stack.js";
import { registerPhoneAccessIpc } from "./this-computer/phone-access-ipc.js";
import { stackAddressVerifier } from "./this-computer/stack-identity-request.js";
import {
  StackStopMenuAvailability,
  stopStackLeftBehind,
} from "./this-computer/stop-local-stack.js";
import type { ElectronAutoUpdater } from "./updates/auto-update.js";
import { DesktopUpdateController } from "./updates/auto-update.js";
import { installedBundleVersion } from "./updates/installed-version.js";
import { verifyDownloadedLinuxUpdate } from "./updates/linux-update-signature.js";
import { quitWithLastWindow } from "./windows/app-lifetime.js";
import { applicationMenuInstaller, followUpdateState, installUpdate } from "./windows/app-menu.js";
import type { OpenMode } from "./windows/app-opener.js";
import { createAppOpener } from "./windows/app-opener.js";
import {
  abandonAppAppearance,
  commitAppAppearance,
  createWindow,
  installBundledRenderer,
  loadAppUrl,
  markOnce,
  PROBE_TIMEOUT_MS,
  pendingAppAppearanceSave,
  resolveSessionForTarget,
  ServerUnavailable,
  sessionLoading,
  startAppAppearance,
  startAppIcon,
} from "./windows/app-window.js";
import { DEEP_LINK_SCHEME } from "./windows/deep-link.js";
import { registerMenuIpc } from "./windows/menu-ipc.js";
import {
  enterOfflineRecovery,
  offlineStateFor,
  retryOfflineWindow,
} from "./windows/offline-recovery.js";
import { installRendererRecovery } from "./windows/renderer-recovery.js";
import { registerDeepLinkHandlers, revealSecondInstanceWindow } from "./windows/second-instance.js";
import { openClosedPageServer } from "./windows/server-switch.js";
import {
  commitServerWindow,
  installPermissions,
  managedWindowOpen,
  openServerUrls,
  restoreServerWindow,
  selectServerWindow,
} from "./windows/server-windows.js";
import { registerWindowControls } from "./windows/window-controls.js";
import { isMcpOAuthServerId, mcpOAuthPartition } from "./windows/window-open.js";

process.setSourceMapsEnabled(true);
installDesktopEarlyErrorReporting();
// The packaged binary cannot run as Node, so Node scripts run in utility processes.
setForkNode(forkUtility);
const PERFORMANCE_USER_DATA = process.env.RAKAZO_PERFORMANCE_USER_DATA;
/** Test hook: where the app-managed stack answers. Mode `new` still requires loopback. */
const LOCAL_WEB_URL = process.env.RAKAZO_LOCAL_WEB_URL?.trim() || DEFAULT_LOCAL_WEB_URL;
const DESKTOP_STACK_PROBE_PATH = "/.well-known/rakazo-desktop-stack";
const DESKTOP_STACK_TOKEN_HEADER = "x-rakazo-desktop-stack-token";
let monitoringSession: Session | undefined;
let monitoringTargetUrl: string | undefined;
let stopMonitoringSession: (() => void) | undefined;
const appOpener = createAppOpener(openAppOnce);
const reportsErrors = desktopReportsErrors(app.isPackaged);
const updaterEnvironment = {
  // A `--dir` build has no update feed to read.
  packaged: app.isPackaged && existsSync(path.join(process.resourcesPath, "app-update.yml")),
  version: app.getVersion(),
  disabled: process.env.RAKAZO_DISABLE_AUTO_UPDATE === "1",
  installOnQuit: process.platform !== "win32",
  installedVersion: process.platform === "darwin" ? installedBundleVersion : undefined,
};
let hostScreen: HostScreen | undefined;
markOnce("rk:main:module-evaluated");
chooseLinuxKeyring();
if (PERFORMANCE_USER_DATA) {
  app.setPath("userData", PERFORMANCE_USER_DATA);
  app.setPath("sessionData", path.join(PERFORMANCE_USER_DATA, "session"));
}
app.once("will-finish-launching", () => markOnce("rk:main:will-finish-launching"));
app.once("ready", () => markOnce("rk:main:ready"));
// Includes fresh partitions and popup-created sessions, before they load remote content.
app.on("session-created", installPermissions);
const passkeyRpIds = associatedPasskeyRpIds({
  platform: process.platform,
  packaged: app.isPackaged,
  resourcesPath: process.resourcesPath,
  exists: existsSync,
});
// Routes WebAuthn to the system passkey sheet (iCloud Keychain and other providers).
if (passkeyRpIds.length > 0) app.configureWebAuthn({ platformPasskeys: true });
async function saveHostChoice(computerHost: "docker" | "this-mac") {
  const origin = new URL(desktop.localStack.webUrl()).origin;
  const token = await readStackToken(stackDir(app.getPath("userData")));
  if (!token || !(await desktop.localStack.matchesDesiredStack({ forComputerAccess: true })))
    throw new Error(t("Local server is unavailable"));
  await saveLocalComputerHost({ origin, token }, computerHost, (input, init) =>
    net.fetch(input instanceof URL ? input.href : input, {
      ...init,
      bypassCustomProtocolHandlers: true,
    }),
  );
}
const localComputerChoice = createLocalComputerChoice({
  save: saveHostChoice,
  revoke: () => revokeHostAccess(new URL(desktop.localStack.webUrl()).origin),
  settled: syncHostComputerAccess,
});
const persistHostChoice = localComputerChoice.persist;
const revokeLocalComputerAccess = localComputerChoice.revoke;
const installApplicationMenu = applicationMenuInstaller({
  activatePointAsk: () => deepLinks?.activatePointAsk(),
  isOpening: () => appOpener.busy(),
  reopen: reopenAppWindow,
  revokeLocalComputerAccess,
  updaterEnvironment,
});
/**
 * Asked once, and only of someone running This computer on Docker while Docker answers: a
 * declined offer is remembered; an accepted one moves the data when the stack next starts.
 */
async function offerDockerMove(userStackDir: string): Promise<StackChoice> {
  if (
    !(await dockerRunning({
      stackDir: userStackDir,
      platform: process.platform,
      env: process.env,
      exists: existsSync,
      run: runDocker,
    }))
  )
    return "docker";
  const options: Electron.MessageBoxOptions = {
    type: "question",
    message: t("Run Rakazo without Docker?"),
    detail: t("Your bots and data move over. Docker is stopped, not removed."),
    buttons: [t("Move"), t("Keep Docker")],
    defaultId: 0,
    cancelId: 1,
  };
  // Asked from setup, the sheet keeps setup from moving on until it is answered.
  const setup =
    desktop.setupWindow !== null && !desktop.setupWindow.isDestroyed() ? desktop.setupWindow : null;
  const { response } = await (setup
    ? dialog.showMessageBox(setup, options)
    : dialog.showMessageBox(options));
  const choice = response === 0 ? "native" : "docker";
  try {
    await writeStackChoice(userStackDir, choice);
  } catch (error) {
    // A move that cannot be remembered would be offered again mid-way; stay on Docker for now.
    reportDesktopError(error, "desktop.startup");
    return "docker";
  }
  return choice;
}
/** A public health response is not enough: another checkout may own the same fixed port. */
async function probeManagedStack(
  rawUrl: string,
  token: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const url = normalizeServerUrl(rawUrl);
  // Never put the private stack token on a cleartext LAN or .local hop.
  if (url === null || !maySendDesktopStackToken(url)) return null;
  const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);

  try {
    const response = await net.fetch(`${url}${DESKTOP_STACK_PROBE_PATH}`, {
      method: "GET",
      headers: { [DESKTOP_STACK_TOKEN_HEADER]: token },
      cache: "no-store",
      credentials: "omit",
      redirect: "manual",
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    if (!response.ok) return null;
    return desktopStackImageTag(await readProbeJson(response));
  } catch {
    return null;
  }
}
function activateDesktopMonitoring(url: string | undefined, targetSession?: Session) {
  if (monitoringTargetUrl === url && monitoringSession === targetSession) return;
  stopMonitoringSession?.();
  stopMonitoringSession = undefined;
  monitoringTargetUrl = url;
  monitoringSession = targetSession;
  if (!url || !targetSession) {
    disableDesktopMonitoring();
    return;
  }
  const fetchMonitoringConfig = () =>
    targetSession.fetch(new URL("/api/monitoring/config", url).href, {
      signal: AbortSignal.timeout(8_000),
    });
  const targetHost = new URL(url).hostname;
  const refreshMonitoringUser = (_event: Electron.Event, cookie?: Electron.Cookie) => {
    if (cookie?.domain) {
      const domain = cookie.domain.replace(/^\./, "");
      if (targetHost !== domain && !targetHost.endsWith(`.${domain}`)) return;
    }
    if (monitoringSession === targetSession && monitoringTargetUrl === url)
      void refreshDesktopMonitoringUser(fetchMonitoringConfig);
  };
  targetSession.cookies.on("changed", refreshMonitoringUser);
  stopMonitoringSession = () =>
    targetSession.cookies.removeListener("changed", refreshMonitoringUser);
  void configureDesktopMonitoring(fetchMonitoringConfig, {
    version: app.getVersion(),
    base: url,
    reportsErrors,
  });
}
// A saved-server failure already has a caller to display it. Keep any setup draft intact.
function reportOpenFailure(message: string) {
  if (isSetupSaveInProgress() && openServerUrls().length > 0) {
    desktop.setupError = message;
    return;
  }
  showSetupWindow(message);
}

const pendingIsolation = new WeakMap<BrowserWindow, () => Promise<void>>();

async function openAppOnce(targetUrl: string, mode: OpenMode) {
  const switching = mode !== "launch";
  const managedLocal =
    desktop.currentSetup?.mode === "new" && targetUrl === desktop.localStack.webUrl();
  const previous = desktop.mainWindow;
  let win: BrowserWindow | null = null;
  let target: Awaited<ReturnType<typeof resolveSessionForTarget>> | null = null;
  try {
    const resolved = await resolveSessionForTarget(targetUrl);
    target = resolved;
    // A failed switch must leave telemetry with the window that remains selected.
    if (previous === null) activateDesktopMonitoring(targetUrl, resolved.value);
    const localWebUrl = desktop.localStack.webUrl();
    const localHost = URL.parse(localWebUrl)?.hostname;
    const signup =
      managedLocal || (Boolean(localHost) && URL.parse(targetUrl)?.hostname === localHost)
        ? await prepareLocalSignup(
            resolved.value,
            localWebUrl,
            managedLocal ? await readStackToken(stackDir(app.getPath("userData"))) : null,
          )
        : undefined;
    await installBundledRenderer(
      targetUrl,
      resolved.value,
      resolved.partition,
      desktop.currentSetup?.mode === "new",
    );
    if (switching) pointAskWindow.current?.destroy();
    const created = createWindow(targetUrl, resolved.partition, {
      signup,
      waitForMount: switching,
      alongside: mode === "alongside",
    });
    win = created.win;
    win.on("unresponsive", () => {
      if (monitoringTargetUrl === targetUrl && monitoringSession === resolved.value)
        reportDesktopError(new Error("Renderer unresponsive"), "desktop.unresponsive");
    });
    // Kept until the caller commits (after setup.json is written) or the switch is abandoned.
    desktop.replacedAppWindow =
      previous !== null && !previous.isDestroyed() && previous !== win ? previous : null;
    if (desktop.replacedAppWindow) refreshTray?.();
    // On launch the window stays up: the web app shows its own loading, reconnecting or error
    // screen and recovers from it. Switching to a server that is not ready keeps the previous one.
    const state = await created.loaded;
    if (switching && (state === "pending" || state === "failed")) {
      const reason = "The server page did not become ready.";
      throw withDetail(
        state === "pending" ? new ServerUnavailable(reason) : new Error(reason),
        t("The server page did not become ready."),
      );
    }
    if (resolved.commitIsolation) pendingIsolation.set(win, resolved.commitIsolation);
    desktop.currentTargetUrl = targetUrl;
    activateDesktopMonitoring(targetUrl, resolved.value);
    desktop.setupError = null;
    return true;
  } catch (error) {
    const closed = win?.isDestroyed() === true;
    if (!closed && !(error instanceof ServerUnavailable)) {
      reportDesktopError(error, "desktop.startup");
    }
    desktop.replacedAppWindow = null;
    // Keep the previous app window so Cancel / close can restore it.
    const survivingWindow = previous?.isDestroyed() ? null : previous;
    if (survivingWindow) {
      desktop.mainWindow = survivingWindow;
      refreshTray?.();
    }
    // Closing the window while it loads is the user leaving, not a failure to explain.
    if (closed) {
      abandonAppAppearance(survivingWindow?.webContents ?? null);
      return false;
    }
    // On launch, stay in the app window with automatic reconnect instead of returning to setup.
    if (!switching && win !== null && !win.isDestroyed()) {
      const recoveredWindow = win;
      const recoveredTarget = target;
      const launchHeaders = serverHeadersFor(targetUrl, desktop.currentSetup);
      desktop.currentTargetUrl = targetUrl;
      desktop.setupError = null;
      enterOfflineRecovery(
        recoveredWindow,
        targetUrl,
        errorDetail(error) ?? probeFailureMessage(error),
        {
          probe: (urlToProbe) => probeDocument(urlToProbe, launchHeaders, true),
          load: (w, u) => loadAppUrl(w, u, false),
          isQuitting: () => desktop.quitting,
          canAttempt: () => !isSetupSaveInProgress() && !appOpener.busy(),
          onRecovered: () => {
            installRendererRecovery(recoveredWindow, () => desktop.quitting);
            if (recoveredTarget?.commitIsolation)
              pendingIsolation.set(recoveredWindow, recoveredTarget.commitIsolation);
            commitServerSession(recoveredWindow);
            if (recoveredTarget && desktop.mainWindow === recoveredWindow) {
              activateDesktopMonitoring(targetUrl, recoveredTarget.value);
              void commitAppAppearance({
                url: targetUrl,
                webContents: recoveredWindow.webContents,
              });
            }
            if (desktop.currentSetup?.mode === "existing")
              void bestEffort(
                "check local stack ownership",
                desktop.localStack.servesAddress(targetUrl),
              );
            syncHostComputerAccess();
            deepLinks?.applyPending();
          },
        },
      );
      return true;
    }
    abandonAppAppearance(survivingWindow?.webContents ?? null);
    // Show the setup window BEFORE destroying the failed one: on Windows/Linux,
    // destroying the last window fires "window-all-closed" -> app.quit() before
    // showSetupWindow() runs, so the app silently exits instead of showing this error.
    reportOpenFailure(
      t("Could not open that server. {detail}", {
        detail: errorDetail(error) ?? probeFailureMessage(error),
      }),
    );
    if (win !== null && !win.isDestroyed()) win.destroy();
    return false;
  }
}
let windowDevices: ReturnType<typeof createWindowDevices> | undefined;
let refreshTray: (() => void) | undefined;
function syncHostComputerAccess() {
  if (isSetupSaveInProgress()) {
    desktop.hostComputer?.pause();
    return;
  }
  const local =
    desktop.currentSetup?.mode === "new" && permissionTarget()?.url === desktop.localStack.webUrl();
  if (!local && managedWindowOpen()) desktop.hostComputer?.pause();
  else desktop.hostComputer?.activate(local);
  desktop.userDevices = windowDevices?.select(deviceServerOrigin());
  installApplicationMenu();
  refreshTray?.();
}
function reconcileServerWindows(owner?: BrowserWindow) {
  if (desktop.quitting || isSetupSaveInProgress() || appOpener.busy()) return;
  const target = selectServerWindow(owner);
  if (!target) return;
  void commitAppAppearance(target);
  activateDesktopMonitoring(target.url, target.webContents.session);
  syncHostComputerAccess();
}

function commitServerSession(win: BrowserWindow) {
  const commit = pendingIsolation.get(win);
  pendingIsolation.delete(win);
  if (commit && !win.isDestroyed())
    void bestEffort("remember the isolated server session", commit());
}

function commitPendingAppSwitch(alongside = false) {
  const win = desktop.mainWindow;
  commitServerWindow(alongside, reconcileServerWindows, serverWindowClosed, withDeferredThemeSync);
  if (win && !isSetupSaveInProgress()) commitServerSession(win);
  syncHostComputerAccess();
  void commitAppAppearance();
}
/**
 * Undo an open that could not be persisted. When a prior session exists, restore
 * it. On first run keep the connected window so the user can retry save.
 */
function abandonPendingAppSwitch(
  previousSetup: DesktopSetup | null,
  previousUrl: string | null,
): "restored" | "kept" {
  const previous = restoreServerWindow(previousSetup, previousUrl);
  if (previous) {
    activateDesktopMonitoring(desktop.currentTargetUrl ?? undefined, previous.webContents.session);
    const target = permissionTarget();
    if (target) void commitAppAppearance(target);
    else abandonAppAppearance(previous.webContents);
    // If setup was already closed (e.g. during a slow write), make the restored
    // session visible — otherwise macOS can be left with no shown window.
    if (desktop.setupWindow === null || desktop.setupWindow.isDestroyed()) {
      clearTimeout(desktop.warmWindowTimer);
      previous.show();
      previous.focus();
    }
    return "restored";
  }
  return "kept";
}
/**
 * After a renderer crash around save: restore prior setup when possible, otherwise
 * drop the crashed first-run window so setup remains the only recovery surface.
 */
async function recoverFromCrashedSave(
  previousSetup: DesktopSetup | null,
  previousUrl: string | null,
): Promise<string> {
  const outcome = abandonPendingAppSwitch(previousSetup, previousUrl);
  if (outcome === "kept") {
    if (desktop.mainWindow !== null && !desktop.mainWindow.isDestroyed())
      desktop.mainWindow.destroy();
    desktop.mainWindow = null;
    abandonAppAppearance(null);
    desktop.currentSetup = previousSetup;
    desktop.currentTargetUrl = previousUrl;
    if (previousUrl) {
      const restored = await resolveSessionForTarget(previousUrl);
      activateDesktopMonitoring(previousUrl, restored.value);
    } else activateDesktopMonitoring(undefined);
  }
  const message =
    previousSetup !== null
      ? t(
          "Could not open that server. Renderer stopped. The previous instance was restored for the next launch.",
        )
      : t("Could not open that server. Renderer stopped.");
  reportOpenFailure(message);
  return message;
}
function reopenAppWindow(focusComposer = false, afterOpen?: (win: BrowserWindow) => void) {
  if (isSetupSaveInProgress()) return;
  const joining = appOpener.pending();
  const url = desktop.currentTargetUrl;
  const opening = joining ?? (url === null ? null : appOpener.open(url));
  if (opening === null) return showSetupWindow(desktop.setupError);
  void opening.then((opened) => {
    if (!opened || desktop.quitting) return;
    if (!joining) commitPendingAppSwitch();
    deepLinks?.applyPending();
    if (focusComposer) focusDesktopComposer(desktop.mainWindow);
    if (desktop.mainWindow) afterOpen?.(desktop.mainWindow);
  });
}
// A duplicate launch could overwrite host-computer pairing and restart the running app's stack.
const hasSingleInstanceLock = app.requestSingleInstanceLock();
const browserSignIns = registerBrowserSignIns(
  app,
  (target) => shell.openExternal(target),
  (sender) => {
    const win = BrowserWindow.fromWebContents(sender);
    if (!win || win.isDestroyed()) return;
    if (win === desktop.mainWindow) clearTimeout(desktop.warmWindowTimer);
    revealSecondInstanceWindow(win);
  },
);
const deepLinks = hasSingleInstanceLock
  ? registerDeepLinkHandlers(app, {
      initialArgv: process.argv,
      isOpening: () => appOpener.busy() || isSetupSaveInProgress(),
      reopen: reopenAppWindow,
      onClosedPageServer: (link) =>
        void bestEffort(
          "open saved page server",
          openClosedPageServer(link, installApplicationMenu),
        ),
      onSsoLink: (link) => void bestEffort("desktop SSO return", browserSignIns.onSsoReturn(link)),
      onMcpOAuthLink: (link) => browserSignIns.onMcpOAuthReturn(link),
    })
  : undefined;
if (!hasSingleInstanceLock) app.quit();
else installGpuCrashFallback(app);
app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) return;
  if (app.isPackaged) app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME);
  installPermissions(session.defaultSession);
  const userDataDir = app.getPath("userData");
  const userStackDir = stackDir(userDataDir);
  const [savedLocale, , savedSetupState, localWebUrl, serverBundle] = await Promise.all([
    readUiLocale(userDataDir),
    startAppAppearance(userDataDir),
    readSavedSetup(userDataDir),
    process.env.RAKAZO_LOCAL_WEB_URL?.trim()
      ? Promise.resolve(process.env.RAKAZO_LOCAL_WEB_URL.trim())
      : readStackWebUrl(userStackDir, LOCAL_WEB_URL),
    nativeStackEligible({
      platform: process.platform,
      arch: process.arch,
      release: os.release(),
    })
      ? readServerBundle({
          resourcesPath: process.resourcesPath,
          packaged: app.isPackaged,
          override: process.env.RAKAZO_SERVER_BUNDLE,
        })
      : Promise.resolve(null),
    startAppIcon(userDataDir),
  ]);
  startDesktopLocale(savedLocale, app.getPreferredSystemLanguages()[0] ?? app.getLocale());
  desktop.currentSetup = savedSetupState.setup;
  desktop.savedServers = savedSetupState.servers;
  desktop.desktopUpdater = new DesktopUpdateController(
    updaterEnvironment,
    // Loaded only when a packaged build actually checks for updates.
    async () => {
      const module = await import("electron-updater");
      return (module.default ?? module).autoUpdater as unknown as ElectronAutoUpdater;
    },
    undefined,
    () => {
      desktop.quitting = desktop.installingUpdate = false;
    },
    process.platform === "linux"
      ? (update) => verifyDownloadedLinuxUpdate(update, (url, signal) => net.fetch(url, { signal }))
      : undefined,
  );
  followUpdateState(() => installApplicationMenu());
  desktop.desktopUpdater.subscribe((update) => prefetchForUpdate(desktop.localStack, update));
  const screenPermissions: ScreenPermissionApi = {
    isTrustedAccessibilityClient: (prompt) =>
      systemPreferences.isTrustedAccessibilityClient(prompt),
    getMediaAccessStatus: (type) => systemPreferences.getMediaAccessStatus(type),
    requestScreenCapture: () =>
      desktopCapturer.getSources({ types: ["window"], thumbnailSize: { width: 0, height: 0 } }),
  };
  const prepareComputerAccess = createComputerPermissionSetup({
    platform: process.platform,
    permissions: screenPermissions,
    showSetup: async (readyForRestart) => {
      const options: Electron.MessageBoxOptions = {
        type: "info",
        title: t("Mac app control"),
        message: readyForRestart
          ? t("Restart Rakazo to finish setup")
          : t("Set up Mac app control"),
        detail: readyForRestart
          ? undefined
          : t(
              "Commands already work. To use apps, allow Accessibility and Screen Recording for Rakazo in System Settings, then restart Rakazo.",
            ),
        buttons: readyForRestart
          ? [t("Restart Rakazo"), t("Not Now")]
          : [t("Open System Settings"), t("Restart Rakazo"), t("Not Now")],
        defaultId: 0,
        cancelId: readyForRestart ? 1 : 2,
        noLink: true,
      };
      const win = desktop.mainWindow;
      const { response } = await (win && !win.isDestroyed()
        ? dialog.showMessageBox(win, options)
        : dialog.showMessageBox(options));
      if (readyForRestart) return response === 0 ? "restart" : "later";
      return response === 0 ? "settings" : response === 1 ? "restart" : "later";
    },
    openSettings: () =>
      waitForComputerSetupReturn(app, () =>
        shell.openExternal("x-apple.systempreferences:com.apple.preference.security"),
      ),
    restart: () => {
      desktop.quitting = true;
      app.relaunch();
      app.quit();
    },
  });
  const createScreen = desktopScreenFactory({
    liveTarget: liveWindowTarget,
    watch: liveWindowFrames,
    control: macControlHelper,
    platform: process.platform,
    dir: path.join(userDataDir, "screen-driver", "bin"),
    fetch: (url) => net.fetch(url),
    permissions: screenPermissions,
    locked: () => powerMonitor.getSystemIdleState(1) === "locked",
    fitImage: (png, maxDimension) => {
      const image = nativeImage.createFromBuffer(png);
      const { width, height } = image.getSize();
      if (!width || !height) return undefined;
      const fitted = image.resize(
        width >= height ? { width: maxDimension } : { height: maxDimension },
      );
      return { png: fitted.toPNG(), ...fitted.getSize() };
    },
  });
  hostScreen = createScreen(path.join(userDataDir, "screen-driver", "home"));
  windowDevices = createWindowDevices({
    isActive: () => !isSetupSaveInProgress(),
    userDataDir,
    cipher: deviceTokenCipher(),
    device: async () => ({
      name: await deviceName(),
      platform:
        process.platform === "win32" || process.platform === "linux" ? process.platform : "darwin",
    }),
    confirm: (host) => confirmRemoteComputerAccess(host),
    confirmBrowserEgress,
    prepareAccess: prepareComputerAccess,
    connect: (origin, token, events) => {
      const root = remoteComputerRoot(userDataDir, origin);
      return startUserDeviceClient({
        serverUrl: origin,
        token,
        root,
        screen: createScreen(path.join(root, "screen-driver")),
        ...events,
      });
    },
  });
  const resourceDir = stackResourceDir({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
  });
  const imageTag = resolveImageTag({
    version: app.getVersion(),
    packaged: app.isPackaged,
    override: process.env.RAKAZO_IMAGE_TAG,
  });
  const probe = (url: string, signal: AbortSignal, token: string) =>
    probeManagedStack(url, token, signal);
  const randomHex = (bytes: number) => randomBytes(bytes).toString("hex");
  // Must exist before the stack controller: its lifecycle transitions refresh the stop item.
  const stopStackMenu = new StackStopMenuAvailability(() => installApplicationMenu());
  const onState = (state: DesktopLocalStackState) => {
    if (desktop.setupWindow !== null && !desktop.setupWindow.isDestroyed()) {
      desktop.setupWindow.webContents.send("desktop.setup.stack.changed", state);
    }
    // A stack can start or stop without a server switch; its phase transitions refresh
    // the stop item.
    stopStackMenu.stackChanged(state.phase);
  };
  // Read again when the choice is settled later: Docker or either stack may have changed since.
  const stackFacts = async () => ({
    ...stackExists(userStackDir, existsSync),
    // Installed but not running keeps the Docker path; no Docker at all leaves nothing to keep.
    dockerInstalled: resolveDockerBinary(process.platform, process.env, existsSync) !== null,
    choice: await readStackChoice(userStackDir),
  });
  const decideStack = async () =>
    chooseStack({ eligible: serverBundle !== null, ...(await stackFacts()) });
  const choice = await decideStack();
  const moveDeps = {
    stackDir: userStackDir,
    platform: process.platform,
    env: process.env,
    exists: existsSync,
    run: runDocker,
    sleep: defaultSleep,
  };
  const stackDeps = {
    stackDir: userStackDir,
    resourceDir,
    localWebUrl,
    imageTag,
    run: runDocker,
    exists: existsSync,
    probe,
    verifyAlias: stackAddressVerifier(userStackDir, sessionLoading),
    randomHex,
    onState,
    // A confirmed reuse changes no phase; the menu must hear about it separately.
    onReuseConfirmed: () => stopStackMenu.reuseConfirmed(),
  };
  const nativeStack = (bundle: ServerBundle, moving: boolean) =>
    new NativeStackController({
      ...stackDeps,
      hostComputer: desktop.hostComputer?.connection,
      serverBundle: bundle,
      forkNode: forkUtility,
      env: process.env,
      uid: process.getuid?.() ?? 0,
      fetch: (url, init) => net.fetch(url, { ...init, bypassCustomProtocolHandlers: true }),
      importFromDocker: moving ? (target) => moveDockerStack(moveDeps, target) : undefined,
    });
  const dockerStack = () =>
    new LocalStackController({
      ...stackDeps,
      hostComputer: desktop.hostComputer?.connection,
      platform: process.platform,
      env: process.env,
      launchDockerApp: (binary) => launchDockerApp(process.platform, binary),
    });
  const useStack = async (selected: StackChoice) => {
    const bundle = selected === "native" ? serverBundle : null;
    const moving = bundle !== null && moveAccepted(await stackFacts());
    // The stack can still run with local computer access disabled.
    desktop.hostComputer = await bestEffort(
      "start the desktop computer bridge",
      prepareHostComputer(userDataDir, bundle === null ? "docker" : "native", hostScreen),
    );
    desktop.localStack = bundle === null ? dockerStack() : nativeStack(bundle, moving);
    prefetchForUpdate(desktop.localStack, desktop.desktopUpdater.state());
  };
  // Setup can read the Docker controller's idle state while the move choice is pending.
  // Opening or starting the local stack waits for that choice before preparing the bridge.
  if (choice === "ask") desktop.localStack = dockerStack();
  else await useStack(choice);
  const settleLocalStack = settleStackWhenNeeded(
    choice,
    async () => {
      const settled = await decideStack();
      return settled === "ask" ? offerDockerMove(userStackDir) : settled;
    },
    useStack,
  );
  if (desktop.currentSetup?.mode === "new") await settleLocalStack();
  const target = await savedStartupTarget(userDataDir, {
    envUrl: process.env.RAKAZO_WEB_URL,
    saved: desktop.currentSetup,
    forceSetup: process.env.RAKAZO_FORCE_SETUP === "1",
  });
  if (process.env.RAKAZO_PERFORMANCE_CLEAR_CACHE === "1") {
    const cacheSessions = new Set<Session>([session.defaultSession]);
    if (target.kind === "app") {
      cacheSessions.add((await resolveSessionForTarget(target.url)).value);
    }
    await Promise.all(
      [...cacheSessions].flatMap((value) => [value.clearCache(), value.clearCodeCaches({})]),
    );
    markOnce("rk:main:caches-cleared");
  }
  installApplicationMenu();
  // Signing an MCP server in again with another account starts from an empty
  // browser: no cookies, no cached login pages, no stored site data.
  handleIpc("desktop.mcpBrowser.clear", async (_event, serverId) => {
    const target = permissionTarget();
    if (!target || !isMcpOAuthServerId(serverId))
      throw new Error("Invalid sign-in browser request.");
    const browser = session.fromPartition(mcpOAuthPartition(target.url, serverId));
    await Promise.all([
      browser.clearStorageData(),
      browser.clearCache(),
      browser.clearAuthCache(),
      browser.clearCodeCaches({}),
    ]);
  });
  handleIpc(
    "desktop.computer.requestAccess",
    createComputerAccessHandler({
      isSwitching: isSetupSaveInProgress,
      persistHostChoice: () => persistHostChoice("this-mac"),
      syncHostComputerAccess,
      prepareAccess: prepareComputerAccess,
    }),
  );
  handleIpc("desktop.computer.revokeAccess", async (event) => {
    if (isManagedComputerRequest(event)) await revokeLocalComputerAccess();
  });
  registerUserDeviceIpc();
  handleIpc(
    "desktop.locale.set",
    createLocaleHandler((locale) => writeUiLocale(userDataDir, locale), installApplicationMenu),
  );
  const tray = registerTrayAndPointAsk(reopenAppWindow, screenPermissions);
  refreshTray = tray.refreshMenu;
  if (process.platform === "darwin") {
    const helper = app.isPackaged
      ? path.join(process.resourcesPath, "speech", "rakazo-speech")
      : path.join(app.getAppPath(), "build", "speech", "rakazo-speech");
    const speech = createSystemSpeech(permissionTarget, (language) =>
      spawn(helper, [language], { stdio: "pipe" }),
    );
    handleIpc("desktop.speech.start", (event, language, session) =>
      speech.start(event, language, session),
    );
    handleIpc("desktop.speech.stop", (event, session) => speech.stop(event, session));
    handleIpc("desktop.speech.abort", (event, session) => speech.abort(event, session));
    registerMacApps(userDataDir, installApplicationMenu);
  }
  handleIpc("desktop.checkout.open", (_event, url) => openCheckout(url, shell.openExternal));
  handleIpc(
    "desktop.clipboard.write",
    createClipboardHandler(permissionTarget, (text) => clipboard.writeText(text)),
  );
  handleIpc("desktop.passkeys.rpIds", () => passkeyRpIds);
  registerPhoneAccessIpc(userStackDir);
  registerPageApps(userDataDir);
  handleIpc("desktop.monitoring.enabled", () => reportsErrors);
  registerMenuIpc(() => installApplicationMenu());
  registerWindowControls();
  const updateState = () => desktop.desktopUpdater.state();
  handleIpc("desktop.update.state", updateState, updateState);
  handleIpc("desktop.update.check", () => desktop.desktopUpdater.check(true), updateState);
  handleIpc("desktop.update.download", () => desktop.desktopUpdater.download(), updateState);
  handleIpc("desktop.update.install", () => installUpdate(), updateState);
  handleIpc("desktop.offline.state", (event) => offlineStateFor(event.sender));
  handleIpc("desktop.offline.retry", (event) => retryOfflineWindow(event.sender));
  handleIpc("desktop.offline.changeServer", () => void showSetupWindow());
  registerSetupIpc({
    userDataDir,
    appOpener,
    probeServer,
    reconcileServerWindows,
    syncHostComputerAccess,
    commitPendingAppSwitch,
    commitServerSession,
    abandonPendingAppSwitch,
    recoverFromCrashedSave,
    stopStackLeftBehind: (previousMode) =>
      stopStackLeftBehind({
        mode: managedWindowOpen() ? "new" : "existing",
        serverUrls: openServerUrls(),
        previousMode,
        stack: desktop.localStack,
        rebuildMenu: () => installApplicationMenu(),
      }),
    settleLocalStack,
    applyPendingLinks: () => deepLinks?.applyPending(),
  });
  const openInitialServer = async (url: string) => {
    if (!(await tray.openFirstWindow(() => appOpener.open(url)))) return;
    commitPendingAppSwitch();
    destroySetupWindow();
  };
  // Register before startup awaits so macOS dock clicks during probe/open are handled.
  deepLinks?.registerActivate();
  if (target.kind === "setup") {
    showSetupWindow();
  } else if (target.source === "saved" && desktop.currentSetup?.mode === "new") {
    const managedUrl = managedLocalOpenUrl(target.url, desktop.localStack.webUrl());
    const managedStackReady =
      managedUrl !== null ? await desktop.localStack.matchesDesiredStack() : false;
    if (managedStackReady && managedUrl !== null) {
      await openInitialServer(managedUrl);
    } else {
      // Missing, stale, foreign, or owned by another process: reconcile the
      // app-managed stack before any API or computer traffic is allowed.
      void desktop.localStack.start();
      showSetupWindow();
    }
  } else {
    // A stack an earlier session left running is taken back when it answers at the saved address.
    if (target.source === "saved") await desktop.localStack.servesAddress(target.url);
    await openInitialServer(target.url);
  }
  deepLinks?.finishStartup(tray.startTray());
});
quitWithLastWindow(app, () => BrowserWindow.getAllWindows(), desktop);
app.on("quit", (_event, exitCode) => {
  if (exitCode === 0) desktop.desktopUpdater?.installOnQuit();
});
app.on("before-quit", (event) => {
  desktop.quitting = true;
  // A stop from a server switch must settle before the updater can take over the quit.
  const waiting =
    pendingAppAppearanceSave() ??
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
  windowDevices?.close();
  void hostScreen?.close();
  desktop.localStack?.abort();
});
