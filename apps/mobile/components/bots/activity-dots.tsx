import { avatarPhotoDot } from "@rakazo/core";
import { useEffect } from "react";
import { View } from "react-native";
import type { SharedValue } from "react-native-reanimated";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useAvatarOnScreen } from "../../lib/bots/avatar-life";
import { useMobileTokens } from "../../lib/native/native";

const DOTS_RUN_MS = 24 * 60 * 60 * 1000;

export function ActivityDots({ typing, size }: { typing: boolean; size: number }) {
  const paused = !useAvatarOnScreen();
  const diameter = Math.min(6, size * 0.21);
  const tokens = useMobileTokens();
  const reducedMotion = useReducedMotion();
  const ms = useSharedValue(0);
  useEffect(() => {
    if (reducedMotion || paused) return;
    // Resume from where the pulse stopped.
    ms.value = withTiming(ms.value + DOTS_RUN_MS, { duration: DOTS_RUN_MS, easing: Easing.linear });
    return () => cancelAnimation(ms);
  }, [ms, reducedMotion, paused]);
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{
        width: size,
        height: size,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: (diameter * 2) / 3,
      }}
    >
      {([0, 1, 2] as const).map((slot) => (
        <ActivityDot
          key={slot}
          slot={slot}
          diameter={diameter}
          ms={ms}
          typing={typing}
          still={reducedMotion}
          color={tokens.mutedForeground}
        />
      ))}
    </View>
  );
}

function ActivityDot({
  slot,
  diameter,
  ms,
  typing,
  still,
  color,
}: {
  slot: 0 | 1 | 2;
  diameter: number;
  ms: SharedValue<number>;
  typing: boolean;
  still: boolean;
  color: string;
}) {
  const style = useAnimatedStyle(() => ({
    opacity: still ? 0.6 : avatarPhotoDot(slot, ms.value, typing),
  }));
  return (
    <Animated.View
      style={[
        {
          width: diameter,
          height: diameter,
          borderRadius: diameter / 2,
          backgroundColor: color,
        },
        style,
      ]}
    />
  );
}
