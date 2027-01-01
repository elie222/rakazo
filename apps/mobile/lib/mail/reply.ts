type ReplyTarget = { address: string; inReplyToMessageId: string | undefined };

export type ReplyDraft = { text: string; target?: ReplyTarget };

// A started reply keeps who it answers, so mail arriving mid-typing cannot redirect Send.
export function typeReply(draft: ReplyDraft, text: string, newest: ReplyTarget): ReplyDraft {
  return { text, target: text ? (draft.target ?? newest) : undefined };
}

export function afterReplySent(current: { text: string }, sent: { text: string }) {
  return current === sent ? { text: "" } : current;
}
