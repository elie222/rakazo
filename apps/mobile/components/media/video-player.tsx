import { useEventListener } from "expo";
import { useIsFocused } from "expo-router";
import { useVideoPlayer, VideoView } from "expo-video";
import { useEffect, useRef } from "react";
import { StyleSheet } from "react-native";

/** A local video file played with the system's controls, full screen included. */
export default function VideoPlayer({
  uri,
  name,
  autoPlay,
  onError,
}: {
  uri: string;
  name: string;
  autoPlay?: boolean;
  onError?: () => void;
}) {
  const focused = useIsFocused();
  const player = useVideoPlayer(uri);
  const pendingPlay = useRef(autoPlay);
  useEventListener(player, "statusChange", ({ status }) => {
    if (status === "error") onError?.();
  });
  useEffect(() => {
    if (!focused) player.pause();
    else if (pendingPlay.current) {
      pendingPlay.current = false;
      player.play();
    }
  }, [focused, player]);
  return (
    <VideoView
      accessibilityLabel={name}
      player={player}
      nativeControls
      fullscreenOptions={{ enable: true }}
      surfaceType={autoPlay ? "textureView" : undefined}
      contentFit="contain"
      style={styles.fill}
    />
  );
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
