import type {
  Actor,
  Bot,
  BotAvatarSet,
  BotSection,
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
} from "@rakazo/contracts";
import { ClientError, displayName, phoneCallSettings, ringingCall } from "@rakazo/core";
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
import { chooseBotAvatar } from "./bot-avatar-choice.js";
import { botThreadPreviews } from "./bot-previews.js";
import {
  botVisibleWhere,
  groupVisibleWhere,
  visibleBotsWhere,
  visibleSectionTarget,
} from "./bot-visibility.js";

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

/** A bot row with the sharing mode the contract does not expose yet. */
type ReadBot = Prisma.BotGetPayload<{ include: { thread: true; computer: true } }> & {
  access: string;
};

function mapBot(
  bot: {
    id: string;
    spaceId: string;
    name: string;
    description: string;
    instructions: string;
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
    name: bot.name,
    title: "",
    description: bot.description,
    instructions: bot.instructions,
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
    incomingCall,
  };
}

function botHistory(bot: { instructionHistory?: unknown }) {
  return {
    instructionHistory: InstructionVersionSchema.array().parse(bot.instructionHistory ?? []),
  };
}

function selectedNeedsOwnComputer() {
  return new ClientError(
    "CONFLICT",
    "A bot shared with chosen people needs its own computer. Share it with everyone in the Space before moving it to a Team Computer.",
  );
}

/**
 * A source bot's audience for a copy: its access, its creator and its chosen people, read under
 * a share lock so a sharing change cannot land between this snapshot and the copy's creation.
 */
