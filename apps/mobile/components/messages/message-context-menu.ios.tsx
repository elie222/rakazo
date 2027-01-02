import type { ButtonProps } from "@expo/ui/swift-ui";
import {
  Button,
  ContextMenu,
  ControlGroup,
  Host,
  Menu,
  RNHostView,
  Section,
} from "@expo/ui/swift-ui";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { View } from "react-native";
import type { MessageMenuEntry, MessageMenuSymbol } from "../../lib/messages/message-context-menu";
import { recentReactions, rememberReaction } from "../../lib/messages/quick-reactions";
import type { MessageContextMenuProps } from "./message-context-menu";
import { useMessageTaps } from "./use-message-taps";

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
  pin: "pin",
  unpin: "pin.slash",
} as const satisfies Record<MessageMenuSymbol, ButtonProps["systemImage"]>;

export function MessageContextMenu(props: MessageContextMenuProps) {
  const {
    actions,
    children,
    colorScheme,
    maxWidth,
    fullWidth,
    onAction,
    onDoubleTap,
    onSwipeStart,
    onSwipeCancel,
  } = props;
  const { start, release, move, cancel } = useMessageTaps(props);
  const items = useMemo(() => {
    const reactions = actions.find((entry) => entry.symbol === "react");
    function selectReaction(choice: MessageMenuEntry) {
      onAction(choice.id);
      void rememberReaction(choice.title);
    }
    const button = (entry: MessageMenuEntry) => (
      <Button
        key={entry.id}
        label={entry.title}
        systemImage={entry.symbol ? symbols[entry.symbol] : undefined}
        onPress={() => onAction(entry.id)}
      />
    );
    return (
      <ContextMenu.Items>
        {actions.map((entry) => {
          if (entry === reactions && entry.subactions) {
            return (
              <Menu key={entry.id} label={entry.title} systemImage={symbols.react}>
                {entry.subactions.map((choice) => (
                  <Button
                    key={choice.id}
                    label={choice.title}
                    onPress={() => selectReaction(choice)}
                  />
                ))}
              </Menu>
            );
          }
          return entry.displayInline ? (
            <Section key={entry.id}>{entry.subactions?.map(button)}</Section>
          ) : (
            button(entry)
          );
        })}
        {reactions?.subactions && (
          <ReactionShortcuts choices={reactions.subactions} onSelect={selectReaction} />
        )}
      </ContextMenu.Items>
    );
  }, [actions, onAction]);
  const inner = (
    <View
      style={{ maxWidth, width: fullWidth ? maxWidth : undefined, flexShrink: 1 }}
      onStartShouldSetResponder={() => Boolean(onDoubleTap || onSwipeStart)}
      onResponderGrant={start}
      onResponderMove={move}
      onResponderRelease={release}
      onResponderTerminationRequest={() => true}
      onResponderTerminate={() => {
        cancel();
        onSwipeCancel?.();
      }}
    >
      {children}
    </View>
  );
  if (!actions.length) return inner;
  return (
    <Host
      colorScheme={colorScheme ?? undefined}
      ignoreSafeArea="all"
      style={{ maxWidth: "100%", flexShrink: 1 }}
    >
      <ContextMenu>
        <ContextMenu.Trigger>
          <RNHostView matchContents boundedByHost>
            {/* The SwiftUI bridge measures its trigger without a horizontal constraint. */}
            {inner}
          </RNHostView>
        </ContextMenu.Trigger>
        {items}
      </ContextMenu>
    </Host>
  );
}

// A native menu control group fits four items. Keep the full React submenu above it.
function ReactionShortcuts({
  choices,
  onSelect,
}: {
  choices: MessageMenuEntry[];
  onSelect: (choice: MessageMenuEntry) => void;
}) {
  const recent = useSyncExternalStore(recentReactions.subscribe, recentReactions.get);
  useEffect(() => {
    void recentReactions.load();
  }, []);
  return (
    <ControlGroup>
      {recent.map((emoji) => {
        const choice = choices.find((item) => item.title === emoji);
        return (
          choice && <Button key={choice.id} label={choice.title} onPress={() => onSelect(choice)} />
        );
      })}
    </ControlGroup>
  );
}
