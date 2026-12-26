import type { JobPublisher, MessagingInboundMessage } from "@rakazo/adapter-kit";
import { teamChatEngageJobKey } from "@rakazo/adapter-kit";
import type { RoutineBatch } from "@rakazo/adapters";
import {
  messagingWakeIdempotencyKey,
  startRoutinesForEvent,
  storedRoutinesStartedBy,
} from "@rakazo/adapters";
import type { EventFieldValue, RoutineEvent } from "@rakazo/core";
import { messageBlockForArtifact, sanitizeMessagingLabel } from "@rakazo/core";
import type { Prisma, ProvisionedMessagingIdentity } from "@rakazo/db";
import { accountDeactivated, SendClaimLostError } from "@rakazo/db";
import { deliverWebhookEvent, findInboundRoutines } from "../webhooks/webhook-inbound.js";
import { formatMessagingEventPrompt } from "./inbound-delivery.prompt.js";
import type { MessagingInboundDeps, StoredAttachment } from "./messaging-inbound.js";

/**
 * A chat message as a routine's condition reads it, with the fields `ROUTINE_EVENT_FIELDS.chat`
 * names: the sender by their id, never their display name, which anyone can take, and the channel
 * when it has a name.
 */
function messageRoutineEvent(event: MessagingInboundMessage, said: string[]): RoutineEvent {
  const fields: Record<string, EventFieldValue | EventFieldValue[]> = {
    from: event.from,
    ...(event.channelName ? { channel: event.channelName } : {}),
  };
  return {
    text: [event.content, ...said].join("\n"),
    field: (name) => (Object.hasOwn(fields, name) ? fields[name] : undefined),
  };
}

/** Wake provider-neutral message routines through the same approval boundary as webhooks. */
export async function wakeMessageRoutines(
  deps: Pick<MessagingInboundDeps, "prisma" | "events" | "eventJudge"> & {
    jobs: Pick<JobPublisher, "enqueue" | "enqueueIn" | "cancelIn">;
  },
  target: Pick<ProvisionedMessagingIdentity, "spaceId" | "userId" | "botId" | "threadId">,
  event: MessagingInboundMessage,
  options?: {
    /** Wake clientNonce prefix; must match TeamChatBridge.providerId when event.provider differs. */
    deliveryProvider?: string;
    artifacts?: StoredAttachment[];
    unavailable?: string[];
    /**
     * TeamChat external message id. The wake claims the deferred message in the
     * transaction that starts its run, so the agent can never also answer it.
     * Returns true when the agent already had it.
     */
    externalMessageId?: string;
  },
): Promise<boolean> {
  const inboundTarget = {
    bot: { id: target.botId, spaceId: target.spaceId, userId: target.userId },
    threadId: target.threadId,
  };
  // A message no routine asks for gets the bot's normal reply, as when it has no routine. What
  // was said in a voice message counts as its text.
  const said = options?.artifacts?.map((artifact) => artifact.transcript ?? "") ?? [];
  const matching = async () =>
    storedRoutinesStartedBy(
      await findInboundRoutines(deps.prisma, inboundTarget, { messageProvider: event.provider }),
      "chat",
      messageRoutineEvent(event, said),
    );
  const matched = await matching();
  if (matched.length === 0) return false;

  const payload = {
    provider: event.provider,
    kind: event.isDirect ? "direct" : "channel",
    handle: event.handle,
    from: event.from,
    fromLabel: event.fromLabel,
    channelName: event.channelName,
    content: event.content,
    mediaUrl: event.mediaUrl,
    ...(options?.unavailable?.length ? { unavailable: options.unavailable } : {}),
    ...(event.attachments?.length
      ? {
          files: event.attachments.map(({ name, mimeType, size }) => ({
            name,
            mimeType,
            size,
          })),
        }
      : {}),
    ...(options?.artifacts?.some((artifact) => artifact.transcript)
      ? {
          voiceTranscripts: options.artifacts
            .filter((artifact) => artifact.transcript)
            .map((artifact) => ({ name: artifact.name, transcript: artifact.transcript })),
        }
      : {}),
  };
  // Claimed by the first delivery that starts a run; one after it finds the message taken by us.
  let unclaimed = options?.externalMessageId;
  const start = async (batch: RoutineBatch<(typeof matched)[number]>) => {
    const externalMessageId = unclaimed;
    await deliverWebhookEvent(
      { events: deps.events, jobs: deps.jobs, prisma: deps.prisma },
      {
        ...inboundTarget,
        memberUserId: target.userId,
      },
      {
        ...batch,
        prompt: formatMessagingEventPrompt(event.provider, payload),
        attachmentBlocks: options?.artifacts?.map(messageBlockForArtifact),
        source: "messaging",
        // TeamChat channel wakes may share a live thread with an active chat run.
        allowParallelRun: true,
        ...(externalMessageId
          ? {
              claim: async (tx: Prisma.TransactionClient) => {
                const claimed = await tx.externalMessage.updateMany({
                  where: { id: externalMessageId, status: "deferred", kind: event.kind },
                  data: { status: "ignored", engagementReason: "message_routine_wake" },
                });
                if (claimed.count !== 1) return false;
                await deps.jobs.cancelIn(tx, teamChatEngageJobKey(externalMessageId));
                return true;
              },
            }
          : {}),
      },
    );
    unclaimed = undefined;
  };
  try {
    const { started } = await startRoutinesForEvent(deps, {
      bot: inboundTarget.bot,
      event: {
        source: "messaging",
        key: messagingWakeIdempotencyKey(options?.deliveryProvider ?? event.provider, event.handle),
        payload,
      },
      routines: { matched, again: matching, max: Number.POSITIVE_INFINITY },
      start,
    });
    return started.length > 0;
  } catch (error) {
    if (error instanceof SendClaimLostError) return true;
    throw error;
  }
}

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