async function inheritedBotSharing(
  tx: Prisma.TransactionClient,
  spaceId: string,
  botId: string,
): Promise<{
  access: "space" | "selected";
  memberUserIds: string[];
  instructionsAuthorBotId: string;
  instructionHistory: Prisma.InputJsonValue;
}> {
  const locked = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM bots WHERE id = ${botId} AND "spaceId" = ${spaceId} FOR SHARE`;
  if (!locked.length) throw new IsolationError();
  const parent = await tx.bot.findUniqueOrThrow({
    where: { id: botId },
    select: {
      access: true,
      userId: true,
      members: { select: { userId: true } },
      // A copy carries the source's instructions, so widening it needs the source's creator.
      instructionHistory: true,
    },
  });
  const copied = {
    // The immediate source stays a source even when another bot wrote its instructions; the
    // copied history keeps that author as a source too.
    instructionsAuthorBotId: botId,
    instructionHistory: parent.instructionHistory as Prisma.InputJsonValue,
  };
  if (parent.access !== "selected") return { access: "space", memberUserIds: [], ...copied };
  // The source's creator sees it even without a member row, so the copy lists them too.
  return {
    access: "selected",
    memberUserIds: [...new Set([parent.userId, ...parent.members.map((member) => member.userId)])],
    ...copied,
  };
}

export function createRepos(
  prisma: PrismaClient,
  capabilities: { phoneCallsEnabled?: boolean; phoneCallRingSeconds?: number } = {},
) {
  async function listBotSectionsForSpaces(
    spaceIds: string[],
    userId?: string,
  ): Promise<Array<BotSection & { spaceId: string }>> {
    if (spaceIds.length === 0) return [];
    const sections = await prisma.botSection.findMany({
      where: {
        spaceId: { in: spaceIds },
        // A section's name can describe what its bots do, so only show one holding a chat this
        // person can see, or one they made themselves.
        ...(userId
          ? {
              OR: [
                { userId },
                { bots: { some: botVisibleWhere(userId) } },
                { groups: { some: groupVisibleWhere(userId) } },
              ],
            }
          : {}),
      },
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

  async function listSpaceBotsForSpaces(
    spaceIds: string[],
    userId: string,
    options: { visibleToUserId?: string } = {},
  ): Promise<SpaceBot[]> {
    if (spaceIds.length === 0) return [];
    const rows = await prisma.bot.findMany({
      where: {
        spaceId: { in: spaceIds },
        archivedAt: null,
        ...(options.visibleToUserId ? botVisibleWhere(options.visibleToUserId) : {}),
      },
      select: {
        id: true,
        spaceId: true,
        name: true,
        color: true,
        avatarSet: true,
        notifyOnFinish: true,
        pinned: true,
        sectionId: true,
        updatedAt: true,
        parentBotId: true,
        thread: { select: { id: true, reads: readStateFor(userId) } },
        runs: activeRunSelection,
      },
      orderBy: [{ pinned: "desc" }, { position: "asc" }, { createdAt: "asc" }],
    });
    const bots = await withNewestThreadMessages(prisma, await withLatestBotRuns(prisma, rows), 1);
    return bots.map((bot) => {
      if (!bot.thread) throw new IsolationError("Bot is missing its thread");
      const activeRun = primaryActiveRun(bot.runs);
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
      };
    });
  }

  async function readBotViews(
    actor: Actor,
    options: { archived?: boolean; botId?: string },
  ): Promise<Bot[]> {
    const bots = await withLatestBotRuns(
      prisma,
      await prisma.bot.findMany({
        where: {
          id: options.botId,
          ...visibleBotsWhere(actor),
          archivedAt: options.archived ? { not: null } : null,
        },
        omit: { instructionHistory: options.botId === undefined },
        include: {
          thread: { include: { reads: readStateFor(actor.userId) } },
          runs: activeRunSelection,
          computer: { select: { scope: true } },
        },
        orderBy: [{ pinned: "desc" }, { position: "asc" }, { createdAt: "asc" }],
      }),
    );
    const threadIds = bots.flatMap((bot) => (bot.thread ? [bot.thread.id] : []));
    const callMessages =
      capabilities.phoneCallsEnabled && threadIds.length
        ? await prisma.message.findMany({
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
        : [];
    const callsByThread = new Map(callMessages.map((message) => [message.threadId, message]));
    const { previews, newestAt } = await botThreadPreviews(prisma, threadIds);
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
      return {
        ...mapped,
        threadStatus: threadRunStatus(bot.runs, mapped.threadId),
        ...(options.botId !== undefined && botHistory(bot)),
      };
    });
  }

  return {
    async listBotSections(actor: Actor): Promise<BotSection[]> {
      return listBotSectionsForSpaces([actor.spaceId], actor.userId);
    },

    listBotSectionsForSpaces,

    async createBotSection(
      actor: Actor,
      input: {
        botId?: string;
        groupId?: string;
        name: string;
        guard?: (tx: Prisma.TransactionClient) => Promise<void>;
      },
    ) {
      const { name } = input;
      return prisma.$transaction(async (tx) => {
        const target = await visibleSectionTarget(tx, actor, input);
        if (!target) throw new IsolationError();
        if (input.guard) await input.guard(tx);

        // Sections belong to the space: a name another member already used is the same section.
        await lockSpaceForContentCreation(tx, actor);
        const section =
          (await tx.botSection.findFirst({
            where: { spaceId: actor.spaceId, name },
            orderBy: [{ position: "asc" }, { createdAt: "asc" }],
          })) ??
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
        if (input.botId) {
          await tx.bot.update({ where: { id: target.id }, data: { sectionId: section.id } });
        } else {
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

    async listBots(actor: Actor, options: { archived?: boolean } = {}): Promise<ListedBot[]> {
      return readBotViews(actor, options);
    },

    async getBotView(actor: Actor, botId: string): Promise<Bot> {
      const [bot] = await readBotViews(actor, { botId });
      if (!bot) throw new IsolationError();
      return bot;
    },

    listSpaceBotsForSpaces,

    async getBot(
      actor: Actor,
      botId: string,
      options: { includeArchived?: boolean } = {},
    ): Promise<ReadBot> {
      const bot = await prisma.bot.findFirst({
        where: {
          id: botId,
          ...visibleBotsWhere(actor),
          ...(options.includeArchived ? {} : { archivedAt: null }),
        },
        include: { thread: true, computer: true },
      });
      if (!bot) throw new IsolationError();
      return bot;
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
        color?: string;
        avatarSet?: BotAvatarSet;
        /** Copy a pin as is (duplicates); otherwise a set other than the default pins the bot. */
        avatarSetPinned?: boolean;
        avatarFamily?: number;
        parentBotId?: string | null;
        computerMode?: ComputerMode;
        /** Created private from the first row; used by copies of a selected bot. */
        access?: "space" | "selected";
        memberUserIds?: string[];
        /**
         * Copy this bot's sharing as it stands at creation, under a lock on it. Used by copies so
         * the source's audience cannot change between reading it and creating the copy.
         */
        inheritSharingFrom?: string;
        spawnKey?: string;
        modelProvider?: string | null;
        modelId?: string | null;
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
      let thinkingLevel = input.thinkingLevel ?? null;
      let disabledBuiltinTools = input.disabledBuiltinTools ?? [];
      if (input.parentBotId) {
        const parent = await prisma.bot.findFirst({
          where: {
            id: input.parentBotId,
            spaceId: actor.spaceId,
          },
        });
        if (!parent) throw new IsolationError();
        if (!modelId) {
          modelProvider = parent.modelProvider ?? null;
          modelId = parent.modelId ?? null;
        }
        if (thinkingLevel == null) thinkingLevel = parent.thinkingLevel ?? null;
        if (input.disabledBuiltinTools === undefined) {
          disabledBuiltinTools = parent.disabledBuiltinTools;
        }
      }
      const defaultComputerMode = input.computerMode ?? resolveDefaultComputerMode();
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
          const inherited = input.inheritSharingFrom
            ? await inheritedBotSharing(tx, actor.spaceId, input.inheritSharingFrom)
            : undefined;
          const access = inherited?.access ?? input.access ?? "space";
          const memberUserIds = inherited?.memberUserIds ?? input.memberUserIds;
          // A selected bot's files go to nobody else, so a copy of one needs its own computer.
          const computerMode = access === "selected" ? "dedicated" : defaultComputerMode;
          const positions = await tx.bot.aggregate({
            where: { spaceId: actor.spaceId },
            _max: { position: true },
          });
          // A bot follows its owner's default set unless created with another, which pins it.
          // Held until this bot commits, so a concurrent default change restyles it afterwards.
          const [owner] = await tx.$queryRaw<{ botAvatarSet: string }[]>`
            SELECT "botAvatarSet" FROM "user" WHERE id = ${actor.userId} FOR SHARE`;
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
              instructionsAuthorBotId: inherited?.instructionsAuthorBotId,
              instructionHistory: inherited?.instructionHistory,
              notifyOnFinish: input.notifyOnFinish,
              dailyCheckIns: input.dailyCheckIns,
              fleetManagement: input.fleetManagement,
              replyMode: input.replyMode,
              color: avatar.color,
              avatarSet,
              avatarSetPinned: input.avatarSetPinned ?? avatarSet !== defaultSet,
              position: (positions._max.position ?? -1) + 1,
              parentBotId: input.parentBotId ?? null,
              access,
              computerId: computer.id,
              spawnKey,
              modelProvider,
              modelId,
              thinkingLevel,
              disabledBuiltinTools,
            },
          });
          if (access === "selected" && memberUserIds?.length) {
            const members = await tx.spaceMember.findMany({
              where: { spaceId: actor.spaceId, userId: { in: memberUserIds } },
              select: { userId: true },
            });
            // A copied audience drops anyone who has left the Space, but a caller naming its own
            // people is held to them exactly.
            if (!inherited && members.length !== new Set(memberUserIds).size)
              throw new IsolationError();
            await tx.botMember.createMany({
              data: members.map((member) => ({
                botId: created.id,
                spaceId: actor.spaceId,
                userId: member.userId,
              })),
              skipDuplicates: true,
            });
          }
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
        return prisma.bot.findFirst({
          where: {
            spaceId: actor.spaceId,
            spawnKey,
            ...botVisibleWhere(actor.userId),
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
      return { ...mapBot(bot), ...botHistory(bot) };
    },

    async reorderBots(actor: Actor, botIds: string[]): Promise<void> {
      await prisma.$transaction(async (tx) => {
        const bots = await tx.bot.findMany({
          where: {
            ...visibleBotsWhere(actor),
            archivedAt: null,
          },
          select: { id: true, position: true },
          orderBy: [{ position: "asc" }, { createdAt: "asc" }, { id: "asc" }],
        });
        const byId = new Map(bots.map((bot) => [bot.id, bot]));
        if (botIds.length !== bots.length || botIds.some((id) => !byId.has(id))) {
          throw new IsolationError();
        }
        // Hidden bots keep their slots: visible bots take the same positions in the new order.
        const slots = bots.map((bot) => bot.position).sort((a, b) => a - b);
        // ponytail: rosters are small; switch to one SQL CASE update only if this becomes hot.
        await Promise.all(
          botIds.map((id, index) =>
            tx.bot.update({ where: { id }, data: { position: slots[index]! } }),
          ),
        );
      });
    },

    async setBotComputer(actor: Actor, botId: string, mode: ComputerMode): Promise<Bot> {
      const bot = await prisma.bot.findFirst({
        where: { id: botId, spaceId: actor.spaceId },
        include: { computer: true },
      });
      if (!bot?.computer) throw new IsolationError();
      if (bot.access === "selected" && mode !== "dedicated") throw selectedNeedsOwnComputer();
      const kind = bot.computer.kind;
      // Keep ensure + bot link in one transaction so a capped quota lock covers
      // both steps (a computer row alone does not count until a live bot refs it).
      // A private computer stays with the bot's creator, whoever in the space changes the mode;
      // the team one is the Space's.
      const updated = await withTransactionRetry(() =>
        prisma.$transaction(async (tx) => {
          if (mode !== "dedicated") {
            // Sharing locks this row too, so a bot can't become selected while it moves here.
            await tx.$queryRaw`SELECT id FROM bots WHERE id = ${botId} FOR NO KEY UPDATE`;
            const locked = await tx.bot.findFirst({
              where: { id: botId },
              select: { access: true },
            });
            if (locked?.access === "selected") throw selectedNeedsOwnComputer();
          }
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
          return tx.bot.update({
            where: { id: botId },
            data: { computerId: computer.id },
            include: { thread: { include: { reads: readStateFor(actor.userId) } }, computer: true },
          });
        }),
      );
      return { ...mapBot(updated), ...botHistory(updated) };
    },
  };
}
