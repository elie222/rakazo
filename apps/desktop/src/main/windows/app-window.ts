import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AppIcon } from "@rakazo/contracts";
import { DEFAULT_APP_ICON } from "@rakazo/contracts";
import { requestDeadline, withAbort } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import type { Session } from "electron";
import { app, BrowserWindow, Menu, nativeTheme, screen, session, shell } from "electron";
import {
  mcpLoopbackRefusalFrom,
  mcpOAuthCallbackFrom,
  oauthCallbackFrom,
} from "../auth/oauth-callback.js";
import { appWindowTargets, desktop } from "../desktop-state.js";
import { t, withDetail } from "../i18n.js";
import { handleIpc } from "../ipc/ipc.js";
import { PAGE_APPS_ARGUMENT, pageAppsSupported } from "../page-apps/page-apps-support.js";
import { installServerHeaders } from "../setup/server-request-headers.js";
import {
  probeFailureMessage,
  safeExternalUrl,
  serverHeadersFor,
  servesBundledRenderer,
  sessionPartitionForServerUrl,
} from "../setup/setup-config.js";
import {
  appIconFile,
  createAppIconSetHandler,
  currentAppIcon,
  loadAppIcon,
} from "../system/app-icon.js";
import type { DesktopThemeTarget } from "../system/appearance.js";
import {
  abandonPendingAppearance,
  appWindowUsesDarkColors,
  bindPendingAppearanceSender,
  clearAppearanceForSender,
  commitPendingAppearance,
  isSetupAppearanceForced,
  pendingAppearanceSave,
  preparePendingAppearance,
  registerDesktopAppearance,
  systemUsesDarkColors,
} from "../system/appearance.js";
import { DESKTOP_PUSH_BUILD } from "../system/desktop-push.js";
import { reportDesktopError } from "../system/monitoring.js";
import type { LocalSignup } from "../this-computer/local-signup.js";
import { LAUNCH_CHECK_DELAY_MS } from "../updates/auto-update.js";
import type { AppDocumentState } from "./app-document-state.js";
import { waitForMountedAppDocument } from "./app-document-state.js";
import type { AppTarget } from "./app-frame.js";
import { contextMenuTemplate } from "./context-menu.js";
import { historyTarget } from "./history-navigation.js";
import {
  bundledRendererCandidates,
  bundledRendererHeaders,
  forwardedRendererRequestInit,
  immutableRendererAsset,
  isRendererAssetMiss,
} from "./renderer-assets.js";
import { installRendererRecovery } from "./renderer-recovery.js";
import {
  hasOtherServerWindow,
  openServerUrls,
  usesManagedRenderer,
  warmWindows,
  windowForServer,
} from "./server-windows.js";
import { SSO_BROWSER_ARGUMENT, ssoBrowserSupported } from "./sso-browser-support.js";
import {
  mcpOAuthPartition,
  mcpOAuthPopupServerId,
  oauthPopupSessionPreferences,
  shouldOpenInAppPopup,
} from "./window-open.js";
import type { SavedBackground, SavedWindowBounds } from "./window-options.js";
import {
  appWindowBackground,
  browserWindowOptions,
  developmentIconFile,
  paintedBackground,
  parseSavedBackground,
  parseSavedWindowBounds,
  restorableWindowBounds,
  serverSavedBackground,
  systemWindowBackground,
  warmWindowTtlMs,
} from "./window-options.js";

export const PROBE_TIMEOUT_MS = 15_000;
/** The server or the network refused the page; the setup window says so and the server logs its side. */
export class ServerUnavailable extends Error {}
const bundledRendererInstallations = new Map<string, string>();
const WARM_WINDOW_TTL_MS = warmWindowTtlMs(process.env.RAKAZO_WARM_WINDOW_TTL_MS);
/** Test hook: how long a loaded page may take to mount the app before the server is rejected. */
const appMountTimeout = Number(process.env.RAKAZO_APP_MOUNT_TIMEOUT_MS);
const APP_MOUNT_TIMEOUT_MS = appMountTimeout > 0 ? appMountTimeout : undefined;
export function markOnce(name: string) {
  if (performance.getEntriesByName(name).length === 0) performance.mark(name);
}
/** Dock/taskbar icon for unpackaged launches; packaged builds get theirs from electron-builder. */
function developmentIcon() {
  if (app.isPackaged) return undefined;
  const icon = path.join(app.getAppPath(), "assets", developmentIconFile(process.platform));
  return existsSync(icon) ? icon : undefined;
}
function appIconsDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, "app-icons")
    : path.join(app.getAppPath(), "assets", "app-icons");
}
function applyAppIcon(icon: AppIcon) {
  const file = appIconFile(appIconsDir(), icon, process.platform);
  if (process.platform === "darwin") app.dock?.setIcon(file);
  else for (const win of BrowserWindow.getAllWindows()) win.setIcon(file);
}
/** Before any window opens, so the first one already wears the saved icon. */
export async function startAppIcon(userDataDir: string) {
  await loadAppIcon(userDataDir);
  const icon = windowIcon();
  if (process.platform === "darwin" && icon) app.dock?.setIcon(icon);
  handleIpc("desktop.appIcon.get", currentAppIcon, currentAppIcon);
  handleIpc(
    "desktop.appIcon.set",
    createAppIconSetHandler(userDataDir, applyAppIcon, (error) =>
      reportDesktopError(error, "desktop.ipc"),
    ),
  );
}
const windowThemeColors = new WeakMap<
  Pick<BrowserWindow, "setBackgroundColor">,
  { color: string; darkMode: boolean; forcedBySetup: boolean }
