import type { Actor, BotShareMode, BotSharing, SetBotSharingInput } from "@rakazo/contracts";
import { InstructionVersionSchema, MessageBlock, ToolHistorySchema } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  cancelRunsInTransaction,
  IsolationError,
  JsonColumnMismatchError,
  Prisma,
  readJsonColumn,
  readMessageBlocks,
  reportJsonColumnOnce,
  visibleBotsWhere,
} from "@rakazo/db";

const SELECTED: BotShareMode = "selected";

type SharingBot = {
  id: string;
  spaceId: string;
  name: string;
  userId: string;
  access: string;
};

async function loadSharingBot(
  prisma: PrismaClient,
  actor: Actor,
  botId: string,
): Promise<SharingBot> {
  const bot = await prisma.bot.findFirst({
    where: { id: botId, ...visibleBotsWhere(actor) },
    select: { id: true, spaceId: true, name: true, userId: true, access: true },
  });
  if (!bot) throw new IsolationError();
  return bot;
}

/** Only the person who made a bot and the Space's owners decide who it is shared with. */
async function canManageSharing(
  prisma: PrismaClient,
  actor: Actor,
  bot: SharingBot,
): Promise<boolean> {
  if (bot.userId === actor.userId) return true;
  const owner = await prisma.spaceMember.findFirst({
    where: { spaceId: actor.spaceId, userId: actor.userId, role: { contains: "owner" } },
    select: { id: true },
  });
  return Boolean(owner);
}

async function sharingOf(
  prisma: PrismaClient,
  bot: SharingBot,
  canManage: boolean,
): Promise<BotSharing> {
  const [members, owners] = await Promise.all([
    prisma.botMember.findMany({
      where: { botId: bot.id },
      select: { userId: true },
      orderBy: { createdAt: "asc" },
    }),
    prisma.spaceMember.findMany({
      where: { spaceId: bot.spaceId, role: { contains: "owner" } },
      select: { userId: true },
    }),
  ]);
  return {
    mode: bot.access === SELECTED ? SELECTED : "space",
    memberIds: canManage ? members.map((member) => member.userId) : [],
    memberCount: members.length,
    alwaysIds: [...new Set([bot.userId, ...owners.map((owner) => owner.userId)])],
    canManage,
  };
}

export async function getBotSharing(
  prisma: PrismaClient,
  actor: Actor,
  botId: string,
): Promise<BotSharing> {
  const bot = await loadSharingBot(prisma, actor, botId);
  return sharingOf(prisma, bot, await canManageSharing(prisma, actor, bot));
}

async function assertMembersInSpace(
  prisma: Pick<PrismaClient, "spaceMember">,
  spaceId: string,
  memberIds: string[],
) {
  if (!memberIds.length) return;
  const members = await prisma.spaceMember.findMany({
    where: { spaceId, userId: { in: memberIds } },
    select: { userId: true },
  });
  const found = new Set(members.map((member) => member.userId));
  if (memberIds.some((userId) => !found.has(userId))) {
    throw new ClientError(
      "BAD_REQUEST",
      "Some of the people chosen are not in this Space. Reload the member list and try again.",
    );
  }
}

/**
 * Refuses a sharing request before anything else moves for it, such as a bot's computer.
 * `setBotSharing` checks the same things again under the bot's lock.
 */
export async function assertBotSharingChange(
  prisma: PrismaClient,
  actor: Actor,
  input: SetBotSharingInput,
): Promise<void> {
  const bot = await loadSharingBot(prisma, actor, input.botId);
  if (!(await canManageSharing(prisma, actor, bot))) {
    throw new ClientError(
      "FORBIDDEN",
      "Only the bot's creator or a Space owner can change who it is shared with.",
    );
  }
  if (input.mode === SELECTED) {
    await assertMembersInSpace(prisma, actor.spaceId, [...new Set(input.memberIds)]);
  }
}

const SHARING_WIDEN_REFUSAL =
  "Widening this bot would show work from a bot its creator has not opened to these people. Ask that bot's creator or a Space owner to widen it too.";

const SHARING_HISTORY_REFUSAL =
  "This bot has read another chat or ticket, so widening it could show their private work. Keep it with the same people or start a new bot.";

const SHARING_UNCHECKED_REFUSAL =
  "This bot's history is too large or unreadable to check, so it cannot be opened to more people. Keep it with the same people or start a new bot.";

