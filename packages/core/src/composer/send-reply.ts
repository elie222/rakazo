import type { ReplyQuoteInput, ThreadMessage } from "@rakazo/contracts";
import { messageTextFits } from "@rakazo/contracts";
import { replyTextWithComments } from "../messages/message-replies.js";
import { isRunningHelperCard } from "../runs/run-state.js";

export function sendDestination(
  botId: string | undefined,
  groupId: string | undefined,
  rerouteGroupId: string | null,
) {
  const reroutedToGroup = Boolean(rerouteGroupId && rerouteGroupId !== groupId);
  return {
    reroutedToGroup,
    groupTarget: rerouteGroupId ?? groupId,
    botTarget: reroutedToGroup ? undefined : botId,
  };
}

export function prepareSendReply(input: {
  text: string;
  reroutedToGroup: boolean;
  pageCardId?: string;
  chainReplyId?: string;
  target?: Pick<ThreadMessage, "id" | "blocks"> | null;
  quotes: readonly { message: { id: string }; text: string; comment?: string }[];
}) {
  const { reroutedToGroup, pageCardId, target } = input;
  const sentQuotes: ReplyQuoteInput[] =
    reroutedToGroup || pageCardId
      ? []
      : input.quotes.map(({ message, text, comment }) => ({
          messageId: message.id,
          text,
          ...(comment?.trim() ? { comment: comment.trim() } : {}),
        }));
  const direct = !reroutedToGroup && !sentQuotes.length;
  const pendingText = replyTextWithComments(
    sentQuotes.map((quote) => quote.comment),
    input.text,
  );
  return {
    sentQuotes,
    pendingText,
    fits: messageTextFits(pendingText),
    reply: {
      replyToMessageId: direct ? (pageCardId ?? target?.id ?? input.chainReplyId) : undefined,
      helperReply:
        direct && !pageCardId && isRunningHelperCard(target) ? (true as const) : undefined,
      fromPage: direct && pageCardId ? (true as const) : undefined,
    },
  };
}
