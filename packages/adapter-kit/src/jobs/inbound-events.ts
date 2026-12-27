import type { BackgroundJob, BackgroundJobPayloads } from "../background-jobs.js";

export function routineEventCheckJobKey(key: string): string {
  return `routine_event.check:${key}`;
}

export function routineEventCheckJob(
  payload: BackgroundJobPayloads["routine_event.check"],
  availableAt: Date,
): BackgroundJob {
  return {
    name: "routine_event.check",
    payload,
    availableAt,
    replaceKey: routineEventCheckJobKey(payload.key),
    maxAttempts: 5,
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