/** Cap a widening check; refusing is safer than scanning an unbounded chat while sharing changes. */
const MAX_CONTENT_ROWS = 1_000;
/** A delivery can commit just as the pre-lock scan reads, so recheck a short overlap under the lock. */
const CONTENT_RECHECK_OVERLAP_MS = 5 * 60_000;

/** Tools whose kept calls may have put another chat's or bot's work in this one. */
const CROSS_CHAT_READ_TOOLS = new Set([
  "search_history",
  "read_history",
  "list_fleet",
  "schedule_list",
  "board_tickets",
  "ticket_get",
  "ticket_update",
]);

type ContentRange = { since?: Date; until?: Date };
type BotContent = {
  sourceIds: string[];
  readOtherChats: boolean;
  unreadable: boolean;
};
type ContentReader = Pick<Prisma.TransactionClient, "$queryRaw" | "message" | "bot">;

function callArguments(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return null;
  }
}

/** Whether a kept tool step could have read another chat, or a ticket filed on another bot. */
function stepReadsOtherChat(step: unknown, botId: string, threadId: string): boolean {
  // A step whose calls were not all kept cannot prove it stayed in this chat.
  if (!step || typeof step !== "object") return true;
  const { tool, calls } = step as { tool?: unknown; calls?: unknown };
  if (typeof tool !== "string" || !CROSS_CHAT_READ_TOOLS.has(tool)) return false;
  // Without kept arguments, the call cannot prove it stayed in this chat.
  if (!Array.isArray(calls) || calls.length === 0) return true;
  for (const call of calls) {
    if (!call || typeof call !== "object") return true;
    const args = callArguments((call as { arguments?: string }).arguments);
    if (!args) return true;
    if (tool === "search_history") {
      if (args.scope === "my_chats") return true;
      continue;
    }
    if (tool === "read_history") {
      if (typeof args.threadId === "string" && args.threadId.trim() && args.threadId !== threadId)
        return true;
      continue;
    }
    if (tool === "list_fleet") {
      // With bot_id it returns that bot's full instructions; the roster alone has none.
      if (typeof args.bot_id === "string" && args.bot_id.trim() && args.bot_id.trim() !== botId)
        return true;
      continue;
    }
    if (tool === "schedule_list") {
      // It lists another bot's routines and their prompts when given a bot id or name.
      if (typeof args.bot_id === "string" && args.bot_id.trim())
        return args.bot_id.trim() !== botId;
      if (typeof args.bot_name === "string" && args.bot_name.trim()) return true;
      continue;
    }
    if (tool === "board_tickets") {
      if (args.ownerBotId !== botId) return true;
      continue;
    }
    // ticket_get and ticket_update can name any ticket this bot may read, including another bot's.
    return true;
  }
  return false;
}

/**
 * What this bot holds from other chats: bot messages (read through the client, because sealed
 * blocks keep only `kind`), work filed by other bots' runs, and tickets.
 */
