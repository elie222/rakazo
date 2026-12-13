/** The composer key for a chat: one bot's chat or a group's. */
export function composerDraftKey(target: { botId: string } | { groupId: string }): string {
  return "botId" in target ? `bot:${target.botId}` : `group:${target.groupId}`;
}

/** Where a chat's unsent words wait: the chat key narrowed to the thread on screen. */
export function chatThreadKey(chatKey: string, threadId: string | undefined): string {
  return threadId ? `${chatKey}:${threadId}` : chatKey;
}

/**
 * The thread a bot chat shows the viewer: the open snapshot once it is this bot's, else the
 * bot's own. A bot that switches between shared and private chats changes it.
 */
export function shownBotThreadId(
  botId: string | undefined,
  snapshot: { botId?: string | null; threadId: string } | null | undefined,
  botThreadId: string | undefined,
): string | undefined {
  if (!botId) return undefined;
  return snapshot?.botId === botId ? snapshot.threadId : botThreadId;
}

/**
 * The pre-private-chats key (`bot:<botId>`) for a thread-qualified bot draft key
 * (`bot:<botId>:<threadId>`), or null for group keys and unqualified keys.
 */
export function legacyBotDraftKey(threadKey: string): string | null {
  if (!threadKey.startsWith("bot:")) return null;
  const secondColon = threadKey.indexOf(":", 4);
  if (secondColon <= 4 || secondColon === threadKey.length - 1) return null;
  return threadKey.slice(0, secondColon);
}

export type ComposerOffer = string | { text: string; slot: string };

export const composerOfferText = (offer: ComposerOffer) =>
  typeof offer === "string" ? offer : offer.text;

export function offeredDraft(
  current: string,
  offer: ComposerOffer,
  slots: Map<string, string>,
): string {
  const text = composerOfferText(offer);
  const previous = typeof offer === "string" ? undefined : slots.get(offer.slot);
  if (typeof offer !== "string") slots.set(offer.slot, text);
  if (previous && current.includes(previous)) return current.replace(previous, () => text);
  return current.trim() ? `${current.trimEnd()} ${text}` : text;
}
