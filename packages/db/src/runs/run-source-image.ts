import { isDeepStrictEqual } from "node:util";
import { isModelImageBlock, MessageBlock } from "@rakazo/contracts";
import type { Prisma } from "../database/client.js";
import { currentDbContext } from "../database/row-security.js";
import { readMessageBlocks } from "../threads/message-blocks.js";

type ImageSourceRun = {
  id: string;
  spaceId: string;
  threadId: string;
  botId: string;
  userId: string;
  lease: { owner: string; fence: number };
  model: { provider: string; id: string };
};

type ImageSourceSnapshot = {
  source: { id: string; blocks: MessageBlock[] };
  artifact: { id: string; size: number; hash: string; mimeType: string; storageKey: string };
};

/**
 * Read the confirmed image and hold its source rows until the tenant transaction ends.
 * Pass the previous snapshot to revalidate it after reading the bytes from storage.
 */
export async function readRunSourceImage(
  tx: Prisma.TransactionClient,
  run: ImageSourceRun,
  expected?: ImageSourceSnapshot,
): Promise<ImageSourceSnapshot | null> {
  const context = currentDbContext();
  if (
    context?.kind !== "tenant" ||
    context.spaceId !== run.spaceId ||
    context.userId !== run.userId
  ) {
    return null;
  }
  // Match send and steering lock order: thread first, then run.
  const thread = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM threads
      WHERE id = ${run.threadId} AND "spaceId" = ${run.spaceId}
        AND "userId" = ${run.userId} AND "botId" = ${run.botId}
        AND "groupId" IS NULL AND "helperBotId" IS NULL AND "externalConversationId" IS NULL
      FOR UPDATE
    `;
  if (!thread.length) return null;
  // Run lease timestamps are UTC without a zone. Do not let the session infer one.
  const [locked] = await tx.$queryRaw<Array<{ sourceMessageId: string }>>`
      SELECT r."sourceMessageId"
      FROM runs r
      JOIN bots b ON b.id = r."botId" AND b."spaceId" = r."spaceId" AND b."userId" = r."userId"
      WHERE r.id = ${run.id} AND r."spaceId" = ${run.spaceId}
        AND r."threadId" = ${run.threadId} AND r."botId" = ${run.botId}
        AND r."userId" = ${run.userId} AND b."archivedAt" IS NULL
        AND r.trigger = 'user' AND r."routineId" IS NULL AND r."retryOfRunId" IS NULL
        AND r."delegatedFromRunId" IS NULL AND r.status = 'running'
        AND r."modelPinned" AND r."modelProvider" = ${run.model.provider}
        AND r."modelId" = ${run.model.id}
        AND r."leaseOwner" = ${run.lease.owner} AND r."leaseFence" = ${run.lease.fence}
        AND r."sourceMessageId" IS NOT NULL AND r."leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
      FOR UPDATE OF r
    `;
  if (!locked) return null;
  // Do not admit any mixed source in the first image path. Includes rows pending assignment.
  const steering = await tx.steeringMessage.findFirst({
    where: {
      botId: run.botId,
      message: { threadId: run.threadId },
      OR: [{ runId: run.id }, { runId: null }],
    },
    select: { id: true },
  });
  if (steering) return null;
  const message = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM messages
      WHERE id = ${locked.sourceMessageId} AND "threadId" = ${run.threadId}
        AND "authorUserId" = ${run.userId} AND role = 'user' AND "botId" IS NULL
      FOR SHARE
    `;
  if (!message.length) return null;
  const source = await tx.message.findFirst({
    where: { id: locked.sourceMessageId },
    select: { id: true, blocks: true },
  });
  if (!source) return null;
  const { blocks, intact } = readMessageBlocks(source);
  if (!intact) return null;
  const parsed = MessageBlock.array().safeParse(blocks);
  if (!parsed.success) return null;
  const attachments = parsed.data.filter((block) => block.kind !== "text");
  const [image] = attachments;
  if (
    attachments.length !== 1 ||
    !image ||
    !isModelImageBlock(image) ||
    image.imageHandling !== "confirm"
  ) {
    return null;
  }
  const [artifact] = await tx.$queryRaw<Array<ImageSourceSnapshot["artifact"]>>`
      SELECT id, size, hash, "mimeType", "storageKey" FROM artifacts
      WHERE id = ${image.artifactId} AND "spaceId" = ${run.spaceId} AND "userId" = ${run.userId}
        AND "botId" = ${run.botId} AND "groupId" IS NULL AND "runId" IS NULL
        AND "mimeType" = ${image.mimeType} AND NOT standalone AND "meetingSessionId" IS NULL
      FOR SHARE
    `;
  if (!artifact) return null;
  const [lease] = await tx.$queryRaw<Array<{ active: boolean }>>`
      SELECT "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC') AS active FROM runs WHERE id = ${run.id}
    `;
  // Compare stored blocks so schema defaults and stripped keys cannot hide an edit.
  const snapshot = { source: { id: source.id, blocks }, artifact };
  return lease?.active && (!expected || isDeepStrictEqual(snapshot, expected)) ? snapshot : null;
}
