/**
 * The member's own mute of a chat. A bot's shared switch decides until they choose, which is the
 * default the server applies; a group is muted only when they chose it.
 */
// compat-shim(after v0.26.0): a server that predates `muted` only sends the shared switch.
export function memberMuted(chat: { muted?: boolean | null; notifyOnFinish?: boolean }): boolean {
  if (chat.muted !== undefined && chat.muted !== null) return chat.muted;
  return !(chat.notifyOnFinish ?? true);
}
