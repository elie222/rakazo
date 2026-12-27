import type {
  Actor,
  DashboardCardItem,
  DashboardCardKind,
  DashboardCardStatus,
  DashboardListInput,
  DashboardListOutput,
  MessageBlock,
} from "@rakazo/contracts";
import { DASHBOARD_CARD_KINDS } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  businessVisibleWhere,
  memberVisibleWhere,
  safeIsSpaceOwner,
  storedMessageBlocks,
  visibleBotWhere,
} from "@rakazo/db";
import { canReadThreadBlocks } from "./thread-message-pages.js";

const CANDIDATE_MESSAGE_SCAN = 250;

type DashboardMessageSource = {
  id: string;
  seq: number;
  threadId: string;
  runId: string | null;
  createdAt: Date;
  blocks: unknown;
  run: { status: string; trigger: string; userId: string } | null;
  thread: {
    botId: string | null;
    groupId: string | null;
    group: { name: string } | null;
    bot: { id: string; name: string; color: string } | null;
  };
};

type ClassifiedBlock = {
  kind: DashboardCardKind;
  status: DashboardCardStatus;
  title: string;
  canAnswer: boolean;
};

function classifyDashboardBlock(
  block: MessageBlock,
  context: {
    runId: string | null;
    runStatus: string | null;
    runUserId: string | null;
    viewerUserId: string;
  },
): ClassifiedBlock | null {
  switch (block.kind) {
    case "ask": {
      const resolved =
        block.status === "answered" || Boolean(block.expired) || Boolean(block.dismissed);
      const status: DashboardCardStatus = resolved ? "resolved" : "pending";
      const canAnswer =
        status === "pending" &&
        Boolean(context.runId) &&
        context.runStatus === "waiting_input" &&
        (!context.runUserId || context.runUserId === context.viewerUserId);
      return { kind: "ask", status, title: block.text, canAnswer };
    }
    case "choice": {
      if (block.answerId === "_dismissed") return null;
      const status: DashboardCardStatus = block.answerId ? "resolved" : "pending";
      return {
        kind: "choice",
        status,
        title: block.question,
        canAnswer: status === "pending",
      };
    }
    case "mcp_approval": {
      const status: DashboardCardStatus = block.status === "pending" ? "pending" : "resolved";
      return {
        kind: "mcp_approval",
        status,
        title: block.name,
        canAnswer: status === "pending",
      };
    }
    case "app_connect": {
      const status: DashboardCardStatus = block.status === "pending" ? "pending" : "resolved";
      return {
        kind: "app_connect",
        status,
        title: block.name,
        canAnswer: status === "pending",
      };
    }
    case "tool_question": {
      const status: DashboardCardStatus = block.status === "pending" ? "pending" : "resolved";
      const canAnswer =
        status === "pending" &&
        Boolean(context.runId) &&
        (!context.runUserId || context.runUserId === context.viewerUserId);
      return {
        kind: "tool_question",
        status,
        title: block.question.message,
        canAnswer,
      };
    }
    default:
      return null;
  }
}

export function extractDashboardCardsFromMessage(
  message: DashboardMessageSource,
  viewerUserId: string,
): DashboardCardItem[] {
  const bot = message.thread.bot;
  if (!bot || !canReadThreadBlocks(message.blocks, viewerUserId)) return [];
  const blocks = storedMessageBlocks(message);
  const items: DashboardCardItem[] = [];
  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
    const block = blocks[blockIndex];
    if (!block) continue;
    const classified = classifyDashboardBlock(block, {
      runId: message.runId,
      runStatus: message.run?.status ?? null,
      runUserId: message.run?.userId ?? null,
      viewerUserId,
    });
    if (!classified) continue;
    items.push({
      id: `${message.id}:${blockIndex}`,
      messageId: message.id,
      seq: message.seq,
      blockIndex,
      threadId: message.threadId,
      botId: bot.id,
      botName: bot.name,
      botAvatarColor: bot.color,
      groupId: message.thread.groupId,
      groupName: message.thread.group?.name ?? null,
      runId: message.runId,
      runStatus: message.run?.status ?? null,
      trigger: message.run?.trigger ?? null,
      createdAt: message.createdAt.toISOString(),
      status: classified.status,
      kind: classified.kind,
      title: classified.title,
      block,
      canAnswer: classified.canAnswer,
    });
  }
  return items;
}

export async function listDashboardCards(
  prisma: PrismaClient,
  actor: Actor,
  input?: DashboardListInput,
): Promise<DashboardListOutput> {
  const statusFilter: DashboardCardStatus = input?.status ?? "pending";
  const botIdFilter = input?.botId;
  const limit = input?.limit ?? 50;

  const spaceOwner = await safeIsSpaceOwner(prisma, actor);
  const threads = await prisma.thread.findMany({
    where: {
      spaceId: actor.spaceId,
      externalConversationId: null,
      sideChatOfMessageId: null,
      bot: {
        archivedAt: null,
        AND: [visibleBotWhere(actor.userId, spaceOwner)],
      },
      AND: [
        memberVisibleWhere(actor.userId),
        businessVisibleWhere(actor.userId),
        {
          OR: [
            { groupId: { not: null } },
            { memberUserId: null, bot: { conversationMode: { not: "private" } } },
            { memberUserId: actor.userId, bot: { conversationMode: "private" } },
          ],
        },
      ],
    },
    select: { id: true },
  });

  if (threads.length === 0) return { items: [], pendingCount: 0 };

  const threadIds = threads.map((row) => row.id);
  const kinds = [...DASHBOARD_CARD_KINDS];
  // Find candidate message IDs by unencrypted JSONB block kind, then load via Prisma so content
  // encryption and row-level security decrypt every block identically to thread reads.
  const candidateRows = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT m.id
    FROM messages m
    WHERE m."threadId" = ANY(${threadIds}::text[])
      AND m.role = 'bot'
      AND jsonb_typeof(m.blocks::jsonb) = 'array'
      AND EXISTS (
        SELECT 1
        FROM jsonb_array_elements(m.blocks::jsonb) AS blk
        WHERE blk->>'kind' = ANY(${kinds}::text[])
      )
    ORDER BY m."createdAt" DESC, m.seq DESC
    LIMIT ${CANDIDATE_MESSAGE_SCAN}
  `;

  if (candidateRows.length === 0) return { items: [], pendingCount: 0 };

  const messages = await prisma.message.findMany({
    where: { id: { in: candidateRows.map((row) => row.id) } },
    orderBy: [{ createdAt: "desc" }, { seq: "desc" }],
    select: {
      id: true,
      seq: true,
      threadId: true,
      runId: true,
      createdAt: true,
      blocks: true,
      run: { select: { status: true, trigger: true, userId: true } },
      thread: {
        select: {
          botId: true,
          groupId: true,
          group: { select: { name: true } },
          bot: { select: { id: true, name: true, color: true } },
        },
      },
    },
  });

  let pendingCount = 0;
  const items: DashboardCardItem[] = [];
  for (const message of messages) {
    const cards = extractDashboardCardsFromMessage(message, actor.userId);
    for (const card of cards) {
      if (card.status === "pending") pendingCount += 1;
      if (card.status !== statusFilter) continue;
      if (botIdFilter && card.botId !== botIdFilter) continue;
      if (items.length < limit) items.push(card);
    }
  }

  return { items, pendingCount };
}
