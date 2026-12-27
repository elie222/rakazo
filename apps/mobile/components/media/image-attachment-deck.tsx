import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { pageKitPalette } from "@rakazo/ui-tokens";
import type { PressableProps, StyleProp, ViewStyle } from "react-native";
import {
  ActivityIndicator,
  Image,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { mobileTokens, resolveMobileAppearance } from "../../lib/appearance/appearance";
import type { ImageArtifactPreviewTarget } from "../../lib/artifacts/artifact-gallery";
import type { MobileArtifactTarget } from "../../lib/artifacts/artifact-open";
import { NativeSymbol } from "../native/native-symbol";
import { LoadFailure } from "../ui/load-failure";
import { useImagePreview } from "./use-image-preview";

/** How far each card behind the first one peeks out, and how far it leans. */
const PEEK = 12;
const LEAN = 5;
const MAX_CARDS = 3;

type DeckActionProps = Pick<
  PressableProps,
  "onLongPress" | "accessibilityActions" | "onAccessibilityAction"
>;

/**
 * The pictures of one message as a stack: the first card whole, the ones behind it peeking out at
 * an angle. Tapping the stack opens them in the viewer, which moves between them.
 */
export function ImageAttachmentDeck({
  threadTarget,
  images,
  onOpen,
  actionProps,
  maxWidth = Number.POSITIVE_INFINITY,
}: {
  threadTarget: MobileArtifactTarget;
  images: readonly ImageArtifactPreviewTarget[];
  onOpen: (
    image: ImageArtifactPreviewTarget,
    images: readonly ImageArtifactPreviewTarget[],
  ) => void;
  actionProps?: DeckActionProps;
  maxWidth?: number;
}) {
  const { t } = useLingui();
  const tokens = mobileTokens();
  const dark = resolveMobileAppearance() === "dark";
  const { width: windowWidth } = useWindowDimensions();
  const shown = images.slice(0, MAX_CARDS);
  const stackPadding = PEEK * (shown.length - 1) + 24;
  const width = Math.max(1, Math.min(Math.round(windowWidth * 0.5), 240, maxWidth - stackPadding));
  const height = Math.round(width * 1.5);

  return (
    <View style={styles.group}>
      <View style={{ width: width + stackPadding, height: height + stackPadding }}>
        {shown
          .map((image, index) => ({ image, index }))
          .reverse()
          .map(({ image, index }) => (
            <DeckCard
              key={`${image.artifactId}-${index}`}
              target={threadTarget}
              image={image}
              front={index === 0}
              accessibilityLabel={t`Open photo ${index + 1} of ${images.length}`}
              onPress={() => onOpen(image, images)}
              actionProps={actionProps}
              style={[
                styles.card,
                {
                  width,
                  height,
                  backgroundColor: tokens.muted,
                  shadowColor: pageKitPalette.shared.mask,
                  shadowOpacity: dark ? 0.45 : 0.24,
                  transform: [
                    { translateX: PEEK * index },
                    { translateY: PEEK * index },
                    { rotate: `${LEAN * index}deg` },
                  ],
                },
              ]}
            />
          ))}
      </View>
      <View style={[styles.caption, { marginTop: 4 }]}>
        <NativeSymbol
          ios="photo.on.rectangle"
          android="images-outline"
          size={14}
          color={tokens.mutedForeground}
        />
        <Text style={[styles.captionText, { color: tokens.mutedForeground }]}>
          {t`${plural(images.length, { one: "# image", other: "# images" })}`}
        </Text>
      </View>
    </View>
  );
}

function DeckCard({
  target,
  image,
  front,
  accessibilityLabel,
  onPress,
  actionProps,
  style,
}: {
  target: MobileArtifactTarget;
  image: ImageArtifactPreviewTarget;
  /** The cards behind the first have no room for a message. */
  front: boolean;
  accessibilityLabel: string;
  onPress: () => void;
  actionProps: DeckActionProps | undefined;
  style: StyleProp<ViewStyle>;
}) {
  const { t } = useLingui();
  const tokens = mobileTokens();
  const { preview, retry } = useImagePreview(target, image.artifactId, image.mimeType);
  const failed = preview.status === "error" && front;
  const { onLongPress, ...messageProps } = actionProps ?? {};

  return (
    <Pressable
      accessibilityRole="imagebutton"
      accessibilityLabel={accessibilityLabel}
      onPress={onPress}
      onLongPress={onLongPress}
      // Screen readers get the message actions on the text, so Retry stays separately focusable.
      {...(failed ? { accessible: false } : messageProps)}
      style={style}
    >
      <View style={[styles.cardClip, { borderColor: tokens.border }]}>
        {preview.status === "ready" ? (
          <Image
            source={{ uri: preview.uri }}
            resizeMode="cover"
            style={styles.filling}
            accessibilityIgnoresInvertColors
          />
        ) : (
          <View style={styles.placeholder}>
            {failed ? (
              <LoadFailure
                centered
                message={t`Could not load image`}
                messageProps={messageProps}
                onRetry={retry}
              />
            ) : preview.status === "error" ? (
              <NativeSymbol
                ios="photo"
                android="image-outline"
                size={24}
                color={tokens.mutedForeground}
              />
            ) : (
              <ActivityIndicator
                color={tokens.mutedForeground}
                accessibilityLabel={t`Loading image…`}
              />
            )}
          </View>
        )}
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  group: { gap: 8 },
  // Shadow lives on the outer card without overflow: "hidden", which would clip it on iOS.
  card: {
    position: "absolute",
    top: 0,
    left: 0,
    borderRadius: 22,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 6 },
    elevation: 6,
  },
  cardClip: {
    width: "100%",
    height: "100%",
    borderRadius: 22,
    overflow: "hidden",
    borderWidth: 1,
  },
  placeholder: {
    width: "100%",
    height: "100%",
    alignItems: "center",
    justifyContent: "center",
  },
  filling: { width: "100%", height: "100%" },
  caption: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 2 },
  captionText: { fontSize: 13 },
});
