import { useLingui } from "@lingui/react/macro";
import { playbackTime } from "@rakazo/core";
import type { ReactNode } from "react";
import { useContext, useEffect, useEffectEvent, useRef, useState } from "react";
import type { PressableProps, ViewInstance } from "react-native";
import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { withAlpha } from "../../lib/appearance/ripple";
import type { MobileArtifactTarget } from "../../lib/artifacts/artifact-open";
import { openMobileArtifact, playableArtifactUri } from "../../lib/artifacts/artifact-open";
import { useMobileTokens } from "../../lib/native/native";
import { ThreadMediaViewportContext } from "../../lib/thread/scroll/thread-media-viewport";
import { GlassIconButton } from "../native/glass-icon-button";
import { ErrorText } from "../ui/error-text";
import { VideoPreview, videoPlayerAvailable } from "./video-preview";

type VideoAttachmentProps = {
  target: MobileArtifactTarget;
  artifactId: string;
  mimeType: string;
  name: string;
  pressableProps?: Omit<PressableProps, "onPress" | "children">;
};

export default function VideoAttachment({
  fallback,
  ...props
}: VideoAttachmentProps & { fallback: ReactNode }) {
  return videoPlayerAvailable ? <InlineVideo {...props} /> : fallback;
}

function InlineVideo({ target, artifactId, mimeType, name, pressableProps }: VideoAttachmentProps) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const [state, setState] = useState<
    { status: "idle" | "loading" | "error" } | { status: "ready"; uri: string }
  >({ status: "idle" });
  const [duration, setDuration] = useState(0);
  const [playRequested, setPlayRequested] = useState(false);
  const [fullscreenRequest, setFullscreenRequest] = useState(0);
  const loading = useRef(false);
  const frame = useRef<ViewInstance>(null);
  const viewport = useContext(ThreadMediaViewportContext);
  const { accessibilityActions, onAccessibilityAction, ...touchProps } = pressableProps ?? {};
  async function loadVideo() {
    if (loading.current) return;
    loading.current = true;
    setState({ status: "loading" });
    try {
      const uri = await playableArtifactUri(target, artifactId, mimeType);
      setState({ status: "ready", uri });
    } catch {
      setState({ status: "error" });
    } finally {
      loading.current = false;
    }
  }
  const preload = useEffectEvent(() => {
    if (state.status === "idle") void loadVideo();
  });
  useEffect(() => {
    if (frame.current) return viewport?.observe(frame.current, () => preload());
  }, [viewport]);
  const playing = playRequested && state.status === "ready";

  function play() {
    setPlayRequested(true);
    if (state.status !== "ready") void loadVideo();
  }

  function enterFullscreen() {
    setPlayRequested(true);
    setFullscreenRequest((count) => count + 1);
    if (state.status !== "ready") void loadVideo();
  }

  const overlayFallback = { backgroundColor: withAlpha(tokens.background, 0.85) };

  return (
    <View
      ref={frame}
      collapsable={false}
      onLayout={viewport?.requestRefresh}
      style={styles.attachment}
    >
      <Pressable
        {...touchProps}
        accessible={false}
        style={[styles.frame, { backgroundColor: tokens.secondary }]}
      >
        {state.status === "ready" ? (
          <View
            pointerEvents={playing ? "auto" : "none"}
            accessibilityElementsHidden={!playing}
            importantForAccessibility={playing ? "auto" : "no-hide-descendants"}
            style={StyleSheet.absoluteFill}
          >
            <VideoPreview
              uri={state.uri}
              name={name}
              autoPlay={playing}
              preview={!playing}
              fullscreenRequest={fullscreenRequest}
              onError={() => setState({ status: "error" })}
              onDuration={setDuration}
            />
          </View>
        ) : null}
        {playing ? null : (
          <View pointerEvents="box-none" style={styles.placeholder}>
            {playRequested && state.status === "loading" ? (
              <ActivityIndicator accessibilityLabel={t`Loading preview…`} />
            ) : (
              <GlassIconButton
                accessibilityLabel={t`Play ${name}`}
                ios="play.fill"
                android="play"
                fallbackStyle={overlayFallback}
                onPress={play}
              />
            )}
          </View>
        )}
        {duration > 0 && !playing ? (
          <Text style={[styles.duration, overlayFallback, { color: tokens.foreground }]}>
            {playbackTime(duration)}
          </Text>
        ) : null}
        <View style={styles.actions}>
          <GlassIconButton
            accessibilityLabel={t`Fullscreen ${name}`}
            ios="arrow.up.left.and.arrow.down.right"
            android="expand-outline"
            fallbackStyle={overlayFallback}
            onPress={enterFullscreen}
          />
          {playing ? null : (
            <GlassIconButton
              accessibilityActions={accessibilityActions}
              accessibilityLabel={t`Share ${name}`}
              onAccessibilityAction={onAccessibilityAction}
              ios="square.and.arrow.up"
              android="share-social-outline"
              fallbackStyle={overlayFallback}
              onPress={() =>
                void openMobileArtifact(target, artifactId, name, mimeType).catch((error) =>
                  Alert.alert(t`Could not share file`, errorText(error, t`Try again.`)),
                )
              }
            />
          )}
        </View>
      </Pressable>
      {playRequested && state.status === "error" ? (
        <ErrorText>{t`Could not play that clip.`}</ErrorText>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  attachment: { width: 320, maxWidth: "100%", gap: 4 },
  frame: { aspectRatio: 16 / 9, overflow: "hidden", borderRadius: 16 },
  placeholder: { flex: 1, alignItems: "center", justifyContent: "center" },
  duration: {
    position: "absolute",
    bottom: 8,
    end: 8,
    overflow: "hidden",
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  actions: { position: "absolute", top: 8, end: 8, zIndex: 1, flexDirection: "row", gap: 8 },
});