async function loadBotContent(
  reader: ContentReader,
  botId: string,
  range: ContentRange = {},
): Promise<BotContent> {
  const messageSince = range.since ? Prisma.sql`AND m."createdAt" >= ${range.since}` : Prisma.empty;
  const messageUntil = range.until ? Prisma.sql`AND m."createdAt" < ${range.until}` : Prisma.empty;
  const artifactSince = range.since
    ? Prisma.sql`AND a."createdAt" >= ${range.since}`
    : Prisma.empty;
  const artifactUntil = range.until ? Prisma.sql`AND a."createdAt" < ${range.until}` : Prisma.empty;
  const routineSince = range.since ? Prisma.sql`AND r."createdAt" >= ${range.since}` : Prisma.empty;
  const routineUntil = range.until ? Prisma.sql`AND r."createdAt" < ${range.until}` : Prisma.empty;
  const [rows, messages, instructions] = await Promise.all([
    reader.$queryRaw<Array<{ botId: string | null }>>(Prisma.sql`
      SELECT DISTINCT r."botId" AS "botId"
      FROM artifacts a
      JOIN runs r ON r.id = a."runId"
      WHERE a."botId" = ${botId} AND r."botId" <> ${botId}
      ${artifactSince} ${artifactUntil}
      UNION
      SELECT DISTINCT r."botId" AS "botId"
      FROM messages m
      JOIN threads t ON t.id = m."threadId"
      JOIN runs r ON r.id = m."runId"
      WHERE t."botId" = ${botId} AND r."botId" <> ${botId}
      ${messageSince} ${messageUntil}
      -- A handover changes updatedAt, not createdAt, so tickets and their comments are not
      -- time-scoped: the locked recheck must see an older ticket handed over mid-change.
      UNION
      SELECT DISTINCT COALESCE(c."authorBotId", c."authorBotIdSnapshot") AS "botId"
      FROM ticket_comments c
      JOIN tickets t ON t.id = c."ticketId"
      WHERE t."assigneeBotId" = ${botId}
        AND COALESCE(c."authorBotId", c."authorBotIdSnapshot") IS NOT NULL
      UNION
      SELECT DISTINCT COALESCE(t."createdByBotId", t."createdByBotIdSnapshot") AS "botId"
      FROM tickets t
      WHERE t."assigneeBotId" = ${botId}
        AND COALESCE(t."createdByBotId", t."createdByBotIdSnapshot") IS NOT NULL
      UNION
      SELECT DISTINCT r."createdByBotId" AS "botId"
      FROM routines r
      WHERE r."botId" = ${botId} AND r."createdByBotId" IS NOT NULL
      ${routineSince} ${routineUntil}
      LIMIT ${MAX_CONTENT_ROWS + 1}
    `),
    reader.message.findMany({
      where: {
        thread: { botId },
        ...(range.since || range.until
          ? {
              createdAt: {
                ...(range.since ? { gte: range.since } : {}),
                ...(range.until ? { lt: range.until } : {}),
              },
            }
          : {}),
        OR: [
          { blocks: { array_contains: [{ kind: "bot_message_received" }] } },
          { blocks: { array_contains: [{ kind: "steps" }] } },
          { toolHistory: { not: null } },
        ],
      },
      select: { id: true, threadId: true, blocks: true, toolHistory: true },
      take: MAX_CONTENT_ROWS + 1,
    }),
    reader.bot.findUnique({
      where: { id: botId },
      select: { instructionsAuthorBotId: true, instructionHistory: true },
    }),
  ]);
  const sourceIds = new Set(
    rows.map((row) => row.botId).filter((id): id is string => Boolean(id) && id !== botId),
  );
  let readOtherChats = false;
  let unreadable = rows.length > MAX_CONTENT_ROWS || messages.length > MAX_CONTENT_ROWS;
  if (instructions?.instructionsAuthorBotId && instructions.instructionsAuthorBotId !== botId) {
    sourceIds.add(instructions.instructionsAuthorBotId);
  }
  if (instructions?.instructionHistory) {
    const row = { table: "bots", column: "instructionHistory", id: botId };
    try {
      const versions = readJsonColumn(
        InstructionVersionSchema.array(),
        instructions.instructionHistory,
        row,
        "reject",
      );
      for (const version of versions) {
        if (version.authorBotId && version.authorBotId !== botId)
          sourceIds.add(version.authorBotId);
      }
    } catch (error) {
      if (!(error instanceof JsonColumnMismatchError)) throw error;
      reportJsonColumnOnce(
        "Bot instruction history cannot be read; sharing cannot widen this bot",
        row,
      );
      unreadable = true;
    }
  }
  for (const message of messages) {
    const { blocks, intact } = readMessageBlocks(message);
    if (!intact) unreadable = true;
    let stepCount = 0;
    for (const block of blocks) {
      if (block.kind === "steps") stepCount += block.steps.length;
      if (block.kind !== "bot_message_received") continue;
      const parsed = MessageBlock.safeParse(block);
      if (!parsed.success || parsed.data.kind !== "bot_message_received") {
        unreadable = true;
        continue;
      }
      if (parsed.data.fromBotId !== botId) sourceIds.add(parsed.data.fromBotId);
    }
    // A reply with steps but no kept calls, or with a history that lost some, cannot prove that
    // none of those calls read another chat.
    if (stepCount > 0 && !message.toolHistory) {
      unreadable = true;
      continue;
    }
    if (!message.toolHistory) continue;
    const row = { table: "messages", column: "toolHistory", id: message.id };
    try {
      const history = readJsonColumn(ToolHistorySchema, message.toolHistory, row, "reject");
      if (history.steps.length !== stepCount) unreadable = true;
      if (history.steps.some((step) => stepReadsOtherChat(step, botId, message.threadId)))
        readOtherChats = true;
    } catch (error) {
      if (!(error instanceof JsonColumnMismatchError)) throw error;
      // An unreadable kept history cannot prove the bot stayed in its own chat.
      reportJsonColumnOnce("Kept tool history cannot be read; sharing cannot widen this bot", row);
      unreadable = true;
    }
  }
  return { sourceIds: [...sourceIds], readOtherChats, unreadable };
}

