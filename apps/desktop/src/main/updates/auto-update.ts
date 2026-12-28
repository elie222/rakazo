import type { DesktopUpdateState } from "@rakazo/contracts";
import { t } from "../i18n.js";
import { reportDesktopError } from "../system/monitoring.js";
import { SignatureUnreachableError } from "./linux-update-signature.js";

/** Long enough that a cold launch is never competing with the update feed for bandwidth. */
export const LAUNCH_CHECK_DELAY_MS = 8_000;
/** A connected server drives the renderer, so a manual check cannot become a request loop. */
export const MIN_CHECK_INTERVAL_MS = 60_000;

interface UpdaterEnvironment {
  packaged: boolean;
  version: string;
  disabled?: boolean;
  /**
   * When false, skip automatic checks, downloads, and quit-time installs while keeping manual
   * check/download/install available. Overridden by `disabled: true`. Defaults to true.
   */
  automaticUpdates?: boolean;
  /**
   * Keeps quit-time installs off when the platform's updater runs silently in the background
   * after exit (e.g. Windows NSIS killing a relaunch that happens mid-install).
   */
  installOnQuit?: boolean;
  /**
   * Reads the version of the app on disk, which another install (another account, a manual
   * download) can replace while this one runs. When set, the app installs updates just before
   * it quits instead of leaving that to the native updater, so it can skip a stale download.
   */
  installedVersion?: () => string | null;
}

/** Long enough for Squirrel.Mac to stage a local download, short enough that quitting never hangs. */
export const INSTALL_BEFORE_QUIT_TIMEOUT_MS = 30_000;

export function updaterSupport(env: UpdaterEnvironment): { supported: boolean; reason: string } {
  if (env.disabled === true) {
    return { supported: false, reason: t("Automatic updates are turned off for this install.") };
  }
  if (!env.packaged) {
    return { supported: false, reason: t("Automatic updates only run in an installed build.") };
  }
  return { supported: true, reason: "" };
}

export function initialUpdateState(env: UpdaterEnvironment): DesktopUpdateState {
  const support = updaterSupport(env);
  return {
    phase: support.supported ? "idle" : "unsupported",
    currentVersion: env.version,
    availableVersion: null,
    percent: null,
    message: support.supported ? null : support.reason,
    checkedAt: null,
  };
}

type UpdaterFailure =
  | { kind: "no-releases"; message: string }
  | { kind: "offline"; message: null }
  | { kind: "read-only"; message: string }
  | { kind: "disk-full"; message: string }
  | { kind: "signature"; message: string }
  | { kind: "other"; message: string };

const NO_RELEASES = [
  "404 not found",
  "no published versions",
  "cannot find latest.yml",
  "cannot find latest-mac.yml",
  "unable to find latest version",
];
const OFFLINE = [
  "enotfound",
  "econnrefused",
  "econnreset",
  "etimedout",
  "eai_again",
  "enetunreach",
  "net::err_",
  "getaddrinfo",
  // GitHub's release CDN refusing a signed download link that lapsed in transit.
  "jwt:expired",
];
// Squirrel.Mac refuses to replace an app run from a disk image or a translocated download.
const READ_ONLY = ["read-only volume"];
// ShipIt's ditto prints the POSIX text; macOS localizes the same failure's description.
const DISK_FULL = [
  "no space left on device",
  "enospc",
  "设备上无剩余空间",
  "no queda espacio en el dispositivo",
];
const SIGNATURE = ["code sign", "signature", "not signed", "notariz"];

/** Error text can contain local paths or URLs, so renderer-visible messages stay generic. */
export function classifyUpdaterFailure(error: unknown): UpdaterFailure {
  // The Linux signature fetch keeps its download; a server it could not reach is transient,
  // while an HTTP error answer stays a fault so a broken release URL is still reported.
  if (error instanceof SignatureUnreachableError && error.status === undefined) {
    return { kind: "offline", message: null };
  }
  // The release host failing or rate limiting the feed passes; the next check retries it.
  if (transientHttpStatus(error)) return { kind: "offline", message: null };
  const text = (error instanceof Error ? error.message : String(error)).trim().toLowerCase();
  if (NO_RELEASES.some((needle) => text.includes(needle))) {
    return {
      kind: "no-releases",
      message: t("No desktop releases are published for this build yet."),
    };
  }
  if (OFFLINE.some((needle) => text.includes(needle))) {
    return { kind: "offline", message: null };
  }
  if (READ_ONLY.some((needle) => text.includes(needle))) {
    return { kind: "read-only", message: t("Move Rakazo to Applications to install updates.") };
  }
  // Ahead of signatures: a full disk also leaves ditto unable to read the archive's signature.
  if (DISK_FULL.some((needle) => text.includes(needle))) {
    return { kind: "disk-full", message: t("Free up disk space to install updates.") };
  }
  if (SIGNATURE.some((needle) => text.includes(needle))) {
    return {
      kind: "signature",
      message: t("This update could not be verified. Reinstall Rakazo from a trusted download."),
    };
  }
  return {
    kind: "other",
    message: t("The update could not be completed. Try again later."),
  };
}

