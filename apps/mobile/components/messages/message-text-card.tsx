import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { typeScale } from "@rakazo/ui-tokens";
import type { ReactNode } from "react";
import { useContext } from "react";
import { Pressable, Text, View } from "react-native";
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
  speakerColor,
  actionProps,
  surfaceGestures = false,
  userBubble,
}: {
  quoteLines?: ReactNode;
  message: MobileMessage;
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
  const userMentions = useContext(UserMentionsContext);
  if (!contentText && !quoteLines) return null;
  // The surface is one accessibility element, so the bots a message names are offered as its
  // actions too; a tap on the name still opens the chat for everyone else.
  const bots =
    message.role === "user" && userMentions
      ? mentionedBots(textWithMentions(contentText, userMentions.targets))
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
  // The menu wrapper owns surface gestures; links and code controls remain responders.
  const Surface = surfaceGestures ? View : Pressable;
  return (
    <Surface
      {...actionProps}
      accessible={!quoteLines}
      accessibilityActions={accessibilityActions}
      onAccessibilityAction={(event) => {
        const actionName = event.nativeEvent.actionName;
        const bot = bots.find((candidate) => `${OPEN_BOT_ACTION}${candidate.id}` === actionName);
        if (bot) userMentions?.onOpenBot(bot.id, bot.name);
        else actionProps.onAccessibilityAction?.(event);
      }}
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
      {contentText ? (
        <MessageCaption
          role={message.role}
          received={!outgoing}
          text={contentText}
          tokens={tokens}
          colorScheme={colorScheme}
          streaming={message.id.startsWith("progress:")}
        />
      ) : null}
    </Surface>
  );
}
