import { createReplySwipe, REPLY_OFFSET } from "@rakazo/chat-ui/reply-swipe";
import { useEffect, useMemo, useRef, useState } from "react";
import type { GestureResponderEvent } from "react-native";
import { Dimensions } from "react-native";
import { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { hapticSelection } from "../../lib/native/haptics";

export function useReplySwipe(enabled: boolean, onReply: () => void) {
  const swipe = useMemo(createReplySwipe, [enabled]);
  const [armed, setArmed] = useState(false);
  const readyToReply = useRef(false);
  const offset = useSharedValue(0);
  useEffect(() => {
    if (!enabled) {
      readyToReply.current = false;
      setArmed(false);
      offset.value = 0;
    }
  }, [enabled, offset]);
  const style = useAnimatedStyle(() => ({
    transform: [{ translateX: enabled ? offset.value : 0 }],
  }));
  function reset() {
    swipe.cancel();
    readyToReply.current = false;
    setArmed(false);
    offset.value = withTiming(0, { duration: 150 });
  }
  const start = ({ nativeEvent }: GestureResponderEvent) => {
    swipe.start(nativeEvent, nativeEvent.touches.length, Dimensions.get("window").width);
  };
  return {
    style,
    armed: enabled && armed,
    onSwipeStart: enabled ? start : undefined,
    attachmentSwipe: enabled
      ? {
          onPressIn: start,
          // Take over a horizontal drag before the attachment can open on release.
          onMoveShouldSetResponderCapture: ({ nativeEvent }: GestureResponderEvent) =>
            nativeEvent.touches.length === 1 && swipe.move(nativeEvent) > 0,
        }
      : undefined,
    handlers: enabled
      ? {
          onTouchMove({ nativeEvent }: GestureResponderEvent) {
            if (nativeEvent.touches.length !== 1) return reset();
            const distance = swipe.move(nativeEvent);
            const ready = distance >= REPLY_OFFSET;
            if (ready !== readyToReply.current) {
              readyToReply.current = ready;
              if (ready) hapticSelection();
              setArmed(ready);
            }
            offset.value = distance;
          },
          onTouchCancel: reset,
          onTouchEnd({ nativeEvent }: GestureResponderEvent) {
            const reply = nativeEvent.touches.length === 0 && swipe.end(nativeEvent);
            reset();
            if (reply) onReply();
          },
        }
      : undefined,
  };
}
