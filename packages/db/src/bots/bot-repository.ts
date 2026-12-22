import type {
  Actor,
  Bot,
  BotAvatarSet,
  BotSection,
  ConversationMode,
  ListedBot,
  MessageBlock,
  SpaceBot,
} from "@rakazo/contracts";
import {
  canonicalPiProviderId,
  DEFAULT_NEW_BOT_AVATAR_SET,
  disabledBuiltinToolSet,
  InstructionVersionSchema,
  initialBotMemory,
  resolveBotAvatarSet,
  withRetiredBuiltinToolNames,
} from "@rakazo/contracts";
import { ClientError, displayName, phoneCallSettings, ringingCall } from "@rakazo/core";
import { isOwnerRole } from "../billing/billing.js";
import type { ComputerMode } from "../computers/computers.js";
import {
  ensureComputerRecord,
  newComputerKind,
  parseComputerMode,
  resolveDefaultComputerMode,
  teamComputerUserId,
} from "../computers/computers.js";
import type { Prisma, PrismaClient } from "../database/client.js";
import { isUniqueViolation } from "../database/prisma-errors.js";
import { BotSectionNameConflictError, IsolationError } from "../database/scope.js";
import { withTransactionRetry } from "../database/transaction-retry.js";
import {
  BotCreationLockedError,
  lockSpacePolicy,
  mayCreateBots,
  readSpacePolicy,
} from "../spaces/space-policy.js";
import { lockSpaceForContentCreation } from "../spaces/spaces.js";
import { createThreadMessageInTransaction } from "../threads/messages.js";
import { withNewestThreadMessages } from "../threads/preview-messages.js";
import {
  activeRunSelection,
  previewFromBlocks,
  primaryActiveRun,
  threadRunStatus,
  withLatestBotRuns,
} from "../threads/thread-listing.js";
import { readStateFor, snoozedUntilFor, unreadFor } from "../threads/thread-reads.js";
import {
  botAccessOf,
  canEditBotRecord,
  canManageBotAccessRecord,
  canViewBotRecord,
  safeIsSpaceOwner,
  visibleBotWhere,
} from "./bot-access.js";
import { chooseBotAvatar } from "./bot-avatar-choice.js";
import { botThreadPreviews } from "./bot-previews.js";
import {
  assertCanChangeBot,
  assertCanChangeLockedBot,
  conversationModeOf,
  ensureMemberThread,
  ensureMemberThreads,
  isPrivateBot,
  memberVisibleWhere,
} from "./member-threads.js";

function isBotCreateConflict(error: unknown, clientId?: string): boolean {
  if (!isUniqueViolation(error)) return false;
  const target = (error as { meta?: { target?: string[] | string } }).meta?.target;
  if (target == null) return true;
  const fields = Array.isArray(target) ? target : [target];
  return fields.some(
    (field) =>
      field.includes("spawnKey") ||
      (clientId !== undefined && (field === "id" || field === "bots_pkey")),
  );
}

function rosterRunErrorId(
  latestRun: { id: string; status: string } | undefined,
  activeRun: { status: string } | undefined,
): string | null {
  if (
    latestRun?.status !== "failed" ||
    activeRun?.status === "waiting_input" ||
    activeRun?.status === "waiting_takeover"
  ) {
    return null;
  }
  return latestRun.id;
}

// Roster rows show when the chat last moved. Bot.updatedAt also moves on settings, pin,
// section and reorder writes, so the newest message's time wins when the chat has one.
function rosterUpdatedAt(newestMessage: { createdAt: Date } | undefined, botUpdatedAt: Date) {
  return newestMessage?.createdAt ?? botUpdatedAt;
}

