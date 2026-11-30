import path from "node:path";
import type { DesktopReachability, DesktopSetup } from "@rakazo/contracts";
import { parseServerHeaders } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging";
import type { Session } from "electron";
import { app, BrowserWindow, screen, shell } from "electron";
import { desktop } from "../desktop-state.js";
import { desktopDirection, desktopLocale, desktopMessages, t } from "../i18n.js";
import { handleIpc } from "../ipc/ipc.js";
import { dockerDownloadUrl, isDesktopSetupLink } from "../this-computer/docker-cli.js";
import type { LeftBehindStop } from "../this-computer/stop-local-stack.js";
import type { createAppOpener } from "../windows/app-opener.js";
import { markOnce, windowIcon } from "../windows/app-window.js";
import { setupWindowOptions } from "../windows/window-options.js";
import { managedLocalOpenUrl, parseSetupInput, RAKAZO_CLOUD_URL } from "./setup-config.js";
import { writeSetup } from "./setup-store.js";

let setupSaveInProgress = false;
let stackStopInProgress = false;
let quitAfterStackStop = false;
let reloadSetupAfterStop = false;
let reloadSetupAfterSave = false;
let pendingLeftBehindStop: { previousMode: DesktopSetup["mode"] | undefined } | null = null;
let stopLeftBehindCallback: StopLeftBehind | undefined;
let onAppReadyCallback: (() => void) | undefined;

export function isSetupSaveInProgress(): boolean {
  return setupSaveInProgress;
}

/** Stops the stack a switch left behind, and tells when that has decided and when it has settled. */
type StopLeftBehind = (
  previousMode: DesktopSetup["mode"] | undefined,
) => LeftBehindStop | undefined;
/**
 * The left-behind checks of switches that have not decided yet. Another switch and a stack start
 * wait for all of them, so a check still running cannot stop the stack chosen after it. A check
 * leaves the set once it has decided, so none of them waits any longer.
 */
const leftBehindDecided = new Set<Promise<unknown>>();
/**
 * Switches that can leave a stack running, including their pending stops. Quit and update
 * installation wait for these together so a switch can finish registering its stop.
 */
const leftBehindSettled = new Set<Promise<unknown>>();

function trackLeftBehindStop(stop: LeftBehindStop | undefined) {
  if (stop === undefined) return;
  // A rejected check must not hold back the next switch or a quit, so both are best effort here.
  const decided = bestEffort("stop the stack left behind", stop.decided);
  leftBehindDecided.add(decided);
  trackLeftBehindWork(bestEffort("stop the stack left behind", stop.settled));
  void decided.finally(() => {
    leftBehindDecided.delete(decided);
  });
}

function trackLeftBehindWork(work: Promise<unknown>) {
  leftBehindSettled.add(work);
  void work.finally(() => {
    leftBehindSettled.delete(work);
  });
}

/** Resolves once every left-behind check still running has decided, or null when none is. */
function leftBehindChecksDecided(): Promise<unknown> | null {
  if (leftBehindDecided.size === 0) return null;
  return drainAll(leftBehindDecided);
}

/** Waits for exits from the managed stack and their stops, or returns null when none is in flight. */
export function leftBehindStopSettled(): Promise<unknown> | null {
  if (leftBehindSettled.size === 0) return null;
  return drainAll(leftBehindSettled);
}

/** A stop may begin while another is being waited out, so the set is drained until it empties. */
async function drainAll(stops: Set<Promise<unknown>>): Promise<void> {
  while (stops.size > 0) await Promise.all([...stops]);
}

function flushPendingLeftBehindStop() {
  const pending = pendingLeftBehindStop;
  if (pending === null) return;
  pendingLeftBehindStop = null;
  trackLeftBehindStop(stopLeftBehindCallback?.(pending.previousMode));
}

