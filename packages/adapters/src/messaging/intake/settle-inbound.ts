import type { BackgroundJobPayloads, JobPublisher, JobQueueOrder } from "@rakazo/adapter-kit";
import { messagingInboundSettleJobKey, messagingInboundSettleQueue } from "@rakazo/adapter-kit";
import {
  ARTIFACT_NAME_MAX_LENGTH,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MAX_COUNT,
  isAllowedAttachmentMimeType,
} from "@rakazo/contracts";
import {
  inferAttachmentMimeType,
  messageBlockForArtifact,
  promptTextForAttachments,
  sanitizeMessagingLabel,
} from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  accountDeactivated,
  Prisma,
  SendClaimLostError,
  SpaceDeletionInProgressError,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { RoutineEventJudge } from "../../routines/routine-event-check.js";
import { openJobText, sealJobText } from "../../runs/wakeups/job-text.js";
import { wakeRun } from "../../runs/wakeups/wake-run.js";
import {
  isLinkedChat,
  linkedChatThread,
  OwnerChatMovedError,
} from "../../threads/linked-chat-thread.js";
import {
  inboundDeliveryClientNonce,
  messagingWakeIdempotencyKey,
} from "../../webhooks/inbound-delivery.js";
import { routinesTookMessage, wakeMessageRoutines } from "../message-routines.js";
import type { MessagingDelivery } from "../messaging-delivery.js";
import type { OutboundRow } from "../messaging-outbound-queue.js";
import { messagingMessageClientNonce, messagingMessageReplayNonces } from "./message-nonce.js";

/** The stored artifact of one file of an inbound chat-app message, by its place in the message. */
export function messagingAttachmentClientNonce(
  provider: string,
  handle: string,
  index: number,
): string {
  return `messaging-attachment:${provider}:${handle}:${index}`;
}

/**
 * The line that stands in a message for a file the bot never got, saying why when the path knows.
 * The sender chose the name, so it is sanitized before it can reach a prompt.
 */
export function unavailableFileLine(name: string, reason?: string): string {
  return `[file: ${sanitizeMessagingLabel(name)} (unavailable${reason ? `: ${reason}` : ""})]`;
}

/**
 * The type an inbound file is kept as: the type its chat app reported, without parameters (a
 * voice note's "audio/ogg; codecs=opus"), or the one its name implies.
 */
export function inboundAttachmentMimeType(name: string, reportedType: string): string {
  const base = reportedType.split(";")[0]?.trim().toLowerCase() || reportedType;
  return inferAttachmentMimeType(name, base) ?? base;
}

/**
 * Why an inbound file is refused before it is downloaded: a type the bot cannot take, or a
 * reported size over the upload limit. The store and the backup settle job both judge by this.
 */
export function inboundAttachmentRefusal(
  attachment: { name: string; mimeType: string; size?: number },
  maxBytes: number,
): "unsupported type" | "too large" | undefined {
  const name = attachment.name.slice(0, ARTIFACT_NAME_MAX_LENGTH);
  if (!isAllowedAttachmentMimeType(inboundAttachmentMimeType(name, attachment.mimeType))) {
    return "unsupported type";
  }
  if ((attachment.size ?? 0) > maxBytes) return "too large";
  return undefined;
}

/**
 * The one reply a sender gets when files of their message did not reach the bot, whatever the
 * reason. Its key is the message's, so the direct path and the backup job never both send it.
 */
export function filesNotReceivedReply(
  identityId: string,
  provider: string,
  handle: string,
): OutboundRow {
  return {
    idempotencyKey: `files-not-received:${provider}:${handle}`,
    kind: "dm",
    identityId,
    body: "Some files couldn't be received.",
  };
}

type Payload = BackgroundJobPayloads["messaging.inbound_settle"];

/** The reply an owner's "stop" records; its row also marks when the stop came. */
export function ownerStopKey(identityId: string, handle: string): string {
  return `${ownerStopPrefix(identityId)}${handle}`;
}

function ownerStopPrefix(identityId: string): string {
  return `command:stop:${identityId}:`;
}

/**
 * When a direct message arrived, by the database's clock: the clock a stop's row is stamped with,
 * so the two compare correctly however far an API instance's own clock has drifted.
 */
export async function inboundArrivalTime(prisma: PrismaClient): Promise<number> {
  const [{ now }] = await prisma.$queryRaw<[{ now: Date }]>(
    Prisma.sql`SELECT clock_timestamp() AS "now"`,
  );
  return now.getTime();
}

/**
 * Whether the owner sent "stop" on this line after `since` (epoch ms, from `inboundArrivalTime`): a message that arrived
 * before it still joins the chat when it settles, but starts no turn. Read when the message
 * settles, so it holds wherever the stop and the message arrived.
 */
