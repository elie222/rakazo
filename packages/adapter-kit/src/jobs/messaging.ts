import type { BackgroundJob, BackgroundJobPayloads } from "../background-jobs.js";

export function messagingSendJobKey(outboundId: string): string {
  return `messaging.send:${outboundId}`;
}

/** Tries of one outgoing chat message's backup job before the message is declared lost. */
export const MESSAGING_SEND_MAX_ATTEMPTS = 5;

/**
 * Backup for one outgoing chat message, due once the send that recorded it has had its time.
 * A clean failure moves it up; the job's retries carry on from there.
 */
export function messagingSendJob(outboundId: string, availableAt: Date): BackgroundJob {
  return {
    name: "messaging.send",
    payload: { outboundId },
    availableAt,
    replaceKey: messagingSendJobKey(outboundId),
    maxAttempts: MESSAGING_SEND_MAX_ATTEMPTS,
  };
}

export function messagingInboundSettleJobKey(provider: string, handle: string): string {
  return `messaging.inbound_settle:${JSON.stringify([provider, handle])}`;
}

/**
 * Tries of one direct message's backup settle. Its work is a few keyed writes, so a handful rides
 * out a brief outage, and a job that cannot settle is given up within minutes, not days.
 */
export const MESSAGING_INBOUND_SETTLE_MAX_ATTEMPTS = 5;

/** The queue one sender's direct-message settles share, so their jobs run one at a time. */
export function messagingInboundSettleQueue(identityId: string): string {
  return `messaging.inbound:${identityId}`;
}

/**
 * Backup for settling one direct message whose files download after its webhook was answered.
 * One sender's jobs share a queue, so after a restart they still settle in the order they came.
 */
export function messagingInboundSettleJob(
  payload: BackgroundJobPayloads["messaging.inbound_settle"],
  availableAt: Date,
): BackgroundJob {
  return {
    name: "messaging.inbound_settle",
    payload,
    availableAt,
    replaceKey: messagingInboundSettleJobKey(payload.provider, payload.handle),
    queueName: messagingInboundSettleQueue(payload.identityId),
    maxAttempts: MESSAGING_INBOUND_SETTLE_MAX_ATTEMPTS,
  };
}

export function messagingReplyJobKey(runId: string): string {
  return `messaging.reply:${runId}`;
}

export function messagingReplyJob(runId: string, availableAt?: Date): BackgroundJob {
  return {
    name: "messaging.reply",
    payload: { runId },
    replaceKey: messagingReplyJobKey(runId),
    ...(availableAt ? { availableAt } : {}),
  };
}

export function teamChatEngageJobKey(externalMessageId: string): string {
  return `team_chat.engage:${externalMessageId}`;
}

/** Backup for answering an inbound team-chat message, or the end of its routine routing. */
export function teamChatEngageJob(externalMessageId: string, availableAt: Date): BackgroundJob {
  return {
    name: "team_chat.engage",
    payload: { externalMessageId },
    availableAt,
    replaceKey: teamChatEngageJobKey(externalMessageId),
  };
}

/**
 * One conversation's ambient decision, due once it has been quiet. Each new message moves it
 * later, and the queue keeps two decisions for one conversation from running at once.
 */
export function teamChatAmbientJob(conversationId: string, availableAt: Date): BackgroundJob {
  return {
    name: "team_chat.ambient",
    payload: { conversationId },
    availableAt,
    replaceKey: `team_chat.ambient:${conversationId}`,
    queueName: `team_chat.ambient:${conversationId}`,
  };
}
