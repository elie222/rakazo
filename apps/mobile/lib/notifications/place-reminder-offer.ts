// Kept apart from the reminder flow so message rows can check it without loading notifications.
/** A reminder reopens a chat by bot or group, which would miss a side chat's messages. */
export function canOfferPlaceReminder(chat: {
  readOnly: boolean;
  sideChat?: boolean;
  botId?: string;
  groupId?: string;
}) {
  return !chat.readOnly && !chat.sideChat && Boolean(chat.groupId || chat.botId);
}
