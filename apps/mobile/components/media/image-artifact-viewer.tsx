import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { isMarkableImageMimeType } from "@rakazo/contracts";
import type { ComponentRef } from "react";
import { useEffect, useRef, useState } from "react";
import type { NativeScrollEvent, NativeSyntheticEvent } from "react-native";
import { ActivityIndicator, Alert, ScrollView, StyleSheet, Text, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import type { SharedValue } from "react-native-reanimated";
import Animated, {
  interpolateColor,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import { downloadArtifactToDevice } from "../../lib/artifacts/artifact-download";
import type { ImageArtifactPreviewTarget } from "../../lib/artifacts/artifact-gallery";
import type { MobileArtifactTarget } from "../../lib/artifacts/artifact-open";
import { imageArtifactUri, shareLocalFile } from "../../lib/artifacts/artifact-open";
import { imageDismissBackdropOpacity, shouldDismissImage } from "../../lib/messages/image-dismiss";
import type { ImageSize } from "../../lib/messages/inline-image";
import { fitImageSize } from "../../lib/messages/inline-image";
import { iosAtLeast } from "../../lib/native/native-controls";
import { GlassIconButton } from "../native/glass-icon-button";
import { ImageMarkup } from "./image-markup";

import { useImagePreview } from "./use-image-preview";

const HEADER_HEIGHT = 54;
const MIN_SCALE = 1;
const MAX_SCALE = 5;
const DOUBLE_TAP_SCALE = 2.5;

/**
 * The image at its contained size inside `box`. Pinch to zoom, drag to pan while zoomed with the
 * pan clamped to what is actually displayed, double-tap to toggle, drag or single tap at 1x to close.
 */
function ZoomableImage({
  uri,
  displayed,
  box,
  onClose,
  onError,
  onZoomChange,
  dismissY,
}: {
  uri: string;
  displayed: ImageSize;
  box: ImageSize;
  onClose: () => void;
  onError: () => void;
  onZoomChange?: (zoomed: boolean) => void;
  dismissY: SharedValue<number>;
}) {
  const scale = useSharedValue(1);
  const savedScale = useSharedValue(1);
  const translateX = useSharedValue(0);
  const translateY = useSharedValue(0);
  const savedX = useSharedValue(0);
  const savedY = useSharedValue(0);

  const dismissible = useSharedValue(false);
  const closing = useSharedValue(false);
  const startX = useSharedValue(0);
  const startY = useSharedValue(0);

  const reportZoom = (zoomed: boolean) => {
    "worklet";
    if (onZoomChange) scheduleOnRN(onZoomChange, zoomed);
  };
  const restoreBackdrop = () => {
    "worklet";
    dismissY.value = withSpring(0, { damping: 20, stiffness: 200 });
  };
  const resetToRest = () => {
    "worklet";
    scale.value = withTiming(1);
    savedScale.value = 1;
    translateX.value = withTiming(0);
    translateY.value = withTiming(0);
    savedX.value = 0;
    savedY.value = 0;
    restoreBackdrop();
    reportZoom(false);
  };
  const close = () => {
    "worklet";
    if (closing.value) return;
    closing.value = true;
    scheduleOnRN(onClose);
  };
  const clampPan = (x: number, y: number) => {
    "worklet";
    const maxX = Math.max(0, (displayed.width * scale.value - box.width) / 2);
    const maxY = Math.max(0, (displayed.height * scale.value - box.height) / 2);
    translateX.value = Math.min(maxX, Math.max(-maxX, x));
    translateY.value = Math.min(maxY, Math.max(-maxY, y));
  };

  // A rotation changes the box and the displayed size; a pan that fit before may now sit
  // outside the viewport, so start again from 1x.
  useEffect(() => {
    dismissible.value = false;
    resetToRest();
  }, [box.width, box.height]);

  const pinch = Gesture.Pinch()
    .onStart(() => {
      dismissible.value = false;
      dismissY.value = 0;
    })
    .onUpdate((event) => {
      const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, savedScale.value * event.scale));
      scale.value = next;
      // Keep the current pan inside the bounds of the new scale, so shrinking never strands
      // the image off-screen.
      clampPan(translateX.value, translateY.value);
    })
    .onEnd(() => {
      if (scale.value <= 1.02) {
        resetToRest();
        return;
      }
      savedScale.value = scale.value;
      savedX.value = translateX.value;
      savedY.value = translateY.value;
      reportZoom(true);
    });
  const pan = Gesture.Pan()
    .maxPointers(2)
    .manualActivation(true)
    .onTouchesDown((event, manager) => {
      if (event.numberOfTouches === 1) {
        const touch = event.allTouches[0];
        if (!touch) return;
        startX.value = touch.absoluteX;
        startY.value = touch.absoluteY;
        dismissible.value = savedScale.value === 1 && scale.value <= 1;
        // Leave the native back gesture's edge free, even for diagonal drags.
        if (touch.absoluteX < 24) manager.fail();
      } else {
        dismissible.value = false;
        dismissY.value = 0;
      }
    })
    .onTouchesMove((event, manager) => {
      const touch = event.allTouches[0];
      if (!touch) return;
      const dx = Math.abs(touch.absoluteX - startX.value);
      const dy = Math.abs(touch.absoluteY - startY.value);
      if (savedScale.value > 1) {
        if (Math.max(dx, dy) > 10) manager.activate();
      } else if (dismissible.value) {
        if (dx > 8 && dx > dy) manager.fail();
        else if (dy > 10 && dy > dx) manager.activate();
      }
    })
    .onUpdate((event) => {
      if (dismissible.value && savedScale.value === 1 && scale.value <= 1) {
        dismissY.value = event.translationY;
      } else if (savedScale.value > 1) {
        clampPan(savedX.value + event.translationX, savedY.value + event.translationY);
      }
    })
    .onEnd((event, success) => {
      if (
        success &&
        dismissible.value &&
        savedScale.value === 1 &&
        scale.value <= 1 &&
        shouldDismissImage(event.translationY, event.velocityY)
      ) {
        close();
      }
      savedX.value = translateX.value;
      savedY.value = translateY.value;
    })
    .onFinalize(() => {
      dismissible.value = false;
      if (!closing.value) restoreBackdrop();
    });
  const doubleTap = Gesture.Tap()
    .numberOfTaps(2)
    .onEnd((_event, success) => {
      if (!success) return;
      const next = savedScale.value > 1 ? 1 : DOUBLE_TAP_SCALE;
      resetToRest();
      scale.value = withTiming(next);
      savedScale.value = next;
      reportZoom(next > 1);
    });
  const singleTap = Gesture.Tap()
    .numberOfTaps(1)
    .onEnd((_event, success) => {
      if (success && savedScale.value <= 1) close();
    });
  const gesture = Gesture.Race(
    Gesture.Exclusive(doubleTap, singleTap),
    Gesture.Simultaneous(pinch, pan),
  );
  const animatedStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: translateX.value },
      { translateY: translateY.value + dismissY.value },
      { scale: scale.value },
    ],
  }));

  return (
    <GestureDetector gesture={gesture}>
      <Animated.Image
        source={{ uri }}
        resizeMode="contain"
        style={[{ width: displayed.width, height: displayed.height }, animatedStyle]}
        onError={onError}
        accessibilityIgnoresInvertColors
      />
    </GestureDetector>
  );
}

