import Ionicons from "@react-native-vector-icons/ionicons";
import { MaterialDesignIcons } from "@react-native-vector-icons/material-design-icons";
import type { SymbolWeight } from "expo-symbols";
import { SymbolView } from "expo-symbols";
import type { ComponentProps } from "react";
import type { ColorValue, ViewStyle } from "react-native";
import { useMobileTokens } from "../../lib/native/native";

/** SF Symbols whose glyph sits off-center in UIImageView's aspect-fit box. */
const IOS_OPTICAL_OFFSETS: Readonly<Record<string, ViewStyle>> = {
  "square.and.arrow.up": { transform: [{ translateY: -1.5 }] },
};

export function NativeSymbol({
  ios,
  android,
  size = 18,
  color,
  weight = "medium",
}: {
  ios: string;
  /** An Ionicons name, or a Material Design icon for glyphs Ionicons lacks. */
  android:
    | ComponentProps<typeof Ionicons>["name"]
    | { material: ComponentProps<typeof MaterialDesignIcons>["name"] };
  size?: number;
  weight?: SymbolWeight;
  color?: ColorValue;
}) {
  const tokens = useMobileTokens();
  const tint = color ?? tokens.foreground;
  return (
    <SymbolView
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      name={ios as never}
      size={size}
      tintColor={tint}
      weight={weight}
      resizeMode="scaleAspectFit"
      style={IOS_OPTICAL_OFFSETS[ios]}
      fallback={
        typeof android === "string" ? (
          <Ionicons
            accessible={false}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            name={android}
            size={size}
            color={tint}
          />
        ) : (
          <MaterialDesignIcons
            accessible={false}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            name={android.material}
            size={size}
            color={tint}
          />
        )
      }
    />
  );
}
