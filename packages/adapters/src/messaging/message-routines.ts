import type { JobPublisher, MessagingInboundMessage } from "@rakazo/adapter-kit";
import { teamChatEngageJobKey } from "@rakazo/adapter-kit";
import type { EventFieldValue, RoutineEvent } from "@rakazo/core";
import { messageBlockForArtifact } from "@rakazo/core";
import type { Prisma, PrismaClient, ProvisionedMessagingIdentity } from "@rakazo/db";
import { SendClaimLostError } from "@rakazo/db";
import type { RoutineEventJudge } from "../routines/routine-event-check.js";
import { startRoutinesForEvent } from "../routines/routine-event-check.js";
import { storedRoutinesStartedBy } from "../routines/routine-triggers.js";
import {
  inboundDeliveryClientNonce,
  messagingWakeIdempotencyKey,
} from "../webhooks/inbound-delivery.js";
import { formatMessagingEventPrompt } from "../webhooks/inbound-delivery.prompt.js";
import type { InboundDeliveryEvents } from "../webhooks/inbound-routines.js";
import { deliverWebhookEvent, findInboundRoutines } from "../webhooks/inbound-routines.js";

/** A chat message as its routines read it, the same from its webhook and from its backup job. */
export type RoutineMessage = Pick<
  MessagingInboundMessage,
  | "provider"
  | "handle"
  | "isDirect"
  | "kind"
  | "from"
  | "fromLabel"
  | "channelName"
  | "content"
  | "mediaUrl"
> & { attachments?: ReadonlyArray<{ name: string; mimeType: string; size?: number }> };

/** The parts of a message its routines read, as plain data a backup job can hold. */
export function routineMessage(event: RoutineMessage): RoutineMessage {
  const { provider, handle, isDirect, kind, from, fromLabel, channelName, content, mediaUrl } =
    event;
  return {
    provider,
    handle,
    isDirect,
    kind,
    from,
    fromLabel,
    channelName,
    content,
    mediaUrl,
    ...(event.attachments
      ? {
          attachments: event.attachments.map(({ name, mimeType, size }) => ({
            name,
            mimeType,
            size,
          })),
        }
      : {}),
  };
}

export type MessageTarget = Pick<
  ProvisionedMessagingIdentity,
  "spaceId" | "userId" | "botId" | "threadId"
>;

/** A file kept from a message, with its words when it was a voice note. */
type MessageFile = Parameters<typeof messageBlockForArtifact>[0] & { transcript?: string };

/**
 * A chat message as a routine's condition reads it, with the fields `ROUTINE_EVENT_FIELDS.chat`
 * names: the sender by their id, never their display name, which anyone can take, and the channel
 * when it has a name.
 */
function messageRoutineEvent(event: RoutineMessage, said: string[]): RoutineEvent {
  const fields: Record<string, EventFieldValue | EventFieldValue[]> = {
    from: event.from,
    ...(event.channelName ? { channel: event.channelName } : {}),
  };
  return {
    text: [event.content, ...said].join("\n"),
    field: (name) => (Object.hasOwn(fields, name) ? fields[name] : undefined),
  };
}

const inboundTarget = ({ botId, spaceId, userId, threadId }: MessageTarget) => ({
  bot: { id: botId, spaceId, userId },
  threadId,
});

/** The routines that ask for this message; what was said in a voice note counts as its text. */
export async function messageRoutines(
  prisma: PrismaClient,
  target: MessageTarget,
  event: RoutineMessage,
  said: string[] = [],
) {
  return storedRoutinesStartedBy(
    await findInboundRoutines(prisma, inboundTarget(target), {
      kind: "chat",
      provider: event.provider,
    }),
    "chat",
    messageRoutineEvent(event, said),
  );
}

export type MessageRoutines = Awaited<ReturnType<typeof messageRoutines>>;

/** Whether the bot's chat holds a message under one of these nonces, read by a send's claim. */
async function landed(
  tx: Pick<Prisma.TransactionClient, "message">,
  { botId, userId }: MessageTarget,
  nonces: string[],
): Promise<boolean> {
  const message = await tx.message.findFirst({
    where: {
      clientNonce: { in: nonces },
      thread: { OR: [{ botId }, { memberBotId: botId, memberUserId: userId }] },
    },
    select: { id: true },
  });
  return message !== null;
}

