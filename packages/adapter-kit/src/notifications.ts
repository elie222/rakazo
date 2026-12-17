import type { ChatAlert } from "@rakazo/contracts";
import type { BackgroundJob, BackgroundJobPayloads } from "./background-jobs.js";

export interface NotificationMessage {
  /**
   * Verified sender metadata. `avatar` is a bounded thumbnail at most 96px, base64 encoded;
   * `avatarLarge` is the same drawing at up to 120px for devices that draw the sender larger
   * than Android's 96px limit, when one fits the payload budget.
   */
  sender?: { botId: string; name: string; avatar?: string; avatarLarge?: string };
  /** Resolves to the start of a successful live broadcast, or null if push must cover it. */
  alertPublishedAt?: Promise<Date | null>;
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

/** One held push per chat and person: a newer reply replaces the one still waiting. */
export function chatPushJobKey(threadId: string, userId: string): string {
  return `push.chat:${threadId}:${userId}`;
}

export function chatPushJob(
  payload: BackgroundJobPayloads["push.chat"],
  availableAt: Date,
): BackgroundJob {
  return {
    name: "push.chat",
    payload,
    availableAt,
    replaceKey: chatPushJobKey(payload.threadId, payload.userId),
    maxAttempts: 3,
  };
}
