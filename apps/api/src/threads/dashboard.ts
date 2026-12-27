import type {
  Actor,
  DashboardCardItem,
  DashboardCardKind,
  DashboardCardStatus,
  DashboardListInput,
  DashboardListOutput,
  MessageBlock,
} from "@rakazo/contracts";
import { DASHBOARD_CARD_KINDS, GROUP_MEMBER_MIN } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  businessVisibleWhere,
  memberVisibleWhere,
  safeIsSpaceOwner,
  storedMessageBlocks,
  visibleBotWhere,
} from "@rakazo/db";
import { canReadThreadBlocks } from "./thread-message-pages.js";

const PENDING_MESSAGE_SCAN = 500;
const RESOLVED_MESSAGE_SCAN = 250;

type DashboardBotSummary = { id: string; name: string; color: string };

type DashboardMessageSource = {
  id: string;
  seq: number;
  threadId: string;
  runId: string | null;
  createdAt: Date;
  blocks: unknown;
  run: {
    status: string;
    trigger: string;
    userId: string;
    bot?: DashboardBotSummary | null;
  } | null;
  thread: {
    botId: string | null;
    memberBotId?: string | null;
    groupId: string | null;
    group: { name: string } | null;
    bot: DashboardBotSummary | null;
    memberBot?: DashboardBotSummary | null;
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
  const bot = message.run?.bot ?? message.thread.bot ?? message.thread.memberBot ?? null;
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

const MESSAGE_SELECT = {
  id: true,
  seq: true,
  threadId: true,
  runId: true,
  createdAt: true,
  blocks: true,
  thread: {
    select: {
      botId: true,
      memberBotId: true,
      groupId: true,
      group: { select: { name: true } },
      bot: { select: { id: true, name: true, color: true } },
      memberBot: { select: { id: true, name: true, color: true } },
    },
  },
} as const satisfies Prisma.MessageSelect;

const RUN_SELECT = {
  id: true,
  status: true,
  trigger: true,
  userId: true,
  bot: { select: { id: true, name: true, color: true } },
} as const satisfies Prisma.RunSelect;

export async function listDashboardCards(
  prisma: PrismaClient,
  actor: Actor,
  input?: DashboardListInput,
): Promise<DashboardListOutput> {
  const statusFilter: DashboardCardStatus = input?.status ?? "pending";
  const botIdFilter = input?.botId;
  const limit = input?.limit ?? 50;

  const spaceOwner = await safeIsSpaceOwner(prisma, actor);
  const visibleBot = visibleBotWhere(actor.userId, spaceOwner);
  const threads = await prisma.thread.findMany({
    where: {
      spaceId: actor.spaceId,
      externalConversationId: null,
      sideChatOfMessageId: null,
      AND: [
        memberVisibleWhere(actor.userId),
        businessVisibleWhere(actor.userId),
        {
          OR: [
            { groupId: { not: null }, group: { archivedAt: null } },
            {
              memberUserId: null,
              bot: { archivedAt: null, conversationMode: { not: "private" }, AND: [visibleBot] },
            },
            {
              memberUserId: actor.userId,
              memberBot: { archivedAt: null, conversationMode: "private", AND: [visibleBot] },
            },
          ],
        },
      ],
    },
    select: {
      id: true,
      groupId: true,
      group: {
        select: {
          members: {
            where: { bot: { archivedAt: null } },
            select: { botId: true },
          },
        },
      },
    },
  });

  const openableThreads = threads.filter(
    (row) => row.groupId === null || (row.group?.members.length ?? 0) >= GROUP_MEMBER_MIN,
  );
  if (openableThreads.length === 0) return { items: [], pendingCount: 0, bots: [] };

  const threadIds = openableThreads.map((row) => row.id);
  const kinds = [...DASHBOARD_CARD_KINDS];

  // Query pending candidates directly by unencrypted JSONB kind/status so older pending cards
  // are never crowded out by newer answered cards, then load through Prisma for decryption/RLS.
  const pendingRows = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT m.id
    FROM messages m
    WHERE m."threadId" = ANY(${threadIds}::text[])
      AND m.role = 'bot'
      AND jsonb_typeof(m.blocks::jsonb) = 'array'
      AND EXISTS (
        SELECT 1
        FROM jsonb_array_elements(m.blocks::jsonb) AS blk
        WHERE blk->>'kind' = ANY(${kinds}::text[])
          AND COALESCE(blk->>'status', 'pending') = 'pending'
          AND blk->>'answerId' IS NULL
          AND COALESCE(blk->>'expired', 'false') <> 'true'
          AND COALESCE(blk->>'dismissed', 'false') <> 'true'
      )
    ORDER BY m."createdAt" DESC, m.seq DESC
    LIMIT ${PENDING_MESSAGE_SCAN}
  `;

  const resolvedRows =
    statusFilter === "resolved"
      ? await prisma.$queryRaw<Array<{ id: string }>>`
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
          LIMIT ${RESOLVED_MESSAGE_SCAN}
        `
      : [];

  const candidateIds = [...new Set([...pendingRows, ...resolvedRows].map((row) => row.id))];
  if (candidateIds.length === 0) return { items: [], pendingCount: 0, bots: [] };

  const messages = await prisma.message.findMany({
    where: { id: { in: candidateIds } },
    orderBy: [{ createdAt: "desc" }, { seq: "desc" }],
    select: MESSAGE_SELECT,
  });

  const runIds = [
    ...new Set(messages.flatMap((message) => (message.runId ? [message.runId] : []))),
  ];
  const runs =
    runIds.length === 0
      ? []
      : await prisma.run.findMany({
          where: { id: { in: runIds } },
          select: RUN_SELECT,
        });
  const runById = new Map(runs.map((run) => [run.id, run]));

  let pendingCount = 0;
  const items: DashboardCardItem[] = [];
  const botsById = new Map<string, string>();
  for (const message of messages) {
    const run = message.runId ? (runById.get(message.runId) ?? null) : null;
    const cards = extractDashboardCardsFromMessage({ ...message, run }, actor.userId);
    for (const card of cards) {
      if (card.status === "pending") pendingCount += 1;
      if (card.status !== statusFilter) continue;
      if (!botsById.has(card.botId)) botsById.set(card.botId, card.botName);
      if (botIdFilter && card.botId !== botIdFilter) continue;
      if (items.length < limit) items.push(card);
    }
  }

  const bots = [...botsById.entries()].map(([id, name]) => ({ id, name }));
  return { items, pendingCount, bots };
}
