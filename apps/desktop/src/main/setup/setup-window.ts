import path from "node:path";
import { pathToFileURL } from "node:url";
import type { DesktopReachability, DesktopSetup } from "@rakazo/contracts";
import { parseServerHeaders } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging";
import { app, BrowserWindow, screen, shell } from "electron";
import { desktop } from "../desktop-state.js";
import { desktopDirection, desktopLocale, desktopMessages, t } from "../i18n.js";
import { handleIpc } from "../ipc/ipc.js";
import { setSetupAppearance, withDeferredThemeSync } from "../system/appearance.js";
import { dockerDownloadUrl, isDesktopSetupLink } from "../this-computer/docker-cli.js";
import type { LeftBehindStop } from "../this-computer/stop-local-stack.js";
import type { createAppOpener } from "../windows/app-opener.js";
import { markOnce, refreshAppWindowBackground, windowIcon } from "../windows/app-window.js";
import { isOfflineRecovering } from "../windows/offline-recovery.js";
import { revealSecondInstanceWindow } from "../windows/second-instance.js";
import {
  hasOtherServerWindow,
  matchingServerWindow,
  windowForServer,
} from "../windows/server-windows.js";
import { setupWindowOptions } from "../windows/window-options.js";
import {
  isLoopbackAliasOfManagedStack,
  managedLocalOpenUrl,
  parseSetupInput,
  RAKAZO_CLOUD_URL,
  serversAfterSwitch,
} from "./setup-config.js";
import { clearSetup, readSavedSetup, writeSetup } from "./setup-store.js";

let setupSaveInProgress = false;
let pendingOpen: () => Promise<unknown> | null = () => null;

export function pendingServerOpen() {
  return pendingOpen();
}
let switchServer:
  | ((payload: unknown, alongside: boolean) => Promise<{ ok: boolean; error?: string }>)
  | undefined;

/** Opens a saved server the way setup's Continue does, without the setup window. */
export function switchToSavedServer(
  setup: DesktopSetup,
  alongside = false,
): Promise<{ ok: boolean; error?: string }> {
  return switchServer?.(setup, alongside) ?? Promise.resolve({ ok: false });
}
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

let checkAfterClose: StopLeftBehind | undefined;
let pendingClose: DesktopSetup["mode"] | undefined;

export function serverWindowClosed(mode: DesktopSetup["mode"] | undefined, url?: string) {
  // A remote window closing cannot leave the local stack behind. In particular
  // it must not cancel a start in setup before the managed window exists.
  if (mode !== "new" && url) {
    const local = desktop.localStack.webUrl();
    if (!managedLocalOpenUrl(url, local) && !isLoopbackAliasOfManagedStack(url, local)) return;
  }
  if (setupSaveInProgress) {
    pendingClose = pendingClose === "new" ? "new" : (mode ?? "existing");
    return;
  }
  const prior = [...leftBehindDecided];
  if (!prior.length) return trackLeftBehindStop(checkAfterClose?.(mode));
  const next = Promise.all(prior).then(() => checkAfterClose?.(mode));
  trackLeftBehindStop({
    decided: next.then((stop) => stop?.decided),
    settled: next.then((stop) => stop?.settled),
  });
}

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

const setupContexts = new WeakMap<
  BrowserWindow,
  { owner: BrowserWindow | null; saved: DesktopSetup | null }
>();

function createSetupWindow() {
  setSetupAppearance(true);
  const icon = windowIcon();
  const setupUrl = pathToFileURL(path.join(import.meta.dirname, "setup.html")).href;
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
  setupContexts.set(win, { owner: desktop.mainWindow, saved: desktop.currentSetup });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const keepOnSetupPage = (event: { preventDefault: () => void }, url: string) => {
    if (url !== setupUrl) event.preventDefault();
  };
  win.webContents.on("will-navigate", keepOnSetupPage);
  win.webContents.on("will-frame-navigate", keepOnSetupPage);
  win.once("closed", () => {
    withDeferredThemeSync(() => {
      if (desktop.setupWindow === win) {
        desktop.setupWindow = null;
        setSetupAppearance(false);
        refreshAppWindowBackground();
      }
      // Closing setup without saving restores a connected session (Change Server cancel).
      restoreAppWindowAfterSetup();
    });
  });
  void win.loadFile(path.join(import.meta.dirname, "setup.html"));
  markOnce("rk:main:setup-window-created");
  return win;
}
/** Keep other server windows usable while setup is open. */
export function showSetupWindow(error: string | null = null) {
  desktop.setupError = error;
  setSetupAppearance(true);

  let win: BrowserWindow;
  if (desktop.setupWindow !== null && !desktop.setupWindow.isDestroyed()) {
    // A save the page is awaiting answers with the error itself; reloading would drop what was typed.
    if (error !== null && !setupSaveInProgress) desktop.setupWindow.reload();
    win = desktop.setupWindow;
  } else {
    win = createSetupWindow();
  }
  if (
    desktop.mainWindow !== null &&
    !desktop.mainWindow.isDestroyed() &&
    !hasOtherServerWindow(desktop.mainWindow)
  )
    desktop.mainWindow.hide();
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
    failed: () => crashed || win.isDestroyed() || win.webContents.isCrashed(),
    dispose: () => {
      if (!win.isDestroyed()) win.webContents.removeListener("render-process-gone", onGone);
    },
  };
}
export function destroySetupWindow() {
  const setup = desktop.setupWindow;
  desktop.setupWindow = null;
  setSetupAppearance(false);
  refreshAppWindowBackground();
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
  reconcileServerWindows: (owner?: BrowserWindow) => void;
  syncHostComputerAccess: () => void;
  commitPendingAppSwitch: (alongside: boolean) => void;
  commitServerSession: (win: BrowserWindow) => void;
  abandonPendingAppSwitch: (
    previousSetup: DesktopSetup | null,
    previousUrl: string | null,
  ) => "restored" | "kept";
  recoverFromCrashedSave: (
    previousSetup: DesktopSetup | null,
    previousUrl: string | null,
  ) => Promise<string>;
  stopStackLeftBehind: StopLeftBehind;
  /** Picks the stack This computer runs on, if launch left that open. */
  settleLocalStack: () => Promise<void>;
  applyPendingLinks: () => void;
};

