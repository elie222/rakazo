import { Capsule, Circle, Host, RoundedRectangle } from "@expo/ui/swift-ui";
import { foregroundStyle, glassEffect } from "@expo/ui/swift-ui/modifiers";
import type { ComponentType } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import { StyleSheet, View } from "react-native";
import { useResolvedAppearance } from "../../lib/native/native";
import { iosAtLeast } from "../../lib/native/native-controls";
import type { GlassSurfaceProps } from "./glass-surface";

type NativeGlassViewProps = {
  glassEffectStyle?: "clear" | "regular" | "none";
  tintColor?: string;
  colorScheme?: "auto" | "light" | "dark";
  pointerEvents?: "none" | "auto" | "box-none" | "box-only";
  style?: StyleProp<ViewStyle>;
};

type NativeBlurViewProps = {
  tint?: "systemChromeMaterialLight" | "systemChromeMaterialDark";
  intensity?: number;
  pointerEvents?: "none" | "auto" | "box-none" | "box-only";
  style?: StyleProp<ViewStyle>;
};

let cachedGlassView: ComponentType<NativeGlassViewProps> | null | undefined;
let cachedBlurView: ComponentType<NativeBlurViewProps> | null | undefined;

function hasNativeModule(name: string): boolean {
  try {
    const core = require("expo-modules-core") as {
      requireOptionalNativeModule?: (moduleName: string) => unknown;
    };
    return Boolean(core.requireOptionalNativeModule?.(name));
  } catch {
    return false;
  }
}

function getGlassView(): ComponentType<NativeGlassViewProps> | null {
  if (cachedGlassView !== undefined) return cachedGlassView;
  try {
    if (!hasNativeModule("ExpoGlassEffect")) {
      cachedGlassView = null;
      return null;
    }
    const mod = require("expo-glass-effect") as {
      GlassView?: ComponentType<NativeGlassViewProps>;
      isGlassEffectAPIAvailable?: () => boolean;
    };
    cachedGlassView =
      mod.GlassView && (!mod.isGlassEffectAPIAvailable || mod.isGlassEffectAPIAvailable())
        ? mod.GlassView
        : null;
  } catch {
    cachedGlassView = null;
  }
  return cachedGlassView;
}

function getBlurView(): ComponentType<NativeBlurViewProps> | null {
  if (cachedBlurView !== undefined) return cachedBlurView;
  try {
    if (!hasNativeModule("ExpoBlur")) {
      cachedBlurView = null;
      return null;
    }
    const mod = require("expo-blur") as { BlurView?: ComponentType<NativeBlurViewProps> };
    cachedBlurView = mod.BlurView ?? null;
  } catch {
    cachedBlurView = null;
  }
  return cachedBlurView;
}

/** Liquid Glass behind React Native children on iOS 26; native blur or `fallbackStyle` elsewhere. */
export function GlassSurface({
  shape = "capsule",
  cornerRadius = 22,
  tint,
  style,
  fallbackStyle,
  children,
}: GlassSurfaceProps) {
  const scheme = useResolvedAppearance();
  const radius = shape === "roundedRectangle" ? cornerRadius : 9999;

  if (!iosAtLeast(26)) {
    const BlurView = getBlurView();
    if (!BlurView) return <View style={[style, fallbackStyle]}>{children}</View>;
    return (
      <View style={[style, fallbackStyle, { overflow: "hidden" }]}>
        <BlurView
          tint={scheme === "dark" ? "systemChromeMaterialDark" : "systemChromeMaterialLight"}
          intensity={60}
          pointerEvents="none"
          style={StyleSheet.absoluteFill}
        />
        {children}
      </View>
    );
  }

  // Prefer UIKit's native GlassView over mounting a SwiftUI UIHostingController per surface.
  const GlassView = getGlassView();
  if (GlassView) {
    return (
      <View style={style}>
        <GlassView
          glassEffectStyle="regular"
          tintColor={tint}
          colorScheme={scheme}
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            {
              borderRadius: radius,
              borderCurve: "continuous",
              overflow: "hidden",
            },
          ]}
        />
        {children}
      </View>
    );
  }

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