export async function stoppedSince(
  prisma: PrismaClient,
  identityId: string,
  since: number,
): Promise<boolean> {
  const stop = await prisma.messagingOutbound.findFirst({
    where: {
      identityId,
      createdAt: { gte: new Date(since) },
      idempotencyKey: { startsWith: ownerStopPrefix(identityId) },
    },
    select: { id: true },
  });
  return stop !== null;
}

/** The sender of a direct message; null once they are deactivated, unlinked or linked elsewhere. */
async function currentSender(
  prisma: PrismaClient,
  { identityId, spaceId, botId }: Pick<Payload, "identityId" | "spaceId" | "botId">,
) {
  const identity = await prisma.messagingIdentity.findUnique({
    where: { id: identityId },
    select: {
      id: true,
      userId: true,
      spaceId: true,
      botId: true,
      address: true,
      displayName: true,
    },
  });
  if (!identity || (await accountDeactivated(prisma, identity.userId))) return null;
  // Linked to another bot since the message arrived: it was not written to that one, and its text
  // is sealed under the Space it was sent to.
  if (identity.spaceId !== spaceId || identity.botId !== botId) {
    getLogger().info("messaging inbound dropped", { reason: "sender re-linked" });
    return null;
  }
  return identity;
}

/** Whether a direct message may still start something: its sender is there and sent no "stop". */
export async function directMessageMayStart(
  prisma: PrismaClient,
  message: Pick<Payload, "identityId" | "spaceId" | "botId" | "receivedAt">,
): Promise<boolean> {
  return (
    (await currentSender(prisma, message)) !== null &&
    !(await stoppedSince(prisma, message.identityId, message.receivedAt))
  );
}

/** Where a settle job keeps its text: bound to its job and sender. */
function settleTextPlace(job: Pick<Payload, "provider" | "handle" | "identityId">) {
  return { key: messagingInboundSettleJobKey(job.provider, job.handle), owner: job.identityId };
}

/**
 * What the person wrote, for their message's settle job: sealed under their Space's current key,
 * since the job queue's table sits outside content encryption. It stays plaintext only where
 * content encryption is off.
 */
export async function sealSettleText(
  prisma: PrismaClient,
  spaceId: string,
  job: Pick<Payload, "provider" | "handle" | "identityId">,
  text: string,
): Promise<string> {
  return sealJobText(prisma, spaceId, settleTextPlace(job), text);
}

/**
 * The backup for a direct message whose files were still downloading, or whose routines were still
 * being checked, when its process stopped: takes the files that were stored, marks every other one
 * with why it is missing, hands the message to the routines that take it or else to the bot, which
 * wakes unless a stop quieted the message, and tells the sender once. A message
 * that already landed, here or through a message routine, is left as it is. Then the sender's
 * jobs that waited only for it are due now.
 */
export async function settleInboundMessage(deps: SettleDeps, payload: Payload): Promise<void> {
  await settleMessage(deps, payload);
  await deps.prisma.$transaction((tx) =>
    deps.jobs.releaseFollowersIn(
      tx,
      messagingInboundSettleQueue(payload.identityId),
      messagingInboundSettleJobKey(payload.provider, payload.handle),
    ),
  );
}

type SettleDeps = {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "sendUserMessage">;
  jobs: Pick<JobPublisher, "enqueue" | "enqueueIn" | "cancelIn"> &
    Pick<JobQueueOrder, "releaseFollowersIn">;
  eventJudge?: RoutineEventJudge;
  delivery: Pick<MessagingDelivery, "record">;
  /** The upload limit the direct path refuses larger files by. */
  maxUploadSizeBytes?: number;
};

