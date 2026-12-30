export const CHAT_NOTIFICATION_LEVELS = ["all", "mentions", "none"] as const;
export type ChatNotificationLevel = (typeof CHAT_NOTIFICATION_LEVELS)[number];

export const DEFAULT_CHAT_NOTIFICATION_LEVEL: ChatNotificationLevel = "all";

export interface ShouldNotifyChatMessageInput {
  level: ChatNotificationLevel;
  /** Never notify a user about their own message. */
  isSelf: boolean;
  /** Whether the message explicitly mentions this user or targets them directly. */
  isMentioned: boolean;
  /** Whether this message is a direct reply to a message authored by this user. */
  isReplyToUser: boolean;
  /** Whether this is a 1:1 direct chat (vs a multi-member or group channel). */
  isDirectChat: boolean;
}

/**
 * Parse a persisted chat notification level, defaulting to `"all"` when unset.
 * Throws if an unknown value is provided.
 */
export function parseChatNotificationLevel(raw: string | null | undefined): ChatNotificationLevel {
  if (raw == null || raw.trim() === "") return DEFAULT_CHAT_NOTIFICATION_LEVEL;
  const normalized = raw.trim().toLowerCase();
  if ((CHAT_NOTIFICATION_LEVELS as readonly string[]).includes(normalized)) {
    return normalized as ChatNotificationLevel;
  }
  throw new Error(`Invalid chat notification level: ${raw}`);
}

/**
 * Decide whether a chat message should notify a member given their per-chat level.
 */
export function shouldNotifyChatMessage(input: ShouldNotifyChatMessageInput): boolean {
  if (input.isSelf) return false;
  switch (input.level) {
    case "none":
      return false;
    case "all":
      return true;
    case "mentions":
      return input.isMentioned || input.isReplyToUser || input.isDirectChat;
  }
}