function combineContent(first: BotContent | undefined, second: BotContent | undefined): BotContent {
  return {
    sourceIds: [...new Set([...(first?.sourceIds ?? []), ...(second?.sourceIds ?? [])])],
    readOtherChats: Boolean(first?.readOtherChats || second?.readOtherChats),
    unreadable: Boolean(first?.unreadable || second?.unreadable),
  };
}

/**
 * A bot may only open its chat to more people when whoever can manage every bot that put work there
 * agrees. Otherwise widening would reveal a private bot's message, file or ticket to someone its
 * creator never chose. Source rows are locked in id order, like delivery.
 */
async function assertWideningKeepsBotContent(
  tx: Prisma.TransactionClient,
  bot: SharingBot,
  actor: Actor,
  actorIsOwner: boolean,
  checked?: BotContent,
  checkedAt?: Date,
) {
  const recent = checkedAt
    ? await loadBotContent(tx, bot.id, {
        since: new Date(checkedAt.getTime() - CONTENT_RECHECK_OVERLAP_MS),
      })
    : undefined;
  const content = checked ? combineContent(checked, recent) : await loadBotContent(tx, bot.id);
  if (content.unreadable) throw new ClientError("CONFLICT", SHARING_UNCHECKED_REFUSAL);
  // History and ticket reads are not bot-to-bot messages, so their source bot is not on the row.
  // A read of another chat cannot be narrowed later, so this bot must stay with the same people.
  if (content.readOtherChats) throw new ClientError("CONFLICT", SHARING_HISTORY_REFUSAL);
  const sourceIds = content.sourceIds.sort();
  for (const sourceId of sourceIds)
    await tx.$queryRaw`SELECT id FROM bots WHERE id = ${sourceId} FOR NO KEY UPDATE`;
  if (!sourceIds.length) return;
  const sources = await tx.bot.findMany({
    where: { id: { in: sourceIds }, spaceId: bot.spaceId },
    select: { id: true, name: true, access: true, userId: true },
  });
  const byId = new Map(sources.map((source) => [source.id, source]));
  const unsafe: string[] = [];
  for (const sourceId of sourceIds) {
    const source = byId.get(sourceId);
    // A deleted bot's work can no longer be checked, so it cannot be opened to more people.
    if (!source) {
      unsafe.push("a deleted bot");
      continue;
    }
    if (source.access === "space") continue;
    // Its creator or a Space owner must open it too. The same person may create both bots, so a
    // pair that exchanged work can still be widened one after the other.
    if (source.userId === actor.userId || actorIsOwner) continue;
    unsafe.push(source.name);
  }
  if (unsafe.length) {
    throw new ClientError(
      "CONFLICT",
      `${SHARING_WIDEN_REFUSAL} (${[...new Set(unsafe)].join(", ")})`,
    );
  }
}

