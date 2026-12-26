import type { StyleProp, ViewStyle } from "react-native";
import { stacksAtTextScale } from "../appearance/text-scale";

const CENTERED_ACTION: ViewStyle = { alignSelf: "center" };

/**
 * Shared action sizing for centered empty states and their secondary actions:
 * compact centered pills at standard text sizes, full-width wrapping buttons at
 * large Dynamic Type so narrow screens with a side rail never clip or overflow.
 */
export function emptyStateActionLayout(fontScale: number, style?: StyleProp<ViewStyle>) {
  const fill = stacksAtTextScale(fontScale);
  return {
    fill,
    paddingHorizontal: fill ? 16 : 32,
    style: fill ? style : style ? [CENTERED_ACTION, style] : CENTERED_ACTION,
  };
}
