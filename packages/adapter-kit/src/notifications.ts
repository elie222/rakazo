import type { ChatAlert } from "@rakazo/contracts";

export interface NotificationMessage {
  /**
   * Verified sender metadata. `avatar` is a bounded thumbnail at most 96px, base64 encoded;
   * `avatarLarge` is the same drawing at up to 120px for devices that draw the sender larger
   * than Android's 96px limit, when one fits the payload budget.
   */
  sender?: { botId: string; name: string; avatar?: string; avatarLarge?: string };
  /** Resolves to the start of a successful live broadcast, or null if push must cover it. */
  alertPublishedAt?: Promise<Date | null>;
  /** Checked only for registered phones, before validating their sessions. */
  skipPhonePush?: () => Promise<boolean>;
  kind: ChatAlert["kind"];
  title: string;
  body: string;
  botId: string;
  threadId: string;
  /** Saved message whose preview this notification shows, when there is one. */
  messageId?: string;
  /** The finished run, so a device that also polls for finished work does not alert twice. */
  runId?: string;
  /** Group chat that owns threadId, so a tap does not open the bot's direct thread. */
  groupId?: string;
  /** The team-chat page where the recipient can answer a question. */
  externalConversationId?: string;
  /** Unread chats to show on the app icon, when the sender knows them. */
  badge?: number;
  /** False for a reminder that is ordinary news: muting the chat hides it. */
  attention?: boolean;
}

/** A product-authored transactional email, independent of its delivery vendor. */
export interface TransactionalEmail {
  to: string | string[];
  /** Sends as this address, such as a bot's own, instead of the provider's configured one. */
  from?: string;
  cc?: string[];
  /** Where replies go, instead of the provider's configured reply-to address. */
  replyTo?: string;
  subject: string;
  text: string;
  html?: string;
  headers?: Record<string, string>;
}

export type IncomingCallNotification = {
  callId: string;
  botId: string;
  botName: string;
  expiresAt: string;
  spaceId?: string;
  /** Stops a ring that is still going on Android devices for a call settled elsewhere. */
  ended?: true;
};
