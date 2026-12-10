import { useLingui } from "@lingui/react/macro";
import { formatSpeechRate, nextSpeechRate } from "@rakazo/core";
import { useEffect, useSyncExternalStore } from "react";
import { Pressable, Text } from "react-native";
import {
  loadSpeechRate,
  saveSpeechRate,
  speechRate,
  subscribeSpeechRate,
} from "../../lib/calls/speech-rate-preference";

export function SpeechRateButton({ color, borderColor }: { color: string; borderColor?: string }) {
  const { t } = useLingui();
  const rate = useSyncExternalStore(subscribeSpeechRate, speechRate);
  useEffect(() => {
    void loadSpeechRate();
  }, []);
  const label = formatSpeechRate(rate);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t`Playback speed: ${label}`}
      onPress={() => void saveSpeechRate(nextSpeechRate(speechRate()))}
      style={({ pressed }) => ({
        minWidth: 44,
        minHeight: 44,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: 22,
        borderWidth: borderColor ? 1 : 0,
        borderColor,
        opacity: pressed ? 0.6 : 1,
      })}
    >
      <Text style={{ color, fontSize: 13, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
        {label}
      </Text>
    </Pressable>
  );
}
