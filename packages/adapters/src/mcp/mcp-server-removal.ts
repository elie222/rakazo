import type { MessageBlock } from "@rakazo/contracts";
import {
  appendEventInTransaction,
  changeMessageBlocks,
  IsolationError,
  lockApprovalMessages,
  lockOwner,
  lockRows,
  organizationItemIn,
  Prisma,
  runAsSystemInTransaction,
} from "@rakazo/db";

type OwnerScope = { spaceId: string; userId: string };
type ApprovalBlock = Extract<MessageBlock, { kind: "mcp_approval" }>;
const CARD_PAGE_SIZE = 100;

function needsDismissal(block: MessageBlock, serverIds: Set<string>): block is ApprovalBlock {
  return (
    block.kind === "mcp_approval" && serverIds.has(block.serverId) && block.status !== "dismissed"
  );
}

/** Closes every approval card for the server, including cards that were never assigned. */
async function dismissMcpServerApprovals(
  tx: Prisma.TransactionClient,
  scope: OwnerScope,
  serverIds: Set<string>,
  organizationId?: string,
): Promise<Array<{ threadId: string; seq: number }>> {
  const ids = [...serverIds];
  if (organizationId) {
    const owned = await tx.mcpServer.findMany({
      where: { id: { in: ids }, organizationId },
      select: { id: true },
    });
    await lockRows(tx, { mcp_servers: owned.map((row) => row.id) });
  } else {
    // Account creation takes the name lock first. Hold it while collecting the rows
    // ON DELETE SET NULL will touch, including accounts visible in other Spaces.
    await lockOwner(tx, scope.userId, "names:mcpServer");
    await runAsSystemInTransaction(
      tx,
      "lock the owner's connectors and linked accounts before deletion",
      async () => {
        const owned = await tx.mcpServer.findMany({
          where: {
            userId: scope.userId,
            OR: [{ id: { in: ids } }, { accountOfId: { in: ids } }],
          },
          select: { id: true },
        });
        await lockRows(tx, { mcp_servers: owned.map((row) => row.id) });
      },
    );
  }
  const inScope = organizationId
    ? Prisma.sql`t."spaceId" IN (SELECT id FROM spaces WHERE "organizationId" = ${organizationId})`
    : Prisma.sql`t."spaceId" = ${scope.spaceId}`;
  // Match the partial approval index, then check all three fields on the same block.
  // Deletion affects every member. Keep legacy cards without a status and recheck
  // needsDismissal after locking because another writer may have changed the blocks.
  const cards = await tx.$queryRaw<{ id: string; threadId: string }[]>`
    SELECT m.id, m."threadId" FROM messages m JOIN threads t ON t.id = m."threadId"
    WHERE ${inScope} AND m.blocks @> '[{"kind":"mcp_approval"}]'::jsonb
      AND EXISTS (
        SELECT FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(m.blocks) = 'array' THEN m.blocks ELSE '[]'::jsonb END
        ) AS block
        WHERE block->>'kind' = 'mcp_approval' AND block->>'serverId' = ANY(${ids}::text[])
          AND block->>'status' IS DISTINCT FROM 'dismissed'
      )`;
  if (!cards.length) return [];
  await lockApprovalMessages(tx, cards);
  const seqs: Array<{ threadId: string; seq: number }> = [];
  for (let offset = 0; offset < cards.length; offset += CARD_PAGE_SIZE) {
    const batch = cards.slice(offset, offset + CARD_PAGE_SIZE);
    const messages = await tx.message.findMany({
      where: {
        thread: organizationId ? { space: { organizationId } } : { spaceId: scope.spaceId },
        id: { in: batch.map((card) => card.id) },
        threadId: { in: batch.map((card) => card.threadId) },
      },
      orderBy: [{ threadId: "asc" }, { id: "asc" }],
      select: {
        id: true,
        botId: true,
        blocks: true,
        threadId: true,
        thread: { select: { botId: true, spaceId: true } },
      },
    });
    for (const message of messages) {
      const next = changeMessageBlocks(message, (block) =>
        needsDismissal(block, serverIds) ? { ...block, status: "dismissed" as const } : block,
      );
      if (!next) continue;
      await tx.message.update({ where: { id: message.id }, data: { blocks: next.stored } });
      const eventBotId = message.botId ?? message.thread?.botId;
      if (!eventBotId) continue;
      const event = await appendEventInTransaction(tx, {
        spaceId: message.thread?.spaceId ?? scope.spaceId,
        threadId: message.threadId,
        botId: eventBotId,
        type: "thread.message.updated",
        payload: { messageId: message.id, role: "bot", blocks: next.blocks },
      });
      seqs.push({ threadId: message.threadId, seq: event.seq });
    }
  }
  return seqs;
}

/** Locks all affected chats together before deleting servers and their credentials. Assignments cascade.
 * Returns the thread events to notify once the transaction commits. */
export async function removeMcpServersInTransaction(
  tx: Prisma.TransactionClient,
  scope: OwnerScope,
  servers: { id: string; secretId: string | null; organizationId?: string | null }[],
): Promise<Array<{ threadId: string; seq: number }>> {
  if (!servers.length) return [];
  const organizationId = servers[0]!.organizationId ?? undefined;
  if (servers.some((server) => (server.organizationId ?? undefined) !== organizationId))
    throw new IsolationError();
  const serverIds = new Set(servers.map((server) => server.id));
  const seqs = organizationId
    ? await runAsSystemInTransaction(tx, "dismiss cards for a removed organization connector", () =>
        dismissMcpServerApprovals(tx, scope, serverIds, organizationId),
      )
    : await dismissMcpServerApprovals(tx, scope, serverIds);
  for (const server of servers) {
    await tx.mcpServer.delete({ where: { id: server.id } });
    // The credential may sit in the server's home space, not the one removing it.
    if (server.secretId) {
      await tx.secret.deleteMany({
        where: { id: server.secretId, OR: [{ userId: scope.userId }, organizationItemIn(scope)] },
      });
    }
  }
  return seqs;
}
