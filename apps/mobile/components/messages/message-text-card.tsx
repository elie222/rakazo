import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { typeScale } from "@rakazo/ui-tokens";
import type { ReactNode } from "react";
import { useContext } from "react";
import { Pressable, Text, View } from "react-native";
import type { MobileBot, MobileMessage } from "../../lib/api/mobile-types";
import { blockText } from "../../lib/api/mobile-types";
import { mobileTokens } from "../../lib/appearance/appearance";
import {
  ArchivedReplyBots,
  mentionedBots,
  replyMentions,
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
  bots: roster,
  onOpenBot,
  outgoing,
  speaker,
  speakerColor,
  actionProps,
  surfaceGestures = false,
  userBubble,
}: {
  quoteLines?: ReactNode;
  message: MobileMessage;
  bots: readonly MobileBot[];
  onOpenBot: (id: string, name: string) => void;
  outgoing: boolean;
  speaker?: string;
  speakerColor?: string;
  actionProps: MessageActionProps;
  surfaceGestures?: boolean;
  userBubble?: UserBubble;
}) {
  const colorScheme = useResolvedAppearance();
  const tokens = withUserBubble(mobileTokens(), userBubble);
  const contentText = blockText(message);
  const { t } = useLingui();
  const archived = useContext(ArchivedReplyBots);
  const userMentions = useContext(UserMentionsContext);
  if (!contentText && !quoteLines) return null;
  const reply =
    message.role === "bot" ? replyMentions(contentText, roster, onOpenBot, archived) : undefined;
  // Offer mentioned bots alongside message actions on the element that reads the caption.
  const bots =
    message.role === "user" && userMentions
      ? mentionedBots(textWithMentions(contentText, userMentions.targets))
      : (reply?.bots ?? []);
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
      if (bot) onOpenBot(bot.id, bot.name);
      else actionProps.onAccessibilityAction?.(event);
    },
  };
  const caption = contentText ? (
    <MessageCaption
      role={message.role}
      received={!outgoing}
      text={contentText}
      reply={reply}
      tokens={tokens}
      colorScheme={colorScheme}
      streaming={message.id.startsWith("progress:")}
    />
  ) : null;
  // Keep the quote buttons independently focusable. Each also carries the message actions.
  const Surface = surfaceGestures ? View : Pressable;
  return (
    <Surface
      {...(quoteLines ? {} : actions)}
      accessible={!quoteLines}
      onLongPress={surfaceGestures ? undefined : actionProps.onLongPress}
      style={{
        flexShrink: 1,
        minWidth: 0,
        maxWidth: "100%",
        backgroundColor: outgoing ? tokens.chatUser : tokens.muted,
        paddingHorizontal: 14,
        paddingVertical: 9,
        borderRadius: 20,
      }}
    >
      {speaker ? (
        <Text
          style={{
            color: speakerColor ?? tokens.mutedForeground,
            ...typeScale.footnote,
            marginBottom: 4,
          }}
        >
          {speaker}
        </Text>
      ) : null}
      {quoteLines}
      {quoteLines && caption ? (
        <View accessible {...actions}>
          {caption}
        </View>
      ) : (
        caption
      )}
    </Surface>
  );
}
