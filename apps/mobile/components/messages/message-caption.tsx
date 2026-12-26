import { ChatMarkdown, LinkifiedText } from "@rakazo/chat-ui/native";
import { UserMarkdownContext } from "@rakazo/chat-ui/user-markdown";
import { splitMentionText } from "@rakazo/core";
import type { ColorTokens, ResolvedAppearance } from "@rakazo/ui-tokens";
import { useContext } from "react";
import type { MobileMessage } from "../../lib/api/mobile-types";
import type { replyMentions } from "../../lib/messages/message-mentions";
import {
  MessageMentionsContext,
  OpenPageContext,
  UserMentionsContext,
} from "../../lib/messages/message-mentions";
import { UserMention } from "./user-mention";

export function MessageCaption({
  role,
  received,
  text,
  tokens,
  colorScheme,
  streaming,
  reply,
}: {
  role: MobileMessage["role"];
  /** Another person's message sits on the received surface. */
  received?: boolean;
  text: string;
  tokens: ColorTokens;
  colorScheme: ResolvedAppearance;
  streaming: boolean;
  reply?: ReturnType<typeof replyMentions>;
}) {
  const mentionLink = useContext(MessageMentionsContext);
  const userMentions = useContext(UserMentionsContext);
  const openPage = useContext(OpenPageContext);
  const textColor = received ? tokens.foreground : tokens.chatUserForeground;
  const markdown = useContext(UserMarkdownContext);
  // Links stay the bubble's text colour (underlined): link blue is too faint on chatUser.
  return role === "user" ? (
    <LinkifiedText
      parts={markdown?.parts(text)}
      color={textColor}
      linkColor={textColor}
      palette={tokens}
      renderText={
        userMentions
          ? (run) =>
              splitMentionText(run, userMentions.targets).map((part, index) =>
                part.target ? (
                  <UserMention
                    key={index}
                    target={part.target}
                    label={part.text.slice(1)}
                    color={textColor}
                    backgroundColor={tokens.glassStroke}
                    onOpenBot={userMentions.onOpenBot}
                  />
                ) : (
                  part.text
                ),
              )
          : undefined
      }
      onOpenPage={openPage}
    >
      {text}
    </LinkifiedText>
  ) : (
    <ChatMarkdown
      palette={tokens}
      colorScheme={colorScheme}
      streaming={streaming}
      mentionLink={reply ? (id) => reply.mentionLink(id) ?? mentionLink?.(id) : mentionLink}
      onOpenPage={openPage}
    >
      {reply?.markdown ?? text}
    </ChatMarkdown>
  );
}