function transientHttpStatus(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("statusCode" in error)) return false;
  const status = error.statusCode;
  return typeof status === "number" && (status === 429 || (status >= 500 && status < 600));
}

export type UpdaterEvent =
  | { type: "check-start" }
  | { type: "available"; version: string }
  | { type: "not-available" }
  | { type: "download-start" }
  | { type: "progress"; percent: number }
  | { type: "downloaded"; version: string }
  | { type: "install-start" }
  | { type: "failed"; error: unknown; userInitiated: boolean; installFailed?: boolean };

export function reduceUpdateState(
  state: DesktopUpdateState,
  event: UpdaterEvent,
  now: string,
): DesktopUpdateState {
  if (state.phase === "unsupported") return state;
  switch (event.type) {
    case "check-start":
      // A verified download in flight must not be reset by a stray updater event.
      if (
        state.phase === "available" ||
        state.phase === "downloading" ||
        state.phase === "ready" ||
        state.phase === "installing"
      ) {
        return state;
      }
      return { ...state, phase: "checking", percent: null, message: null };
    case "available":
      if (
        state.phase === "downloading" ||
        state.phase === "ready" ||
        state.phase === "installing"
      ) {
        return state;
      }
      return {
        ...state,
        phase: "available",
        availableVersion: event.version,
        percent: null,
        message: null,
        checkedAt: now,
      };
    case "not-available":
      if (
        state.phase === "downloading" ||
        state.phase === "ready" ||
        state.phase === "installing"
      ) {
        return state;
      }
      return {
        ...state,
        phase: "idle",
        availableVersion: null,
        percent: null,
        message: null,
        checkedAt: now,
      };
    case "download-start":
      if (state.phase === "ready" || state.phase === "installing") return state;
      return { ...state, phase: "downloading", percent: 0, message: null };
    case "progress":
      // Only advance while a download is expected; late progress after error/idle
      // must not force the UI back into downloading.
      if (state.phase !== "available" && state.phase !== "downloading") return state;
      return {
        ...state,
        phase: "downloading",
        percent: Math.max(0, Math.min(100, Math.round(event.percent))),
      };
    case "downloaded":
      if (state.phase === "installing") return state;
      return {
        ...state,
        phase: "ready",
        availableVersion: event.version,
        percent: 100,
        message: null,
      };
    case "install-start":
      if (state.phase !== "ready") return state;
      return { ...state, phase: "installing", message: null };
    case "failed": {
      // electron-updater can emit late errors after a verified download; keep installable
      // state. A synchronous or asynchronous install failure returns to ready for retry.
      const installable = state.phase === "ready" || state.phase === "installing";
      if (installable && event.installFailed !== true) return state;
      const failure = classifyUpdaterFailure(event.error);
      if (installable && event.installFailed === true) {
        return {
          ...state,
          phase: "ready",
          message: failure.message ?? t("The update could not be completed. Try again later."),
        };
      }
      if (failure.kind === "read-only") {
        return {
          ...state,
          phase: "unsupported",
          availableVersion: null,
          percent: null,
          message: failure.message,
          checkedAt: now,
        };
      }
      if (failure.kind === "no-releases" && state.phase === "checking") {
        return {
          ...state,
          phase: "unsupported",
          availableVersion: null,
          percent: null,
          message: failure.message,
          checkedAt: now,
        };
      }
      if (failure.kind === "no-releases") {
        return {
          ...state,
          phase: "error",
          percent: null,
          message: t("The update could not be completed. Try again later."),
          checkedAt: now,
        };
      }
      if (failure.kind === "offline" && event.installFailed !== true) {
        return {
          ...state,
          phase: "idle",
          percent: null,
          message: event.userInitiated ? t("Could not reach the update server.") : null,
          checkedAt: now,
        };
      }
      return { ...state, phase: "error", percent: null, message: failure.message, checkedAt: now };
    }
  }
}

interface ShouldCheckOptions {
  /** Manual checks may retry after a prior empty feed; unpackaged installs stay frozen. */
  userInitiated?: boolean;
  environmentSupportsUpdates?: boolean;
}