/**
 * Full-screen image viewer: zoom, share or export through the system sheet, close. Rendered as
 * a transparent stack screen (see app/image.tsx) so dragging reveals the thread underneath.
 * A React Native Modal instead leaves the viewer black on iOS after cancelling the share sheet.
 */
export function ImageArtifactViewer({
  threadTarget,
  target,
  gallery,
  threadId,
  messageId,
  onClose,
}: {
  threadTarget: MobileArtifactTarget;
  /** The picture to open first. */
  target: ImageArtifactPreviewTarget;
  /** Every picture of the opened message, in order, when there is more than one. */
  gallery?: ImageArtifactPreviewTarget[];
  /** The chat and the message the pictures are shown in, when opened from a chat. */
  threadId?: string;
  messageId?: string;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const tokens = mobileTokens();
  const insets = useSafeAreaInsets();
  const dismissY = useSharedValue(0);
  const backdropStyle = useAnimatedStyle(() => ({
    backgroundColor: interpolateColor(
      imageDismissBackdropOpacity(dismissY.value),
      [0, 1],
      ["transparent", tokens.background],
    ),
  }));
  const initialIndex =
    gallery?.findIndex((picture) => picture.artifactId === target.artifactId) ?? -1;
  const pictures = initialIndex >= 0 && gallery ? gallery : [target];
  const [at, setAt] = useState(Math.max(0, initialIndex));
  const [zoomed, setZoomed] = useState(false);
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const current = pictures[at] ?? target;
  const closed = useRef(false);
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
    };
  }, []);
  const downloading = useRef(new Set<string>());
  const close = () => {
    if (closed.current) return;
    closed.current = true;
    onClose();
  };
  const [box, setBox] = useState<ImageSize | null>(null);
  const [marking, setMarking] = useState(false);
  const { preview, recordError } = useImagePreview(
    threadTarget,
    current.artifactId,
    current.mimeType,
  );
  // Keep the active slide aligned when the stage resizes (e.g. device rotation), on Android
  // initial mount (which ignores contentOffset), and when returning from markup.
  const atRef = useRef(at);
  atRef.current = at;
  useEffect(() => {
    if (!box || pictures.length <= 1 || marking) return;
    scrollRef.current?.scrollTo({ x: atRef.current * box.width, y: 0, animated: false });
  }, [box?.width, pictures.length, marking]);

  const handleScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (!box || box.width <= 0) return;
    const next = Math.max(
      0,
      Math.min(pictures.length - 1, Math.round(event.nativeEvent.contentOffset.x / box.width)),
    );
    if (next !== at) {
      setAt(next);
      setZoomed(false);
    }
  };

  // Re-resolve the file before sharing: it re-downloads when the OS purged the cache since load.
  const share = () =>
    void imageArtifactUri(threadTarget, current.artifactId, current.mimeType)
      .then((uri) => shareLocalFile(uri, current.mimeType, current.name))
      .catch((error) => Alert.alert(t`Could not share image`, errorText(error, t`Try again.`)));

  const download = async () => {
    const { artifactId } = current;
    if (downloading.current.has(artifactId)) return;
    downloading.current.add(artifactId);
    try {
      const uri = await imageArtifactUri(threadTarget, artifactId, current.mimeType);
      if (closed.current) return;
      const result = await downloadArtifactToDevice(uri, current.mimeType, current.name);
      if (result === "saved" && !closed.current) Alert.alert(t`Saved to Photos`);
    } catch (error) {
      if (!closed.current)
        Alert.alert(t`Could not download image`, errorText(error, t`Try again.`));
    } finally {
      downloading.current.delete(artifactId);
    }
  };

  return (
    // Insets come from the SafeAreaProvider mounted by app/image.tsx, seeded with the window
    // metrics so they are right on the first frame.
    <Animated.View
      style={[
        styles.screen,
        backdropStyle,
        {
          paddingTop: insets.top,
          paddingBottom: insets.bottom,
        },
      ]}
    >
      <View
        style={[
          styles.header,
          {
            borderBottomColor: tokens.border,
            borderBottomWidth: iosAtLeast(26) ? 0 : StyleSheet.hairlineWidth,
          },
        ]}
      >
        <GlassIconButton
          accessibilityLabel={t`Close image`}
          ios="xmark"
          android="close"
          iconSize={18}
          onPress={close}
        />
        {pictures.length > 1 && !marking ? (
          <View style={styles.headerTitle}>
            <Text style={[styles.counter, { color: tokens.mutedForeground }]}>
              {`${at + 1} / ${pictures.length}`}
            </Text>
          </View>
        ) : null}
        <View style={[styles.headerActions, marking && styles.hidden]}>
          {/* A markup is a reply to the picture's message, so only a chat's pictures offer it. */}
          {messageId &&
          !messageId.startsWith("progress:") &&
          isMarkableImageMimeType(current.mimeType) ? (
            <GlassIconButton
              accessibilityLabel={t`Mark up`}
              ios="pencil"
              android="pencil"
              iconSize={18}
              disabled={preview.status !== "ready"}
              onPress={() => setMarking(true)}
            />
          ) : null}
          <GlassIconButton
            accessibilityLabel={t`Download ${ph({ name: current.name })}`}
            ios="arrow.down.circle"
            android="download-outline"
            iconSize={18}
            onPress={() => void download()}
          />
          <GlassIconButton
            accessibilityLabel={t`Share ${ph({ name: current.name })}`}
            ios="square.and.arrow.up"
            android="share-social-outline"
            iconSize={18}
            onPress={share}
          />
        </View>
      </View>
      <View
        style={styles.stage}
        onLayout={(event) => {
          const { width, height } = event.nativeEvent.layout;
          if (width <= 0 || height <= 0) return;
          setBox((current) =>
            current?.width === width && current?.height === height ? current : { width, height },
          );
        }}
      >
        {marking && preview.status === "ready" ? (
          <ImageMarkup
            source={{ target: threadTarget, artifactId: current.artifactId, threadId, messageId }}
            uri={preview.uri}
            natural={preview.size}
            onCancel={() => setMarking(false)}
            onSent={close}
          />
        ) : pictures.length > 1 && box ? (
          <ScrollView
            ref={scrollRef}
            horizontal
            pagingEnabled
            bounces
            scrollEnabled={!zoomed}
            showsHorizontalScrollIndicator={false}
            scrollEventThrottle={16}
            contentOffset={{ x: at * box.width, y: 0 }}
            onScroll={handleScroll}
            onMomentumScrollEnd={handleScroll}
            style={styles.pagerScroll}
          >
            {pictures.map((picture, index) => (
              <View key={`${picture.artifactId}-${index}`} style={[styles.slide, box]}>
                <GallerySlide
                  threadTarget={threadTarget}
                  picture={picture}
                  box={box}
                  dismissY={dismissY}
                  onClose={close}
                  onZoomChange={index === at ? setZoomed : undefined}
                />
              </View>
            ))}
          </ScrollView>
        ) : preview.status === "ready" && box ? (
          <ZoomableImage
            key={current.artifactId}
            uri={preview.uri}
            displayed={fitImageSize(preview.size, box.width, box.height)}
            box={box}
            onClose={close}
            dismissY={dismissY}
            onError={() => recordError(new Error(t`Could not load image`))}
          />
        ) : preview.status === "error" ? (
          <Text style={[styles.message, { color: tokens.mutedForeground }]}>
            {errorText(preview.error, t`Could not load image`)}
          </Text>
        ) : (
          <ActivityIndicator
            color={tokens.mutedForeground}
            accessibilityLabel={t`Loading image…`}
          />
        )}
      </View>
    </Animated.View>
  );
}

