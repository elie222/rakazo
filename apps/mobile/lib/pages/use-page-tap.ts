import { useRef } from "react";
import type { GestureResponderEvent } from "react-native";
import { pageTapStart } from "./pages";

// The native root sees touches on the WebView. The page cannot synthesize them.
export function usePageTap() {
  const tapStart = useRef<ReturnType<typeof pageTapStart>>(null);
  const tappedAt = useRef<number | null>(null);
  return {
    tappedAt,
    touchHandlers: {
      onTouchStart({ nativeEvent: { pageX, pageY, touches } }: GestureResponderEvent) {
        tapStart.current = touches.length === 1 ? { pageX, pageY } : null;
      },
      onTouchMove({ nativeEvent }: GestureResponderEvent) {
        tapStart.current = pageTapStart(tapStart.current, nativeEvent);
      },
      onTouchEnd({ nativeEvent }: GestureResponderEvent) {
        if (pageTapStart(tapStart.current, nativeEvent)) tappedAt.current = Date.now();
      },
      onTouchCancel() {
        tapStart.current = null;
      },
    },
  };
}
