import { useEffect } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { hapticImpact } from "../../lib/native/haptics";
import { useMobileTokens } from "../../lib/native/native";

const RECORD_BUTTON_SIZE = 76;
const RING_BORDER = 3;
const IDLE_DIAMETER = 58;
const STOP_SIZE = 28;
const STOP_RADIUS = 6;
const MORPH_MS = 180;

type RecordControlMode = "idle" | "recording" | "saving";

/**
 * Large red Voice Memos-style record/stop button that morphs in place between a red circle
 * (start recording) and a rounded red square (stop and save).
 */
export function RecordControl({
  mode,
  label,
  disabled = false,
  onPress,
}: {
  mode: RecordControlMode;
  label: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  const tokens = useMobileTokens();
  const reducedMotion = useReducedMotion();
  const stopping = mode === "recording";
  const progress = useSharedValue(stopping ? 1 : 0);

  useEffect(() => {
    const target = stopping ? 1 : 0;
    progress.value = reducedMotion ? target : withTiming(target, { duration: MORPH_MS });
  }, [progress, reducedMotion, stopping]);

  const glyphStyle = useAnimatedStyle(() => {
    const size = IDLE_DIAMETER + (STOP_SIZE - IDLE_DIAMETER) * progress.value;
    const radius = IDLE_DIAMETER / 2 + (STOP_RADIUS - IDLE_DIAMETER / 2) * progress.value;
    return {
      width: size,
      height: size,
      borderRadius: radius,
    };
  });

  const inactive = disabled || mode === "saving";

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: inactive, busy: mode === "saving" }}
      disabled={inactive}
      onPress={() => {
        hapticImpact();
        onPress();
      }}
      style={({ pressed }) => [
        styles.ring,
        {
          borderColor: tokens.mutedForeground,
          opacity: disabled ? 0.4 : pressed ? 0.8 : 1,
        },
      ]}
    >
      {mode === "saving" ? (
        <View style={styles.center}>
          <ActivityIndicator color={tokens.destructiveFill} />
        </View>
      ) : (
        <Animated.View
          style={[styles.glyph, { backgroundColor: tokens.destructiveFill }, glyphStyle]}
        />
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  ring: {
    width: RECORD_BUTTON_SIZE,
    height: RECORD_BUTTON_SIZE,
    borderRadius: RECORD_BUTTON_SIZE / 2,
    borderWidth: RING_BORDER,
    alignItems: "center",
    justifyContent: "center",
  },
  center: {
    alignItems: "center",
    justifyContent: "center",
  },
  glyph: {
    width: IDLE_DIAMETER,
    height: IDLE_DIAMETER,
    borderRadius: IDLE_DIAMETER / 2,
  },
});