function GallerySlide({
  threadTarget,
  picture,
  box,
  dismissY,
  onClose,
  onZoomChange,
}: {
  threadTarget: MobileArtifactTarget;
  picture: ImageArtifactPreviewTarget;
  box: ImageSize;
  dismissY: SharedValue<number>;
  onClose: () => void;
  onZoomChange?: (zoomed: boolean) => void;
}) {
  const { t } = useLingui();
  const tokens = mobileTokens();
  const { preview, recordError } = useImagePreview(
    threadTarget,
    picture.artifactId,
    picture.mimeType,
  );
  if (preview.status === "ready") {
    return (
      <ZoomableImage
        uri={preview.uri}
        displayed={fitImageSize(preview.size, box.width, box.height)}
        box={box}
        onClose={onClose}
        onZoomChange={onZoomChange}
        dismissY={dismissY}
        onError={() => recordError(new Error(t`Could not load image`))}
      />
    );
  }
  if (preview.status === "error") {
    return (
      <Text style={[styles.message, { color: tokens.mutedForeground }]}>
        {errorText(preview.error, t`Could not load image`)}
      </Text>
    );
  }
  return (
    <ActivityIndicator color={tokens.mutedForeground} accessibilityLabel={t`Loading image…`} />
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  header: {
    height: HEADER_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
  },
  headerActions: { flexDirection: "row", gap: 8 },
  hidden: { display: "none" },
  headerTitle: {
    position: "absolute",
    left: 0,
    right: 0,
    alignItems: "center",
    pointerEvents: "none",
  },
  counter: { fontSize: 13 },
  pagerScroll: { flex: 1, width: "100%" },
  slide: { alignItems: "center", justifyContent: "center" },
  stage: { flex: 1, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  message: { fontSize: 15, textAlign: "center", padding: 24 },
});
