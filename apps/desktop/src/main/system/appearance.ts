import { bestEffort } from "@rakazo/logging";
import { handleIpc } from "../ipc/ipc.js";
import { readUiAppearance, writeUiAppearance } from "../setup/setup-store.js";

export const APPEARANCE_PREFERENCES = ["system", "light", "dark"] as const;
export type DesktopAppearancePreference = (typeof APPEARANCE_PREFERENCES)[number];

/** Minimal subset of Electron's `nativeTheme` needed to sync frame appearance and read OS theme. */
export interface DesktopThemeTarget {
  themeSource: DesktopAppearancePreference;
  readonly shouldUseDarkColors: boolean;
  readonly shouldUseDarkColorsForSystemIntegratedUI?: boolean;
  on?(event: "updated", listener: () => void): unknown;
  off?(event: "updated", listener: () => void): unknown;
  removeListener?(event: "updated", listener: () => void): unknown;
}

let activeTheme: DesktopThemeTarget | undefined;
let activePlatform: NodeJS.Platform = process.platform;
let preferredAppearance: DesktopAppearancePreference = "system";
let writtenAppearance: DesktopAppearancePreference | null = null;
let setupOpen = false;
let systemDark = false;
let unsubscribeUpdated: (() => void) | undefined;
let saving: Promise<void> = Promise.resolve();

export function isDesktopAppearancePreference(
  value: unknown,
): value is DesktopAppearancePreference {
  return value === "system" || value === "light" || value === "dark";
}

function readOsDark(theme: DesktopThemeTarget, platform: NodeJS.Platform): boolean {
  if (platform === "win32" && typeof theme.shouldUseDarkColorsForSystemIntegratedUI === "boolean") {
    return theme.shouldUseDarkColorsForSystemIntegratedUI;
  }
  return theme.shouldUseDarkColors;
}

function applyEffectiveTheme(theme: DesktopThemeTarget | undefined): void {
  if (!theme) return;
  const target: DesktopAppearancePreference = setupOpen ? "dark" : preferredAppearance;
  if (theme.themeSource !== target) {
    theme.themeSource = target;
  }
}

/**
 * Initialize desktop native frame appearance from the last persisted app preference before any
 * BrowserWindow is created so Windows title bars match the app theme from first paint.
 */
export function startDesktopAppearance(
  saved: string | null,
  theme: DesktopThemeTarget,
  platform: NodeJS.Platform = process.platform,
): DesktopAppearancePreference {
  unsubscribeUpdated?.();
  unsubscribeUpdated = undefined;
  activeTheme = theme;
  activePlatform = platform;
  setupOpen = false;
  preferredAppearance = isDesktopAppearancePreference(saved) ? saved : "system";
  writtenAppearance =
    preferredAppearance === "system" && saved !== "system" ? null : preferredAppearance;
  if (theme.themeSource === "system") {
    systemDark = readOsDark(theme, platform);
  }
  const onUpdated = () => {
    if (theme.themeSource === "system") {
      systemDark = readOsDark(theme, platform);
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
  return preferredAppearance;
}

/** True when the operating system itself uses dark mode, ignoring any app override. */
export function systemUsesDarkColors(
  theme: DesktopThemeTarget | undefined = activeTheme,
  platform: NodeJS.Platform = activePlatform,
): boolean {
  if (!theme) return systemDark;
  if (platform === "win32" && typeof theme.shouldUseDarkColorsForSystemIntegratedUI === "boolean") {
    systemDark = theme.shouldUseDarkColorsForSystemIntegratedUI;
    return systemDark;
  }
  if (theme.themeSource === "system") {
    systemDark = theme.shouldUseDarkColors;
  }
  return systemDark;
}

/** Force dark chrome while the always-dark setup window is visible, then restore app appearance. */
export function setSetupAppearance(
  active: boolean,
  theme: DesktopThemeTarget | undefined = activeTheme,
): void {
  setupOpen = active;
  applyEffectiveTheme(theme);
}

/**
 * `desktop.appearance.set`: apply and persist the app window's appearance preference so native
 * title bars and caption controls match Rakazo even when the OS theme differs.
 */
export function createAppearanceHandler(
  save: (preference: DesktopAppearancePreference) => Promise<void>,
  theme: DesktopThemeTarget | undefined = activeTheme,
) {
  return (_event: unknown, preference: unknown): Promise<void> => {
    if (!isDesktopAppearancePreference(preference)) return Promise.resolve();
    preferredAppearance = preference;
    applyEffectiveTheme(theme);
    const next = saving.then(async () => {
      const wanted = preferredAppearance;
      if (wanted === writtenAppearance) return;
      await save(wanted);
      writtenAppearance = wanted;
    });
    saving = bestEffort("save desktop appearance", next);
    return saving;
  };
}

/** Load saved appearance before windows open and handle updates from the app renderer. */
export async function registerDesktopAppearance(
  userDataDir: string,
  theme: DesktopThemeTarget,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  startDesktopAppearance(await readUiAppearance(userDataDir), theme, platform);
  handleIpc(
    "desktop.appearance.set",
    createAppearanceHandler((preference) => writeUiAppearance(userDataDir, preference), theme),
  );
}
