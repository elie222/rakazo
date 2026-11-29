import { useSegments } from "expo-router";
import { Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { iosAtLeast } from "../native/native-controls";

/** iOS 26's tab bar can hold a bar of its own (the bottom accessory), like a music player. */
export function tabAccessorySupported(): boolean {
  return Platform.OS === "ios" && iosAtLeast(26);
}

/**
 * Whether the tab bar is on screen and holds the app's bottom bars (the voice player, a minimized
 * call). Then the root layout leaves them out, so they never stack under the tab bar.
 */
export function useTabBarHoldsBottomBars(): boolean {
  const segments = useSegments();
  return tabAccessorySupported() && segments[0] === "(tabs)";
}

/** The system tab bar's height above the safe area: UIKit's 49pt, Material's 80dp. */
const TAB_BAR_HEIGHT = Platform.OS === "android" ? 80 : 49;

/**
 * Where the tab bar has no accessory (Android, iOS before 26) and is on screen, how far above the
 * bottom edge the app's bottom bars float, so they sit on top of the tab bar, not under it.
 * Zero elsewhere.
 */
export function useTabBarLift(): number {
  const segments = useSegments();
  const insets = useSafeAreaInsets();
  return !tabAccessorySupported() && segments[0] === "(tabs)" ? TAB_BAR_HEIGHT + insets.bottom : 0;
}
