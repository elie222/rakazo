export type ThreadReplyCandidate = {
  id: string;
  role: string;
  blocks: readonly { kind: string }[];
};

const NON_REPLY_BLOCK_KINDS = new Set([
  "bot_message_sent",
  "bot_message_received",
  "handoff",
  "channel_message",
  "routine_event",
  "meta",
]);

/**
 * Find the newest settled bot reply suitable for a quick thumbs-up reaction button.
 * Skips streaming progress placeholders and non-reply receipt/event rows.
 */
export function latestBotReplyMessageId(messages: readonly ThreadReplyCandidate[]): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role !== "bot") continue;
    if (message.id.startsWith("progress:")) continue;
    if (message.blocks.length === 0) continue;
    if (message.blocks.every((block) => NON_REPLY_BLOCK_KINDS.has(block.kind))) continue;
    return message.id;
  }
  return null;
}

/**
 * Whether a message should display the one-tap quick reaction button.
 */
export function shouldShowQuickReactionButton(input: {
  messageId: string;
  latestReplyId: string | null;
  readOnly?: boolean;
  selecting?: boolean;
}): boolean {
  if (input.readOnly || input.selecting) return false;
  return input.latestReplyId !== null && input.messageId === input.latestReplyId;
}