/** The setup window's IPC. The channel map keeps a connected Rakazo server from calling any of it. */
export function registerSetupIpc({
  userDataDir,
  appOpener,
  probeServer,
  reconcileServerWindows,
  syncHostComputerAccess,
  commitPendingAppSwitch,
  commitServerSession,
  abandonPendingAppSwitch,
  recoverFromCrashedSave,
  stopStackLeftBehind,
  settleLocalStack,
  applyPendingLinks,
}: SetupIpcDeps) {
  onAppReadyCallback = () => {
    reconcileServerWindows();
    applyPendingLinks();
  };
  let activeSave: Promise<unknown> | null = null;
  pendingOpen = () => activeSave ?? appOpener.pending();
  const localStarts = new WeakSet<BrowserWindow>();
  checkAfterClose = stopStackLeftBehind;
  // Synchronous so the setup page has its language before it first paints.
  handleIpc("desktop.setup.locale", () => ({
    lang: desktopLocale(),
    dir: desktopDirection(),
    messages: desktopMessages(),
  }));
  handleIpc("desktop.setup.state", () => {
    const context = desktop.setupWindow && setupContexts.get(desktop.setupWindow);
    const resuming = context?.owner && localStarts.has(context.owner);
    return {
      defaultLocalUrl: desktop.localStack.webUrl(),
      cloudUrl: RAKAZO_CLOUD_URL,
      saved: resuming ? null : (context?.saved ?? null),
      error: desktop.setupError ?? undefined,
    };
  });

  handleIpc("desktop.setup.test", async (_event, url, headers) => {
    if (typeof url !== "string") return { ok: false, error: t("Enter a server address.") };
    const parsedHeaders = parseServerHeaders(headers ?? {});
    if (parsedHeaders === null) return { ok: false, error: t("Invalid custom headers") };
    return probeServer(url, undefined, parsedHeaders);
  });

  const saveFromSetup = (payload: unknown, alongside = false, submitted?: BrowserWindow | null) => {
    if (desktop.quitting || setupSaveInProgress || appOpener.busy())
      return Promise.resolve({ ok: false, error: t("A connection attempt is already running.") });
    const setup = parseSetupInput(payload);
    if (setup === null) {
      return Promise.resolve({
        ok: false,
        error: t(
          "Enter a valid server address. Public servers require HTTPS; a new local instance must use localhost.",
        ),
      });
    }
    const existing = windowForServer(setup.serverUrl);
    if (
      alongside &&
      existing &&
      existing !== desktop.mainWindow &&
      !existing.webContents.isCrashed()
    ) {
      revealSecondInstanceWindow(existing);
      return Promise.resolve({ ok: true });
    }
    // Editing setup belongs to the original window even after using another server.
    const owner = submitted && setupContexts.get(submitted)?.owner;
    if (owner && !owner.isDestroyed()) reconcileServerWindows(owner);
    const saving = saveSetup(setup, alongside || owner?.isDestroyed() === true, submitted);
    activeSave = saving;
    if (setup.mode === "existing") {
      trackLeftBehindWork(bestEffort("complete the server switch before quitting", saving));
    }
    return saving;
  };
  switchServer = saveFromSetup;
  handleIpc("desktop.setup.save", (_event, payload) =>
    saveFromSetup(payload, false, desktop.setupWindow),
  );

  async function saveSetup(
    setup: DesktopSetup,
    alongside: boolean,
    submitted?: BrowserWindow | null,
  ) {
    const finishSetup = () => {
      if (submitted && desktop.setupWindow === submitted) destroySetupWindow();
    };
    setupSaveInProgress = true;
    // The selected window can lag behind focus while the switch owns desktop state.
    syncHostComputerAccess();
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
        let ready = managedUrl !== null && (await desktop.localStack.matchesDesiredStack());
        // A confirmed page link can reopen a managed server stopped with its last window.
        if (managedUrl && !ready && alongside && !submitted && !desktop.quitting) {
          pendingClose = "new";
          await desktop.localStack.start();
          ready =
            managedLocalOpenUrl(setup.serverUrl, desktop.localStack.webUrl()) !== null &&
            (await desktop.localStack.matchesDesiredStack());
        }
        if (managedUrl === null || !ready || desktop.quitting) {
          return {
            ok: false,
            error: t("The app-managed Rakazo services are not ready. Retry setup."),
          };
        }
        openSetup = { mode: "new", serverUrl: managedUrl };
      }

      // Opening a saved server alongside the current one is temporary. An explicit setup
      // submission still changes startup even if its original window closed during editing.
      const saved = alongside && !submitted ? null : await readSavedSetup(userDataDir);
      const restoreStartup = async () => {
        if (!saved) return;
        if (saved.setup) await writeSetup(userDataDir, saved.setup, saved.servers);
        else await clearSetup(userDataDir);
      };
      const existing = windowForServer(openSetup.serverUrl);
      const background = existing && existing !== desktop.mainWindow;
      if (
        background &&
        matchingServerWindow(openSetup) &&
        !existing.webContents.isCrashed() &&
        !isOfflineRecovering(existing)
      ) {
        const watch = watchRendererUntilCommitted(existing);
        try {
          if (saved)
            await writeSetup(
              userDataDir,
              openSetup,
              serversAfterSwitch(previousSetup, desktop.savedServers, openSetup),
            );
          if (!watch.failed()) {
            finishSetup();
            revealSecondInstanceWindow(existing);
            return { ok: true };
          }
          await restoreStartup();
        } catch {
          return {
            ok: false,
            error: t("Could not save setup. The previous instance was restored."),
          };
        } finally {
          watch.dispose();
        }
      }
      const reachability = await probeServer(openSetup.serverUrl, undefined, openSetup.headers);
      if (!reachability.ok) return { ok: false, error: reachability.error };

      // Open before persisting so a failed renderer load keeps the last working setup.
      desktop.currentSetup = openSetup;
      const opened = await appOpener.open(openSetup.serverUrl, alongside ? "alongside" : "switch");
      if (!opened) {
        desktop.currentSetup = previousSetup;
        // The opener reports why through showSetupWindow; hand it to the page as this answer.
        const detail = desktop.setupError;
        desktop.setupError = null;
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
      const previousServers = desktop.savedServers;
      const rollBack = async () => {
        desktop.savedServers = previousServers;
        await bestEffort("restore the startup server", restoreStartup());
        const message = await recoverFromCrashedSave(previousSetup, previousUrl);
        return { ok: false, error: message };
      };
      try {
        const servers = serversAfterSwitch(previousSetup, previousServers, openSetup);
        desktop.savedServers = saved ? await writeSetup(userDataDir, openSetup, servers) : servers;
        if (!rendererWatch || rendererWatch.failed()) return await rollBack();
        // Commit while the crash listener is still armed.
        commitPendingAppSwitch(alongside || Boolean(background));
        if (rendererWatch.failed()) return await rollBack();
        finishSetup();
        // Final check after setup closes — a crash in this gap still rolls back.
        if (rendererWatch.failed()) return await rollBack();
        // Only now is the switch final; a crash rollback above may restore the local server.
        if (appWindow) commitServerSession(appWindow);
        const left = pendingClose === "new" ? "new" : (previousSetup?.mode ?? pendingClose);
        if (pendingClose || submitted || !desktop.setupWindow || left === "new") {
          pendingClose = undefined;
          trackLeftBehindStop(stopStackLeftBehind(left));
        }
        return { ok: true };
      } catch {
        desktop.savedServers = previousServers;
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
      activeSave = null;
      setupSaveInProgress = false;
      if (pendingClose) {
        serverWindowClosed(pendingClose);
        pendingClose = undefined;
      }
      // Focus events are deferred during the save, including when setup stays open on failure.
      reconcileServerWindows();
      syncHostComputerAccess();
      // Page links can target another committed window while an unrelated draft stays open.
      applyPendingLinks();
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
    const owner = desktop.setupWindow && setupContexts.get(desktop.setupWindow)?.owner;
    const deciding = leftBehindChecksDecided();
    if (deciding !== null) await deciding;
    await settleLocalStack();
    // Respond right away; the setup window polls `stack.state` until a terminal phase.
    const start = desktop.localStack.start();
    if (owner) {
      localStarts.add(owner);
      void bestEffort("start the local stack", start).finally(() => localStarts.delete(owner));
    }
    return desktop.localStack.state();
  });
}