function createSetupWindow() {
  const icon = windowIcon();
  const win = new BrowserWindow({
    ...setupWindowOptions(process.platform, screen.getPrimaryDisplay().workAreaSize),
    ...(icon ? { icon } : {}),
    webPreferences: {
      preload: path.join(import.meta.dirname, "setup-preload.cjs"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      // A long pull runs while this window sits behind others; throttled timers would freeze it.
      backgroundThrottling: false,
    },
  });
  desktop.setupWindow = win;
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.once("closed", () => {
    if (desktop.setupWindow === win) {
      desktop.setupWindow = null;
      quitAfterStackStop = false;
      reloadSetupAfterStop = false;
      reloadSetupAfterSave = false;
      if (!desktop.quitting) flushPendingLeftBehindStop();
    }
    // Closing setup without saving restores a connected session (Change Server cancel).
    restoreAppWindowAfterSetup();
  });
  void win.loadFile(path.join(import.meta.dirname, "setup.html"));
  markOnce("rk:main:setup-window-created");
  return win;
}
/** Hide the app while setup is open; do not clear the saved target until a new one opens. */
export function showSetupWindow(
  error: string | null = null,
  options?: { quitAfterStop?: boolean },
) {
  desktop.setupError = error;
  const nextQuitAfterStop =
    options?.quitAfterStop !== undefined
      ? options.quitAfterStop === true
      : error !== null
        ? quitAfterStackStop
        : false;
  const quitChanged = quitAfterStackStop !== nextQuitAfterStop;
  quitAfterStackStop = nextQuitAfterStop;
  if (quitChanged && !nextQuitAfterStop && !stackStopInProgress) {
    flushPendingLeftBehindStop();
  }

  let win: BrowserWindow;
  if (desktop.setupWindow !== null && !desktop.setupWindow.isDestroyed()) {
    // A save the page is awaiting answers with its own error; reloading mid-save would drop what
    // was typed. If quit intent changed during a save (for example Quit and Stop Bots failed while
    // saving), defer the reload until the save finishes so the renderer picks up stopToQuit.
    if (setupSaveInProgress) {
      if (quitChanged) reloadSetupAfterSave = true;
    } else if (error !== null || quitChanged) {
      if (stackStopInProgress) reloadSetupAfterStop = true;
      else desktop.setupWindow.reload();
    }
    win = desktop.setupWindow;
  } else {
    win = createSetupWindow();
  }
  if (desktop.mainWindow !== null && !desktop.mainWindow.isDestroyed()) desktop.mainWindow.hide();
  win.show();
  win.focus();
  return win;
}
function restoreAppWindowAfterSetup() {
  if (desktop.quitting) return;
  if (desktop.setupWindow !== null && !desktop.setupWindow.isDestroyed()) return;
  if (
    desktop.mainWindow === null ||
    desktop.mainWindow.isDestroyed() ||
    desktop.currentTargetUrl === null
  )
    return;
  clearTimeout(desktop.warmWindowTimer);
  desktop.mainWindow.show();
  desktop.mainWindow.focus();
  if (!setupSaveInProgress) onAppReadyCallback?.();
}
/** Watch for a renderer crash until setup is persisted (or the switch is abandoned). */
function watchRendererUntilCommitted(win: BrowserWindow) {
  let crashed = false;
  const onGone = () => {
    crashed = true;
  };
  win.webContents.once("render-process-gone", onGone);
  return {
    crashed: () => crashed || (!win.isDestroyed() && win.webContents.isCrashed()),
    dispose: () => {
      if (!win.isDestroyed()) win.webContents.removeListener("render-process-gone", onGone);
    },
  };
}
export function destroySetupWindow() {
  const setup = desktop.setupWindow;
  desktop.setupWindow = null;
  quitAfterStackStop = false;
  reloadSetupAfterStop = false;
  reloadSetupAfterSave = false;
  pendingLeftBehindStop = null;
  if (setup !== null && !setup.isDestroyed()) setup.destroy();
}
type SetupIpcDeps = {
  userDataDir: string;
  appOpener: ReturnType<typeof createAppOpener>;
  probeServer: (
    rawUrl: string,
    signal?: AbortSignal,
    headers?: Record<string, string>,
  ) => Promise<DesktopReachability>;
  configureHeaderSession: (value: Session | undefined) => void;
  syncHostComputerAccess: () => void;
  commitPendingAppSwitch: () => void;
  abandonPendingAppSwitch: (
    previousSetup: DesktopSetup | null,
    previousUrl: string | null,
  ) => "restored" | "kept";
  recoverFromCrashedSave: (
    userDataDir: string,
    previousSetup: DesktopSetup | null,
    previousUrl: string | null,
  ) => Promise<string>;
  stopStackLeftBehind: StopLeftBehind;
  rebuildMenu: () => void;
  /** Picks the stack This computer runs on, if launch left that open. */
  settleLocalStack: () => Promise<void>;
  /** Runs once the app window is committed and setup is closed (e.g. pending deep link). */
  onAppReady?: () => void;
};

/** The setup window's IPC. The channel map keeps a connected Rakazo server from calling any of it. */
export function registerSetupIpc({
  userDataDir,
  appOpener,
  probeServer,
  configureHeaderSession,
  syncHostComputerAccess,
  commitPendingAppSwitch,
  abandonPendingAppSwitch,
  recoverFromCrashedSave,
  stopStackLeftBehind,
  rebuildMenu,
  settleLocalStack,
  onAppReady,
}: SetupIpcDeps) {
  pendingLeftBehindStop = null;
  stopLeftBehindCallback = stopStackLeftBehind;
  onAppReadyCallback = onAppReady;
  // Synchronous so the setup page has its language before it first paints.
  handleIpc("desktop.setup.locale", () => ({
    lang: desktopLocale(),
    dir: desktopDirection(),
    messages: desktopMessages(),
  }));
  handleIpc("desktop.setup.state", () => ({
    defaultLocalUrl: desktop.localStack.webUrl(),
    cloudUrl: RAKAZO_CLOUD_URL,
    saved: desktop.currentSetup,
    error: desktop.setupError ?? undefined,
    ...(quitAfterStackStop ? { stopToQuit: true } : {}),
  }));

  handleIpc("desktop.setup.test", async (_event, url, headers) => {
    if (typeof url !== "string") return { ok: false, error: t("Enter a server address.") };
    const parsedHeaders = parseServerHeaders(headers ?? {});
    if (parsedHeaders === null) return { ok: false, error: t("Invalid custom headers") };
    return probeServer(url, undefined, parsedHeaders);
  });

  handleIpc("desktop.setup.save", (_event, payload) => {
    if (desktop.quitting || setupSaveInProgress || stackStopInProgress || appOpener.busy())
      return { ok: false, error: t("A connection attempt is already running.") };
    const setup = parseSetupInput(payload);
    if (setup === null) {
      return {
        ok: false,
        error: t(
          "Enter a valid server address. Public servers require HTTPS; a new local instance must use localhost.",
        ),
      };
    }
    const saving = saveSetup(setup);
    if (setup.mode === "existing") {
      trackLeftBehindWork(bestEffort("complete the server switch before quitting", saving));
    }
    return saving;
  });

  async function saveSetup(setup: DesktopSetup) {
    setupSaveInProgress = true;
    quitAfterStackStop = false;
    reloadSetupAfterSave = false;
    desktop.setupError = null;
    const previousSetup = desktop.currentSetup;
    const previousUrl = desktop.currentTargetUrl;
    try {
      // The left-behind checks of earlier switches settle first, or one could stop the stack chosen now.
      const deciding = leftBehindChecksDecided();
      if (deciding !== null) await deciding;

      // Only open the exact origin selected and authenticated by the managed stack.
      let openSetup = setup;
      if (setup.mode === "new") {
        await settleLocalStack();
        const managedUrl = managedLocalOpenUrl(setup.serverUrl, desktop.localStack.webUrl());
        if (managedUrl === null || !(await desktop.localStack.matchesDesiredStack())) {
          return {
            ok: false,
            error: t("The app-managed Rakazo services are not ready. Retry setup."),
          };
        }
        openSetup = { mode: "new", serverUrl: managedUrl };
      }

      const reachability = await probeServer(openSetup.serverUrl, undefined, openSetup.headers);
      if (!reachability.ok) return { ok: false, error: reachability.error };

      // Open before persisting so a failed renderer load keeps the last working setup.
      desktop.currentSetup = openSetup;
      const opened = await appOpener.open(openSetup.serverUrl, { switching: true });
      if (!opened) {
        desktop.currentSetup = previousSetup;
        configureHeaderSession(desktop.mainWindow?.webContents.session);
        syncHostComputerAccess();
        // The opener reports why through showSetupWindow; hand it to the page as this answer.
        const detail = desktop.setupError;
        if (!reloadSetupAfterSave) desktop.setupError = null;
        return {
          ok: false,
          error:
            detail ?? t("Could not open that server. The previous instance was left unchanged."),
        };
      }

      const appWindow = desktop.mainWindow;
      const rendererWatch =
        appWindow !== null && !appWindow.isDestroyed()
          ? watchRendererUntilCommitted(appWindow)
          : null;
      try {
        await writeSetup(userDataDir, openSetup);
        if (rendererWatch?.crashed()) {
          const message = await recoverFromCrashedSave(userDataDir, previousSetup, previousUrl);
          return { ok: false, error: message };
        }
        // Commit while the crash listener is still armed.
        commitPendingAppSwitch();
        if (rendererWatch?.crashed()) {
          const message = await recoverFromCrashedSave(userDataDir, previousSetup, previousUrl);
          return { ok: false, error: message };
        }
        const deferredLeftBehind = pendingLeftBehindStop;
        const leftBehindMode = deferredLeftBehind?.previousMode ?? previousSetup?.mode;
        const keepSetupForQuitStop = quitAfterStackStop;
        if (keepSetupForQuitStop) {
          if (desktop.mainWindow !== null && !desktop.mainWindow.isDestroyed()) {
            desktop.mainWindow.hide();
          }
          reloadSetupAfterSave = true;
        } else {
          destroySetupWindow();
        }
        // Final check after setup closes — a crash in this gap still rolls back.
        if (rendererWatch?.crashed()) {
          pendingLeftBehindStop = deferredLeftBehind;
          const message = await recoverFromCrashedSave(userDataDir, previousSetup, previousUrl);
          return { ok: false, error: message };
        }
        // Only now is the switch final; a crash rollback above may restore the local server.
        // If Quit and Stop Bots failed mid-save, defer the left-behind stop until Retry settles or is abandoned.
        if (keepSetupForQuitStop) {
          pendingLeftBehindStop = { previousMode: leftBehindMode };
        } else {
          pendingLeftBehindStop = null;
          trackLeftBehindStop(stopStackLeftBehind(leftBehindMode));
        }
        return { ok: true };
      } catch {
        const outcome = abandonPendingAppSwitch(previousSetup, previousUrl);
        return {
          ok: false,
          error:
            outcome === "restored"
              ? t("Could not save setup. The previous instance was restored.")
              : t("Connected, but could not save setup for the next launch. Try Continue again."),
        };
      } finally {
        rendererWatch?.dispose();
      }
    } finally {
      const shouldReload = reloadSetupAfterSave;
      reloadSetupAfterSave = false;
      setupSaveInProgress = false;
      if (desktop.setupWindow === null) onAppReadyCallback?.();
      else if (shouldReload && !desktop.setupWindow.isDestroyed()) desktop.setupWindow.reload();
    }
  }

  handleIpc("desktop.setup.quit", () => {
    app.quit();
  });
  handleIpc("desktop.setup.openLink", async (_event, link) => {
    if (!isDesktopSetupLink(link)) return;
    // An x64 build under Rosetta still needs the Apple silicon installer.
    const arch = app.runningUnderARM64Translation ? "arm64" : process.arch;
    await shell.openExternal(dockerDownloadUrl(process.platform, arch));
  });
  handleIpc("desktop.setup.stack.state", () => desktop.localStack.state());
  handleIpc("desktop.setup.stack.start", async () => {
    if (stackStopInProgress) return desktop.localStack.state();
    quitAfterStackStop = false;
    pendingLeftBehindStop = null;
    const deciding = leftBehindChecksDecided();
    if (deciding !== null) await deciding;
    await settleLocalStack();
    // Respond right away; the setup window polls `stack.state` until a terminal phase.
    void desktop.localStack.start();
    return desktop.localStack.state();
  });
  handleIpc("desktop.setup.stack.stop", async () => {
    if (stackStopInProgress || setupSaveInProgress) return desktop.localStack.state();
    stackStopInProgress = true;
    reloadSetupAfterStop = false;
    desktop.setupError = null;
    desktop.hostComputer?.activate(false);
    rebuildMenu();
    try {
      const state = await desktop.localStack.stop();
      if (state.phase === "failed") {
        desktop.setupError = quitAfterStackStop ? state.message : null;
        syncHostComputerAccess();
        return state;
      }
      pendingLeftBehindStop = null;
      if (quitAfterStackStop) {
        quitAfterStackStop = false;
        app.quit();
      }
      return state;
    } catch (error) {
      const state = desktop.localStack.state?.();
      desktop.setupError = quitAfterStackStop
        ? state?.phase === "failed" && state.message
          ? state.message
          : t("Could not stop the local stack. Try again.")
        : null;
      syncHostComputerAccess();
      throw error;
    } finally {
      const shouldReload = reloadSetupAfterStop;
      reloadSetupAfterStop = false;
      stackStopInProgress = false;
      rebuildMenu();
      if (shouldReload && desktop.setupWindow !== null && !desktop.setupWindow.isDestroyed()) {
        desktop.setupWindow.reload();
      }
    }
  });
}
