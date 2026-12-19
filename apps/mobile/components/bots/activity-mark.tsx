import { useRunElapsed, useTimeout } from "@rakazo/chat-ui/hooks";
import type { BotAvatarSet } from "@rakazo/contracts";
import { MAX_FONT_SCALE, typeScale } from "@rakazo/ui-tokens";
import { useEffect, useState } from "react";
import { Text } from "react-native";
import Animated, {
  Easing,
  FadeIn,
  FadeOut,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { useAvatarOnScreen } from "../../lib/bots/avatar-life";
import { useMobileTokens } from "../../lib/native/native";
import { ShimmerText } from "../ui/shimmer-text";
import { ActivityDots } from "./activity-dots";
import { BotAvatar } from "./bot-avatar";

/** A working bot; `composing` while it writes reply text (the mark turns into dots). */
export type ActivityMarkBot = {
  id: string;
  color: string;
  avatarSet?: BotAvatarSet;
  status?: string;
  composing?: boolean;
};

/** The mark is the bot's 28 pt avatar. */
export const MARK_SIZE = 28;
/** The mark row's height, with room for a tap's hop, and how long it takes to open. */
export const ROW_HEIGHT = 40;
export const ROW_MS = 260;
/** The row opens quickly and slows into place. */
const ROW_EASING = Easing.out(Easing.cubic);
/** The spring the mark grows in with, once the row is open: a small, friendly overshoot. */
export const MARK_SPRING = { duration: 480, dampingRatio: 0.6 } as const;
/** In a group, the mark shows each working member in turn. */
const CYCLE_MS = 2000;
const SWAP_MS = 350;
const CROSSFADE = { entering: FadeIn.duration(SWAP_MS), exiting: FadeOut.duration(SWAP_MS) };
/**
 * The bot at the end of a chat while it works: its avatar moves (or turns into the
 * typing dots while it writes) and plays a little reaction when tapped. It grows in once
 * the chat is scrolled to the newest message. `label` says what it is doing beside it.
 */
export function ActivityMark({
  bots,
  atBottom,
  label,
  startedAt,
}: {
  bots: readonly ActivityMarkBot[];
  atBottom: boolean;
  label?: string;
  startedAt?: string | null;
}) {
  const tokens = useMobileTokens();
  const reducedMotion = useReducedMotion();
  // A covered screen or a backgrounded app neither cycles members nor pulses dots.
  const onScreen = useAvatarOnScreen();
  const elapsed = useRunElapsed(onScreen ? startedAt : null);
  const [index, setIndex] = useState(0);
  const height = useSharedValue(reducedMotion ? ROW_HEIGHT : 0);
  const scale = useSharedValue(reducedMotion ? 1 : 0);
  const [arrived, setArrived] = useState(reducedMotion);

  useEffect(() => {
    height.value = withTiming(ROW_HEIGHT, { duration: ROW_MS, easing: ROW_EASING });
  }, [height]);
  useEffect(() => {
    if (arrived || !atBottom) return;
    setArrived(true);
    scale.value = withSpring(1, MARK_SPRING);
  }, [arrived, atBottom, scale]);
  const cycling = bots.length >= 2 && !reducedMotion && onScreen;
  useTimeout(() => setIndex((current) => current + 1), cycling ? CYCLE_MS : null, index);

  const rowStyle = useAnimatedStyle(() => ({ height: height.value }));
  const markStyle = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
  const bot = bots[index % bots.length];
  if (!bot) return null;
  const photo = bot.color.startsWith("data:image/");
  return (
    <Animated.View
      exiting={reducedMotion ? undefined : FadeOut.duration(ROW_MS)}
      style={[{ flexDirection: "row", alignItems: "center", gap: 8, overflow: "hidden" }, rowStyle]}
    >
      <Animated.View style={[{ width: MARK_SIZE, height: MARK_SIZE }, markStyle]}>
        <Animated.View
          key={bot.id}
          entering={bots.length > 1 ? CROSSFADE.entering : undefined}
          exiting={bots.length > 1 ? CROSSFADE.exiting : undefined}
          style={{ position: "absolute" }}
        >
          {photo ? (
            <ActivityDots typing={bot.composing ?? false} size={MARK_SIZE} />
          ) : (
            <BotAvatar
              color={bot.color}
              avatarSet={bot.avatarSet}
              identity={bot.id}
              size={MARK_SIZE}
              status={bot.status}
              motion="running"
              composing={bot.composing ?? false}
              pokeable
            />
          )}
        </Animated.View>
      </Animated.View>
      {label ? (
        <ShimmerText
          maxFontSizeMultiplier={MAX_FONT_SCALE}
          style={typeScale.secondary}
          color={tokens.mutedForeground}
          highlight={tokens.foreground}
          paused={!onScreen}
        >
          {label}
        </ShimmerText>
      ) : null}
      {elapsed ? (
        <Text
          maxFontSizeMultiplier={MAX_FONT_SCALE}
          style={[
            typeScale.secondary,
            { color: tokens.mutedForeground, fontVariant: ["tabular-nums"] },
          ]}
        >
          {elapsed}
        </Text>
      ) : null}
    </Animated.View>
  );
}
