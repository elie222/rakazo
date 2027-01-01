import type { ComponentType } from "react";
import type { ImageProps, ImageStyle, StyleProp } from "react-native";
import { Image as RNImage } from "react-native";

type ExpoImageProps = {
  source: ImageProps["source"];
  style?: StyleProp<ImageStyle>;
  contentFit?: "cover" | "contain" | "fill" | "none" | "scale-down";
  cachePolicy?: "none" | "disk" | "memory" | "memory-disk";
  transition?: number;
  accessibilityIgnoresInvertColors?: boolean;
  accessibilityLabel?: string;
  accessible?: boolean;
};

let expoImageComponent: ComponentType<ExpoImageProps> | null | undefined;

function getExpoImage(): ComponentType<ExpoImageProps> | null {
  if (expoImageComponent !== undefined) return expoImageComponent;
  try {
    const core = require("expo-modules-core") as {
      requireOptionalNativeModule?: (name: string) => unknown;
    };
    if (!core.requireOptionalNativeModule?.("ExpoImage")) {
      expoImageComponent = null;
      return null;
    }
    const mod = require("expo-image") as { Image?: ComponentType<ExpoImageProps> };
    expoImageComponent = mod.Image ?? null;
  } catch {
    expoImageComponent = null;
  }
  return expoImageComponent;
}

/**
 * Renders chat and avatar images with `expo-image` (memory + disk caching and async decoding)
 * when linked in the native binary, falling back to React Native's `Image` otherwise.
 */
export function CachedImage({
  source,
  style,
  contentFit = "cover",
  transition = 120,
  accessibilityIgnoresInvertColors,
  accessibilityLabel,
  accessible,
}: ExpoImageProps) {
  const ExpoImage = getExpoImage();
  if (ExpoImage) {
    return (
      <ExpoImage
        source={source}
        style={style}
        contentFit={contentFit}
        cachePolicy="memory-disk"
        transition={transition}
        accessibilityIgnoresInvertColors={accessibilityIgnoresInvertColors}
        accessibilityLabel={accessibilityLabel}
        accessible={accessible}
      />
    );
  }
  return (
    <RNImage
      source={source}
      style={style}
      accessibilityIgnoresInvertColors={accessibilityIgnoresInvertColors}
      accessibilityLabel={accessibilityLabel}
      accessible={accessible}
    />
  );
}
