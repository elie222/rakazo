import { createListeners } from "@rakazo/core";
import type { AppearancePreference, ResolvedAppearance } from "@rakazo/ui-tokens";
import {
  normalizeAppearancePreference,
  resolveAppearance,
  UI_APPEARANCE_STORAGE_KEY,
} from "@rakazo/ui-tokens";
import type { CustomThemeDefinition, UiThemeSelection } from "@rakazo/ui-tokens/custom-theme";
import { tokensForThemeSelection } from "@rakazo/ui-tokens/custom-theme";
import * as SecureStore from "expo-secure-store";
import type { ColorSchemeName } from "react-native";
import { Appearance } from "react-native";
import {
  getCachedCustomTheme,
  getCachedThemePreference,
  loadThemePreference,
  subscribeTheme,
} from "./ui-theme";

export type { AppearancePreference, ResolvedAppearance };

let memoryPreference: AppearancePreference | null = null;
let writeGeneration = 0;
const listeners = createListeners();

function systemAppearance(scheme?: ColorSchemeName | null): ResolvedAppearance {
  return (scheme ?? Appearance.getColorScheme()) === "light" ? "light" : "dark";
}

export function getCachedAppearancePreference(): AppearancePreference {
  return memoryPreference ?? "system";
}

export async function loadAppearancePreference(): Promise<AppearancePreference> {
  const [storedAppearance] = await Promise.all([
    readStoredAppearance(),
    loadThemePreference({ emit: false }),
  ]);
  memoryPreference =
    storedAppearance !== null
      ? normalizeAppearancePreference(storedAppearance)
      : (memoryPreference ?? "system");
  applyNativeColorScheme(memoryPreference);
  listeners.emit();
  return memoryPreference;
}

async function readStoredAppearance(): Promise<string | null> {
  try {
    return await SecureStore.getItemAsync(UI_APPEARANCE_STORAGE_KEY);
  } catch {
    return null;
  }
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

export function resolveMobileAppearance(
  preference: AppearancePreference = getCachedAppearancePreference(),
  scheme?: ColorSchemeName | null,
): ResolvedAppearance {
  return resolveAppearance(preference, systemAppearance(scheme));
}

export function mobileTokens(
  preference: AppearancePreference = getCachedAppearancePreference(),
  scheme?: ColorSchemeName | null,
  theme: UiThemeSelection = getCachedThemePreference(),
  custom: CustomThemeDefinition = getCachedCustomTheme(),
) {
  return tokensForThemeSelection(theme, resolveMobileAppearance(preference, scheme), custom);
}

export function subscribeAppearance(listener: () => void): () => void {
  const unsubAppearance = listeners.subscribe(listener);
  const unsubTheme = subscribeTheme(listener);
  return () => {
    unsubAppearance();
    unsubTheme();
  };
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

// Native surfaces (alerts, action sheets, the keyboard, iOS platform colors) follow the
// window's scheme, so an explicit app choice overrides it and System hands it back to the OS.
function applyNativeColorScheme(preference: AppearancePreference) {
  Appearance.setColorScheme(preference === "system" ? "unspecified" : preference);
}

Appearance.addChangeListener(() => {
  if (getCachedAppearancePreference() === "system") listeners.emit();
});