/** Checks never replace an offer that is already downloading or ready to install. */
export function shouldCheck(
  state: DesktopUpdateState,
  now: number,
  lastCheck: number,
  options: ShouldCheckOptions = {},
): boolean {
  if (state.phase === "unsupported") {
    return options.userInitiated === true && options.environmentSupportsUpdates === true;
  }
  if (state.phase !== "idle" && state.phase !== "error") return false;
  return now - lastCheck >= MIN_CHECK_INTERVAL_MS || lastCheck === 0;
}

export interface ElectronAutoUpdater {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  autoRunAppAfterInstall: boolean;
  allowDowngrade: boolean;
  allowPrerelease: boolean;
  disableWebInstaller: boolean;
  on: (event: string, listener: (payload: unknown) => void) => unknown;
  checkForUpdates: () => Promise<unknown>;
  downloadUpdate: () => Promise<unknown>;
  quitAndInstall: (isSilent?: boolean, isForceRunAfter?: boolean) => void;
}

interface DownloadedUpdate {
  version: string;
  downloadedFile: string;
}

/** Rejects to keep a downloaded update from ever installing. */
type DownloadVerifier = (update: DownloadedUpdate) => Promise<void>;

interface UpdateClock {
  now: () => number;
  iso: () => string;
}

const systemClock: UpdateClock = {
  now: Date.now,
  iso: () => new Date().toISOString(),
};

function versionFrom(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null || !("version" in payload)) return null;
  return typeof payload.version === "string" && payload.version.trim() !== ""
    ? payload.version
    : null;
}

function downloadedFileFrom(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null || !("downloadedFile" in payload)) {
    return null;
  }
  return typeof payload.downloadedFile === "string" && payload.downloadedFile !== ""
    ? payload.downloadedFile
    : null;
}

function percentFrom(payload: unknown): number | null {
  if (typeof payload !== "object" || payload === null || !("percent" in payload)) return null;
  return typeof payload.percent === "number" && Number.isFinite(payload.percent)
    ? payload.percent
    : null;
}

/** Owns updater configuration and serializes renderer and launch-time operations. */
export class DesktopUpdateController {
  private current: DesktopUpdateState;
  private lastCheck = 0;
  private lastCheckWasOffline = false;
  private updaterPromise: Promise<ElectronAutoUpdater | null> | null = null;
  private loadedUpdater: ElectronAutoUpdater | null = null;
  private verification: Promise<void> | null = null;
  /** Bumped by each download and updater error, so only the latest verification can finish. */
  private verificationAttempt = 0;
  private checkPromise: Promise<DesktopUpdateState> | null = null;
  private emittedCheckErrors: Set<unknown> | null = null;
  private downloadPromise: Promise<DesktopUpdateState> | null = null;
  private checkWasRequested = false;
  private installStarted = false;
  private quitInstallSettled: (() => void) | null = null;
  private automaticUpdates: boolean;
  private readonly listeners = new Set<(state: DesktopUpdateState) => void>();

  constructor(
    private readonly environment: UpdaterEnvironment,
    private readonly loadUpdater: () => Promise<ElectronAutoUpdater>,
    private readonly clock: UpdateClock = systemClock,
    private readonly onInstallFailure?: () => void,
    private readonly verifyDownload?: DownloadVerifier,
  ) {
    this.automaticUpdates = environment.disabled !== true && (environment.automaticUpdates ?? true);
    this.current = initialUpdateState(environment);
  }

  automaticUpdatesEnabled() {
    return this.automaticUpdates;
  }

  /** Toggle automatic checks, downloads, and quit-time installs (`disabled: true` always wins). */
  setAutomaticUpdates(enabled: boolean) {
    const next = this.environment.disabled !== true && enabled;
    this.automaticUpdates = next;
    if (this.loadedUpdater !== null) {
      this.loadedUpdater.autoInstallOnAppQuit = this.autoInstallAllowed();
    }
  }

  private autoInstallAllowed() {
    return (
      this.automaticUpdates &&
      this.environment.installOnQuit !== false &&
      this.verifyDownload === undefined &&
      this.environment.installedVersion === undefined
    );
  }

  state() {
    return this.current;
  }

