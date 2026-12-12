import type { MessageBlock } from "@rakazo/contracts";
import type { Prisma } from "@rakazo/db";
import {
  appendEventInTransaction,
  changeMessageBlocks,
  IsolationError,
  lockApprovalMessages,
  organizationItemIn,
  runAsSystemInTransaction,
  storedMessageBlocks,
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
  const where = {
    thread: organizationId ? { space: { organizationId } } : { spaceId: scope.spaceId },
    OR: [...serverIds].map((serverId) => ({
      blocks: { array_contains: [{ kind: "mcp_approval", serverId }] },
    })),
  };
  // Keep only identifiers across pages. All servers must share one ordered lock pass.
  const cards: { id: string; threadId: string }[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await tx.message.findMany({
      where: { ...where, ...(after && { id: { gt: after } }) },
      select: { id: true, threadId: true, blocks: true },
      orderBy: { id: "asc" },
      take: CARD_PAGE_SIZE,
    });
    for (const message of page) {
      if (storedMessageBlocks(message).some((block) => needsDismissal(block, serverIds)))
        cards.push({ id: message.id, threadId: message.threadId });
    }
    if (page.length < CARD_PAGE_SIZE) break;
    after = page.at(-1)!.id;
  }
  if (!cards.length) return [];
  // Personal approvals take a shared server lock before the chat. Delete in the same order.
  if (!organizationId)
    await tx.$queryRaw`SELECT id FROM mcp_servers WHERE id = ANY(${[...serverIds]}::text[])
      AND "userId" = ${scope.userId} ORDER BY id FOR NO KEY UPDATE`;
  await lockApprovalMessages(tx, cards);
  const seqs: Array<{ threadId: string; seq: number }> = [];
  for (let offset = 0; offset < cards.length; offset += CARD_PAGE_SIZE) {
    const batch = cards.slice(offset, offset + CARD_PAGE_SIZE);
    const messages = await tx.message.findMany({
      where: {
        ...where,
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
