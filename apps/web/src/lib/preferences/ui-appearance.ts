import { bestEffort } from "@rakazo/logging/best-effort";
import type { AppearancePreference, ResolvedAppearance } from "@rakazo/ui-tokens";
import {
  normalizeAppearancePreference,
  resolveAppearance,
  UI_APPEARANCE_STORAGE_KEY,
  UI_THEME_STORAGE_KEY,
} from "@rakazo/ui-tokens";
import type { CustomThemeDefinition, UiThemeSelection } from "@rakazo/ui-tokens/custom-theme";
import {
  customThemeCssVars,
  defaultCustomTheme,
  normalizeCustomTheme,
  normalizeUiThemeSelection,
  UI_CUSTOM_THEME_CSS_STORAGE_KEY,
  UI_CUSTOM_THEME_STORAGE_KEY,
  webTokensForThemeSelection,
} from "@rakazo/ui-tokens/custom-theme";
import { createStoredPreference } from "./stored-preference";

export type { AppearancePreference, CustomThemeDefinition, ResolvedAppearance, UiThemeSelection };

const THEME_COLOR_META = 'meta[name="theme-color"]';

let appliedCustomVars: string[] = [];

export const uiAppearancePreference = createStoredPreference({
  key: UI_APPEARANCE_STORAGE_KEY,
  parse: normalizeAppearancePreference,
  serialize: (preference) => preference,
});

export const uiThemePreference = createStoredPreference({
  key: UI_THEME_STORAGE_KEY,
  parse: normalizeUiThemeSelection,
  serialize: (theme) => theme,
});

export const uiCustomThemePreference = createStoredPreference({
  key: UI_CUSTOM_THEME_STORAGE_KEY,
  parse: (raw) => {
    if (!raw) return defaultCustomTheme();
    try {
      return normalizeCustomTheme(JSON.parse(raw));
    } catch {
      return defaultCustomTheme();
    }
  },
  serialize: (theme) => JSON.stringify(theme),
});

export function hasSavedCustomTheme(): boolean {
  try {
    return (
      typeof localStorage !== "undefined" &&
      localStorage.getItem(UI_CUSTOM_THEME_STORAGE_KEY) !== null
    );
  } catch {
    return false;
  }
}

function cacheCustomThemeCss(customTheme: CustomThemeDefinition): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(
      UI_CUSTOM_THEME_CSS_STORAGE_KEY,
      JSON.stringify({
        dark: customThemeCssVars(customTheme, "dark"),
        light: customThemeCssVars(customTheme, "light"),
      }),
    );
  } catch {
    // Ignore private-mode / quota failures; in-memory variables still apply.
  }
}

uiAppearancePreference.subscribe(() => applyUiAppearance());
uiThemePreference.subscribe(() => applyUiAppearance());
uiCustomThemePreference.subscribe(() => {
  cacheCustomThemeCss(uiCustomThemePreference.get());
  applyUiAppearance();
});

export function readSystemAppearance(
  media: Pick<MediaQueryList, "matches"> | null = typeof window !== "undefined"
    ? window.matchMedia("(prefers-color-scheme: light)")
    : null,
): ResolvedAppearance {
  return media?.matches ? "light" : "dark";
}

function clearCustomVars(root: HTMLElement): void {
  if (!root.style || typeof root.style.removeProperty !== "function") return;
  for (const name of appliedCustomVars) root.style.removeProperty(name);
  appliedCustomVars = [];
}

export function applyResolvedAppearance(
  appearance: ResolvedAppearance,
  root: HTMLElement | null = typeof document !== "undefined" ? document.documentElement : null,
  uiTheme: UiThemeSelection = uiThemePreference.get(),
  customTheme: CustomThemeDefinition = uiCustomThemePreference.get(),
): void {
  if (!root) return;
  root.dataset.theme = appearance;
  root.style.colorScheme = appearance;
  if (uiTheme === "custom") {
    root.dataset.uiTheme = "custom";
    const vars = customThemeCssVars(customTheme, appearance);
    cacheCustomThemeCss(customTheme);
    if (typeof root.style.setProperty === "function") {
      clearCustomVars(root);
      for (const [name, value] of Object.entries(vars)) {
        root.style.setProperty(name, value);
      }
      appliedCustomVars = Object.keys(vars);
    }
  } else {
    clearCustomVars(root);
    if (uiTheme === "default") delete root.dataset.uiTheme;
    else root.dataset.uiTheme = uiTheme;
  }
  if (typeof document === "undefined") return;
  const meta = document.querySelector(THEME_COLOR_META);
  if (meta) {
    // The applied background, so an instance theme's or preset's color reaches the browser chrome too.
    const applied = getComputedStyle(root).getPropertyValue("--background").trim();
    meta.setAttribute(
      "content",
      applied || webTokensForThemeSelection(uiTheme, appearance, customTheme).background,
    );
  }
}

function syncDesktopAppearance(preference: AppearancePreference): void {
  if (typeof window === "undefined") return;
  const set = window.rakazoDesktop?.appearance?.set;
  if (!set) return;
  void bestEffort("sync desktop window appearance", set(preference));
}

export function applyUiAppearance(
  preference: AppearancePreference = uiAppearancePreference.get(),
  system: ResolvedAppearance = readSystemAppearance(),
  uiTheme: UiThemeSelection = uiThemePreference.get(),
  customTheme: CustomThemeDefinition = uiCustomThemePreference.get(),
): ResolvedAppearance {
  const resolved = resolveAppearance(preference, system);
  applyResolvedAppearance(resolved, undefined, uiTheme, customTheme);
  syncDesktopAppearance(preference);
  return resolved;
}

/** Keep `data-theme` in sync when the OS scheme changes and preference is System. */
export function watchSystemAppearance(
  onChange: (system: ResolvedAppearance) => void = () => {
    if (uiAppearancePreference.get() === "system") applyUiAppearance("system");
  },
): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => undefined;
  }
  const media = window.matchMedia("(prefers-color-scheme: light)");
  const handler = () => onChange(media.matches ? "light" : "dark");
  media.addEventListener("change", handler);
  return () => media.removeEventListener("change", handler);
}