  /** Calls `listener` after every state change, including download progress. */
  subscribe(listener: (state: DesktopUpdateState) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private set(next: DesktopUpdateState) {
    if (next === this.current) return;
    this.current = next;
    for (const listener of this.listeners) listener(next);
  }

  private push(event: UpdaterEvent) {
    if (event.type === "failed") {
      const failure = classifyUpdaterFailure(event.error);
      this.lastCheckWasOffline = failure.kind === "offline";
      if (failure.kind === "signature" || failure.kind === "other")
        reportDesktopError(event.error, "desktop.update", { "update.failure": failure.kind });
    }
    if (
      event.type === "check-start" ||
      event.type === "not-available" ||
      event.type === "available"
    ) {
      this.lastCheckWasOffline = false;
    }
    this.set(reduceUpdateState(this.current, event, this.clock.iso()));
    if (event.type === "not-available" || event.type === "downloaded" || event.type === "failed") {
      this.checkWasRequested = false;
    }
  }

  private async updater(): Promise<ElectronAutoUpdater | null> {
    if (!updaterSupport(this.environment).supported) return null;
    if (this.updaterPromise !== null) return this.updaterPromise;

    const loading = this.loadUpdater()
      .then((updater) => {
        updater.autoDownload = false;
        // The updater would install on quit before an async verifier could finish, without
        // checking whether the app on disk was replaced, or silently in the background on Windows.
        updater.autoInstallOnAppQuit = this.autoInstallAllowed();
        updater.allowPrerelease = false;
        updater.allowDowngrade = false;
        updater.disableWebInstaller = true;
        updater.on("checking-for-update", () => this.push({ type: "check-start" }));
        updater.on("update-available", (payload) => {
          const version = versionFrom(payload);
          if (version === null) {
            this.push({
              type: "failed",
              error: new Error("The update feed did not include a version."),
              userInitiated: this.checkWasRequested,
            });
            return;
          }
          this.push({ type: "available", version });
          if (this.automaticUpdates) void this.download();
        });
        updater.on("update-not-available", () => this.push({ type: "not-available" }));
        updater.on("download-progress", (payload) => {
          const percent = percentFrom(payload);
          if (percent !== null) this.push({ type: "progress", percent });
        });
        updater.on("update-downloaded", (payload) => {
          const version = versionFrom(payload);
          if (version === null) {
            this.push({
              type: "failed",
              error: new Error("The downloaded update did not include a version."),
              userInitiated: this.checkWasRequested,
            });
            return;
          }
          if (this.verifyDownload === undefined) {
            this.push({ type: "downloaded", version });
            return;
          }
          this.verification = this.verified(
            ++this.verificationAttempt,
            version,
            downloadedFileFrom(payload),
          );
        });
        updater.on("error", (error) => {
          this.emittedCheckErrors?.add(error);
          this.fail(error);
        });
        this.loadedUpdater = updater;
        return updater;
      })
      .catch((error: unknown) => {
        this.push({ type: "failed", error, userInitiated: this.checkWasRequested });
        if (this.updaterPromise === loading) this.updaterPromise = null;
        return null;
      });
    this.updaterPromise = loading;
    return loading;
  }

  private async verified(attempt: number, version: string, downloadedFile: string | null) {
    try {
      if (downloadedFile === null) throw new Error("The downloaded update signature has no file.");
      await this.verifyDownload?.({ version, downloadedFile });
      if (attempt === this.verificationAttempt) this.push({ type: "downloaded", version });
    } catch (error) {
      if (attempt === this.verificationAttempt)
        this.push({ type: "failed", error, userInitiated: this.checkWasRequested });
    }
  }

  check(userInitiated: boolean) {
    if (this.checkPromise !== null) {
      if (userInitiated) this.checkWasRequested = true;
      return this.checkPromise;
    }
    const checking = this.runCheck(userInitiated).finally(() => {
      if (this.checkPromise === checking) this.checkPromise = null;
    });
    this.checkPromise = checking;
    return checking;
  }

  private async runCheck(userInitiated: boolean) {
    if (!userInitiated && !this.automaticUpdates) return this.current;
    const checkOptions = {
      userInitiated,
      environmentSupportsUpdates: updaterSupport(this.environment).supported,
    };
    let now = this.clock.now();
    if (!shouldCheck(this.current, now, this.lastCheck, checkOptions)) {
      if (userInitiated && this.current.phase === "idle" && this.lastCheckWasOffline) {
        return { ...this.current, message: t("Could not reach the update server.") };
      }
      return this.current;
    }
    this.checkWasRequested = userInitiated;
    // A prior empty feed freezes automatic checks; a manual retry clears that freeze.
    if (this.current.phase === "unsupported" && checkOptions.environmentSupportsUpdates) {
      this.set({
        ...this.current,
        phase: "idle",
        availableVersion: null,
        percent: null,
        message: null,
      });
      // Do not make the user wait out the launch-check interval to retry.
      this.lastCheck = 0;
    }
    const updater = await this.updater();
    if (updater === null) return this.current;
    now = this.clock.now();
    if (!shouldCheck(this.current, now, this.lastCheck, checkOptions)) return this.current;
    this.lastCheck = now;
    const emittedErrors = new Set<unknown>();
    this.emittedCheckErrors = emittedErrors;
    try {
      await updater.checkForUpdates();
    } catch (error) {
      // The updater can emit and reject with the same error; the event already set the UI state.
      if (
        !emittedErrors.has(error) &&
        (this.current.phase === "idle" || this.current.phase === "checking")
      ) {
        this.push({ type: "failed", error, userInitiated: this.checkWasRequested });
      }
    } finally {
      this.emittedCheckErrors = null;
    }
    return this.current;
  }

  download() {
    if (this.downloadPromise !== null) return this.downloadPromise;
    const downloading = this.runDownload().finally(() => {
      if (this.downloadPromise === downloading) this.downloadPromise = null;
    });
    this.downloadPromise = downloading;
    return downloading;
  }

  private async runDownload() {
    if (this.current.phase !== "available") return this.current;
    const updater = await this.updater();
    if (updater === null || this.current.phase !== "available") return this.current;
    this.push({ type: "download-start" });
    try {
      await updater.downloadUpdate();
      await this.verification;
    } catch (error) {
      if (this.state().phase === "downloading") {
        this.push({ type: "failed", error, userInitiated: this.checkWasRequested });
      }
    }
    return this.current;
  }

  private fail(error: unknown) {
    this.verificationAttempt++;
    const installFailed = this.installStarted;
    if (installFailed) this.installStarted = false;
    this.push({
      type: "failed",
      error,
      userInitiated: this.checkWasRequested || installFailed,
      installFailed,
    });
    if (installFailed) this.onInstallFailure?.();
    this.quitInstallSettled?.();
  }

  isInstalling() {
    return this.installStarted || this.current.phase === "installing";
  }

  /**
   * True when the app on disk is no longer the version running, so a download would downgrade or
   * clobber it. An unreadable version counts too: it means another install is replacing the app.
   */
  installedElsewhere() {
    const read = this.environment.installedVersion;
    return read !== undefined && read() !== this.environment.version;
  }

  async install() {
    if (this.installStarted || this.current.phase !== "ready") return this.current;
    const updater = await this.updater();
    if (updater === null || this.installStarted || this.current.phase !== "ready") {
      return this.current;
    }
    this.installStarted = true;
    this.push({ type: "install-start" });
    try {
      updater.quitAndInstall();
    } catch (error) {
      this.fail(error);
    }
    return this.current;
  }

  /**
   * Stands in for the native install-on-quit where the app reads its installed version.
   * Returns a promise to hold the quit on while the update is staged; the updater quits the
   * app itself once it is, and the promise settles if staging fails or takes too long.
   */
  installBeforeQuit(): Promise<void> | null {
    if (!this.automaticUpdates) return null;
    const updater = this.loadedUpdater;
    if (this.environment.installedVersion === undefined || updater === null) return null;
    // One attempt per quit: a failed staging lets the app quit instead of trying again.
    if (this.quitInstallSettled !== null) return null;
    if (this.installStarted || this.current.phase !== "ready") return null;
    if (this.installedElsewhere()) return null;
    this.installStarted = true;
    return new Promise<void>((resolve) => {
      const timer = setTimeout(settle, INSTALL_BEFORE_QUIT_TIMEOUT_MS);
      function settle() {
        clearTimeout(timer);
        resolve();
      }
      this.quitInstallSettled = settle;
      try {
        updater.autoRunAppAfterInstall = false;
        updater.quitAndInstall();
      } catch (error) {
        reportDesktopError(error, "desktop.update", { "update.failure": "install-on-quit" });
        settle();
      }
    });
  }

  /** Stands in for the updater's own install-on-quit once a verifier has passed the download. */
  installOnQuit() {
    if (!this.automaticUpdates) return;
    const updater = this.loadedUpdater;
    if (this.verifyDownload === undefined || updater === null) return;
    if (this.installStarted || this.current.phase !== "ready") return;
    this.installStarted = true;
    try {
      // Silent and without relaunching: the user chose to quit.
      updater.quitAndInstall(true, false);
    } catch (error) {
      // The verified download stays cached for the next launch.
      reportDesktopError(error, "desktop.update", { "update.failure": "install-on-quit" });
    }
  }
}
