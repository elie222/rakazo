import { bestEffort } from "@rakazo/logging";
import { handleIpc } from "../ipc/ipc.js";
import type { DesktopAppearancePreference } from "../setup/setup-store.js";
import {
  isDesktopAppearancePreference,
  loadUiAppearances,
  writeUiAppearances,
} from "../setup/setup-store.js";
import { openServerUrls } from "../windows/server-windows.js";

export type { DesktopAppearancePreference };

/** Minimal subset of Electron's `nativeTheme` needed to sync frame appearance and read OS theme. */
export interface DesktopThemeTarget {
  themeSource: DesktopAppearancePreference;
  readonly shouldUseDarkColors: boolean;
  on?(event: "updated", listener: () => void): unknown;
  off?(event: "updated", listener: () => void): unknown;
  removeListener?(event: "updated", listener: () => void): unknown;
}

type WindowAppearance = {
  sender: unknown | null;
  origin: string | null;
  preference: DesktopAppearancePreference;
};

type SaveAppearances = (
  appearances: Readonly<Record<string, DesktopAppearancePreference>>,
) => Promise<void>;

const MAX_SAVED_APPEARANCES = 64;

let activeTheme: DesktopThemeTarget | undefined;
let saveAppearancesFn: SaveAppearances | undefined;
let savedAppearances = new Map<string, DesktopAppearancePreference>();
let writtenAppearances = new Map<string, DesktopAppearancePreference>();
let activeWindow: WindowAppearance | null = null;
let pendingWindow: WindowAppearance | null = null;
let setupOpen = false;
let systemDark = false;
let unsubscribeUpdated: (() => void) | undefined;
let saving: Promise<void> = Promise.resolve();
let pendingSave: Promise<void> | null = null;
let deferThemeSyncDepth = 0;
let deferredThemeSync: ReturnType<typeof setImmediate> | undefined;
let deferredThemeTarget: DesktopThemeTarget | undefined;

/** Server origin key shared with session isolation and IPC frame checks. */
function appearanceOrigin(targetUrl: string): string | null {
  try {
    const url = new URL(targetUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin === "null" ? null : url.origin;
  } catch {
    return null;
  }
}

function savedPreferenceForOrigin(origin: string | null): DesktopAppearancePreference {
  return (origin !== null ? savedAppearances.get(origin) : undefined) ?? "system";
}

function effectivePreferredAppearance(): DesktopAppearancePreference {
  return pendingWindow?.preference ?? activeWindow?.preference ?? "system";
}

function syncThemeSource(theme: DesktopThemeTarget | undefined): void {
  if (!theme) return;
  // Electron's override changes prefers-color-scheme in every renderer. While
  // servers coexist, leave that signal to the OS and let each page apply its preference.
  const urls = openServerUrls();
  const shared =
    urls.length > 1 ||
    (urls[0] && pendingWindow && appearanceOrigin(urls[0]) !== pendingWindow.origin);
  const target = shared ? "system" : setupOpen ? "dark" : effectivePreferredAppearance();
  if (theme.themeSource !== target) {
    theme.themeSource = target;
  }
  if (theme.themeSource === "system") {
    systemDark = theme.shouldUseDarkColors;
  }
}

function clearDeferredThemeSync(): void {
  if (deferredThemeSync !== undefined) {
    clearImmediate(deferredThemeSync);
    deferredThemeSync = undefined;
  }
  deferredThemeTarget = undefined;
}

function applyEffectiveTheme(theme: DesktopThemeTarget | undefined): void {
  if (!theme) return;
  if (deferThemeSyncDepth > 0) {
    deferredThemeTarget = theme;
    if (deferredThemeSync === undefined) {
      deferredThemeSync = setImmediate(() => {
        deferredThemeSync = undefined;
        const target = deferredThemeTarget;
        deferredThemeTarget = undefined;
        syncThemeSource(target);
      });
    }
    return;
  }
  clearDeferredThemeSync();
  syncThemeSource(theme);
}

/**
 * Defer `nativeTheme.themeSource` writes triggered while a BrowserWindow is emitting `"closed"`.
 * On Windows, Chromium clears `desktop_window_tree_host_` in DesktopNativeWidgetAura::OnHostClosed
 * before Widget::HandleWidgetDestroyed emits `"closed"` and resets `native_widget_`, so a
 * synchronous theme update during `"closed"` dereferences a null host in SetBackgroundColor.
 */
export function withDeferredThemeSync<T>(work: () => T): T {
  deferThemeSyncDepth++;
  try {
    return work();
  } finally {
    deferThemeSyncDepth--;
  }
}

function recordSavedOrigin(
  targetMap: Map<string, DesktopAppearancePreference>,
  origin: string,
  preference: DesktopAppearancePreference,
): void {
  targetMap.delete(origin);
  if (preference !== "system") {
    targetMap.set(origin, preference);
    while (targetMap.size > MAX_SAVED_APPEARANCES) {
      const oldest = targetMap.keys().next().value;
      if (oldest === undefined) break;
      targetMap.delete(oldest);
    }
  }
}

function appearancesMatch(
  a: ReadonlyMap<string, DesktopAppearancePreference>,
  b: ReadonlyMap<string, DesktopAppearancePreference>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false;
  }
  return true;
}

