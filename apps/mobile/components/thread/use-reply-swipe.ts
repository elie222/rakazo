import { REPLY_OFFSET } from "@rakazo/chat-ui/reply-swipe";
import { useEffect, useMemo } from "react";
import { Platform, useWindowDimensions } from "react-native";
import { Gesture } from "react-native-gesture-handler";
import {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { hapticSelection } from "../../lib/native/haptics";

export const CHAT_BUBBLE_NATIVE_ID = "rakazo-chat-bubble";

const REPLY_TRIGGER_DISTANCE = 56;
const MIN_REPLY_TRIGGER_DISTANCE = 24;
const RIGHT_EDGE_MARGIN = 8;
const MAX_OVERSHOOT = 12;
const ANDROID_EDGE_MARGIN = 32;
const SWIPE_SPRING = { damping: 26, stiffness: 340, mass: 0.8 };

export function useReplySwipe({
  canReply,
  canPeekTime,
  timePeekDistance,
  reducedMotion,
  onReply,
}: {
  canReply: boolean;
  canPeekTime: boolean;
  timePeekDistance: number;
  reducedMotion: boolean;
  onReply: () => void;
}) {
  const enabled = canReply || canPeekTime;
  const { width: windowWidth } = useWindowDimensions();
  const offset = useSharedValue(0);
  const armed = useSharedValue(false);
  // 1 = swiping right to reply, -1 = swiping left to peek timestamp, 0 = none.
  const direction = useSharedValue(0);
  const edgeBlocked = useSharedValue(false);
  const replyDistance = useSharedValue(REPLY_TRIGGER_DISTANCE);
  const isIOS = Platform.OS === "ios";

  useEffect(() => {
    if (!enabled) {
      cancelAnimation(offset);
      direction.value = 0;
      armed.value = false;
      edgeBlocked.value = false;
      offset.value = 0;
    }
  }, [enabled, offset, direction, armed, edgeBlocked]);

  const gesture = useMemo(() => {
    let pan = Gesture.Pan().enabled(enabled).maxPointers(1).failOffsetY([-10, 10]);
    if (canReply && canPeekTime) {
      pan = pan.activeOffsetX([-10, 10]);
    } else if (canReply) {
      pan = pan.activeOffsetX(10).failOffsetX(-10);
    } else if (canPeekTime) {
      pan = pan.activeOffsetX(-10).failOffsetX(10);
    }

    return pan
      .onBegin((event) => {
        // On iOS the native bubble back-guard keeps stack back-swipe off bubbles.
        // Android still reserves the left edge for system back navigation.
        edgeBlocked.value = !isIOS && event.absoluteX <= ANDROID_EDGE_MARGIN;
        // Short sent bubbles sit near the right edge; shorten the required drag to fit.
        replyDistance.value = Math.max(
          MIN_REPLY_TRIGGER_DISTANCE,
          Math.min(REPLY_TRIGGER_DISTANCE, windowWidth - event.absoluteX - RIGHT_EDGE_MARGIN),
        );
      })
      .onStart((event) => {
        cancelAnimation(offset);
        armed.value = false;
        if (event.translationX > 0 && canReply && !edgeBlocked.value) {
          direction.value = 1;
        } else if (event.translationX < 0 && canPeekTime) {
          direction.value = -1;
        } else {
          direction.value = 0;
        }
      })
      .onUpdate((event) => {
        if (direction.value === 1) {
          const dx = Math.max(0, event.translationX);
          const triggerDistance = replyDistance.value;
          const clamped = Math.min(dx / triggerDistance, 1) * REPLY_OFFSET;
          const extra = Math.max(0, dx - triggerDistance);
          const overshoot = (MAX_OVERSHOOT * extra) / (extra + MAX_OVERSHOOT * 4);
          offset.value = clamped + overshoot;
          const ready = dx >= triggerDistance;
          if (ready !== armed.value) {
            armed.value = ready;
            if (ready) scheduleOnRN(hapticSelection);
          }
        } else if (direction.value === -1) {
          const dx = Math.max(0, -event.translationX);
          const clamped = Math.min(dx, timePeekDistance);
          const extra = Math.max(0, dx - timePeekDistance);
          const overshoot = (MAX_OVERSHOOT * extra) / (extra + MAX_OVERSHOOT * 4);
          offset.value = -(clamped + overshoot);
        }
      })
      .onFinalize((_event, success) => {
        const shouldReply = success && direction.value === 1 && armed.value;
        direction.value = 0;
        armed.value = false;
        edgeBlocked.value = false;
        offset.value = reducedMotion
          ? withTiming(0, { duration: 120 })
          : withSpring(0, SWIPE_SPRING);
        if (shouldReply) scheduleOnRN(onReply);
      });
  }, [
    enabled,
    canReply,
    canPeekTime,
    timePeekDistance,
    reducedMotion,
    onReply,
    isIOS,
    windowWidth,
    offset,
    armed,
    direction,
    edgeBlocked,
    replyDistance,
  ]);

  const style = useAnimatedStyle(() => ({
    transform: [{ translateX: enabled ? offset.value : 0 }],
  }));

  const replyIconStyle = useAnimatedStyle(() => {
    const progress = Math.min(1, Math.max(0, (offset.value - 8) / (REPLY_OFFSET - 8)));
    const scale = armed.value ? 1.08 : 0.72 + progress * 0.28;
    return {
      opacity: progress,
      transform: [{ scale }],
    };
  });

  const timeStyle = useAnimatedStyle(() => {
    const reveal = Math.max(0, -offset.value);
    const span = Math.max(16, timePeekDistance - 14);
    const opacity = Math.min(1, Math.max(0, (reveal - 6) / span));
    const progress = Math.min(1, reveal / Math.max(1, timePeekDistance));
    return {
      opacity,
      transform: [{ translateX: (1 - progress) * 14 }],
    };
  });

  return {
    enabled,
    gesture,
    style,
    replyIconStyle,
    timeStyle,
  };
}
