import { MessageBlock } from "@rakazo/contracts";
import type { PrismaClient } from "../database/client.js";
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

/**
 * Read the original, explicitly confirmed image for a leased owner DM. This is a
 * snapshot only: the caller must separately establish signed-in admission and
 * recheck dispatch eligibility after loading the bytes. It never reads storage.
 */
export async function readRunSourceImage(prisma: PrismaClient, run: ImageSourceRun) {
  const context = currentDbContext();
  if (
    context?.kind !== "tenant" ||
    context.spaceId !== run.spaceId ||
    context.userId !== run.userId
  ) {
    return null;
  }
  return prisma.$transaction(async (tx) => {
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
    const source = await tx.message.findFirst({
      where: {
        id: locked.sourceMessageId,
        threadId: run.threadId,
        authorUserId: run.userId,
        role: "user",
        botId: null,
      },
      select: { id: true, blocks: true },
    });
    if (!source) return null;
    const { blocks, intact } = readMessageBlocks(source);
    if (!intact) return null;
    const parsed = MessageBlock.array().safeParse(blocks);
    if (!parsed.success) return null;
    const attachments = parsed.data.filter((block) => block.kind !== "text");
    const [image] = attachments;
    if (attachments.length !== 1 || image?.kind !== "image" || image.imageHandling !== "confirm") {
      return null;
    }
    const artifact = await tx.artifact.findFirst({
      where: {
        id: image.artifactId,
        spaceId: run.spaceId,
        userId: run.userId,
        botId: run.botId,
        groupId: null,
        runId: null,
        mimeType: image.mimeType,
        standalone: false,
        meetingSessionId: null,
      },
      select: { id: true, size: true, hash: true, mimeType: true, storageKey: true },
    });
    if (!artifact) return null;
    const [lease] = await tx.$queryRaw<Array<{ active: boolean }>>`
      SELECT "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC') AS active FROM runs WHERE id = ${run.id}
    `;
    return lease?.active ? { source: { id: source.id, blocks: parsed.data }, artifact } : null;
  });
}