function mapBot(
  bot: {
    id: string;
    spaceId: string;
    userId?: string;
    name: string;
    description: string;
    instructions?: string;
    color: string;
    avatarSet?: string;
    notifyOnFinish: boolean;
    pinned: boolean;
    sectionId: string | null;
    archivedAt: Date | null;
    parentBotId: string | null;
    memoryScope: string | null;
    createdAt: Date;
    updatedAt: Date;
    thread: { id: string; reads: Array<{ unread: boolean; snoozedUntil: Date | null }> } | null;
    computer: { scope: string } | null;
    voiceId?: string | null;
    autoSpeak?: boolean;
    modelProvider?: string | null;
    modelId?: string | null;
    modelCredentialId?: string | null;
    thinkingLevel?: string | null;
    teamChatAmbientEnabled?: boolean;
    teamChatRules?: string;
    crossSpaceCommunication?: boolean;
    dailyCheckIns?: boolean;
    fleetManagement?: boolean;
    replyMode?: string;
    disabledBuiltinTools?: string[];
    webhookSecretId?: string | null;
    spawnKey?: string | null;
    conversationMode?: string;
    access?: string;
  },
  preview = "",
  status = "idle",
  runErrorId: string | null = null,
  updatedAt: Date = bot.updatedAt,
  incomingCall: Bot["incomingCall"] = null,
): ListedBot {
  if (!bot.thread) {
    throw new IsolationError("Bot is missing its thread");
  }
  return {
    id: bot.id,
    spaceId: bot.spaceId,
    ownerId: bot.userId,
    name: bot.name,
    title: "",
    description: bot.description,
    instructions: bot.instructions ?? "",
    color: bot.color,
    avatarSet: resolveBotAvatarSet(bot.avatarSet),
    notifyOnFinish: bot.notifyOnFinish,
    pinned: bot.pinned,
    sectionId: bot.sectionId,
    archivedAt: bot.archivedAt?.toISOString() ?? null,
    unread: unreadFor(bot.thread),
    snoozedUntil: snoozedUntilFor(bot.thread),
    parentBotId: bot.parentBotId,
    memoryScope: bot.memoryScope as "isolated" | "shared" | null,
    threadId: bot.thread.id,
    preview,
    status,
    runErrorId,
    computerMode: bot.computer ? parseComputerMode(bot.computer.scope) : "team",
    createdAt: bot.createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
    voiceId: bot.voiceId ?? null,
    autoSpeak: bot.autoSpeak ?? false,
    modelProvider: bot.modelProvider ? canonicalPiProviderId(bot.modelProvider) : null,
    modelId: bot.modelId ?? null,
    modelCredentialId: bot.modelCredentialId ?? null,
    thinkingLevel: (bot.thinkingLevel as Bot["thinkingLevel"]) ?? null,
    teamChatAmbientEnabled: bot.teamChatAmbientEnabled ?? false,
    teamChatRules: bot.teamChatRules ?? "",
    crossSpaceCommunication: bot.crossSpaceCommunication ?? true,
    dailyCheckIns: bot.dailyCheckIns ?? true,
    fleetManagement: bot.fleetManagement ?? true,
    replyMode: bot.replyMode === "messages" ? "messages" : "chat",
    // Stored lists may name a tool that no longer exists; settings resend what they read.
    disabledBuiltinTools: [...disabledBuiltinToolSet(bot.disabledBuiltinTools)],
    webhookConfigured: Boolean(bot.webhookSecretId),
    spawnKey: bot.spawnKey ?? null,
    conversationMode: conversationModeOf(bot),
    access: botAccessOf(bot),
    incomingCall,
  };
}

/** A bot's active runs as a viewer may know of them: another member's private chat stays idle. */
function viewerActiveRuns(userId: string) {
  return {
    ...activeRunSelection,
    where: { ...activeRunSelection.where, thread: memberVisibleWhere(userId) },
  };
}

/**
 * A private bot shows each member their own chat: its thread, unread state and runs come from
 * that chat alone, never the shared one or another member's.
 */
function withViewerThread<
  Thread extends { id: string },
  T extends {
    conversationMode: string;
    thread: Thread | null;
    memberThreads: Thread[];
    runs: Array<{ threadId: string }>;
  },
>(bot: T): Omit<T, "memberThreads"> {
  const { memberThreads, ...rest } = bot;
  if (!isPrivateBot(bot)) return rest;
  const thread = memberThreads[0] ?? null;
  return { ...rest, thread, runs: bot.runs.filter((run) => run.threadId === thread?.id) };
}

/** Gives the viewer a chat with each private bot in these Spaces before the roster reads them. */
async function ensureViewerMemberThreads(
  prisma: PrismaClient,
  where: Prisma.BotWhereInput,
  userId: string,
) {
  const bots = await prisma.bot.findMany({
    where: { ...where, conversationMode: "private" },
    select: { id: true, spaceId: true, conversationMode: true },
  });
  const bySpace = new Map<string, string[]>();
  for (const bot of bots.filter(isPrivateBot))
    bySpace.set(bot.spaceId, [...(bySpace.get(bot.spaceId) ?? []), bot.id]);
  for (const [spaceId, botIds] of bySpace) {
    await ensureMemberThreads(prisma, { spaceId, userId, botIds });
  }
}

/**
 * Reads bots after giving the viewer their private chats, and once more when a bot switched to
 * private between the two, so the list always has a chat for every bot.
 */
async function readWithViewerThreads<
  Row extends { conversationMode?: string | null; memberThreads: unknown[] },
