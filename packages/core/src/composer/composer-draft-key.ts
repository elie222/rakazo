/** The composer key for a chat: one bot's chat or a group's. */
export function composerDraftKey(target: { botId: string } | { groupId: string }): string {
  return "botId" in target ? `bot:${target.botId}` : `group:${target.groupId}`;
}

/** Where a chat's unsent words wait: the chat key narrowed to the thread on screen. */
export function chatThreadKey(chatKey: string, threadId: string | undefined): string {
  return threadId ? `${chatKey}:${threadId}` : chatKey;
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
