import type {
  Actor,
  RunActivityChatFilter,
  RunActivityRow,
  RunStatus,
  RunTrigger,
} from "@rakazo/contracts";
import { MessageBlock } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  BACKGROUND_HELPER_TRIGGER,
  BACKGROUND_RUN_TRIGGERS,
  botMessageContext,
  displayName,
  HELPER_RESULT_TRIGGER,
  isRunWaitingOnUser,
  plainTextFromMarkdown,
  recordedSpeech,
  truncatePlainText,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  businessVisibleSql,
  businessVisibleWhere,
  chatMutedByDefault,
  memberVisibleWhere,
  Prisma,
  runAttentionHears,
  safeIsSpaceOwner,
  visibleBotSql,
  visibleBotWhere,
  waitingCardMessages,
} from "@rakazo/db";

const RECENT_LIMIT = 20;
// Background ticket work belongs on the board, not in the activity list. A background helper and
// the turn passing on its result show in the chat, on the helper's card.
const ACTIVITY_HIDDEN_TRIGGERS = [
  ...BACKGROUND_RUN_TRIGGERS,
  BACKGROUND_HELPER_TRIGGER,
  HELPER_RESULT_TRIGGER,
] as const;
// The prompt of these runs is written by the product, not the user, so it is no preview.
const SYSTEM_PROMPT_TRIGGERS: readonly string[] = [
  "created",
  "call_end",
] as const satisfies readonly RunTrigger[];
const TERMINAL_STATUSES = ["completed", "failed", "cancelled"] as const;

function promptSnippet(prompt: string, max = 120): string {
  const oneLine = prompt.replace(/\s+/g, " ").trim();
  if (oneLine.length <= max) return oneLine;
  return `${truncatePlainText(oneLine, max - 1)}…`;
}

export function activityPreview(
  input: { trigger: string; prompt: string; sourceBlocks?: unknown },
  max = 120,
): Pick<RunActivityRow, "promptSnippet" | "agentMessage"> {
  if (SYSTEM_PROMPT_TRIGGERS.includes(input.trigger))
    return { promptSnippet: "", agentMessage: null };
  if (input.trigger !== "bot_message")
    return {
      promptSnippet: promptSnippet(recordedSpeech(input.prompt) ?? input.prompt, max),
      agentMessage: null,
    };
  const parsed = MessageBlock.array().safeParse(input.sourceBlocks);
  const message = parsed.success ? botMessageContext(parsed.data) : undefined;
  if (!message) {
    return {
      promptSnippet: "Message from another agent",
      agentMessage: { kind: "unknown" },
    };
  }
  const name = displayName(message.fromBotName, "Another agent");
  const kind =
    message.intent === "result" || message.intent === "status" || message.intent === "fyi"
      ? "update"
      : "request";
  const label = kind === "update" ? `Update from ${name}` : `${name} asked`;
  // A peer bot writes Markdown. Its preview is one plain line, like the chat list's preview of it.
  const text = plainTextFromMarkdown(message.text);
  return {
    promptSnippet: promptSnippet(text.trim() ? `${label}: ${text}` : label, max),
    agentMessage: {
      fromBotName: displayName(message.fromBotName, ""),
      kind,
      text: promptSnippet(text, max),
    },
  };
}

/** The run states the server alerts only the owner about. */
function needsAttention(status: string): boolean {
  return isRunWaitingOnUser(status) || status === "failed";
}

/**
 * Whether open apps should alert for this run, as the server pushes: only the owner hears a
 * question, takeover or failure, a routine that opted out stays quiet about its failures, and a
 * mute of the bot covers its connected conversations while a snooze does not.
 */
export function activityAlertsEnabled(
  row: {
    userId: string;
    status: string;
    thread: {
      groupId: string | null;
      externalConversationId: string | null;
      reads: Array<{ muted: boolean | null }>;
    };
    bot: {
      notifyOnFinish: boolean;
      conversationMode: string;
      thread: { reads: Array<{ muted: boolean | null }> } | null;
      memberThreads: Array<{ reads: Array<{ muted: boolean | null }> }>;
    };
    routine: { notify: boolean } | null;
  },
  viewerId: string,
): boolean {
  // Only a connected conversation inherits the bot chat's mute; a group keeps its own.
  // A private bot keeps each member's mute on their own chat.
  const botChatChoice = row.thread.externalConversationId
    ? row.bot.conversationMode === "private"
      ? row.bot.memberThreads[0]?.reads[0]?.muted
      : row.bot.thread?.reads[0]?.muted
    : undefined;
  const mutedChoice = row.thread.reads[0]?.muted ?? botChatChoice ?? null;
  const mutedByDefault = chatMutedByDefault(row.bot, row.thread.groupId);
  if (!needsAttention(row.status)) return !(mutedChoice ?? mutedByDefault);
  if (row.userId !== viewerId) return false;
  // A routine's own switch decides its failures alone, as it does for the push.
  return runAttentionHears({
    muted: mutedChoice,
    mutedByDefault,
    routineNotify: row.status === "failed" ? (row.routine?.notify ?? null) : null,
  });
}

