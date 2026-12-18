import { useLingui } from "@lingui/react/macro";
import { useEffect, useRef, useState } from "react";
import type { PressableProps } from "react-native";
import { ActivityIndicator, Alert, Pressable, Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import type { MobileArtifactTarget } from "../../lib/artifacts/artifact-open";
import { openMobileArtifact, playableArtifactUri } from "../../lib/artifacts/artifact-open";
import {
  loadSpeechRate,
  speechRate,
  subscribeSpeechRate,
} from "../../lib/calls/speech-rate-preference";
import {
  createAttachmentAudioPlayer,
  INITIAL_ATTACHMENT_AUDIO_STATE,
} from "../../lib/messages/attachment-audio";
import { GlassIconButton } from "../native/glass-icon-button";
import { SpeechRateButton } from "../voice/speech-rate-button";

export function AudioAttachment({
  target,
  artifactId,
  name,
  mimeType,
  labelColor,
  pressableProps,
}: {
  target: MobileArtifactTarget;
  artifactId: string;
  name: string;
  mimeType: string;
  /** Text and icon colour inside the user's bubble; bot cards keep the card text colours. */
  labelColor?: string;
  pressableProps?: Omit<PressableProps, "onPress" | "children" | "style">;
}) {
  const { t } = useLingui();
  const tokens = mobileTokens();
  const [state, setState] = useState(INITIAL_ATTACHMENT_AUDIO_STATE);
  const player = useRef<ReturnType<typeof createAttachmentAudioPlayer> | null>(null);
  const botId = "botId" in target ? target.botId : undefined;
  const groupId = "groupId" in target ? target.groupId : undefined;
  useEffect(() => {
    const requestTarget: MobileArtifactTarget =
      botId !== undefined ? { botId } : { groupId: groupId! };
    const instance = createAttachmentAudioPlayer(
      () => playableArtifactUri(requestTarget, artifactId, mimeType),
      setState,
    );
    player.current = instance;
    const applyRate = () => instance.setPlaybackRate(speechRate());
    applyRate();
    const unsubscribe = subscribeSpeechRate(applyRate);
    setState(INITIAL_ATTACHMENT_AUDIO_STATE);
    return () => {
      player.current = null;
      unsubscribe();
      instance.dispose();
    };
  }, [botId, groupId, artifactId, mimeType]);
  // The row takes the message long-press; screen readers get the message actions on the
  // name instead so the play and share buttons stay separately focusable.
  const { accessibilityActions, onAccessibilityAction, ...touchProps } = pressableProps ?? {};
  const playbackLabel = name.trim()
    ? state.playing
      ? t`Pause ${name}`
      : t`Play ${name}`
    : state.playing
      ? t`Pause`
      : t`Play`;
  return (
    <Pressable
      {...touchProps}
      accessible={false}
      style={{
        gap: 6,
        padding: 12,
        borderRadius: 12,
        backgroundColor: tokens.secondary,
      }}
    >
      <Text
        accessible
        accessibilityActions={accessibilityActions}
        onAccessibilityAction={onAccessibilityAction}
        numberOfLines={1}
        style={{ color: labelColor ?? tokens.foreground, fontSize: 15 }}
      >
        {name}
      </Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        {state.loading ? (
          <ActivityIndicator color={labelColor ?? tokens.mutedForeground} />
        ) : (
          <GlassIconButton
            accessibilityLabel={playbackLabel}
            ios={state.playing ? "pause.fill" : "play.fill"}
            android={state.playing ? "pause" : "play"}
            color={labelColor}
            onPress={() => {
              void loadSpeechRate();
              void player.current?.toggle();
            }}
          />
        )}
        <Text style={{ flex: 1, color: labelColor ?? tokens.mutedForeground, fontSize: 13 }}>
          {playbackTime(state.currentTime)} / {playbackTime(state.duration)}
        </Text>
        <SpeechRateButton color={labelColor ?? tokens.foreground} />
        <GlassIconButton
          accessibilityLabel={t`Share ${name}`}
          ios="square.and.arrow.up"
          android="share-social-outline"
          color={labelColor}
          onPress={() =>
            void openMobileArtifact(target, artifactId, name, mimeType).catch((error) =>
              Alert.alert(t`Could not share file`, errorText(error, t`Try again.`)),
            )
          }
        />
      </View>
      {state.error ? (
        <Text
          accessibilityRole="alert"
          style={{ color: labelColor ?? tokens.destructive, fontSize: 13 }}
        >
          {t`Could not play that clip.`}
        </Text>
      ) : null}
    </Pressable>
  );
}

function playbackTime(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}
