import type { Actor } from "@autobots/contracts";
import { isModelImageBlock, MessageBlock } from "@autobots/contracts";
import { ClientError } from "@autobots/core";
import {
  appendEventInTransaction,
  changeMessageBlocks,
  loadMessageAuthor,
  readMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@autobots/db";
import type { RouterDeps } from "../router.js";
import type { ThreadTarget } from "./thread-target.js";

export async function skipThreadImage(
  { prisma, events }: Pick<RouterDeps, "prisma" | "events">,
  actor: Actor,
  target: ThreadTarget,
  input: { messageId: string; artifactId: string },
) {
  const seq = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${target.threadId} FOR UPDATE`;
    const message = await tx.message.findFirst({
      where: {
        id: input.messageId,
        threadId: target.threadId,
        role: "user",
        authorUserId: actor.userId,
      },
      select: { id: true, seq: true, blocks: true },
    });
    const stored = message && readMessageBlocks(message);
    const image = stored?.blocks.find(
      (block) => block.kind === "image" && block.artifactId === input.artifactId,
    );
    const parsed = MessageBlock.safeParse(image);
    if (!message || !stored?.intact || !parsed.success || parsed.data.kind !== "image")
      throw new ClientError("NOT_FOUND", "Image attachment not found.");
    const changed = changeMessageBlocks(message, (block) =>
      isModelImageBlock(block) && block.artifactId === input.artifactId
        ? { ...block, skipModel: true }
        : block,
    );
    if (!changed) return undefined;
    const botId = target.kind === "bot" ? target.botId : target.memberBotIds[0];
    if (!botId) throw new ClientError("NOT_FOUND", "Conversation not found.");
    await tx.message.update({ where: { id: message.id }, data: { blocks: changed.stored } });
    const event = await appendEventInTransaction(tx, {
      spaceId: actor.spaceId,
      threadId: target.threadId,
      botId,
      type: "thread.message.updated",
      payload: {
        messageId: message.id,
        seq: message.seq,
        role: "user",
        author: await loadMessageAuthor(tx, actor.userId),
        blocks: changed.blocks,
      },
    });
    return event.seq;
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (seq !== undefined) await events.notify(target.threadId, seq);
}
