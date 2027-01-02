import { useLingui } from "@lingui/react/macro";
import { requireOptionalNativeModule } from "expo";
import { lazy, Suspense } from "react";
import { StyleSheet, Text, View } from "react-native";
import { native, useThemedStyles } from "../../lib/native/native";

// Loaded only when the build has the player: an over-the-air update can reach a build made
// before it, where importing the player would fail.
export const videoPlayerAvailable = Boolean(requireOptionalNativeModule("ExpoVideo"));
const VideoPlayer = lazy(() => import("./video-player"));

/** A local video file played in the app, so watching one never needs another app. */
export function VideoPreview({
  uri,
  name,
  autoPlay,
  preview,
  fullscreenRequest,
  onError,
  onDuration,
}: {
  uri: string;
  name: string;
  autoPlay?: boolean;
  preview?: boolean;
  fullscreenRequest?: number;
  onError?: () => void;
  onDuration?: (seconds: number) => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  if (!videoPlayerAvailable) {
    return (
      <View style={styles.centered}>
        <Text style={styles.error}>{t`No preview for this file type.`}</Text>
      </View>
    );
  }
  return (
    <Suspense fallback={null}>
      <VideoPlayer
        uri={uri}
        name={name}
        autoPlay={autoPlay}
        preview={preview}
        fullscreenRequest={fullscreenRequest}
        onError={onError}
        onDuration={onDuration}
      />
    </Suspense>
  );
}

function createStyles() {
  return StyleSheet.create({
    centered: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24 },
    error: { color: native.secondaryLabel, fontSize: 14, textAlign: "center" },
  });
}