>(
  prisma: PrismaClient,
  where: Prisma.BotWhereInput,
  userId: string,
  read: () => Promise<Row[]>,
  firstRows?: Row[],
): Promise<Row[]> {
  const rows = firstRows ?? (await read());
  if (!rows.some((row) => isPrivateBot(row) && row.memberThreads.length === 0)) return rows;
  await ensureViewerMemberThreads(prisma, where, userId);
  return read();
}

function botHistory(bot: { instructionHistory?: unknown }) {
  return {
    instructionHistory: InstructionVersionSchema.array().parse(bot.instructionHistory ?? []),
  };
}

export function createRepos(
  prisma: PrismaClient,
  capabilities: { phoneCallsEnabled?: boolean; phoneCallRingSeconds?: number } = {},
) {
  async function listBotSectionsForSpaces(
    spaceIds: string[],
  ): Promise<Array<BotSection & { spaceId: string }>> {
    if (spaceIds.length === 0) return [];
    const sections = await prisma.botSection.findMany({
      where: { spaceId: { in: spaceIds } },
      orderBy: [{ position: "asc" }, { createdAt: "asc" }],
    });
    return sections.map((section) => ({
      id: section.id,
      spaceId: section.spaceId,
      name: section.name,
      position: section.position,
      createdAt: section.createdAt.toISOString(),
      updatedAt: section.updatedAt.toISOString(),
    }));
  }

  async function listSpaceBotsForSpaces(spaceIds: string[], userId: string): Promise<SpaceBot[]> {
    if (spaceIds.length === 0) return [];
    const memberships =
      typeof prisma.spaceMember?.findMany === "function"
        ? await prisma.spaceMember.findMany({
            where: { spaceId: { in: spaceIds }, userId },
            select: { spaceId: true, role: true },
          })
        : spaceIds.map((spaceId) => ({ spaceId, role: "member" }));
    const ownerSpaceIds = memberships.filter((m) => isOwnerRole(m.role)).map((m) => m.spaceId);
    const ownerSpaceSet = new Set(ownerSpaceIds);
    const memberSpaceIds = memberships.filter((m) => !isOwnerRole(m.role)).map((m) => m.spaceId);
    if (ownerSpaceIds.length === 0 && memberSpaceIds.length === 0) return [];
    const where: Prisma.BotWhereInput = {
      archivedAt: null,
      OR: [
        ...(ownerSpaceIds.length > 0 ? [{ spaceId: { in: ownerSpaceIds } }] : []),
        ...(memberSpaceIds.length > 0
          ? [{ spaceId: { in: memberSpaceIds }, AND: [visibleBotWhere(userId, false)] }]
          : []),
      ],
    };
    const read = () =>
      prisma.bot.findMany({
        where,
        select: {
          id: true,
          spaceId: true,
          userId: true,
          name: true,
          color: true,
          avatarSet: true,
          notifyOnFinish: true,
          pinned: true,
          sectionId: true,
          updatedAt: true,
          parentBotId: true,
          conversationMode: true,
          access: true,
          members: { where: { userId }, select: { role: true } },
          thread: { select: { id: true, reads: readStateFor(userId) } },
          memberThreads: {
            where: { memberUserId: userId },
            select: { id: true, reads: readStateFor(userId) },
          },
          runs: viewerActiveRuns(userId),
        },
        orderBy: [{ pinned: "desc" }, { position: "asc" }, { createdAt: "asc" }],
      });
    const rows = (await readWithViewerThreads(prisma, where, userId, read)).map(withViewerThread);
    const bots = await withNewestThreadMessages(prisma, await withLatestBotRuns(prisma, rows), 1);
    return bots.map((bot) => {
      if (!bot.thread) throw new IsolationError("Bot is missing its thread");
      const activeRun = primaryActiveRun(bot.runs);
      const spaceOwner = ownerSpaceSet.has(bot.spaceId);
      return {
        id: bot.id,
        spaceId: bot.spaceId,
        name: bot.name,
        title: "",
        color: bot.color,
        avatarSet: resolveBotAvatarSet(bot.avatarSet),
        notifyOnFinish: bot.notifyOnFinish,
        pinned: bot.pinned,
        sectionId: bot.sectionId,
        unread: unreadFor(bot.thread),
        snoozedUntil: snoozedUntilFor(bot.thread),
        parentBotId: bot.parentBotId,
        preview: previewFromBlocks(bot.thread.messages[0]?.blocks),
        status: activeRun?.status ?? "idle",
        threadStatus: threadRunStatus(bot.runs, bot.thread.id),
        runErrorId: rosterRunErrorId(bot.thread.runs[0], activeRun),
        updatedAt: rosterUpdatedAt(bot.thread.messages[0], bot.updatedAt).toISOString(),
        conversationMode: conversationModeOf(bot),
        access: botAccessOf(bot),
        canEdit: canEditBotRecord(bot, userId, spaceOwner, bot.members?.[0]?.role),
        canManageAccess: canManageBotAccessRecord(bot, userId, spaceOwner),
      };
    });
  }

  async function readBotViews(
    actor: Actor,
    options: { archived?: boolean; botId?: string; detail?: boolean },
  ): Promise<Bot[]> {
    const spaceBots = {
      id: options.botId,
      spaceId: actor.spaceId,
      archivedAt: options.archived ? { not: null } : null,
    } satisfies Prisma.BotWhereInput;
    const read = (where: Prisma.BotWhereInput) =>
      prisma.bot.findMany({
        where,
        omit: {
          instructionHistory: !options.detail,
          instructions: !options.detail,
        },
        include: {
          thread: { include: { reads: readStateFor(actor.userId) } },
          memberThreads: {
            where: { memberUserId: actor.userId },
            include: { reads: readStateFor(actor.userId) },
          },
          members: {
            where: { userId: actor.userId },
            select: { role: true },
          },
          runs: viewerActiveRuns(actor.userId),
          computer: { select: { scope: true } },
        },
        orderBy: [{ pinned: "desc" }, { position: "asc" }, { createdAt: "asc" }],
      });
    // The request already read the membership; look up its role only when another person's bot needs it.
    const spaceRows = await read(spaceBots);
    const spaceOwner = spaceRows.some((bot) => bot.userId !== actor.userId)
      ? await safeIsSpaceOwner(prisma, actor)
      : false;
    const where = { ...spaceBots, AND: [visibleBotWhere(actor.userId, spaceOwner)] };
    const visibleRows = spaceRows.filter((bot) => canViewBotRecord(bot, actor.userId, spaceOwner));
    const rows = (
      await readWithViewerThreads(prisma, where, actor.userId, () => read(where), visibleRows)
    ).map(withViewerThread);
    const threadIds = rows.flatMap((bot) => (bot.thread ? [bot.thread.id] : []));
    const profile = options.detail && rows[0]?.avatarSetPinned ? rows[0] : undefined;
    const [bots, callMessages, { previews, newestAt }, avatarOwner] = await Promise.all([
      withLatestBotRuns(prisma, rows),
      capabilities.phoneCallsEnabled && threadIds.length
        ? prisma.message.findMany({
            where: {
              threadId: { in: threadIds },
              createdAt: {
                gt: new Date(
                  Date.now() -
                    (capabilities.phoneCallRingSeconds ??
                      phoneCallSettings().phoneCallRingSeconds) *
                      1000,
                ),
              },
              role: "bot",
              clientNonce: { startsWith: "call:", endsWith: ":request" },
            },
            orderBy: { seq: "desc" },
            distinct: ["threadId"],
            select: { threadId: true, role: true, blocks: true },
          })
        : Promise.resolve([]),
      botThreadPreviews(prisma, threadIds),
      profile
        ? prisma.user.findUnique({
            where: { id: profile.userId },
            select: { botAvatarSet: true },
          })
        : Promise.resolve(undefined),
    ]);
    const callsByThread = new Map(callMessages.map((message) => [message.threadId, message]));
    return bots.map((bot) => {
      const threadId = bot.thread?.id;
      const activeRun = primaryActiveRun(bot.runs);
      const mapped = mapBot(
        bot,
        (threadId && previews.get(threadId)) || "",
        activeRun?.status ?? "idle",
        rosterRunErrorId(bot.thread?.runs[0], activeRun),
        (threadId && newestAt.get(threadId)) || bot.updatedAt,
        ringingCall(threadId && callsByThread.has(threadId) ? [callsByThread.get(threadId)!] : []),
      );
      const canManageAccess = canManageBotAccessRecord(bot, actor.userId, spaceOwner);
      const canEdit = canEditBotRecord(bot, actor.userId, spaceOwner, bot.members?.[0]?.role);
      return {
        ...mapped,
        threadStatus: threadRunStatus(bot.runs, mapped.threadId),
        canChangeConversationMode: canManageAccess,
        canEdit,
        canManageAccess,
        ...(options.detail && {
          ...botHistory(bot),
          speakInExternalMeetings: bot.speakInExternalMeetings,
          speakInInternalMeetings: bot.speakInInternalMeetings,
          avatarSetPinned: bot.avatarSetPinned,
          defaultAvatarSet: avatarOwner ? resolveBotAvatarSet(avatarOwner.botAvatarSet) : undefined,
        }),
      };
    });
  }

  async function viewerBot(actor: Actor, botId: string): Promise<Bot> {
    const [bot] = await readBotViews(actor, { botId, detail: true });
    if (!bot) throw new IsolationError();
    return bot;
  }

  return {
    async listBotSections(actor: Actor): Promise<BotSection[]> {
      return (await listBotSectionsForSpaces([actor.spaceId])).map(
        ({ spaceId: _spaceId, ...section }) => section,
      );
    },

    listBotSectionsForSpaces,

    async createBotSection(
      actor: Actor,
      input: { botId?: string; groupId?: string; name: string },
    ) {
      const { name } = input;
      return prisma.$transaction(async (tx) => {
        const spaceOwner = input.botId ? await safeIsSpaceOwner(tx, actor) : false;
        let target: { id: string } | null = null;
        if (input.botId) {
          const targetBot = await tx.bot.findFirst({
            where: {
              id: input.botId,
              spaceId: actor.spaceId,
              archivedAt: null,
              AND: [visibleBotWhere(actor.userId, spaceOwner)],
            },
            select: {
              id: true,
              userId: true,
              conversationMode: true,
              access: true,
              spaceRole: true,
            },
          });
          if (!targetBot) throw new IsolationError();
          await assertCanChangeBot(tx, actor, targetBot);
          target = targetBot;
        } else if (input.groupId) {
          const targetGroup = await tx.chatGroup.findFirst({
            where: {
              id: input.groupId,
              spaceId: actor.spaceId,
              archivedAt: null,
            },
            select: { id: true },
          });
          if (!targetGroup) throw new IsolationError();
          target = targetGroup;
        }

        // Sections belong to the space: a name another member already used is the same section
        // when filing a chat, or a conflict when creating a standalone section.
        await lockSpaceForContentCreation(tx, actor);
        const existing = await tx.botSection.findFirst({
          where: { spaceId: actor.spaceId, name },
          orderBy: [{ position: "asc" }, { createdAt: "asc" }],
        });
        if (existing && !target) throw new BotSectionNameConflictError();
        const section =
          existing ??
          (await tx.botSection.create({
            data: {
              spaceId: actor.spaceId,
              userId: actor.userId,
              name,
              position:
                ((
                  await tx.botSection.aggregate({
                    where: { spaceId: actor.spaceId },
                    _max: { position: true },
                  })
                )._max.position ?? -1) + 1,
            },
          }));
        if (input.botId && target) {
          await tx.bot.update({ where: { id: target.id }, data: { sectionId: section.id } });
        } else if (input.groupId && target) {
          await tx.chatGroup.update({
            where: { id: target.id },
            data: { sectionId: section.id },
          });
        }
        return {
          id: section.id,
          name: section.name,
          position: section.position,
          createdAt: section.createdAt.toISOString(),
          updatedAt: section.updatedAt.toISOString(),
        } satisfies BotSection;
      });
    },

    async updateBotSection(actor: Actor, input: { sectionId: string; name: string }) {
      const section = await prisma.$transaction(async (tx) => {
        const existing = await tx.botSection.findFirst({
          where: {
            id: input.sectionId,
            spaceId: actor.spaceId,
          },
        });
        if (!existing) throw new IsolationError();
        if (existing.name === input.name) return existing;
        // Serializes with section creation so two members cannot both end up with one name.
        await lockSpaceForContentCreation(tx, actor);
        const taken = await tx.botSection.findFirst({
          where: { spaceId: actor.spaceId, name: input.name, id: { not: existing.id } },
          select: { id: true },
        });
        if (taken) throw new BotSectionNameConflictError();
        return tx.botSection.update({
          where: { id: existing.id },
          data: { name: input.name },
        });
      });
      return {
        id: section.id,
        name: section.name,
        position: section.position,
        createdAt: section.createdAt.toISOString(),
        updatedAt: section.updatedAt.toISOString(),
      } satisfies BotSection;
    },

    /** Delete one of the space's sections; its bots and groups stay, unsectioned (FK SetNull). */
    async deleteBotSection(actor: Actor, input: { sectionId: string }) {
      return prisma.$transaction(async (tx) => {
        // The row lock blocks concurrent moves into this section until the delete commits.
        const locked = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id
          FROM bot_sections
          WHERE id = ${input.sectionId}
            AND "spaceId" = ${actor.spaceId}
          FOR UPDATE
        `;
        if (locked.length !== 1) throw new IsolationError();
        const where = { sectionId: input.sectionId };
        const releasedBots = await tx.bot.count({ where });
        const releasedGroups = await tx.chatGroup.count({ where });
        await tx.botSection.delete({ where: { id: input.sectionId } });
        return { id: input.sectionId, releasedBots, releasedGroups };
      });
    },

    async listBots(
      actor: Actor,
      { archived, botId }: { archived?: boolean; botId?: string } = {},
    ): Promise<ListedBot[]> {
      return readBotViews(actor, { archived, botId });
    },

    getBotView: viewerBot,

    listSpaceBotsForSpaces,

    async getBot(actor: Actor, botId: string, options: { includeArchived?: boolean } = {}) {
      const row = await prisma.bot.findFirst({
        where: {
          id: botId,
          spaceId: actor.spaceId,
          ...(options.includeArchived ? {} : { archivedAt: null }),
        },
        omit: { instructionHistory: true },
        include: {
          thread: true,
          computer: true,
          members: { where: { userId: actor.userId }, select: { role: true } },
        },
      });
      if (!row) throw new IsolationError();
      const { members, ...bot } = row;
      if (
        botAccessOf(bot) === "selected" &&
        bot.userId !== actor.userId &&
        !(members && members.length > 0) &&
        !(await safeIsSpaceOwner(prisma, actor))
      ) {
        throw new IsolationError();
      }
      if (!isPrivateBot(bot)) return bot;
      // A private bot's chat for this member is theirs alone; the shared one stays out of reach.
      const threadId = await ensureMemberThread(prisma, {
        spaceId: bot.spaceId,
        userId: actor.userId,
        botId: bot.id,
      });
      return { ...bot, thread: await prisma.thread.findUniqueOrThrow({ where: { id: threadId } }) };
    },

    async createBot(
      actor: Actor,
      input: {
        id?: string;
        name: string;
        description: string;
        instructions: string;
        notifyOnFinish: boolean;
        dailyCheckIns?: boolean;
        fleetManagement?: boolean;
        replyMode?: string;
        conversationMode?: ConversationMode;
        color?: string;
        avatarSet?: BotAvatarSet;
        /** Copy a pin as is (duplicates); otherwise a set other than the default pins the bot. */
        avatarSetPinned?: boolean;
        avatarFamily?: number;
        parentBotId?: string | null;
        computerMode?: ComputerMode;
        spawnKey?: string;
        modelProvider?: string | null;
        modelId?: string | null;
        modelCredentialId?: string | null;
        thinkingLevel?: string | null;
        disabledBuiltinTools?: string[];
        initialMessage?: {
          role: "user" | "bot" | "system";
          blocks: MessageBlock[];
          runId?: string;
        };
        /** Adds content in the creation transaction, after the bot and its MEMORY.md exist. */
        seed?: (tx: Prisma.TransactionClient, botId: string) => Promise<void>;
        isolationLevel?: Prisma.TransactionIsolationLevel;
      },
    ): Promise<Bot> {
      // A reserved preview identity is also an idempotency key if the response is lost.
      const spawnKey = input.spawnKey ?? input.id;
      let modelProvider = input.modelProvider ?? null;
      let modelId = input.modelId ?? null;
      let modelCredentialId = modelId ? (input.modelCredentialId ?? null) : null;
      let thinkingLevel = input.thinkingLevel ?? null;
      let disabledBuiltinTools = input.disabledBuiltinTools ?? [];
      if (input.parentBotId) {
        const spaceOwner = await safeIsSpaceOwner(prisma, actor);
        const parent = await prisma.bot.findFirst({
          where: {
            id: input.parentBotId,
            spaceId: actor.spaceId,
            AND: [visibleBotWhere(actor.userId, spaceOwner)],
          },
        });
        if (!parent) throw new IsolationError();
        if (!modelId) {
          modelProvider = parent.modelProvider ?? null;
          modelId = parent.modelId ?? null;
          modelCredentialId = parent.modelCredentialId ?? null;
        }
        if (thinkingLevel == null) thinkingLevel = parent.thinkingLevel ?? null;
        if (input.disabledBuiltinTools === undefined)
          disabledBuiltinTools = parent.disabledBuiltinTools;
      }
      const computerMode = input.computerMode ?? resolveDefaultComputerMode();
      const settings = await prisma.deploymentSettings.findUnique({ where: { id: "default" } });
      const kind = newComputerKind(
        process.env.SANDBOX_PROVIDER ?? "docker",
        settings?.computerHost,
      );
      const inTransaction = <T>(run: (tx: Prisma.TransactionClient) => Promise<T>) =>
        input.isolationLevel
          ? prisma.$transaction(run, { isolationLevel: input.isolationLevel })
          : prisma.$transaction(run);
      const insertBot = () =>
        inTransaction(async (tx) => {
          await lockSpaceForContentCreation(tx, {
            spaceId: actor.spaceId,
            userId: actor.userId,
          });
          await lockSpacePolicy(tx, actor.spaceId);
          const policy = await readSpacePolicy(tx, actor.spaceId);
          if (!(await mayCreateBots(tx, actor))) {
            throw new BotCreationLockedError();
          }
          // A locked model is the Space's, so the bot follows the default once it is lifted.
          const modelLocked = Boolean(policy.model);
          const positions = await tx.bot.aggregate({
            where: { spaceId: actor.spaceId },
            _max: { position: true },
          });
          // A bot follows its owner's default set unless created with another, which pins it.
          // Held until this bot commits, so a concurrent default change restyles it afterwards.
          const [owner] = await tx.$queryRaw<{ botAvatarSet: string; shortReplies: boolean }[]>`
            SELECT "botAvatarSet", "shortReplies" FROM "user" WHERE id = ${actor.userId} FOR SHARE`;
          const defaultSet = owner
            ? resolveBotAvatarSet(owner.botAvatarSet)
            : DEFAULT_NEW_BOT_AVATAR_SET;
          const avatarSet = input.avatarSet ?? defaultSet;
          // Only Original balances existing looks; seeded logo colours need no roster read.
          const avatar = chooseBotAvatar(
            avatarSet === "organic"
              ? await tx.bot.findMany({
                  where: { spaceId: actor.spaceId, archivedAt: null },
                  select: { id: true, color: true },
                })
              : [],
            input.color,
            { family: input.avatarFamily, avatarSet, id: input.id },
          );
          const computer = await ensureComputerRecord(
            tx,
            computerMode === "dedicated"
              ? {
                  mode: computerMode,
                  spaceId: actor.spaceId,
                  userId: actor.userId,
                  botId: avatar.id,
                  kind,
                }
              : {
                  mode: computerMode,
                  spaceId: actor.spaceId,
                  userId: await teamComputerUserId(tx, actor),
                  kind,
                },
          );
          const created = await tx.bot.create({
            data: {
              id: avatar.id,
              spaceId: actor.spaceId,
              userId: actor.userId,
              name: displayName(input.name, ""),
              description: input.description,
              instructions: input.instructions,
              notifyOnFinish: input.notifyOnFinish,
              dailyCheckIns: input.dailyCheckIns,
              fleetManagement: input.fleetManagement,
              replyMode: input.replyMode ?? (owner?.shortReplies === false ? "chat" : "messages"),
              conversationMode: input.conversationMode,
              color: avatar.color,
              avatarSet,
              avatarSetPinned: input.avatarSetPinned ?? avatarSet !== defaultSet,
              position: (positions._max.position ?? -1) + 1,
              parentBotId: input.parentBotId ?? null,
              computerId: computer.id,
              spawnKey,
              ...(modelLocked
                ? {
                    modelProvider: null,
                    modelId: null,
                    modelCredentialId: null,
                    thinkingLevel: null,
                  }
                : { modelProvider, modelId, modelCredentialId, thinkingLevel }),
              disabledBuiltinTools: withRetiredBuiltinToolNames(disabledBuiltinTools),
            },
          });
          const thread = await tx.thread.create({
            data: {
              spaceId: actor.spaceId,
              botId: created.id,
              userId: actor.userId,
            },
          });
          if (input.initialMessage) {
            await createThreadMessageInTransaction(tx, {
              threadId: thread.id,
              ...input.initialMessage,
              markUnread: false,
            });
          }
          await tx.browserProfile.create({
            data: {
              spaceId: actor.spaceId,
              botId: created.id,
              userId: actor.userId,
            },
          });
          await tx.memoryDocument.create({
            data: {
              spaceId: actor.spaceId,
              userId: actor.userId,
              botId: created.id,
              scope: "bot",
              path: "MEMORY.md",
              content: initialBotMemory(input.name),
            },
          });
          await input.seed?.(tx, created.id);
          return tx.bot.findFirstOrThrow({
            where: { id: created.id },
            include: { thread: { include: { reads: readStateFor(actor.userId) } }, computer: true },
          });
        });

      const findBySpawnKey = async () => {
        if (!spawnKey) return null;
        return prisma.bot.findUnique({
          where: {
            spaceId_spawnKey: {
              spaceId: actor.spaceId,
              spawnKey,
            },
          },
          include: { thread: { include: { reads: readStateFor(actor.userId) } }, computer: true },
        });
      };

      let bot: Awaited<ReturnType<typeof insertBot>>;
      try {
        bot = await insertBot();
      } catch (error) {
        if (!spawnKey || !isBotCreateConflict(error, input.id)) throw error;
        const existing = await findBySpawnKey();
        if (
          !existing ||
          (input.id !== undefined && (existing.id !== input.id || existing.archivedAt))
        )
          throw error;
        if (!existing.archivedAt) {
          bot = existing;
        } else {
          // Free the key from the archived bot so empty-space onboarding
          // creates a fresh first bot (stale thread/runtime must not return).
          await prisma.bot.update({
            where: { id: existing.id },
            data: { spawnKey: null },
          });
          try {
            bot = await insertBot();
          } catch (retryError) {
            if (!isBotCreateConflict(retryError)) throw retryError;
            const winner = await findBySpawnKey();
            if (!winner || winner.archivedAt) throw retryError;
            bot = winner;
          }
        }
      }
      if (isPrivateBot(bot) || bot.userId !== actor.userId) return viewerBot(actor, bot.id);
      return {
        ...mapBot(bot),
        ...botHistory(bot),
        canChangeConversationMode: true,
        canEdit: true,
        canManageAccess: true,
      };
    },

    async reorderBots(actor: Actor, botIds: string[], expectedBotIds?: string[]): Promise<void> {
      await withTransactionRetry(() =>
        prisma.$transaction(
          async (tx) => {
            const spaceOwner = await safeIsSpaceOwner(tx, actor);
            const bots = await tx.bot.findMany({
              where: {
                spaceId: actor.spaceId,
                archivedAt: null,
                AND: [visibleBotWhere(actor.userId, spaceOwner)],
              },
              orderBy: [{ pinned: "desc" }, { position: "asc" }, { createdAt: "asc" }],
              select: { id: true, position: true },
            });
            if (
              expectedBotIds &&
              (expectedBotIds.length !== bots.length ||
                bots.some(({ id }, index) => id !== expectedBotIds[index]))
            ) {
              throw new ClientError("CONFLICT", "The bot order changed. Refresh and try again.");
            }
            const existing = new Set(bots.map((bot) => bot.id));
            if (existing.size !== botIds.length || botIds.some((id) => !existing.has(id))) {
              throw new IsolationError();
            }
            // Reuse the visible bots' existing sorted position slots so hidden bots do not shift.
            const sortedSlots = bots.map((bot) => bot.position).sort((a, b) => a - b);
            const hasDistinctSlots = new Set(sortedSlots).size === sortedSlots.length;
            const positions = hasDistinctSlots ? sortedSlots : botIds.map((_, index) => index);
            // Rosters are small. Write every position together so a partial list cannot be saved.
            await Promise.all(
              botIds.map((id, index) =>
                tx.bot.update({ where: { id }, data: { position: positions[index]! } }),
              ),
            );
          },
          { isolationLevel: "Serializable" },
        ),
      );
    },

    async setBotComputer(actor: Actor, botId: string, mode: ComputerMode): Promise<Bot> {
      const spaceOwner = await safeIsSpaceOwner(prisma, actor);
      const bot = await prisma.bot.findFirst({
        where: {
          id: botId,
          spaceId: actor.spaceId,
          AND: [visibleBotWhere(actor.userId, spaceOwner)],
        },
        include: { computer: true },
      });
      if (!bot?.computer) throw new IsolationError();
      const kind = bot.computer.kind;
      // Keep ensure + bot link in one transaction so a capped quota lock covers
      // both steps (a computer row alone does not count until a live bot refs it).
      // A private computer stays with the bot's creator, whoever in the space changes the mode;
      // the team one is the Space's.
      const updated = await withTransactionRetry(() =>
        prisma.$transaction(async (tx) => {
          const computer = await ensureComputerRecord(tx, {
            mode,
            spaceId: actor.spaceId,
            userId:
              mode === "team"
                ? await teamComputerUserId(tx, { spaceId: actor.spaceId, userId: bot.userId })
                : bot.userId,
            botId,
            kind,
          });
          const locked = await assertCanChangeLockedBot(tx, actor, botId);
          if (mode === "team" && botAccessOf(locked) === "selected") {
            throw new ClientError(
              "CONFLICT",
              "Bots with restricted access cannot use the Team Computer.",
            );
          }
          return tx.bot.update({
            where: { id: botId },
            data: { computerId: computer.id },
            include: { thread: { include: { reads: readStateFor(actor.userId) } }, computer: true },
          });
        }),
      );
      if (isPrivateBot(updated)) return viewerBot(actor, updated.id);
      return viewerBot(actor, updated.id);
    },
  };
}
