import type { MenuAction } from "@expo/ui/community/menu";
import { MenuView } from "@expo/ui/community/menu";
import type { ReactNode } from "react";
import { useCallback, useMemo } from "react";
import type { ColorSchemeName, GestureResponderEvent } from "react-native";
import { Platform, Pressable, View } from "react-native";
import { createDoubleTapDetector } from "../../lib/messages/double-tap";
import type { MessageMenuEntry, MessageMenuSymbol } from "../../lib/messages/message-context-menu";

const symbols = {
  reply: "arrowshape.turn.up.left",
  copy: "doc.on.doc",
  copyId: "number",
  react: "face.smiling",
  quote: "text.quote",
  speak: "speaker.wave.2",
  select: "character.cursor.ibeam",
  selectMessages: "checkmark.circle",
  unread: "message.badge",
  placeReminder: "location.circle",
  pin: "pin",
  unpin: "pin.slash",
} as const satisfies Record<MessageMenuSymbol, Extract<NonNullable<MenuAction["image"]>, string>>;

const tapPoint = (event: GestureResponderEvent) => ({
  x: event.nativeEvent.pageX,
  y: event.nativeEvent.pageY,
  time: event.nativeEvent.timestamp,
});

export function MessageContextMenu({
  actions,
  children,
  colorScheme,
  maxWidth,
  fullWidth = false,
  onAction,
  onLongPress,
  onDoubleTap,
  onSwipeStart,
  onSwipeCancel,
}: {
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
}) {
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
  const nativeActions = useMemo(() => actions.map(toMenuAction), [actions]);
  const handlePressAction = useCallback(
    (event: { nativeEvent: { event: string } }) => onAction(event.nativeEvent.event),
    [onAction],
  );
  if (Platform.OS !== "ios") {
    return (
      <Pressable
        accessible={false}
        onLongPress={onLongPress}
        onPressIn={onDoubleTap || onSwipeStart ? start : undefined}
        // A touch that slides is not a tap, so movement and cancellation end it here
        // as they do in the iOS responder below.
        onTouchMove={onDoubleTap ? (event) => detector.move(tapPoint(event)) : undefined}
        onTouchCancel={onDoubleTap ? () => detector.cancel() : undefined}
        onPress={onDoubleTap ? release : undefined}
        style={{ maxWidth: "100%", width: fullWidth ? maxWidth : undefined, flexShrink: 1 }}
      >
        {children}
      </Pressable>
    );
  }
  const inner = (
    <View
      style={{ maxWidth, width: fullWidth ? maxWidth : undefined, flexShrink: 1 }}
      onStartShouldSetResponder={() => Boolean(onDoubleTap || onSwipeStart)}
      onResponderGrant={start}
      onResponderMove={(event) => detector.move(tapPoint(event))}
      onResponderRelease={release}
      onResponderTerminationRequest={() => true}
      onResponderTerminate={() => {
        detector.cancel();
        onSwipeCancel?.();
      }}
    >
      {children}
    </View>
  );
  if (!nativeActions.length) return inner;
  return (
    <MenuView
      actions={nativeActions}
      colorScheme={colorScheme}
      onPressAction={handlePressAction}
      shouldOpenOnLongPress
      style={{ maxWidth: "100%", flexShrink: 1 }}
    >
      {/* The SwiftUI bridge measures its trigger without a horizontal constraint. */}
      {inner}
    </MenuView>
  );
}

function toMenuAction(entry: MessageMenuEntry): MenuAction {
  return {
    id: entry.id,
    title: entry.title,
    image: entry.symbol ? symbols[entry.symbol] : undefined,
    displayInline: entry.displayInline,
    subactions: entry.subactions?.map(toMenuAction),
  };
}
