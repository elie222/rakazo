import { createListeners } from "@rakazo/core";
import type { MobileRadiusScale, UiThemeId } from "@rakazo/ui-tokens";
import { mobileRadiusForTheme, normalizeUiThemeId, UI_THEME_STORAGE_KEY } from "@rakazo/ui-tokens";
import * as SecureStore from "expo-secure-store";

export type { MobileRadiusScale, UiThemeId };

let memoryTheme: UiThemeId | null = null;
let themeWriteGeneration = 0;
const listeners = createListeners();

export function getCachedThemePreference(): UiThemeId {
  return memoryTheme ?? "default";
}

export async function loadThemePreference(options?: { emit?: boolean }): Promise<UiThemeId> {
  try {
    const stored = await SecureStore.getItemAsync(UI_THEME_STORAGE_KEY);
    memoryTheme = stored !== null ? normalizeUiThemeId(stored) : (memoryTheme ?? "default");
  } catch {
    memoryTheme = memoryTheme ?? "default";
  }
  if (options?.emit !== false) listeners.emit();
  return memoryTheme;
}

export async function setThemePreference(theme: UiThemeId): Promise<UiThemeId> {
  memoryTheme = theme;
  const generation = ++themeWriteGeneration;
  listeners.emit();
  await persistThemePreference(theme, generation);
  return theme;
}

export function getMobileRadius(theme: UiThemeId = getCachedThemePreference()): MobileRadiusScale {
  return mobileRadiusForTheme(theme);
}

export function subscribeTheme(listener: () => void): () => void {
  return listeners.subscribe(listener);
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