function scheduleSaveAppearance(
  origin: string,
  preference: DesktopAppearancePreference,
  save: SaveAppearances | undefined = saveAppearancesFn,
): Promise<void> {
  if (!save) return Promise.resolve();
  recordSavedOrigin(savedAppearances, origin, preference);
  if (appearancesMatch(savedAppearances, writtenAppearances)) return saving;

  const next = saving.then(async () => {
    if (activeWindow?.origin === origin) {
      recordSavedOrigin(savedAppearances, origin, activeWindow.preference);
    }
    if (appearancesMatch(savedAppearances, writtenAppearances)) return;
    const writtenSnapshot = new Map(savedAppearances);
    await save(Object.fromEntries(writtenSnapshot));
    writtenAppearances = writtenSnapshot;
  });
  let queued: Promise<void>;
  queued = bestEffort("save desktop appearance", next).finally(() => {
    if (pendingSave === queued) pendingSave = null;
  });
  pendingSave = queued;
  saving = queued;
  return saving;
}

/** Active appearance write if one is still flushing to disk, or null when idle. */
export function pendingAppearanceSave(): Promise<void> | null {
  return pendingSave;
}

/**
 * Initialize desktop native frame appearance state before any BrowserWindow is created so the
 * initial window matches its server's persisted preference (or the OS when none was saved).
 */
export function startDesktopAppearance(
  saved: Readonly<Record<string, string>>,
  theme: DesktopThemeTarget,
  save?: SaveAppearances,
): void {
  unsubscribeUpdated?.();
  unsubscribeUpdated = undefined;
  activeTheme = theme;
  saveAppearancesFn = save;
  savedAppearances = new Map();
  for (const [origin, value] of Object.entries(saved)) {
    if (isDesktopAppearancePreference(value) && value !== "system") {
      savedAppearances.set(origin, value);
    }
  }
  writtenAppearances = new Map(savedAppearances);
  activeWindow = null;
  pendingWindow = null;
  setupOpen = false;
  saving = Promise.resolve();
  pendingSave = null;
  deferThemeSyncDepth = 0;
  clearDeferredThemeSync();
  if (theme.themeSource === "system") {
    systemDark = theme.shouldUseDarkColors;
  }
  const onUpdated = () => {
    if (theme.themeSource === "system") {
      systemDark = theme.shouldUseDarkColors;
    }
  };
  if (theme.on) {
    theme.on("updated", onUpdated);
    unsubscribeUpdated = () => {
      if (theme.off) theme.off("updated", onUpdated);
      else theme.removeListener?.("updated", onUpdated);
    };
  }
  applyEffectiveTheme(theme);
}

/**
 * Stage appearance for an app window about to be created for `targetUrl` without overwriting the
 * committed window's saved state until the open or switch commits.
 */
export function preparePendingAppearance(
  targetUrl: string,
  theme: DesktopThemeTarget | undefined = activeTheme,
): DesktopAppearancePreference {
  const origin = appearanceOrigin(targetUrl);
  const preference = savedPreferenceForOrigin(origin);
  pendingWindow = { sender: null, origin, preference };
  applyEffectiveTheme(theme);
  return preference;
}

/** Bind the newly created BrowserWindow's `webContents` to the staged pending appearance. */
export function bindPendingAppearanceSender(sender: unknown): void {
  if (pendingWindow && pendingWindow.sender === null) {
    pendingWindow.sender = sender;
  }
}

/** Promote the pending app window to committed and persist any preference change for its origin. */
export function commitPendingAppearance(
  theme: DesktopThemeTarget | undefined = activeTheme,
): Promise<void> {
  if (!pendingWindow) return Promise.resolve();
  const committed = pendingWindow;
  pendingWindow = null;
  activeWindow = committed;
  applyEffectiveTheme(theme);
  if (committed.origin === null) return Promise.resolve();
  return scheduleSaveAppearance(committed.origin, committed.preference);
}