>();

/** Recompute the live window's background after setup releases forced dark chrome. */
export function refreshAppWindowBackground(theme?: DesktopThemeTarget) {
  const win = desktop.mainWindow;
  const url = win ? appWindowTargets.get(win) : undefined;
  if (
    !win ||
    win.isDestroyed() ||
    url === undefined ||
    typeof win.setBackgroundColor !== "function"
  ) {
    return;
  }
  const targetOrigin = safeOrigin(url);
  const darkMode = appWindowUsesDarkColors(theme);
  const live = windowThemeColors.get(win);
  if (live && (!live.forcedBySetup || live.darkMode === darkMode)) {
    win.setBackgroundColor(live.color);
    if (!isSetupAppearanceForced() && desktop.replacedAppWindow === null) {
      saveWindowBackground(live.color, targetOrigin, theme);
    }
    return;
  }
  windowThemeColors.delete(win);
  win.setBackgroundColor(
    appWindowBackground(serverSavedBackground(lastPaintedBackground(), targetOrigin), darkMode),
  );
}

/** Before any window opens, sync native frame theme and listen for renderer updates. */
export async function startAppAppearance(userDataDir: string) {
  await registerDesktopAppearance(userDataDir, nativeTheme, (error) =>
    reportDesktopError(error, "desktop.startup"),
  );
}

/** Promote the active pending window's appearance once an open or server switch commits. */
export function commitAppAppearance(focused?: AppTarget) {
  if (focused) {
    preparePendingAppearance(focused.url, nativeTheme);
    bindPendingAppearanceSender(focused.webContents);
  }
  return commitPendingAppearance(nativeTheme);
}

/** Restore appearance to the surviving window after an open or switch fails. */
export function abandonAppAppearance(survivingSender: unknown | null) {
  abandonPendingAppearance(survivingSender, nativeTheme);
}

/** In-flight appearance persistence promise to flush before quit, or null when idle. */
export function pendingAppAppearanceSave() {
  return pendingAppearanceSave();
}
/** The icon the person picked, else the development icon for unpackaged launches. */
export function windowIcon() {
  const icon = currentAppIcon();
  if (icon === DEFAULT_APP_ICON) return developmentIcon();
  return appIconFile(appIconsDir(), icon, process.platform);
}
function sessionPartitionKey(targetUrl: string) {
  return sessionPartitionForServerUrl(targetUrl);
}
function legacyDefaultSessionFlag(partition: string) {
  return path.join(
    app.getPath("userData"),
    `legacy-default-${partition.replace(/[^a-zA-Z0-9_-]/g, "_")}.flag`,
  );
}
function isolatedPartitionFlag(partition: string) {
  return path.join(
    app.getPath("userData"),
    `isolated-partition-${partition.replace(/[^a-zA-Z0-9_-]/g, "_")}.flag`,
  );
}
/**
 * Prefer the default session when that origin already has cookies or site
 * storage there, so upgrades keep localStorage/IndexedDB. Fresh origins get
 * an isolated partition.
 */
