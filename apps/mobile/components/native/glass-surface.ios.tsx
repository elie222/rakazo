import { Capsule, Circle, Host, RoundedRectangle } from "@expo/ui/swift-ui";
import { foregroundStyle, glassEffect } from "@expo/ui/swift-ui/modifiers";
import { StyleSheet, View } from "react-native";
import { useResolvedAppearance } from "../../lib/native/native";
import { iosAtLeast } from "../../lib/native/native-controls";
import type { GlassSurfaceProps } from "./glass-surface";

/** Liquid Glass behind React Native children on iOS 26; `fallbackStyle` elsewhere. */
export function GlassSurface({
  shape = "capsule",
  cornerRadius = 22,
  tint,
  style,
  fallbackStyle,
  children,
}: GlassSurfaceProps) {
  const scheme = useResolvedAppearance();
  if (!iosAtLeast(26)) return <View style={[style, fallbackStyle]}>{children}</View>;
  const modifiers = [
    foregroundStyle("transparent"),
    glassEffect({
      glass: { variant: "regular", ...(tint ? { tint } : {}) },
      shape,
      cornerRadius,
    }),
  ];
  return (
    <View style={style}>
      {/* The glass fills the frame React Native gave it. Respecting a safe area, such as the
          home indicator or an iPad keyboard's shortcut bar, would cut it short. */}
      <Host
        colorScheme={scheme}
        ignoreSafeArea="all"
        pointerEvents="none"
        style={StyleSheet.absoluteFill}
      >
        {shape === "circle" ? (
          <Circle modifiers={modifiers} />
        ) : shape === "roundedRectangle" ? (
          <RoundedRectangle cornerRadius={cornerRadius} modifiers={modifiers} />
        ) : (
          <Capsule modifiers={modifiers} />
        )}
      </Host>
      {children}
    </View>
  );
}
