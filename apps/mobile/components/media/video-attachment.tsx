import { useLingui } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { useRef, useState } from "react";
import type { PressableProps } from "react-native";
import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import type { MobileArtifactTarget } from "../../lib/artifacts/artifact-open";
import { openMobileArtifact, playableArtifactUri } from "../../lib/artifacts/artifact-open";
import { useMobileTokens } from "../../lib/native/native";
import { GlassIconButton } from "../native/glass-icon-button";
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
  const loading = useRef(false);
  const { accessibilityActions, onAccessibilityAction, ...touchProps } = pressableProps ?? {};
  async function play() {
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

  return (
    <View style={styles.attachment}>
      <Pressable
        {...touchProps}
        accessible={false}
        style={[styles.frame, { backgroundColor: tokens.secondary }]}
      >
        {state.status === "ready" ? (
          <VideoPreview
            uri={state.uri}
            name={name}
            autoPlay
            onError={() => setState({ status: "error" })}
          />
        ) : (
          <View style={styles.placeholder}>
            {state.status === "loading" ? (
              <ActivityIndicator accessibilityLabel={t`Loading preview…`} />
            ) : (
              <GlassIconButton
                accessibilityLabel={t`Play ${name}`}
                ios="play.fill"
                android="play"
                onPress={() => void play()}
              />
            )}
          </View>
        )}
        <View style={styles.share}>
          <GlassIconButton
            accessibilityActions={accessibilityActions}
            accessibilityLabel={t`Share ${name}`}
            onAccessibilityAction={onAccessibilityAction}
            ios="square.and.arrow.up"
            android="share-social-outline"
            onPress={() =>
              void openMobileArtifact(target, artifactId, name, mimeType).catch((error) =>
                Alert.alert(t`Could not share file`, errorText(error, t`Try again.`)),
              )
            }
          />
        </View>
      </Pressable>
      {state.status === "error" ? (
        <Text accessibilityRole="alert" style={{ color: tokens.destructive }}>
          {t`Could not play that clip.`}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  attachment: { width: 320, maxWidth: "100%", gap: 4 },
  frame: { aspectRatio: 16 / 9, overflow: "hidden", borderRadius: 16 },
  placeholder: { flex: 1, alignItems: "center", justifyContent: "center" },
  share: { position: "absolute", top: 4, end: 4 },
});