export async function resolveSessionForTarget(targetUrl: string) {
  const partition = sessionPartitionKey(targetUrl);
  if (partition === null) {
    return { partition: null, value: session.defaultSession };
  }
  if (existsSync(isolatedPartitionFlag(partition))) {
    return { partition, value: session.fromPartition(partition) };
  }
  // Domain cookies and packaged protocol handlers belong to the whole session.
  // Reserve the legacy profile for one server, including while a switch is pending.
  const target = new URL(targetUrl);
  const overlay = bundledRendererInstallations.get(`default:${target.protocol}`);
  const legacyInUse = openServerUrls().some(
    (url) =>
      new URL(url).origin !== target.origin &&
      windowForServer(url)?.webContents.session === session.defaultSession,
  );
  if (legacyInUse || (overlay && overlay !== target.origin)) {
    // An abandoned open must not displace a legacy sign-in on the next launch.
    return {
      partition,
      value: session.fromPartition(partition),
      commitIsolation: () =>
        writeFile(isolatedPartitionFlag(partition), new Date().toISOString(), "utf8"),
    };
  }
  if (existsSync(legacyDefaultSessionFlag(partition))) {
    return { partition: null, value: session.defaultSession };
  }
  const origin = safeOrigin(targetUrl);
  if (origin !== null) {
    let cookiesChecked = false;
    try {
      const defaultCookies = await session.defaultSession.cookies.get({ url: origin });
      cookiesChecked = true;
      if (defaultCookies.length > 0) {
        await writeFile(legacyDefaultSessionFlag(partition), new Date().toISOString(), "utf8");
        return { partition: null, value: session.defaultSession };
      }
    } catch {
      // Continue with a storage probe when the profile looks pre-partition.
    }
    let isolated: Session | undefined;
    if (cookiesChecked) {
      try {
        isolated = session.fromPartition(partition);
        const isolatedCookies = await isolated.cookies.get({ url: origin });
        if (isolatedCookies.length > 0) {
          try {
            await writeFile(isolatedPartitionFlag(partition), new Date().toISOString(), "utf8");
          } catch {
            // Best-effort cache; the next launch can re-check if writing fails.
          }
          return { partition, value: isolated };
        }
      } catch {
        // Fall through to the default-session probe when the partition cannot be read.
      }
    }
    if (defaultSessionProfileExists()) {
      const originData = await defaultSessionHasOriginData(origin);
      if (originData === "present") {
        try {
          await writeFile(legacyDefaultSessionFlag(partition), new Date().toISOString(), "utf8");
        } catch {
          // Flag is best-effort; still stay on the default session this launch.
        }
        return { partition: null, value: session.defaultSession };
      }
      if (originData === "unknown") {
        // The probe did not read the default profile. Re-check the isolated
        // partition in case cookies arrived while the probe was in flight;
        // otherwise stay on the default session without recording a legacy flag.
        const candidate = isolated ?? session.fromPartition(partition);
        try {
          const cookies = await candidate.cookies.get({ url: origin });
          if (cookies.length > 0) return { partition, value: candidate };
        } catch {
          // The partition's cookies could not be read; its session is undetermined.
        }
        return { partition: null, value: session.defaultSession };
      }
      if (originData === "refused") {
        // Navigation was refused, so storage was not inspected; use the isolated partition
        // without caching the negative result.
        return { partition, value: session.fromPartition(partition) };
      }
    }
    if (cookiesChecked) {
      try {
        const postProbeCookies = await session.defaultSession.cookies.get({ url: origin });
        if (postProbeCookies.length === 0) {
          await writeFile(isolatedPartitionFlag(partition), new Date().toISOString(), "utf8");
        }
      } catch {
        // Best-effort cache; the next launch can re-check if writing fails.
      }
    }
  }
  return { partition, value: session.fromPartition(partition) };
}
/** Gets the showing window's session when available, without opening a profile probe window. */
export function sessionLoading(url: string): Session {
  const showing = windowForServer(url) ?? desktop.mainWindow;
  if (showing !== null && !showing.isDestroyed() && appWindowTargets.get(showing) === url)
    return showing.webContents.session;
  const partition = sessionPartitionForServerUrl(url);
  return partition === null ? session.defaultSession : session.fromPartition(partition);
}
function defaultSessionProfileExists() {
  const root = app.getPath("userData");
  return (
    existsSync(path.join(root, "Local Storage")) ||
    existsSync(path.join(root, "IndexedDB")) ||
    existsSync(path.join(root, "Cookies")) ||
    existsSync(path.join(root, "Network", "Cookies")) ||
    existsSync(path.join(root, "Cache Storage"))
  );
}
/**
 * Page storage in the default session means a pre-partition install for this origin.
 * "unknown" means the probe timed out or its window closed before it could read storage.
 */