export async function listSpaceRuns(
  prisma: PrismaClient,
  actor: Actor,
  filter: "active" | "recent",
  status?: RunStatus,
  chats?: RunActivityChatFilter,
): Promise<RunActivityRow[]> {
  const sectionStatuses: readonly RunStatus[] =
    filter === "active" ? ACTIVE_RUN_STATUSES : TERMINAL_STATUSES;
  if (status && !sectionStatuses.includes(status)) return [];
  const statuses = status ? [status] : [...sectionStatuses];
  const spaceOwner = await safeIsSpaceOwner(prisma, actor);
  const rows = await prisma.run.findMany({
    where: {
      spaceId: actor.spaceId,
      bot: { archivedAt: null, AND: [visibleBotWhere(actor.userId, spaceOwner)] },
      // Another member's private or Business chat never shows up in anyone else's activity, nor a
      // direct chat the bot's current mode hides.
      thread: { ...memberVisibleWhere(actor.userId), ...businessVisibleWhere(actor.userId) },
      AND: [
        {
          OR: [
            { thread: { groupId: { not: null } } },
            { thread: { memberUserId: null }, bot: { conversationMode: { not: "private" } } },
            { thread: { memberUserId: actor.userId }, bot: { conversationMode: "private" } },
          ],
        },
      ],
      trigger: { notIn: [...ACTIVITY_HIDDEN_TRIGGERS] },
      status: { in: statuses },
      ...(filter === "recent"
        ? { id: { in: await latestFinishedRunPerChat(prisma, actor, statuses, spaceOwner, chats) } }
        : chats
          ? {
              OR: [
                { botId: { in: chats.bots }, thread: { groupId: null } },
                { thread: { groupId: { in: chats.groups } } },
              ],
            }
          : {}),
    },
    omit: { prompt: false },
    include: {
      bot: {
        select: {
          name: true,
          archivedAt: true,
          notifyOnFinish: true,
          conversationMode: true,
          // A member's mute of the bot covers its connected conversations too.
          thread: {
            select: { reads: { where: { userId: actor.userId }, select: { muted: true } } },
          },
          memberThreads: {
            where: { memberUserId: actor.userId },
            select: {
              reads: { where: { userId: actor.userId }, select: { muted: true } },
            },
          },
        },
      },
      // Scalars come back with an include; only relations go here.
      routine: { select: { notify: true } },
      sourceMessage: { select: { blocks: true } },
      thread: {
        select: {
          externalConversationId: true,
          reads: {
            where: { userId: actor.userId },
            select: { lastReadSeq: true, unread: true, muted: true },
          },
          groupId: true,
          group: { select: { name: true } },
        },
      },
    },
    orderBy:
      filter === "active"
        ? [{ updatedAt: "desc" }, { id: "desc" }]
        : [{ completedAt: "desc" }, { updatedAt: "desc" }, { id: "desc" }],
  });

  const cards = await waitingCardMessages(
    prisma,
    rows.filter((row) => !row.thread.externalConversationId && row.thread.reads[0]?.unread),
  );
  // Later unread replies must not bring a question the member already read back to the top.
  const actionable = rows.filter((row) => {
    if (!isRunWaitingOnUser(row.status)) return true;
    const card = cards.get(row.id);
    const read = row.thread.reads[0];
    return card && read && card.seq > read.lastReadSeq;
  });
  return actionable.map((row) => ({
    waitingMessageId: cards.get(row.id)?.id,
    runId: row.id,
    botId: row.botId,
    botName: row.bot.name,
    groupId: row.thread.groupId,
    groupName: row.thread.group ? row.thread.group.name : null,
    threadId: row.threadId,
    status: row.status as RunActivityRow["status"],
    trigger: row.trigger as RunActivityRow["trigger"],
    browserEgressRoute:
      row.userId === actor.userId &&
      (row.browserEgressRoute === "desktop" || row.browserEgressRoute === "cloud")
        ? row.browserEgressRoute
        : undefined,
    notificationsEnabled: activityAlertsEnabled(row, actor.userId),
    ...activityPreview({
      trigger: row.trigger,
      prompt: row.prompt,
      sourceBlocks: row.sourceMessage?.blocks,
    }),
    updatedAt: (filter === "recent" && row.completedAt
      ? row.completedAt
      : row.updatedAt
    ).toISOString(),
  }));
}

/** Recent lists chats keyed like `activitySections`, so one busy chat must not push the others out of the limit. */
async function latestFinishedRunPerChat(
  prisma: PrismaClient,
  actor: Actor,
  statuses: RunStatus[],
  spaceOwner: boolean,
  chats?: RunActivityChatFilter,
): Promise<string[]> {
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM (
      SELECT DISTINCT ON (COALESCE('group:' || t."groupId", 'bot:' || r."botId")) r.id, r."completedAt", r."updatedAt"
      FROM runs r
      JOIN threads t ON t.id = r."threadId"
      JOIN bots b ON b.id = r."botId"
      WHERE r."spaceId" = ${actor.spaceId}
        AND b."archivedAt" IS NULL
        AND ${visibleBotSql(actor.userId, spaceOwner, "b")}
        AND ${businessVisibleSql(actor.userId)}
        AND (
          t."groupId" IS NOT NULL
          OR (t."memberUserId" IS NULL AND b."conversationMode" <> 'private')
          OR (t."memberUserId" = ${actor.userId} AND b."conversationMode" = 'private')
        )
        AND r.trigger NOT IN (${Prisma.join([...ACTIVITY_HIDDEN_TRIGGERS])})
        AND r.status IN (${Prisma.join(statuses)})
        ${chats ? Prisma.sql`AND ((t."groupId" IS NULL AND r."botId" = ANY(${chats.bots}::text[])) OR t."groupId" = ANY(${chats.groups}::text[]))` : Prisma.empty}
      ORDER BY COALESCE('group:' || t."groupId", 'bot:' || r."botId"), r."completedAt" DESC, r."updatedAt" DESC, r.id DESC
    ) latest
    ORDER BY "completedAt" DESC, "updatedAt" DESC, id DESC
    LIMIT ${RECENT_LIMIT}`;
  return rows.map((row) => row.id);
}
