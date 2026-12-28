/** Serializes a bot's notification writes with a change of who sees its chats. */
export function botSettingsLock(botId: string): string {
  return `bot-settings:${botId}`;
}