async function defaultSessionHasOriginData(
  origin: string,
): Promise<"present" | "absent" | "refused" | "unknown"> {
  const probe = new BrowserWindow({
    show: false,
    width: 1,
    height: 1,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  // Increment only after construction succeeds so a throw cannot leave the
  // counter stuck > 0 and permanently block quit on Windows/Linux.
  desktop.liveProbeWindows++;
  const cancel = new AbortController();
  probe.once("closed", () => cancel.abort());
  const deadline = requestDeadline(PROBE_TIMEOUT_MS, "Session probe timed out.", cancel.signal);
  try {
    await withAbort(probe.loadURL(origin), deadline.signal);
    if (probe.isDestroyed()) return "unknown";
    const loadedUrl = probe.webContents.getURL?.();
    if (loadedUrl && safeOrigin(loadedUrl) !== origin) return "unknown";
    // Only persistent storage can belong to a pre-partition install; sessionStorage
    // is per-window, so anything there was written by this probe's own navigation.
    const hasData = await withAbort(
      probe.webContents.executeJavaScript(`(async () => {
      if (localStorage.length > 0) return true;
      if (typeof indexedDB !== "undefined" && indexedDB.databases) {
        try {
          const databases = await indexedDB.databases();
          if (databases.length > 0) return true;
        } catch {}
      }
      if (typeof caches !== "undefined") {
        try {
          const keys = await caches.keys();
          if (keys.length > 0) return true;
        } catch {}
      }
      return false;
    })()`),
      deadline.signal,
    );
    return hasData === true ? "present" : "absent";
  } catch {
    return deadline.signal.aborted || probe.isDestroyed() ? "unknown" : "refused";
  } finally {
    deadline.dispose();
    if (!probe.isDestroyed()) {
      probe.webContents.stop();
      probe.destroy();
    }
    desktop.liveProbeWindows--;
  }
}
function windowBackgroundFile() {
  return path.join(app.getPath("userData"), "window-background");
}
function lastPaintedBackground() {
  try {
    return parseSavedBackground(readFileSync(windowBackgroundFile(), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      reportDesktopError(error, "desktop.startup");
    return null;
  }
}
/** Written at once: a few bytes, only when the page's colors change, and a quit cannot drop it. */
function saveBackground(saved: SavedBackground) {
  try {
    writeFileSync(windowBackgroundFile(), JSON.stringify(saved));
  } catch (error) {
    reportDesktopError(error, "desktop.startup");
  }
}

function saveWindowBackground(
  color: string,
  targetOrigin: string | null,
  theme?: DesktopThemeTarget,
) {
  saveBackground({
    color,
    systemUsesDarkColors: systemUsesDarkColors(theme),
    ...(targetOrigin === null ? {} : { origin: targetOrigin }),
  });
}

/** Update live window background immediately, persisting only when setup is not forcing dark mode. */
export function applyWindowThemeColor(
  win: Pick<BrowserWindow, "setBackgroundColor">,
  color: string | null | undefined,
  persist: () => boolean,
  targetOrigin: string | null,
  theme: DesktopThemeTarget = nativeTheme,
): void {
  const background = paintedBackground(color);
  if (background === null) return;
  win.setBackgroundColor(background);
  const forcedBySetup = isSetupAppearanceForced();
  windowThemeColors.set(win, {
    color: background,
    darkMode: forcedBySetup || appWindowUsesDarkColors(theme),
    forcedBySetup,
  });
  if (!persist() || forcedBySetup) return;
  saveWindowBackground(background, targetOrigin, theme);
}
const SAVE_BOUNDS_DELAY_MS = 500;
function windowBoundsFile() {
  return path.join(app.getPath("userData"), "window-bounds.json");
}
function savedWindowBounds() {
  let text: string;
  try {
    text = readFileSync(windowBoundsFile(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      reportDesktopError(error, "desktop.startup");
    return null;
  }
  return restorableWindowBounds(
    parseSavedWindowBounds(text),
    screen.getAllDisplays().map((display) => display.workArea),
  );
}
function currentWindowBounds(win: BrowserWindow): SavedWindowBounds {
  return { ...win.getNormalBounds(), maximized: win.isMaximized(), fullScreen: win.isFullScreen() };
}
/** Synchronous, so a later save can never land before an earlier one and quitting cannot lose it. */
function saveWindowBounds(win: BrowserWindow) {
  try {
    writeFileSync(windowBoundsFile(), JSON.stringify(currentWindowBounds(win)), "utf8");
  } catch (error) {
    reportDesktopError(error, "desktop.startup");
  }
}
/** Remembers where the app window is so the next one opens there; a replaced window stops counting. */
function rememberWindowBounds(win: BrowserWindow) {
  let timer: NodeJS.Timeout | undefined;
  const current = () => desktop.mainWindow === win && !win.isDestroyed();
  const saveSoon = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (current()) saveWindowBounds(win);
    }, SAVE_BOUNDS_DELAY_MS);
  };
  win.on("move", saveSoon);
  win.on("resize", saveSoon);
  win.on("maximize", saveSoon);
  win.on("unmaximize", saveSoon);
  win.on("enter-full-screen", saveSoon);
  win.on("leave-full-screen", saveSoon);
  win.on("close", () => {
    clearTimeout(timer);
    if (current()) saveWindowBounds(win);
  });
  win.once("closed", () => clearTimeout(timer));
}
export function createWindow(
  url: string,
  partition: string | null,
  options?: { waitForMount?: boolean; alongside?: boolean; signup?: LocalSignup },
) {
  markOnce("rk:main:window-create-start");
  const hidden = desktop.launchHidden && desktop.mainWindow === null;
  const icon = windowIcon();
  // A window being replaced may have moved within the save delay; record it so this one opens there.
  if (desktop.mainWindow && !desktop.mainWindow.isDestroyed()) saveWindowBounds(desktop.mainWindow);
  const saved = savedWindowBounds();
  if (options?.alongside && saved) {
    // Leave the first window visible and keep the new title bar on the same display.
    const area = screen.getDisplayMatching(saved).workArea;
    saved.x = Math.max(area.x, Math.min(saved.x + 28, area.x + area.width - saved.width));
    saved.y = Math.max(area.y, Math.min(saved.y + 28, area.y + area.height - saved.height));
    saved.fullScreen = false;
    saved.maximized = false;
  }
  const targetOrigin = safeOrigin(url);
  preparePendingAppearance(url, nativeTheme);
  // What the preload offers depends on where the app runs, so main says so when it starts the window.
  const additionalArguments = [
    ...(DESKTOP_PUSH_BUILD ? ["--rakazo-desktop-push"] : []),
    ...(pageAppsSupported() ? [PAGE_APPS_ARGUMENT] : []),
    ...(ssoBrowserSupported() ? [SSO_BROWSER_ARGUMENT] : []),
  ];
  const win = new BrowserWindow({
    ...browserWindowOptions(process.platform, screen.getPrimaryDisplay().workAreaSize),
    backgroundColor: appWindowBackground(
      serverSavedBackground(lastPaintedBackground(), targetOrigin),
      appWindowUsesDarkColors(nativeTheme),
    ),
    ...(saved === null
      ? {}
      : {
          x: saved.x,
          y: saved.y,
          width: saved.width,
          height: saved.height,
          // On macOS, passing fullscreen: false also disables the native full-screen control.
          ...(saved.fullScreen ? { fullscreen: true } : {}),
        }),
    ...(icon ? { icon } : {}),
    ...(hidden ? { show: false } : {}),
    webPreferences: {
      preload: path.join(import.meta.dirname, "preload.cjs"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      // Cache the page's compiled scripts on their first load, not only after Chromium has
      // seen them run a few times, so the launch right after an update is fast too.
      v8CacheOptions: "bypassHeatCheck",
      ...(partition === null ? {} : { partition }),
      ...(additionalArguments.length > 0 ? { additionalArguments } : {}),
    },
  });
  if (saved?.maximized === true && !saved.fullScreen)
    if (hidden) win.once("show", () => win.maximize());
    else win.maximize();
  const contents = win.webContents;
  const removeHeaders = installServerHeaders(
    contents.session,
    desktop.currentSetup,
    contents.id,
    options?.signup,
  );
  if (removeHeaders) win.once("closed", removeHeaders);
  bindPendingAppearanceSender(contents);
  // The page names its background in its theme-color meta tag, including an appearance picked
  // in settings; the window keeps it for resizes and opens in it next time.
  contents.on("did-change-theme-color", (_event, color) => {
    applyWindowThemeColor(
      win,
      color,
      () => desktop.mainWindow === win && desktop.replacedAppWindow === null,
      targetOrigin,
    );
  });
  desktop.mainWindow = win;
  appWindowTargets.set(win, url);
  rememberWindowBounds(win);
  // Intentional OAuth flows open the provider's authorize page via a named
  // window; give those and same-origin popups a normal frame. Everything else
  // opens in the system browser so a connected server cannot navigate us away.
  // Hoisted for loopback OAuth capture so MCP/in-app localhost callbacks are skipped.
  const appOrigin = targetOrigin ?? safeOrigin(url);
  win.webContents.setWindowOpenHandler(({ url: childUrl, frameName }) => {
    if (shouldOpenInAppPopup(appOrigin, childUrl, frameName)) {
      // An MCP server signs in through a jar of its own so accounts never mix.
      const mcpServerId = mcpOAuthPopupServerId(frameName);
      const icon = windowIcon();
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          ...oauthPopupWindowOptions(
            mcpServerId === null ? partition : mcpOAuthPartition(url, mcpServerId),
          ),
          ...(icon ? { icon } : {}),
        },
      };
    }
    const external = safeExternalUrl(childUrl);
    if (external !== null) void bestEffort("open external link", shell.openExternal(external));
    return { action: "deny" };
  });
  // Signing in lands on a new page; pair then instead of waiting for the next launch.
  const pairAfterNavigation = () => {
    if (desktop.mainWindow === win) void desktop.userDevices?.pair();
  };
  win.webContents.on("did-navigate", pairAfterNavigation);
  win.webContents.on("did-navigate-in-page", pairAfterNavigation);
  // Server redirects skip will-navigate, so a same-origin link could otherwise land elsewhere.
  const keepOnAppOrigin = (event: Electron.Event<{ url: string; isMainFrame: boolean }>) => {
    if (!event.isMainFrame) return;
    if (targetOrigin !== null && safeOrigin(event.url) === targetOrigin) return;
    event.preventDefault();
    const external = safeExternalUrl(event.url);
    if (external !== null) void bestEffort("open external link", shell.openExternal(external));
  };
  win.webContents.on("context-menu", (_event, params) => {
    Menu.buildFromTemplate(contextMenuTemplate(params)).popup({ window: win });
  });
  // Trackpad swipes and mouse side buttons step through the app's history, as in a browser.
  // Each server has its own window, so its history starts at this server's first page.
  const stepHistory = (gesture: string) => {
    const history = win.webContents.navigationHistory;
    const index = historyTarget(
      gesture,
      {
        urls: history.getAllEntries().map((entry) => entry.url),
        activeIndex: history.getActiveIndex(),
      },
      targetOrigin,
    );
    if (index !== null) history.goToIndex(index);
  };
  win.on("swipe", (_event, direction) => stepHistory(direction));
  win.on("app-command", (_event, command) => stepHistory(command));
  win.webContents.on("will-navigate", keepOnAppOrigin);
  win.webContents.on("will-redirect", keepOnAppOrigin);
  // The popup has no address bar, so a loopback redirect would otherwise strand
  // the user on a blank window holding the authorization code in a URL they
  // cannot read. Capture it here and hand it to the app instead.
  win.webContents.on("did-create-window", (popup, { frameName }) => {
    const mcpServerId = mcpOAuthPopupServerId(frameName);
    const capture = (details: {
      preventDefault: () => void;
      url: string;
      isMainFrame?: boolean;
    }) => {
      // will-redirect can fire for iframes; only the top-level callback counts.
      if (details.isMainFrame === false) return;
      if (mcpServerId !== null && appOrigin !== null) {
        // The app's own callback, or a refusal on a loopback redirect that is not the app's.
        const mcpCallback =
          mcpOAuthCallbackFrom(details.url, appOrigin) ??
          (safeOrigin(details.url) === appOrigin ? undefined : mcpLoopbackRefusalFrom(details.url));
        if (mcpCallback) {
          details.preventDefault();
          if (!win.isDestroyed())
            win.webContents.send("desktop.mcpBrowser.callback", {
              serverId: mcpServerId,
              ...mcpCallback,
            });
          if (!popup.isDestroyed()) popup.close();
          return;
        }
      }
      const callback = oauthCallbackFrom(details.url, {
        frameName,
        excludeOrigins: appOrigin !== null ? [appOrigin] : [],
      });
      if (!callback) return;
      details.preventDefault();
      if (!win.isDestroyed()) win.webContents.send("desktop.oauth.callback", callback);
      if (!popup.isDestroyed()) popup.close();
    };
    popup.webContents.on("will-redirect", (details) => capture(details));
    popup.webContents.on("will-navigate", (details) => capture(details));
  });
  win.on("show", () => warmWindows.delete(win));
  win.on("close", (event) => {
    if (
      process.platform === "darwin" &&
      !desktop.quitting &&
      !hasOtherServerWindow(win) &&
      process.env.RAKAZO_DISABLE_WARM_WINDOW !== "1"
    ) {
      event.preventDefault();
      warmWindows.add(win);
      win.hide();
      clearTimeout(desktop.warmWindowTimer);
      desktop.warmWindowTimer = setTimeout(() => {
        if (desktop.mainWindow === win && !win.isDestroyed() && !win.isVisible()) win.destroy();
      }, WARM_WINDOW_TTL_MS);
    }
  });
  win.once("closed", () => {
    clearTimeout(desktop.warmWindowTimer);
    windowThemeColors.delete(win);
    if (desktop.mainWindow === win) desktop.mainWindow = null;
    clearAppearanceForSender(contents, nativeTheme);
  });
  markOnce("rk:main:window-created");
  if (win.isVisible()) markOnce("rk:main:window-shown");
  win.once("show", () => markOnce("rk:main:window-shown"));
  win.once("ready-to-show", () => markOnce("rk:main:ready-to-show"));
  win.webContents.once("dom-ready", () => markOnce("rk:main:dom-ready"));
  win.webContents.once("did-finish-load", () => markOnce("rk:main:did-finish-load"));
  win.webContents.once("did-stop-loading", () => markOnce("rk:main:did-stop-loading"));
  markOnce("rk:main:load-url-start");
  const loaded = loadAppUrl(win, url, options?.waitForMount ?? true).then(
    (state) => {
      installRendererRecovery(win, () => desktop.quitting);
      markOnce("rk:main:load-url-resolved");
      return state;
    },
    (error: unknown) => {
      markOnce("rk:main:load-url-rejected");
      throw error;
    },
  );
  if (!desktop.launchUpdateCheckScheduled) {
    desktop.launchUpdateCheckScheduled = true;
    setTimeout(() => void desktop.desktopUpdater.check(false), LAUNCH_CHECK_DELAY_MS).unref();
    setInterval(() => void desktop.desktopUpdater.check(false), 60 * 60 * 1_000).unref();
  }
  return { loaded, win };
}
/** Connection checks precede window registration and must bypass all window header hooks. */
export function serverProbeSession() {
  return session.fromPartition("rakazo-server-probes");
}
export async function probeDocument(url: string, headers?: Record<string, string>) {
  // Test/dev harnesses may load data: or file: documents; only probe real servers.
  if (!url.startsWith("http://") && !url.startsWith("https://")) return null;
  const requestHeaders = headers ?? serverHeadersFor(url, desktop.currentSetup);
  try {
    const response = await serverProbeSession().fetch(url, {
      method: "GET",
      ...(Object.keys(requestHeaders).length > 0 ? { headers: requestHeaders } : {}),
      redirect: "manual",
      cache: "no-store",
      credentials: "omit",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    // Allow 3xx (e.g. / → /login); reject hard HTTP errors before opening a window.
    if (response.status >= 400) {
      return withDetail(
        new ServerUnavailable(`The server answered with HTTP ${response.status}.`),
        t("The server answered with HTTP {status}.", { status: response.status }),
      );
    }
    return null;
  } catch (error) {
    const detail = probeFailureMessage(error);
    return withDetail(new ServerUnavailable(detail), detail);
  }
}
/**
 * loadURL alone treats many HTTP error documents as success. Reject main-frame
 * failures, renderer crashes during load, HTTP 4xx/5xx main-frame responses, and
 * shells that never mount application content.
 */
export function loadAppUrl(
  win: BrowserWindow,
  url: string,
  waitForMount = true,
): Promise<AppDocumentState> {
  const contents = win.webContents;
  const targetSession = contents.session;
  let mainStatus: number | undefined;

  targetSession.webRequest.onCompleted({ urls: ["*://*/*"] }, (details) => {
    if (details.webContentsId === contents.id && details.resourceType === "mainFrame") {
      mainStatus = details.statusCode;
    }
  });

  return new Promise<AppDocumentState>((resolve, reject) => {
    let loadSettled = false;
    let done = false;
    const finish = (outcome: { state: AppDocumentState } | { error: Error }) => {
      if (done) return;
      done = true;
      loadSettled = true;
      contents.removeListener("did-fail-load", onFail);
      contents.removeListener("render-process-gone", onGone);
      targetSession.webRequest.onCompleted(null);
      if ("error" in outcome) reject(outcome.error);
      else resolve(outcome.state);
    };
    const settle = (error?: Error) => {
      if (loadSettled || done) return;
      loadSettled = true;
      contents.removeListener("did-fail-load", onFail);
      // Keep render-process-gone until document readiness finishes so a crash
      // during mount still fails the switch.
      targetSession.webRequest.onCompleted(null);
      if (error) {
        finish({ error });
        return;
      }
      if (mainStatus !== undefined && mainStatus >= 400) {
        finish({
          error: withDetail(
            new ServerUnavailable(`The server answered with HTTP ${mainStatus}.`),
            t("The server answered with HTTP {status}.", { status: mainStatus }),
          ),
        });
        return;
      }
      if (!waitForMount) {
        if (contents.isDestroyed()) {
          finish({
            error: withDetail(
              new Error("The window closed before the app loaded."),
              t("The window closed before the app loaded."),
            ),
          });
          return;
        }
        if (contents.isCrashed()) {
          finish({
            error: withDetail(
              new Error("Renderer stopped after load."),
              t("Renderer stopped after load."),
            ),
          });
          return;
        }
        finish({ state: "ready" });
        return;
      }
      void waitForMountedAppDocument(contents, APP_MOUNT_TIMEOUT_MS)
        .then((state) => {
          if (contents.isCrashed()) {
            finish({
              error: withDetail(
                new Error("Renderer stopped after load."),
                t("Renderer stopped after load."),
              ),
            });
            return;
          }
          finish({ state });
        })
        .catch((inspectError: unknown) => {
          finish({
            error: inspectError instanceof Error ? inspectError : new Error(String(inspectError)),
          });
        });
    };

    const onFail = (
      _event: Electron.Event,
      _errorCode: number,
      errorDescription: string,
      _validatedURL: string,
      isMainFrame: boolean,
    ) => {
      if (!isMainFrame) return;
      settle(
        errorDescription
          ? new ServerUnavailable(errorDescription)
          : withDetail(new ServerUnavailable("Page failed to load."), t("Page failed to load.")),
      );
    };
    const onGone = (_event: Electron.Event, details: Electron.RenderProcessGoneDetails) => {
      finish({
        error: withDetail(
          new Error(`Renderer stopped (${details.reason}).`),
          t("Renderer stopped ({reason}).", { reason: details.reason }),
        ),
      });
    };

    contents.on("did-fail-load", onFail);
    contents.on("render-process-gone", onGone);
    void contents.loadURL(url).then(
      async () => {
        // onCompleted can lag loadURL; wait briefly for the main-frame status.
        const deadline = Date.now() + 500;
        while (mainStatus === undefined && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 10));
        }
        settle();
      },
      (error: unknown) => {
        settle(new ServerUnavailable(error instanceof Error ? error.message : String(error)));
      },
    );
  });
}
const BUNDLED_ASSET_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const bundledAssetCache = new Map<string, Buffer>();
let bundledAssetCacheBytes = 0;

function cacheBundledAsset(file: string, body: Buffer) {
  if (body.byteLength > BUNDLED_ASSET_CACHE_MAX_BYTES) return;
  const existing = bundledAssetCache.get(file);
  if (existing) {
    bundledAssetCacheBytes -= existing.byteLength;
    bundledAssetCache.delete(file);
  }
  while (
    bundledAssetCacheBytes + body.byteLength > BUNDLED_ASSET_CACHE_MAX_BYTES &&
    bundledAssetCache.size > 0
  ) {
    const oldest = bundledAssetCache.keys().next().value;
    if (oldest === undefined) break;
    bundledAssetCacheBytes -= bundledAssetCache.get(oldest)?.byteLength ?? 0;
    bundledAssetCache.delete(oldest);
  }
  bundledAssetCache.set(file, body);
  bundledAssetCacheBytes += body.byteLength;
}

export async function installBundledRenderer(
  targetUrl: string,
  targetSession: Session,
  partition: string | null,
  managedLocalStack: boolean,
) {
  if (!app.isPackaged || process.env.RAKAZO_DISABLE_BUNDLED_RENDERER === "1") return;
  if (!servesBundledRenderer(targetUrl, managedLocalStack)) return;
  const webUrl = new URL(targetUrl);
  const installationKey = `${partition ?? "default"}:${webUrl.protocol}`;
  if (bundledRendererInstallations.has(installationKey)) return;
  const root = path.join(process.resourcesPath, "web");

  await targetSession.protocol.handle(webUrl.protocol.slice(0, -1), async (request) => {
    const forward = () => {
      return targetSession.fetch(request, forwardedRendererRequestInit(request, webUrl.origin));
    };
    if (request.method !== "GET" && request.method !== "HEAD") {
      return forward();
    }
    const acceptsHtml = request.headers.get("accept")?.includes("text/html") ?? false;
    const candidates = bundledRendererCandidates(root, request.url, webUrl.origin, acceptsHtml);
    if (!candidates) return forward();
    if (!usesManagedRenderer(webUrl.origin, !acceptsHtml && immutableRendererAsset(candidates[0]!)))
      return forward();
    for (const file of candidates) {
      const cached = bundledAssetCache.get(file);
      if (cached) {
        const headers = bundledRendererHeaders(file, request.url);
        return new Response(request.method === "HEAD" ? null : cached, { headers });
      }
      let body: Buffer | null = null;
      try {
        if (request.method === "HEAD") {
          if (!(await stat(file)).isFile()) continue;
        } else {
          body = await readFile(file);
        }
      } catch (error) {
        if (isRendererAssetMiss(error)) continue;
        throw error;
      }
      const headers = bundledRendererHeaders(file, request.url);
      if (body && immutableRendererAsset(file)) {
        cacheBundledAsset(file, body);
      }
      return new Response(body, { headers });
    }
    return forward();
  });
  bundledRendererInstallations.set(installationKey, webUrl.origin);
  markOnce("rk:main:bundled-renderer-ready");
}
function oauthPopupWindowOptions(partition: string | null) {
  return {
    width: 560,
    height: 720,
    frame: true,
    titleBarStyle: "default" as const,
    autoHideMenuBar: true,
    backgroundColor: systemWindowBackground(nativeTheme.shouldUseDarkColors),
    webPreferences: oauthPopupSessionPreferences(partition),
  };
}
/** The server the app window shows, unless it is the app-managed local stack. */
export function remoteServerOrigin() {
  if (
    desktop.currentSetup?.mode === "new" ||
    desktop.mainWindow === null ||
    desktop.mainWindow.isDestroyed()
  )
    return null;
  const target = appWindowTargets.get(desktop.mainWindow);
  return target === undefined ? null : safeOrigin(target);
}
function safeOrigin(targetUrl: string) {
  try {
    return new URL(targetUrl).origin;
  } catch {
    return null;
  }
}
