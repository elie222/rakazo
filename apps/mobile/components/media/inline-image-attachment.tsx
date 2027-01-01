import { useLingui } from "@lingui/react/macro";
import { useContext } from "react";
import type { PressableProps } from "react-native";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { mobileTokens } from "../../lib/appearance/appearance";
import type { MobileArtifactTarget } from "../../lib/artifacts/artifact-open";
import { fitImageSize } from "../../lib/messages/inline-image";
import { ThreadColumnLayoutContext } from "../../lib/thread/scroll/thread-column";
import { NativeSymbol } from "../native/native-symbol";
import { CachedImage } from "../ui/cached-image";
import { useImagePreview } from "./use-image-preview";

const MAX_INLINE_HEIGHT = 360;

/**
 * An image attachment rendered inside a chat bubble. The artifact is fetched through the
 * authenticated RPC (the server does not serve artifacts to a bare URL), cached on disk and
 * shown at its natural size, scaled down to fit the bubble. Tapping it opens the viewer.
 */
export function InlineImageAttachment({
  threadTarget,
  artifactId,
  name,
  mimeType,
  onOpen,
  pressableProps,
  maxWidth = Number.POSITIVE_INFINITY,
}: {
  threadTarget: MobileArtifactTarget;
  artifactId: string;
  name: string;
  mimeType: string;
  onOpen: () => void;
  pressableProps?: Omit<PressableProps, "onPress" | "children" | "style">;
  labelColor?: string;
  maxWidth?: number;
}) {
  const { t } = useLingui();
  const tokens = mobileTokens();
  const { width: windowWidth } = useWindowDimensions();
  const column = useContext(ThreadColumnLayoutContext);
  const basisWidth = column?.columnWidth ?? windowWidth;
  const resolvedMaxWidth = Math.min(Math.round(basisWidth * 0.68), 400, maxWidth);
  const { preview: state } = useImagePreview(threadTarget, artifactId, mimeType);

  const canOpen = state.status !== "loading";
  const openLabel = canOpen ? t`Open image ${name}` : undefined;

  if (state.status === "ready") {
    const size = fitImageSize(state.size, resolvedMaxWidth, MAX_INLINE_HEIGHT);
    return (
      <Pressable
        {...pressableProps}
        accessibilityRole="imagebutton"
        accessibilityLabel={openLabel}
        onPress={onOpen}
      >
        <CachedImage
          source={{ uri: state.uri }}
          style={[styles.image, size, { backgroundColor: tokens.muted }]}
          accessibilityIgnoresInvertColors
        />
      </Pressable>
    );
  }
  return (
    <Pressable
      {...pressableProps}
      accessibilityRole={canOpen ? "button" : pressableProps?.accessibilityRole}
      accessibilityLabel={openLabel ?? pressableProps?.accessibilityLabel}
      onPress={canOpen ? onOpen : undefined}
    >
      <View style={[styles.placeholder, { backgroundColor: tokens.muted }]}>
        {state.status === "loading" ? (
          <ActivityIndicator
            color={tokens.mutedForeground}
            accessibilityLabel={t`Loading image…`}
          />
        ) : (
          <View style={styles.fallback}>
            <NativeSymbol
              ios="photo"
              android="image-outline"
              size={20}
              color={tokens.mutedForeground}
            />
            <Text style={[styles.hint, { color: tokens.mutedForeground }]}>{t`Tap to open`}</Text>
          </View>
        )}
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  image: { borderRadius: 12, overflow: "hidden" },
  placeholder: {
    minWidth: 140,
    minHeight: 100,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 12,
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  fallback: {
    alignItems: "center",
    gap: 6,
  },
  hint: { fontSize: 13 },
});