/**
 * Roll back an uncommitted open or switch to match `survivingSender`: restore the previous
 * committed window when kept, keep pending if setup stays on it, or reset to `"system"` if none.
 */
export function abandonPendingAppearance(
  survivingSender: unknown | null,
  theme: DesktopThemeTarget | undefined = activeTheme,
): void {
  if (survivingSender === null) {
    pendingWindow = null;
    activeWindow = null;
  } else if (pendingWindow && survivingSender === pendingWindow.sender) {
    // First-run save failure keeps the connected pending window without persisting it yet.
  } else {
    pendingWindow = null;
    if (activeWindow && survivingSender !== activeWindow.sender) {
      activeWindow = null;
    }
  }
  applyEffectiveTheme(theme);
}

/** Drop cached window appearance when a window closes outside a switch so theme resets to OS. */
export function clearAppearanceForSender(
  sender: unknown,
  theme: DesktopThemeTarget | undefined = activeTheme,
): void {
  if (pendingWindow && pendingWindow.sender === sender) {
    pendingWindow = null;
  }
  if (activeWindow && activeWindow.sender === sender) {
    activeWindow = null;
  }
  // Closing a background server can leave the active one with its own native frame.
  applyEffectiveTheme(theme);
}

/** Whether Setup currently forces dark chrome over the app window's appearance preference. */
export function isSetupAppearanceForced(): boolean {
  return setupOpen;
}

/**
 * True when the operating system's app color scheme is dark, ignoring any app or setup override.
 * While `themeSource` is overridden, this returns the last observed `system` value so Windows
 * Custom mode differences between taskbar and app mode never skew background heuristics.
 */
export function systemUsesDarkColors(theme: DesktopThemeTarget | undefined = activeTheme): boolean {
  if (!theme) return systemDark;
  if (theme.themeSource === "system") {
    systemDark = theme.shouldUseDarkColors;
  }
  return systemDark;
}

/** Whether newly opened app windows expect dark colors under the active preference. */
export function appWindowUsesDarkColors(
  theme: DesktopThemeTarget | undefined = activeTheme,
): boolean {
  const preference = effectivePreferredAppearance();
  if (preference === "dark") return true;
  if (preference === "light") return false;
  return systemUsesDarkColors(theme);
}

/** Force dark chrome while the always-dark setup window is visible, then restore app appearance. */
export function setSetupAppearance(
  active: boolean,
  theme: DesktopThemeTarget | undefined = activeTheme,
): void {
  setupOpen = active;
  applyEffectiveTheme(theme);
  if (!active && theme && theme.themeSource === "system") {
    systemDark = theme.shouldUseDarkColors;
  }
}

/**
 * `desktop.appearance.set`: apply the active or pending app window's appearance preference,
 * persisting to disk only for the committed app window.
 */
export function createAppearanceHandler(
  save: SaveAppearances | undefined = saveAppearancesFn,
  theme: DesktopThemeTarget | undefined = activeTheme,
) {
  return (event: { sender?: unknown }, preference: unknown): Promise<void> => {
    if (!isDesktopAppearancePreference(preference)) return Promise.resolve();
    const sender = event?.sender;
    if (pendingWindow !== null) {
      if (sender === undefined || sender !== pendingWindow.sender) return Promise.resolve();
      pendingWindow.preference = preference;
      applyEffectiveTheme(theme);
      return Promise.resolve();
    }
    if (!activeWindow || sender === undefined || sender !== activeWindow.sender) {
      return Promise.resolve();
    }
    activeWindow.preference = preference;
    applyEffectiveTheme(theme);
    if (activeWindow.origin === null) return Promise.resolve();
    return scheduleSaveAppearance(activeWindow.origin, preference, save);
  };
}

/** Load saved per-server appearances before windows open and handle updates from the app renderer. */
export async function registerDesktopAppearance(
  userDataDir: string,
  theme: DesktopThemeTarget,
  onCorrupt?: (error: unknown) => void,
): Promise<void> {
  const { appearances, corruptError } = await loadUiAppearances(userDataDir);
  if (corruptError !== undefined) onCorrupt?.(corruptError);
  // Refuse to overwrite an unreadable appearance file so other servers' entries are not erased.
  const save: SaveAppearances | undefined =
    corruptError === undefined ? (entries) => writeUiAppearances(userDataDir, entries) : undefined;
  startDesktopAppearance(appearances, theme, save);
  handleIpc("desktop.appearance.set", createAppearanceHandler(save, theme));
}
