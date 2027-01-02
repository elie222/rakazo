import { useMemo } from "react";
import type { GestureResponderEvent } from "react-native";
import { createDoubleTapDetector } from "../../lib/messages/double-tap";
import type { MessageContextMenuProps } from "./message-context-menu";

const tapPoint = (event: GestureResponderEvent) => ({
  x: event.nativeEvent.pageX,
  y: event.nativeEvent.pageY,
  time: event.nativeEvent.timestamp,
});

export function useMessageTaps({ onDoubleTap, onSwipeStart }: MessageContextMenuProps) {
  const detector = useMemo(() => createDoubleTapDetector(), [onDoubleTap]);
  // Touches reach these handlers only when no inner link, image or control claimed them,
  // so inner taps stay immediate and never count toward a double tap.
  const start = (event: GestureResponderEvent) => {
    if (onDoubleTap) detector.start(tapPoint(event));
    onSwipeStart?.(event);
  };
  const release = (event: GestureResponderEvent) => {
    if (detector.end(tapPoint(event))) onDoubleTap?.();
  };
  return {
    start,
    release,
    move: (event: GestureResponderEvent) => detector.move(tapPoint(event)),
    cancel: detector.cancel,
  };
}
