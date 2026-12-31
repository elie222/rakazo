import { createListeners } from "@rakazo/core";
import type {
  AppearancePreference,
  MobileRadiusScale,
  ResolvedAppearance,
  UiThemeId,
} from "@rakazo/ui-tokens";
import {
  mobileRadiusForTheme,
  normalizeAppearancePreference,
  normalizeUiThemeId,
  resolveAppearance,
  tokensForTheme,
  UI_APPEARANCE_STORAGE_KEY,
  UI_THEME_STORAGE_KEY,
} from "@rakazo/ui-tokens";
import * as SecureStore from "expo-secure-store";
import type { ColorSchemeName } from "react-native";
import { Appearance } from "react-native";

export type { AppearancePreference, MobileRadiusScale, ResolvedAppearance, UiThemeId };

let memoryPreference: AppearancePreference | null = null;
let memoryTheme: UiThemeId | null = null;
let writeGeneration = 0;
let themeWriteGeneration = 0;
const listeners = createListeners();

function systemAppearance(scheme?: ColorSchemeName | null): ResolvedAppearance {
  return (scheme ?? Appearance.getColorScheme()) === "light" ? "light" : "dark";
}

export function getCachedAppearancePreference(): AppearancePreference {
  return memoryPreference ?? "system";
}

export function getCachedThemePreference(): UiThemeId {
  return memoryTheme ?? "default";
}

async function readStoredValue(key: string): Promise<string | null> {
  try {
    return await SecureStore.getItemAsync(key);
  } catch {
    return null;
  }
}

export async function loadAppearancePreference(): Promise<AppearancePreference> {
  const [storedAppearance, storedTheme] = await Promise.all([
    readStoredValue(UI_APPEARANCE_STORAGE_KEY),
    readStoredValue(UI_THEME_STORAGE_KEY),
  ]);
  memoryPreference =
    storedAppearance !== null
      ? normalizeAppearancePreference(storedAppearance)
      : (memoryPreference ?? "system");
  memoryTheme = storedTheme !== null ? normalizeUiThemeId(storedTheme) : (memoryTheme ?? "default");
  applyNativeColorScheme(memoryPreference);
  listeners.emit();
  return memoryPreference;
}

export async function setAppearancePreference(
  preference: AppearancePreference,
): Promise<AppearancePreference> {
  memoryPreference = preference;
  const generation = ++writeGeneration;
  applyNativeColorScheme(preference);
  listeners.emit();
  await persistAppearancePreference(preference, generation);
  return preference;
}

export async function setThemePreference(theme: UiThemeId): Promise<UiThemeId> {
  memoryTheme = theme;
  const generation = ++themeWriteGeneration;
  listeners.emit();
  await persistThemePreference(theme, generation);
  return theme;
}

export function resolveMobileAppearance(
  preference: AppearancePreference = getCachedAppearancePreference(),
  scheme?: ColorSchemeName | null,
): ResolvedAppearance {
  return resolveAppearance(preference, systemAppearance(scheme));
}

export function mobileTokens(
  preference: AppearancePreference = getCachedAppearancePreference(),
  scheme?: ColorSchemeName | null,
  theme: UiThemeId = getCachedThemePreference(),
) {
  return tokensForTheme(theme, resolveMobileAppearance(preference, scheme));
}

export function getMobileRadius(theme: UiThemeId = getCachedThemePreference()): MobileRadiusScale {
  return mobileRadiusForTheme(theme);
}

export function subscribeAppearance(listener: () => void): () => void {
  return listeners.subscribe(listener);
}

async function persistAppearancePreference(
  preference: AppearancePreference,
  generation: number,
): Promise<void> {
  try {
    await SecureStore.setItemAsync(UI_APPEARANCE_STORAGE_KEY, preference);
  } catch {
    // Keep the in-memory preference when SecureStore is unavailable.
    return;
  }
  if (generation === writeGeneration) return;
  const latest = memoryPreference;
  if (latest === null) return;
  await persistAppearancePreference(latest, writeGeneration);
}

async function persistThemePreference(theme: UiThemeId, generation: number): Promise<void> {
  try {
    await SecureStore.setItemAsync(UI_THEME_STORAGE_KEY, theme);
  } catch {
    // Keep the in-memory preference when SecureStore is unavailable.
    return;
  }
  if (generation === themeWriteGeneration) return;
  const latest = memoryTheme;
  if (latest === null) return;
  await persistThemePreference(latest, themeWriteGeneration);
}

// Native surfaces (alerts, action sheets, the keyboard, iOS platform colors) follow the
// window's scheme, so an explicit app choice overrides it and System hands it back to the OS.
function applyNativeColorScheme(preference: AppearancePreference) {
  Appearance.setColorScheme(preference === "system" ? "unspecified" : preference);
}

Appearance.addChangeListener(() => {
  if (getCachedAppearancePreference() === "system") listeners.emit();
});