/** Whether routines already took the message, so the bot must not answer it as well. */
export function routinesTookMessage(
  tx: Pick<Prisma.TransactionClient, "message">,
  target: MessageTarget,
  { provider, handle }: Pick<RoutineMessage, "provider" | "handle">,
): Promise<boolean> {
  return landed(tx, target, [
    inboundDeliveryClientNonce(
      "messaging",
      target.botId,
      messagingWakeIdempotencyKey(provider, handle),
    ),
  ]);
}

/**
 * Wake provider-neutral message routines through the same approval boundary as webhooks. A message
 * goes either to its routines or to the bot: each side claims it in the transaction that starts its
 * run. Returns whether it is taken; one no routine asks for gets the bot's normal reply, as when it
 * has no routine.
 */
export async function wakeMessageRoutines(
  deps: {
    prisma: PrismaClient;
    events: InboundDeliveryEvents;
    jobs: Pick<JobPublisher, "enqueue" | "enqueueIn" | "cancelIn">;
    eventJudge?: RoutineEventJudge;
  },
  target: MessageTarget,
  event: RoutineMessage,
  options?: {
    /** Wake clientNonce prefix; must match TeamChatBridge.providerId when event.provider differs. */
    deliveryProvider?: string;
    artifacts?: MessageFile[];
    unavailable?: string[];
    /** TeamChat external message id: the wake claims the deferred message. */
    externalMessageId?: string;
    /** The routines that ask for the message, when the caller looked them up already. */
    matched?: MessageRoutines;
    /** Whether the message may start anything, read before its routines and again after a check. */
    mayStart?: () => Promise<boolean>;
    /** The nonces the bot's own turn for the message is stored under, where no row holds it. */
    replyNonces?: string[];
  },
): Promise<boolean> {
  const said = options?.artifacts?.map((artifact) => artifact.transcript ?? "") ?? [];
  const matching = async () =>
    (await options?.mayStart?.()) === false
      ? []
      : messageRoutines(deps.prisma, target, event, said);
  const matched = options?.matched ?? (await matching());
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
  const { externalMessageId, replyNonces } = options ?? {};
  const claim = externalMessageId
    ? async (tx: Prisma.TransactionClient) => {
        const claimed = await tx.externalMessage.updateMany({
          where: { id: externalMessageId, status: "deferred", kind: event.kind },
          data: { status: "ignored", engagementReason: "message_routine_wake" },
        });
        if (claimed.count !== 1) return false;
        await deps.jobs.cancelIn(tx, teamChatEngageJobKey(externalMessageId));
        return true;
      }
    : // Two deliveries of a message always choose the same side, unless a check chooses it.
      replyNonces && matched.some(({ description }) => description)
      ? async (tx: Prisma.TransactionClient) => !(await landed(tx, target, replyNonces))
      : undefined;
  const idempotencyKey = messagingWakeIdempotencyKey(
    options?.deliveryProvider ?? event.provider,
    event.handle,
  );
  try {
    const { started } = await startRoutinesForEvent(deps, {
      bot: inboundTarget(target).bot,
      event: { source: "messaging", key: idempotencyKey, payload },
      routines: { matched, again: matching, max: Number.POSITIVE_INFINITY },
      start: (batch) =>
        deliverWebhookEvent(
          deps,
          { ...inboundTarget(target), memberUserId: target.userId },
          {
            ...batch,
            prompt: formatMessagingEventPrompt(event.provider, payload),
            attachmentBlocks: options?.artifacts?.map(messageBlockForArtifact),
            source: "messaging",
            idempotencyKey,
            // TeamChat channel wakes may share a live thread with an active chat run.
            allowParallelRun: true,
            ...(claim ? { claim } : {}),
          },
        ),
    });
    return started !== undefined;
  } catch (error) {
    if (error instanceof SendClaimLostError) return true;
    throw error;
  }
}
