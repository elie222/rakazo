import type { ReactNode } from "react";
import type { ColorSchemeName, GestureResponderEvent } from "react-native";
import { Pressable } from "react-native";
import type { MessageMenuEntry } from "../../lib/messages/message-context-menu";
import { useMessageTaps } from "./use-message-taps";

export type MessageContextMenuProps = {
  actions: readonly MessageMenuEntry[];
  children: ReactNode;
  colorScheme: ColorSchemeName;
  maxWidth: number;
  fullWidth?: boolean;
  onAction: (id: string) => void;
  onLongPress?: (event: GestureResponderEvent) => void;
  onSwipeStart?: (event: GestureResponderEvent) => void;
  onSwipeCancel?: () => void;
  /** Double tapping the message, used to react with a thumbs up. */
  onDoubleTap?: () => void;
};

export function MessageContextMenu(props: MessageContextMenuProps) {
  const { children, maxWidth, fullWidth, onLongPress, onDoubleTap, onSwipeStart } = props;
  const { start, release, move, cancel } = useMessageTaps(props);
  return (
    <Pressable
      accessible={false}
      onLongPress={onLongPress}
      onPressIn={onDoubleTap || onSwipeStart ? start : undefined}
      // A touch that slides is not a tap, so movement and cancellation end it here
      // as they do in the iOS responder.
      onTouchMove={onDoubleTap ? move : undefined}
      onTouchCancel={onDoubleTap ? cancel : undefined}
      onPress={onDoubleTap ? release : undefined}
      style={{ maxWidth: "100%", width: fullWidth ? maxWidth : undefined, flexShrink: 1 }}
    >
      {children}
    </Pressable>
  );
}
