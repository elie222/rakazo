import { bestEffort } from "@rakazo/logging/best-effort";
import type { AppearancePreference, ResolvedAppearance, UiThemeId } from "@rakazo/ui-tokens";
import {
  normalizeAppearancePreference,
  normalizeUiThemeId,
  resolveAppearance,
  UI_APPEARANCE_STORAGE_KEY,
  UI_THEME_STORAGE_KEY,
  webTokensForTheme,
} from "@rakazo/ui-tokens";
import { createStoredPreference } from "./stored-preference";

export type { AppearancePreference, ResolvedAppearance, UiThemeId };

const THEME_COLOR_META = 'meta[name="theme-color"]';

export const uiAppearancePreference = createStoredPreference({
  key: UI_APPEARANCE_STORAGE_KEY,
  parse: normalizeAppearancePreference,
  serialize: (preference) => preference,
});

export const uiThemePreference = createStoredPreference({
  key: UI_THEME_STORAGE_KEY,
  parse: normalizeUiThemeId,
  serialize: (theme) => theme,
});

uiAppearancePreference.subscribe(() => applyUiAppearance());
uiThemePreference.subscribe(() => applyUiAppearance());

export function readSystemAppearance(
  media: Pick<MediaQueryList, "matches"> | null = typeof window !== "undefined"
    ? window.matchMedia("(prefers-color-scheme: light)")
    : null,
): ResolvedAppearance {
  return media?.matches ? "light" : "dark";
}

export function applyResolvedAppearance(
  appearance: ResolvedAppearance,
  root: HTMLElement | null = typeof document !== "undefined" ? document.documentElement : null,
  uiTheme: UiThemeId = uiThemePreference.get(),
): void {
  if (!root) return;
  root.dataset.theme = appearance;
  root.style.colorScheme = appearance;
  if (uiTheme === "default") delete root.dataset.uiTheme;
  else root.dataset.uiTheme = uiTheme;
  if (typeof document === "undefined") return;
  const meta = document.querySelector(THEME_COLOR_META);
  if (meta) {
    // The applied background, so an instance theme's or preset's color reaches the browser chrome too.
    const applied = getComputedStyle(root).getPropertyValue("--background").trim();
    meta.setAttribute("content", applied || webTokensForTheme(uiTheme, appearance).background);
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
  uiTheme: UiThemeId = uiThemePreference.get(),
): ResolvedAppearance {
  const resolved = resolveAppearance(preference, system);
  applyResolvedAppearance(resolved, undefined, uiTheme);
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