export async function setBotSharing(
  prisma: PrismaClient,
  actor: Actor,
  input: SetBotSharingInput,
): Promise<BotSharing> {
  const bot = await loadSharingBot(prisma, actor, input.botId);
  if (!(await canManageSharing(prisma, actor, bot))) {
    throw new ClientError(
      "FORBIDDEN",
      "Only the bot's creator or a Space owner can change who it is shared with.",
    );
  }
  const memberIds = [...new Set(input.memberIds)];
  const initialMembers =
    input.mode === SELECTED
      ? await prisma.botMember.findMany({
          where: { botId: bot.id },
          select: { userId: true },
        })
      : [];
  const likelyWidening =
    input.mode === "space"
      ? bot.access !== "space"
      : bot.access === SELECTED &&
        memberIds.some((userId) => !initialMembers.some((member) => member.userId === userId));
  const checkedAt = new Date();
  // Read the bot's content before taking its row lock, so delivery and ticket handoffs do not wait
  // behind a long history. The transaction rechecks only the short overlap after this scan.
  const checkedContent = likelyWidening ? await loadBotContent(prisma, bot.id) : undefined;

  await prisma.$transaction(async (tx) => {
    // Serialise with bot-to-bot delivery and ticket handoffs, which hold this row while they check
    // that the audience still fits. FOR NO KEY UPDATE still lets a new row's foreign key check.
    await tx.$queryRaw(Prisma.sql`SELECT id FROM "bots" WHERE id = ${bot.id} FOR NO KEY UPDATE`);

    const current = await tx.bot.findFirst({
      where: { id: bot.id, ...visibleBotsWhere(actor) },
      select: { id: true, spaceId: true, name: true, userId: true, access: true },
    });
    if (!current) throw new IsolationError();
    // Hold the membership row while deciding: a departure cannot remove the owner's standing
    // between this read and the sharing update.
    const [membership] = await tx.$queryRaw<Array<{ role: string }>>`
      SELECT role FROM "space_members"
      WHERE "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId}
      FOR SHARE
    `;
    const actorIsOwner = Boolean(membership?.role.includes("owner"));
    if (current.userId !== actor.userId && !actorIsOwner) {
      throw new ClientError(
        "FORBIDDEN",
        "Only the bot's creator or a Space owner can change who it is shared with.",
      );
    }

    if (input.mode === SELECTED) {
      const computer = await tx.bot.findFirst({
        where: { id: current.id },
        select: { computer: { select: { scope: true } } },
      });
      if (computer?.computer?.scope !== "dedicated") {
        throw new ClientError(
          "CONFLICT",
          `Give ${current.name} its own computer before sharing it with only some people. A Team Computer's files are shared by everyone in the Space.`,
        );
      }
      await assertMembersInSpace(tx, actor.spaceId, memberIds);
    }

    const owners = await tx.spaceMember.findMany({
      where: { spaceId: actor.spaceId, role: { contains: "owner" } },
      select: { userId: true },
    });
    const ownerIds = owners.map((owner) => owner.userId);
    const currentMembers = await tx.botMember.findMany({
      where: { botId: current.id },
      select: { userId: true },
    });
    const widening =
      input.mode === "space"
        ? current.access !== "space"
        : current.access === "selected" &&
          memberIds.some((userId) => !currentMembers.some((member) => member.userId === userId));
    if (widening)
      await assertWideningKeepsBotContent(
        tx,
        current,
        actor,
        actorIsOwner,
        checkedContent,
        checkedAt,
      );

    await tx.bot.update({
      where: { id: current.id },
      data: { access: input.mode, screenGeneration: { increment: 1 } },
    });
    if (input.mode !== SELECTED) return;
    // A routine belongs to the person who made it. Someone who can no longer see the bot, or a
    // group this change hides from them, must not keep waking work on a schedule.
    const allowed = new Set([current.userId, ...memberIds, ...ownerIds]);
    const removedFrom = {
      userId: { notIn: [...allowed] },
      OR: [{ botId: bot.id }, { thread: { group: { members: { some: { botId: bot.id } } } } }],
    };
    await tx.routine.updateMany({
      where: removedFrom,
      data: { active: false, nextRunAt: null, resumeOnRestore: false },
    });
    // A queued run would start in the bot's chat as someone who can no longer see it. Their
    // steering messages would start one later, so both go in the same sharing transaction.
    const removedRuns = await tx.run.findMany({
      where: { ...removedFrom, status: { in: [...ACTIVE_RUN_STATUSES] } },
      select: { id: true, taskId: true, userId: true, spaceId: true },
    });
    if (removedRuns.length) await cancelRunsInTransaction(tx, removedRuns, new Date());
    await tx.steeringMessage.deleteMany({
      where: { userId: { notIn: [...allowed] }, botId: bot.id },
    });
    await tx.botMember.deleteMany({
      where: { botId: current.id, userId: { notIn: memberIds } },
    });
    if (memberIds.length > 0) {
      await tx.botMember.createMany({
        data: memberIds.map((userId) => ({
          botId: current.id,
          spaceId: actor.spaceId,
          userId,
        })),
        skipDuplicates: true,
      });
    }
  });

  return sharingOf(prisma, { ...bot, access: input.mode }, true);
}
