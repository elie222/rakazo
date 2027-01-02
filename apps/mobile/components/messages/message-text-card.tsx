import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { LinkFaviconsPausedContext } from "@rakazo/chat-ui/native";
import { SplitReplyBubblesContext, useReplyBubbles } from "@rakazo/chat-ui/reply-bubbles";
import { UserMarkdownContext } from "@rakazo/chat-ui/user-markdown";
import type { ReactNode } from "react";
import { useContext } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import type { MobileMessage } from "../../lib/api/mobile-types";
import { blockText } from "../../lib/api/mobile-types";
import { mobileTokens } from "../../lib/appearance/appearance";
import {
  mentionedBots,
  textWithMentions,
  UserMentionsContext,
} from "../../lib/messages/message-mentions";
import type { UserBubble } from "../../lib/messages/user-bubble";
import { withUserBubble } from "../../lib/messages/user-bubble";
import { useResolvedAppearance } from "../../lib/native/native";
import type { MessageActionProps } from "../thread/message-bubble";
import { MessageCaption } from "./message-caption";

const OPEN_BOT_ACTION = "open-bot:";

export function MessageTextCard({
  quoteLines,
  message,
  outgoing,
  speaker,
  tint,
  actionProps,
  surfaceGestures = false,
  userBubble,
}: {
  quoteLines?: ReactNode;
  message: MobileMessage;
  outgoing: boolean;
  speaker?: ReactNode;
  /** The bubble color of someone else in a shared chat. */
  tint?: string;
  actionProps: MessageActionProps;
  surfaceGestures?: boolean;
  userBubble?: UserBubble;
}) {
  const colorScheme = useResolvedAppearance();
  const tokens = withUserBubble(mobileTokens(), outgoing ? userBubble : undefined);
  const contentText = blockText(message);
  const streaming = message.id.startsWith("progress:");
  const splitReplies = useContext(SplitReplyBubblesContext);
  const bubbles = useReplyBubbles(
    contentText,
    splitReplies &&
      message.role === "bot" &&
      message.blocks.every((block) => block.kind === "text" || block.kind === "progress"),
    streaming,
  );
  const { t } = useLingui();
  const markdown = useContext(UserMarkdownContext);
  const userMentions = useContext(UserMentionsContext);
  if (!contentText && !quoteLines) return null;
  // Offer mentioned bots alongside message actions on the element that reads the caption.
  const bots =
    message.role === "user" && userMentions
      ? mentionedBots(
          textWithMentions(contentText, userMentions.targets, markdown?.parts(contentText)),
        )
      : [];
  const accessibilityActions = bots.length
    ? [
        ...(actionProps.accessibilityActions ?? []),
        ...bots.map((bot) => ({
          name: `${OPEN_BOT_ACTION}${bot.id}`,
          label: t`Open ${ph({ name: bot.name })}`,
        })),
      ]
    : actionProps.accessibilityActions;
  const actions: MessageActionProps = {
    accessibilityActions,
    onAccessibilityAction: (event) => {
      const actionName = event.nativeEvent.actionName;
      const bot = bots.find((candidate) => `${OPEN_BOT_ACTION}${candidate.id}` === actionName);
      if (bot) userMentions?.onOpenBot(bot.id, bot.name);
      else actionProps.onAccessibilityAction?.(event);
    },
  };
  function content(text: string, index: number) {
    const caption = text ? (
      <MessageCaption
        role={message.role}
        received={!outgoing}
        text={text}
        tokens={tokens}
        colorScheme={colorScheme}
        streaming={streaming && (!bubbles || index === bubbles.length - 1)}
      />
    ) : null;
    return (
      <>
        {index === 0 ? speaker : null}
        {index === 0 ? quoteLines : null}
        {quoteLines && caption ? (
          <View accessible {...actions}>
            {caption}
          </View>
        ) : (
          caption
        )}
      </>
    );
  }
  const bubbleStyle = {
    ...styles.bubble,
    backgroundColor: outgoing ? tokens.chatUser : (tint ?? tokens.muted),
  };
  // The whole reply owns the gestures. Quote buttons stay independently focusable.
  const Surface = surfaceGestures ? View : Pressable;
  return (
    <Surface
      {...(quoteLines ? {} : actions)}
      accessible={!quoteLines}
      onLongPress={surfaceGestures ? undefined : actionProps.onLongPress}
      style={bubbles ? styles.group : bubbleStyle}
    >
      {bubbles ? (
        <LinkFaviconsPausedContext value={streaming}>
          {bubbles.map(({ key, source }, index) => (
            <View
              key={key}
              style={[
                bubbleStyle,
                index > 0 && styles.joinAbove,
                index < bubbles.length - 1 && styles.joinBelow,
              ]}
            >
              {content(source, index)}
            </View>
          ))}
        </LinkFaviconsPausedContext>
      ) : (
        content(contentText, 0)
      )}
    </Surface>
  );
}

const styles = StyleSheet.create({
  group: { alignItems: "flex-start", gap: 4, maxWidth: "100%", minWidth: 0, flexShrink: 1 },
  bubble: {
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "100%",
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 20,
  },
  joinAbove: { borderTopStartRadius: 6 },
  joinBelow: { borderBottomStartRadius: 6 },
});
