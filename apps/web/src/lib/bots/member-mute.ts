/**
 * The member's own mute of a chat. A bot's shared switch decides until they choose, which is the
 * default the server applies; a group is muted only when they chose it.
 */
export function memberMuted(chat: { muted?: boolean | null; notifyOnFinish?: boolean }): boolean {
  if (chat.muted !== undefined && chat.muted !== null) return chat.muted;
  return !(chat.notifyOnFinish ?? true);
}
