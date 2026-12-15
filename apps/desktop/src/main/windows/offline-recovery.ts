import path from "node:path";
import { pathToFileURL } from "node:url";
import { retryDelayMs } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from "electron";
import { desktopDirection, desktopLocale, desktopMessages, errorDetail } from "../i18n.js";
import { probeFailureMessage, RAKAZO_CLOUD_URL } from "../setup/setup-config.js";

/** Initial backoff and cap for automatic reconnects; stops after 5 attempts until focus/online/Retry. */
export const OFFLINE_RETRY_BASE_MS = 2_000;
export const OFFLINE_RETRY_MAX_MS = 30_000;
export const OFFLINE_MAX_AUTO_RETRIES = 5;
const MAX_OFFLINE_CRASH_RELOADS = 2;
const FOCUS_RETRY_COOLDOWN_MS = 2_000;

type OfflineRecoveryState = {
  isCloud: boolean;
  host: string;
  detail: string;
  retrying: boolean;
};

type OfflineRecoveryPayload = OfflineRecoveryState & {
  locale: {
    lang: string;
    dir: "ltr" | "rtl";
    messages: Record<string, string>;
  };
};

export type OfflineRecoveryBridge = {
  platform: string;
  state: () => Promise<OfflineRecoveryPayload | null>;
  retry: () => Promise<void>;
  changeServer: () => Promise<void>;
  onState: (listener: (state: OfflineRecoveryState) => void) => () => void;
};

type OfflineController = {
  state: () => OfflineRecoveryState;
  retry: () => Promise<void>;
  dispose: () => void;
};

const controllers = new Map<WebContents, OfflineController>();

function offlinePagePath(): string {
  return path.join(import.meta.dirname, "offline.html");
}

export function offlinePageUrl(): string {
  return pathToFileURL(offlinePagePath()).href;
}

/** True only for the main frame of a window currently showing the bundled offline page. */
export function fromOfflineFrame(
  event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">,
): boolean {
  try {
    if (!controllers.has(event.sender)) return false;
    if (event.sender.isDestroyed()) return false;
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return false;
    return event.senderFrame.url === offlinePageUrl();
  } catch {
    return false;
  }
}

export function offlineStateFor(sender: WebContents): OfflineRecoveryPayload | null {
  const controller = controllers.get(sender);
  if (!controller) return null;
  return {
    ...controller.state(),
    locale: {
      lang: desktopLocale(),
      dir: desktopDirection(),
      messages: { ...desktopMessages() },
    },
  };
}

export function retryOfflineWindow(sender: WebContents): Promise<void> {
  return controllers.get(sender)?.retry() ?? Promise.resolve();
}

export function cancelOfflineRecovery(win: BrowserWindow | null): void {
  if (!win || win.isDestroyed()) return;
  controllers.get(win.webContents)?.dispose();
}

export function isOfflineRecovering(win: BrowserWindow | null): boolean {
  if (!win || win.isDestroyed()) return false;
  return controllers.has(win.webContents);
}

function hostFor(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

type OfflineRecoveryDeps = {
  probe: (url: string) => Promise<Error | null>;
  load: (win: BrowserWindow, url: string) => Promise<unknown>;
  onRecovered: () => void;
  isQuitting: () => boolean;
  canAttempt?: () => boolean;
  loadOfflinePage?: (win: BrowserWindow, filePath: string) => Promise<unknown>;
};

/**
 * Keeps a launch window alive when the server cannot be reached, showing the offline page
 * and retrying with backoff (plus on focus or explicit retry) until the server answers.
 */
export function enterOfflineRecovery(
  win: BrowserWindow,
  targetUrl: string,
  initialDetail: string,
  deps: OfflineRecoveryDeps,
): void {
  const contents = win.webContents;
  controllers.get(contents)?.dispose();

  const isCloud = targetUrl === RAKAZO_CLOUD_URL;
  const host = hostFor(targetUrl);
  let detail = initialDetail;
  let retrying = false;
  let attempt = 0;
  let crashReloads = 0;
  let disposed = false;
  let lastAttemptAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | null = null;

  const currentState = (): OfflineRecoveryState => ({ isCloud, host, detail, retrying });

  const pushState = () => {
    if (disposed || win.isDestroyed() || contents.isDestroyed()) return;
    contents.send("desktop.offline.stateChanged", currentState());
  };

  const loadOffline = () => {
    if (disposed || win.isDestroyed() || contents.isDestroyed()) return;
    const loader = deps.loadOfflinePage ?? ((target, file) => target.loadFile(file));
    void bestEffort("load offline recovery page", loader(win, offlinePagePath()));
  };

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const scheduleNext = (lastError?: unknown) => {
    if (disposed || deps.isQuitting() || win.isDestroyed()) return;
    if (attempt >= OFFLINE_MAX_AUTO_RETRIES) return;
    clearTimer();
    const backoff = Math.min(OFFLINE_RETRY_BASE_MS * 2 ** attempt, OFFLINE_RETRY_MAX_MS);
    const delay = retryDelayMs(lastError, backoff);
    attempt++;
    timer = setTimeout(() => {
      timer = undefined;
      void runAttempt();
    }, delay);
  };

  const onGone = () => {
    if (
      disposed ||
      deps.isQuitting() ||
      win.isDestroyed() ||
      crashReloads >= MAX_OFFLINE_CRASH_RELOADS
    )
      return;
    crashReloads++;
    loadOffline();
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimer();
    if (!win.isDestroyed()) win.removeListener("focus", onFocus);
    if (!contents.isDestroyed()) contents.removeListener("render-process-gone", onGone);
    controllers.delete(contents);
  };

  const runAttempt = (): Promise<void> => {
    if (disposed || deps.isQuitting() || win.isDestroyed()) return Promise.resolve();
    if (deps.canAttempt && !deps.canAttempt()) {
      scheduleNext();
      return Promise.resolve();
    }
    if (inFlight !== null) return inFlight;
    clearTimer();
    retrying = true;
    lastAttemptAt = Date.now();
    pushState();

    const run = (async () => {
      try {
        const probeError = await deps.probe(targetUrl);
        if (disposed || deps.isQuitting() || win.isDestroyed()) return;
        if (probeError !== null) {
          detail = errorDetail(probeError) ?? probeFailureMessage(probeError);
          retrying = false;
          pushState();
          scheduleNext(probeError);
          return;
        }
        await deps.load(win, targetUrl);
        if (disposed || deps.isQuitting() || win.isDestroyed()) return;
        dispose();
        deps.onRecovered();
      } catch (error) {
        if (disposed || deps.isQuitting() || win.isDestroyed()) return;
        detail = errorDetail(error) ?? probeFailureMessage(error);
        retrying = false;
        loadOffline();
        pushState();
        scheduleNext(error);
      }
    })();

    inFlight = run.finally(() => {
      if (inFlight === current) inFlight = null;
    });
    const current = inFlight;
    return current;
  };

  const onFocus = () => {
    if (disposed || retrying || Date.now() - lastAttemptAt < FOCUS_RETRY_COOLDOWN_MS) return;
    attempt = 0;
    void runAttempt();
  };

  controllers.set(contents, {
    state: currentState,
    retry: () => {
      attempt = 0;
      return runAttempt();
    },
    dispose,
  });

  contents.on("render-process-gone", onGone);
  win.on("focus", onFocus);
  win.once("closed", dispose);
  loadOffline();
  scheduleNext(new Error(initialDetail));
}
