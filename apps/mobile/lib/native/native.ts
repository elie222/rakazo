import { useMemo, useSyncExternalStore } from "react";
import type { ColorValue } from "react-native";
import { Platform, PlatformColor } from "react-native";
import type { ResolvedAppearance } from "../appearance/appearance";
import {
  getCachedAppearancePreference,
  mobileTokens,
  resolveMobileAppearance,
  subscribeAppearance,
} from "../appearance/appearance";
import { translucentColor } from "../appearance/color";
import { getCachedThemePreference, getThemeSnapshotVersion } from "../appearance/ui-theme";

function systemColor(iosName: string, fallback: string): ColorValue {
  // PlatformColor follows the OS scheme and default palette, not an explicit Light/Dark or custom theme.
  if (
    Platform.OS === "ios" &&
    getCachedAppearancePreference() === "system" &&
    getCachedThemePreference() === "default"
  ) {
    return PlatformColor(iosName);
  }
  return fallback;
}

/** Apple's systemGreen for the resolved app appearance. */
export function systemGreen(scheme: ResolvedAppearance): string {
  return scheme === "dark" ? "#30D158" : "#34C759";
}

/** Theme-aware native colors backed by shared tokens (+ iOS platform colors in System). */
export const native = {
  get page() {
    return mobileTokens().background;
  },
  get fill() {
    return systemColor("tertiarySystemFill", mobileTokens().muted);
  },
  /** The lightest fill, for small chips. */
  get quietFill() {
    return systemColor("quaternarySystemFill", mobileTokens().muted);
  },
  get fillPressed() {
    return systemColor("secondarySystemFill", mobileTokens().accent);
  },
  get separator() {
    // Rows are divided by the palette's divider in every mode, not the iOS separator.
    return mobileTokens().border;
  },
  get label() {
    return systemColor("label", mobileTokens().foreground);
  },
  get secondaryLabel() {
    if (resolveMobileAppearance() === "light") return mobileTokens().mutedForeground;
    return systemColor("secondaryLabel", mobileTokens().mutedForeground);
  },
  get tertiaryLabel() {
    return mobileTokens().faintForeground;
  },
  /** iOS's own tertiary label, which follows Increase Contrast; else the label grey at 30%. */
  get systemTertiaryLabel() {
    return systemColor("tertiaryLabel", translucentColor(mobileTokens().mutedForeground, 0.3));
  },
  // Grouped colours always come from the tokens: settings sit on the page colour with
  // grey cells in both themes, and in dark iOS lifts the system ones inside sheets and with
  // Increase Contrast until destructive text drops below 4.5:1.
  get groupedPage() {
    return mobileTokens().background;
  },
  get groupedCell() {
    return mobileTokens().card;
  },
} as const;

function appearanceSnapshot(): string {
  return `${getCachedAppearancePreference()}:${resolveMobileAppearance()}:${getCachedThemePreference()}:${getThemeSnapshotVersion()}`;
}

export function useResolvedAppearance(): ResolvedAppearance {
  // Include preference and theme: switching System -> Light or changing theme must
  // replace iOS PlatformColor objects and rebuild palettes even when scheme stays the same.
  useSyncExternalStore(subscribeAppearance, appearanceSnapshot, () => "system:dark:default:0");
  return resolveMobileAppearance();
}

/** Rebuild styles for palette changes and switches to/from iOS system colors. */
export function useThemedStyles<T>(factory: () => T): T {
  const resolved = useResolvedAppearance();
  const preference = getCachedAppearancePreference();
  const theme = getCachedThemePreference();
  const version = getThemeSnapshotVersion();
  return useMemo(factory, [resolved, preference, theme, version]);
}

/** Subscribe custom surfaces to the same appearance and theme as native navigation. */
export function useMobileTokens() {
  useResolvedAppearance();
  return mobileTokens();
}
