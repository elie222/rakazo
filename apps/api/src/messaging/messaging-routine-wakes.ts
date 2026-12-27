import type { MessagingInboundMessage } from "@rakazo/adapter-kit";
import { sanitizeMessagingLabel } from "@rakazo/core";
import { accountDeactivated } from "@rakazo/db";
import type { MessagingInboundDeps } from "./messaging-inbound.js";

export { wakeMessageRoutines } from "@rakazo/adapters";

/**
 * TeamChat engagement can still receive the message, but unattended
 * message-routine wakes reuse the personal-line approval boundary:
 * linked identity for DMs; approved channel member when we have membership
 * state; otherwise a linked identity so public-channel strangers cannot start
 * active routines.
 */
export async function teamChatSenderCanWakeMessageRoutines(
  deps: Pick<MessagingInboundDeps, "prisma">,
  event: MessagingInboundMessage,
): Promise<boolean> {
  if (event.senderIsBot) return false;

  const linkedIdentity = await deps.prisma.messagingIdentity.findUnique({
    where: { provider_address: { provider: event.provider, address: event.from } },
    select: { id: true, userId: true },
  });
  // A deactivated person counts as unlinked: like anyone in the workspace, never as themselves.
  if (linkedIdentity && (await accountDeactivated(deps.prisma, linkedIdentity.userId)))
    return false;

  if (event.isDirect) return Boolean(linkedIdentity);

  const channel = await deps.prisma.messagingChannel.findUnique({
    where: { threadId: event.threadId },
    select: { id: true },
  });
  if (channel) {
    const member = await deps.prisma.messagingChannelMember.findUnique({
      where: { channelId_address: { channelId: channel.id, address: event.from } },
      select: { status: true },
    });
    return member?.status === "approved";
  }

  // Pure TeamChat workspace rooms have no personal membership ledger.
  // Still require a linked sender before waking message routines.
  return Boolean(linkedIdentity);
}

/** The sender's cleaned display name, or null when the app reported none worth showing. */
export function senderName(event: MessagingInboundMessage): string | null {
  return event.fromLabel ? sanitizeMessagingLabel(event.fromLabel) || null : null;
}
