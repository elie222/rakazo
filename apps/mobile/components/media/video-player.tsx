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
  preview,
  fullscreenRequest = 0,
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
  const focused = useIsFocused();
  const player = useVideoPlayer(uri);
  const viewRef = useRef<VideoView>(null);
  const started = useRef(false);
  const handledFullscreen = useRef(0);
  useEventListener(player, "statusChange", ({ status }) => {
    if (status === "error") onError?.();
  });
  useEventListener(player, "sourceLoad", ({ duration }) => onDuration?.(duration));
  useEffect(() => {
    if (!focused) player.pause();
    else if (autoPlay && !started.current) {
      started.current = true;
      player.play();
    }
  }, [autoPlay, focused, player]);
  useEffect(() => {
    if (!focused || fullscreenRequest <= handledFullscreen.current) return;
    handledFullscreen.current = fullscreenRequest;
    started.current = true;
    player.play();
    void viewRef.current?.enterFullscreen();
  }, [focused, fullscreenRequest, player]);
  return (
    <VideoView
      ref={viewRef}
      accessibilityLabel={name}
      player={player}
      nativeControls={!preview}
      fullscreenOptions={{ enable: true }}
      surfaceType={autoPlay || preview ? "textureView" : undefined}
      contentFit="contain"
      style={styles.fill}
    />
  );
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
