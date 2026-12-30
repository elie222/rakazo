import type { ReplyQuote, ThreadMessage } from "@rakazo/contracts";
import type { SendState } from "@rakazo/core";
import {
  isPendingSendMessage,
  newestMessageSeq,
  transitionSend,
  unmatchedSends,
} from "@rakazo/core";

/** A text send shown in its chat before its stored message arrives. */
export type PendingSend = SendState & {
  /** The bot or group id the send went to. */
  threadKey: string;
  /** The bot's chat it was sent in, so a bot that moves this person shows it in that chat only. */
  threadId?: string;
  clientNonce: string;
  text: string;
  externalChat?: true;
  /** The chat's newest message seq when the send began. */
  afterSeq: number;
  replyToMessageId?: string;
  replyQuote?: string;
  replyQuotes?: ReplyQuote[];
};

// The first stored message in an empty chat has seq 0.
export function sendBaseline(messages: readonly ThreadMessage[]) {
  return newestMessageSeq(messages.filter((message) => !isPendingSendMessage(message))) ?? -1;
}

export function settlePendingSends(
  sends: PendingSend[],
  clientNonce: string,
  acceptedSeq?: number,
): PendingSend[] {
  return sends.flatMap((pending) => {
    if (pending.clientNonce !== clientNonce) return [pending];
    if (pending.state === "accepted") return [pending];
    if (acceptedSeq === undefined) return [];
    const next = transitionSend(pending, { type: "accept", seq: acceptedSeq });
    return next.state === "accepted" ? [{ ...pending, ...next }] : [];
  });
}

/** The chat's messages with its pending sends shown last, each until its stored message arrives. */
export function withPendingSends(
  messages: ThreadMessage[],
  pending: readonly PendingSend[],
  threadKey: string | undefined,
  threadId: string | undefined,
  meId: string | undefined,
): ThreadMessage[] {
  const inChat = pending.filter(
    (send) => send.threadKey === threadKey && (!send.threadId || send.threadId === threadId),
  );
  if (!inChat.length || !threadId) return messages;
  const unmatched = unmatchedSends(messages, inChat, meId, (send) => send.text);
  if (!unmatched.length) return messages;
  let seq = sendBaseline(messages);
  const createdAt = new Date().toISOString();
  return [
    ...messages,
    ...unmatched.map((send) => ({
      id: `pending:${send.clientNonce}`,
      threadId,
      seq: ++seq,
      role: "user" as const,
      blocks: send.text ? [{ kind: "text" as const, text: send.text }] : [],
      ...(send.externalChat ? { externalChat: true as const } : {}),
      ...(send.replyToMessageId ? { replyToMessageId: send.replyToMessageId } : {}),
      ...(send.replyQuote ? { replyQuote: send.replyQuote } : {}),
      ...(send.replyQuotes?.length ? { replyQuotes: send.replyQuotes } : {}),
      createdAt,
    })),
  ];
}

/**
 * Pending sends without those the chat has caught up with: once it holds a message at or past a
 * send's stored seq, the stored message is in it or in older history it has not loaded.
 */
export function withoutDeliveredSends(
  pending: PendingSend[],
  messages: readonly ThreadMessage[],
  threadKey: string | undefined,
) {
  const newest = sendBaseline(messages);
  const threadId = messages[0]?.threadId;
  const next = pending.filter(
    (send) =>
      send.threadKey !== threadKey ||
      (send.threadId !== undefined && send.threadId !== threadId) ||
      send.acceptedSeq === undefined ||
      newest < send.acceptedSeq,
  );
  return next.length === pending.length ? pending : next;
}
