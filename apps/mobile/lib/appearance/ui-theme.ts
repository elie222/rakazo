import { createListeners } from "@rakazo/core";
import type { MobileRadiusScale } from "@rakazo/ui-tokens";
import { UI_THEME_STORAGE_KEY } from "@rakazo/ui-tokens";
import type { CustomThemeDefinition, UiThemeSelection } from "@rakazo/ui-tokens/custom-theme";
import {
  defaultCustomTheme,
  mobileRadiusForSelection,
  normalizeCustomTheme,
  normalizeUiThemeSelection,
  UI_CUSTOM_THEME_STORAGE_KEY,
} from "@rakazo/ui-tokens/custom-theme";
import * as SecureStore from "expo-secure-store";

export type { CustomThemeDefinition, MobileRadiusScale, UiThemeSelection };

let memoryTheme: UiThemeSelection | null = null;
let memoryCustomTheme: CustomThemeDefinition | null = null;
let customThemeSaved = false;
let themeVersion = 0;
let themeWriteGeneration = 0;
let customWriteGeneration = 0;
const listeners = createListeners();

export function getCachedThemePreference(): UiThemeSelection {
  return memoryTheme ?? "default";
}

export function getCachedCustomTheme(): CustomThemeDefinition {
  return memoryCustomTheme ?? defaultCustomTheme();
}

export function hasSavedCustomTheme(): boolean {
  return customThemeSaved;
}

export function getThemeSnapshotVersion(): number {
  return themeVersion;
}

async function readItem(key: string): Promise<string | null> {
  try {
    return await SecureStore.getItemAsync(key);
  } catch {
    return null;
  }
}

export async function loadThemePreference(options?: { emit?: boolean }): Promise<UiThemeSelection> {
  const [storedTheme, storedCustom] = await Promise.all([
    readItem(UI_THEME_STORAGE_KEY),
    readItem(UI_CUSTOM_THEME_STORAGE_KEY),
  ]);
  memoryTheme =
    storedTheme !== null ? normalizeUiThemeSelection(storedTheme) : (memoryTheme ?? "default");
  if (storedCustom !== null) {
    customThemeSaved = true;
    try {
      memoryCustomTheme = normalizeCustomTheme(JSON.parse(storedCustom));
    } catch {
      memoryCustomTheme = defaultCustomTheme();
    }
  }
  themeVersion += 1;
  if (options?.emit !== false) listeners.emit();
  return memoryTheme;
}

export async function setThemePreference(theme: UiThemeSelection): Promise<UiThemeSelection> {
  memoryTheme = theme;
  themeVersion += 1;
  const generation = ++themeWriteGeneration;
  listeners.emit();
  await persistThemePreference(theme, generation);
  return theme;
}

export async function setCustomTheme(
  custom: CustomThemeDefinition,
): Promise<CustomThemeDefinition> {
  memoryCustomTheme = custom;
  customThemeSaved = true;
  themeVersion += 1;
  const generation = ++customWriteGeneration;
  listeners.emit();
  await persistCustomTheme(custom, generation);
  return custom;
}

export function getMobileRadius(
  theme: UiThemeSelection = getCachedThemePreference(),
  custom: CustomThemeDefinition = getCachedCustomTheme(),
): MobileRadiusScale {
  return mobileRadiusForSelection(theme, custom);
}

export function subscribeTheme(listener: () => void): () => void {
  return listeners.subscribe(listener);
}

async function persistThemePreference(theme: UiThemeSelection, generation: number): Promise<void> {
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

async function persistCustomTheme(
  custom: CustomThemeDefinition,
  generation: number,
): Promise<void> {
  try {
    await SecureStore.setItemAsync(UI_CUSTOM_THEME_STORAGE_KEY, JSON.stringify(custom));
  } catch {
    // Keep the in-memory theme when SecureStore is unavailable.
    return;
  }
  if (generation === customWriteGeneration) return;
  const latest = memoryCustomTheme;
  if (latest === null) return;
  await persistCustomTheme(latest, customWriteGeneration);
}
