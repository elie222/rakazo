import { useLingui } from "@lingui/react/macro";
import { useEffect, useRef } from "react";
import { ActivityIndicator, Animated, StyleSheet, Text, View } from "react-native";
import { useMobileTokens } from "../../lib/native/native";

/** Placeholder frame shown in the thread while a background `generate_video` job is still running. */
export function PendingVideoCard() {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const shimmer = useRef(new Animated.Value(0.35)).current;

  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(shimmer, { toValue: 0.7, duration: 900, useNativeDriver: true }),
        Animated.timing(shimmer, { toValue: 0.35, duration: 900, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [shimmer]);

  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={t`Generating video…`}
      style={styles.attachment}
    >
      <View style={[styles.frame, { backgroundColor: tokens.secondary }]}>
        <Animated.View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, { backgroundColor: tokens.muted, opacity: shimmer }]}
        />
        <View style={styles.content}>
          <ActivityIndicator color={tokens.mutedForeground} />
          <Text style={[styles.label, { color: tokens.mutedForeground }]}>
            {t`Generating video…`}
          </Text>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  attachment: { width: 320, maxWidth: "100%", paddingVertical: 4 },
  frame: {
    aspectRatio: 16 / 9,
    overflow: "hidden",
    borderRadius: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  content: { flexDirection: "row", alignItems: "center", gap: 8 },
  label: { fontSize: 14 },
});