async function settleMessage(deps: SettleDeps, payload: Payload): Promise<void> {
  const { provider, handle } = payload;
  const identity = await currentSender(deps.prisma, payload);
  if (!identity) return;
  const initialThread = await linkedChatThread(deps.prisma, identity);
  if (!initialThread) return;
  const text = await openJobText(
    deps.prisma,
    identity.spaceId,
    settleTextPlace(payload),
    payload.text,
  );

  // Files past the cap were never downloaded, so only those before it can have been stored.
  const nonces = payload.attachments
    .slice(0, ATTACHMENT_MAX_COUNT)
    .map((_, index) => messagingAttachmentClientNonce(provider, handle, index));
  const maxBytes = deps.maxUploadSizeBytes ?? ATTACHMENT_MAX_BYTES;
  const deliver = async (
    thread: { id: string; memberUserId: string | null },
    allowRetry: boolean,
  ): Promise<void> => {
    const stored = await deps.prisma.artifact.findMany({
      where: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        botId: identity.botId,
        groupId: null,
        clientNonce: { in: nonces },
      },
      select: {
        id: true,
        name: true,
        mimeType: true,
        size: true,
        clientNonce: true,
        memberUserId: true,
      },
    });
    const byNonce = new Map(stored.map((artifact) => [artifact.clientNonce, artifact]));
    // A file stored before the bot switched chats keeps its first audience, as an upload does.
    const fits = (artifact: { memberUserId: string | null } | undefined) =>
      artifact !== undefined && artifact.memberUserId === thread.memberUserId;
    const artifacts = nonces.flatMap((nonce) => {
      const artifact = byNonce.get(nonce);
      return artifact && fits(artifact) ? [artifact] : [];
    });
    const missing = payload.attachments.flatMap((attachment, index) => {
      const nonce = nonces[index];
      const artifact = nonce ? byNonce.get(nonce) : undefined;
      if (fits(artifact)) return [];
      const reason = artifact
        ? "chat changed"
        : (nonce && inboundAttachmentRefusal(attachment, maxBytes)) || "not received";
      return [unavailableFileLine(attachment.name, reason)];
    });

    const tellMissing = async () => {
      if (missing.length === 0) return;
      await deps.delivery.record({ identityId: identity.id }, [
        filesNotReceivedReply(identity.id, provider, handle),
      ]);
    };

    // Already landed, from a message routine under its own nonce or from an earlier delivery in
    // the chat that was current then: a mode switch since moves the chat, not the message. A
    // delivery here under the message's nonce is the send's own replay.
    const messageNonce = messagingMessageClientNonce(provider, handle, payload.senderUnverified);
    const replayNonces = messagingMessageReplayNonces(provider, handle, payload.senderUnverified);
    const landed = await deps.prisma.message.findFirst({
      where: {
        clientNonce: {
          in: [
            messageNonce,
            ...replayNonces,
            inboundDeliveryClientNonce(
              "messaging",
              identity.botId,
              messagingWakeIdempotencyKey(provider, handle),
            ),
          ],
        },
        thread: {
          OR: [
            { botId: identity.botId },
            { memberBotId: identity.botId, memberUserId: identity.userId },
          ],
        },
        NOT: { threadId: thread.id, clientNonce: messageNonce },
      },
      select: { id: true },
    });
    if (!landed) {
      const mayStart = () => directMessageMayStart(deps.prisma, payload);
      const body = [text, ...missing].filter(Boolean).join("\n");
      const target = {
        spaceId: identity.spaceId,
        userId: identity.userId,
        botId: identity.botId,
        threadId: thread.id,
      };
      const event = {
        provider,
        handle,
        isDirect: true,
        from: identity.address,
        fromLabel: identity.displayName,
        channelName: null,
        content: text,
        mediaUrl: null,
        attachments: payload.attachments,
      };
      try {
        const woken = await wakeMessageRoutines(deps, target, event, {
          artifacts,
          unavailable: missing,
          mayStart,
          replyNonces: [messageNonce, ...replayNonces],
        });
        if (woken) return tellMissing();
        const quiet = !(await mayStart());
        const sent = await deps.events.sendUserMessage({
          spaceId: identity.spaceId,
          threadId: thread.id,
          botId: identity.botId,
          userId: identity.userId,
          authorUserId: identity.userId,
          blocks: [
            ...(body ? [{ kind: "text" as const, text: body }] : []),
            ...artifacts.map((artifact) => messageBlockForArtifact(artifact)),
          ],
          prompt: promptTextForAttachments(body, artifacts),
          trigger: "messaging",
          clientNonce: messageNonce,
          replayClientNonces: replayNonces,
          // A stop sent after it: the message joins the chat and starts no turn.
          ...(quiet ? { createRun: false } : {}),
          claim: async (tx) => {
            if (!(await isLinkedChat(tx, target))) throw new OwnerChatMovedError();
            return !(await routinesTookMessage(tx, target, event));
          },
        });
        if (sent.runId && !quiet) await wakeRun(deps.jobs, sent.runId);
      } catch (error) {
        // Routines took it meanwhile, from another delivery of it.
        if (error instanceof SendClaimLostError) return tellMissing();
        if (error instanceof OwnerChatMovedError && allowRetry) {
          const moved = await linkedChatThread(deps.prisma, identity);
          if (moved && moved.id !== thread.id) {
            await deliver(moved, false);
            return;
          }
        }
        // A Space being deleted takes no messages; retrying would only fail again.
        if (!(error instanceof SpaceDeletionInProgressError)) throw error;
        getLogger().info("messaging inbound dropped", { reason: "space being deleted" });
        return;
      }
    }
    await tellMissing();
  };
  await deliver(initialThread, true);
}
