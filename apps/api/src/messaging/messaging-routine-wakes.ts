import type { MessagingInboundMessage } from "@rakazo/adapter-kit";
import { sanitizeMessagingLabel } from "@rakazo/core";

export { teamChatSenderCanWakeMessageRoutines, wakeMessageRoutines } from "@rakazo/adapters";

/** The sender's cleaned display name, or null when the app reported none worth showing. */
export function senderName(event: MessagingInboundMessage): string | null {
  return event.fromLabel ? sanitizeMessagingLabel(event.fromLabel) || null : null;
}
