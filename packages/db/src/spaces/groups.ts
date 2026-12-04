import type { Actor, Group, GroupMember, SpaceGroup } from "@rakazo/contracts";
import { GROUP_MEMBER_MAX, GROUP_MEMBER_MIN, resolveBotAvatarSet } from "@rakazo/contracts";
import { ClientError, displayName } from "@rakazo/core";
import { deletePageShareSecrets } from "../artifacts/page-shares.js";
import { findOrCreateBotSectionInTx } from "../bots/bot-sections.js";
import {
  botVisibleSql,
  botVisibleWhere,
  canSeeGroup,
  groupVisibleSql,
  groupVisibleWhere,
  sameAudience,
} from "../bots/bot-visibility.js";
import {
  expireComputerExecutionLeases,
  lockComputerQuotaUsers,
  restoreBotUnderComputerQuota,
} from "../computers/computers.js";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import { IsolationError } from "../database/scope.js";
import { withTransactionRetry } from "../database/transaction-retry.js";
import { pageImageStorageKeys } from "../pages/page-images.js";
import { cancelRunsInTransaction, conversationRunsWhere } from "../runs/cancel-runs.js";
import { transientRunEventsWhere } from "../threads/events.js";
import { withNewestThreadMessages } from "../threads/preview-messages.js";
import {
  activeRunSelection,
  activeRunStatuses,
  previewFromBlocks,
  primaryActiveRun,
} from "../threads/thread-listing.js";
import { readStateFor, snoozedUntilFor, unreadFor } from "../threads/thread-reads.js";
import { lockSpaceForContentCreation } from "./spaces.js";

type GroupWriteGuard = (tx: Prisma.TransactionClient) => Promise<void>;

type GroupRecord = {
  id: string;
  spaceId: string;
  userId: string;
  name: string;
  pinned: boolean;
  sectionId: string | null;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  thread: {
    id: string;
    reads: Array<{ unread: boolean; snoozedUntil: Date | null }>;
    messages: Array<{ blocks: unknown }>;
  } | null;
  members: Array<{
    bot: {
      id: string;
      name: string;
      color: string;
      avatarSet?: string;
      runs: Array<{ status: string }>;
    } | null;
  }>;
};

type SpaceGroupRecord = Pick<
  GroupRecord,
  "id" | "spaceId" | "name" | "pinned" | "sectionId" | "updatedAt" | "members"
> & {
  thread: {
    reads: Array<{ unread: boolean; snoozedUntil: Date | null }>;
    messages: Array<{ blocks: unknown }>;
  } | null;
};

// Prisma loads a member's bot in a second query, so a bot deleted between the two reads comes back null.
function presentMembers<T extends { bot: object | null }>(members: T[]) {
  return members.filter((member): member is T & { bot: NonNullable<T["bot"]> } => !!member.bot);
}

function mapGroupMembers(members: GroupRecord["members"]): GroupMember[] {
  return presentMembers(members).map(({ bot }) => ({
    botId: bot.id,
    name: bot.name,
    color: bot.color,
    avatarSet: resolveBotAvatarSet(bot.avatarSet),
    status: primaryActiveRun(bot.runs)?.status ?? "idle",
  }));
}

function mapGroup(group: GroupRecord): Group {
  if (!group.thread) throw new IsolationError("Group is missing its thread");
  const preview = previewFromBlocks(group.thread.messages[0]?.blocks);
  return {
    id: group.id,
    spaceId: group.spaceId,
    name: group.name,
    pinned: group.pinned,
    sectionId: group.sectionId,
    archivedAt: group.archivedAt?.toISOString() ?? null,
    members: mapGroupMembers(group.members),
    threadId: group.thread.id,
    preview,
    unread: unreadFor(group.thread),
    snoozedUntil: snoozedUntilFor(group.thread),
    updatedAt: group.updatedAt.toISOString(),
    createdAt: group.createdAt.toISOString(),
  };
}

function mapSpaceGroup(group: SpaceGroupRecord): SpaceGroup {
  if (!group.thread) throw new IsolationError("Group is missing its thread");
  return {
    id: group.id,
    spaceId: group.spaceId,
    name: group.name,
    pinned: group.pinned,
    sectionId: group.sectionId,
    members: mapGroupMembers(group.members),
    preview: previewFromBlocks(group.thread.messages[0]?.blocks),
    unread: unreadFor(group.thread),
    snoozedUntil: snoozedUntilFor(group.thread),
    updatedAt: group.updatedAt.toISOString(),
  };
}

function hasMinimumActiveMembers(members: Array<{ bot: object | null }>) {
  return presentMembers(members).length >= GROUP_MEMBER_MIN;
}

/** Bots in one group must be seen by the same people, so adding one never hides the chat from anyone. */
function mixedAudienceError() {
  return new ClientError(
    "CONFLICT",
    "Bots in a group must be shared with the same people. Change who can use them first.",
  );
}

async function assertSpaceBots(
  prisma: Pick<PrismaClient, "bot" | "$queryRaw">,
  actor: Actor,
  botIds: string[],
): Promise<GroupMember[]> {
  const unique = [...new Set(botIds)];
  if (unique.length < GROUP_MEMBER_MIN || unique.length > GROUP_MEMBER_MAX) {
    throw new IsolationError(
      `Groups require ${GROUP_MEMBER_MIN} to ${GROUP_MEMBER_MAX} distinct bots`,
    );
  }
  await prisma.$queryRaw(
    Prisma.sql`SELECT id FROM "bots" WHERE id IN (${Prisma.join([...unique].sort())}) ORDER BY id FOR NO KEY UPDATE`,
  );
  const bots = await prisma.bot.findMany({
    where: {
      id: { in: unique },
      spaceId: actor.spaceId,
      archivedAt: null,
      ...botVisibleWhere(actor.userId),
    },
    select: { id: true, name: true, color: true, avatarSet: true },
  });
  if (bots.length !== unique.length) throw new IsolationError();
  const botsById = new Map(bots.map((bot) => [bot.id, bot]));
  return unique.map((botId) => {
    const bot = botsById.get(botId);
    if (!bot) throw new IsolationError();
    return {
      botId: bot.id,
      name: bot.name,
      color: bot.color,
      avatarSet: resolveBotAvatarSet(bot.avatarSet),
    };
  });
}

/**
 * Members enter a group in the order the caller lists them, and a group send without a
 * mention wakes the first one. `createMany` stamps every row with the transaction's
 * timestamp, so ties would come back in whatever order Postgres happens to return them:
 * one millisecond per member keeps the caller's order authoritative.
 */
function memberRowsInOrder(groupId: string, botIds: string[], base = Date.now()) {
  return botIds.map((botId, index) => ({
    groupId,
    botId,
    createdAt: new Date(base + index),
  }));
}

const groupMemberOrder = [{ createdAt: "asc" as const }, { botId: "asc" as const }];

const groupMembersInclude = {
  where: { bot: { archivedAt: null } },
  include: {
    bot: {
      select: {
        id: true,
        name: true,
        color: true,
        avatarSet: true,
        runs: activeRunSelection,
      },
    },
  },
  orderBy: groupMemberOrder,
} as const;

/** A group as `userId` sees it: their own read state. */
function groupInclude(userId: string) {
  return {
    thread: { include: { reads: readStateFor(userId) } },
    members: groupMembersInclude,
  } as const;
}

// Every member, archived bots included, so a group that can't be opened still names its bots.
function archivedGroupInclude(userId: string) {
  return {
    thread: groupInclude(userId).thread,
    members: {
      include: {
        bot: { select: { ...groupMembersInclude.include.bot.select, archivedAt: true } },
      },
      orderBy: groupMemberOrder,
    },
  } as const;
}

const groupTargetInclude = {
  thread: { select: { id: true } },
  members: {
    where: { bot: { archivedAt: null } },
    include: {
      bot: {
        select: {
          id: true,
          name: true,
          color: true,
          avatarSet: true,
        },
      },
    },
    orderBy: groupMemberOrder,
  },
} as const;

export type RunTeardownTarget = {
  id: string;
  homeKey: string;
  kind: string;
  providerRef: string | null;
  botId: string;
  runId: string;
  fence: number;
};

/** `expiresAfter` keeps leases newer than that instant. Resume passes the cleanup epoch. */
export async function snapshotRunTeardownTargets(
  tx: Prisma.TransactionClient,
  runIds: string[],
  expiresAfter?: Date,
): Promise<{ leasedRunIds: string[]; targets: RunTeardownTarget[] }> {
  if (runIds.length === 0) return { leasedRunIds: [], targets: [] };
  const leases = await tx.computerExecutionLease.findMany({
    where: {
      runId: { in: runIds },
      ...(expiresAfter ? { expiresAt: { gt: expiresAfter } } : {}),
    },
    select: { computerId: true, botId: true, runId: true, fence: true },
  });
  const leasedRunIds = [...new Set(leases.map((lease) => lease.runId))];
  if (leases.length === 0) return { leasedRunIds, targets: [] };

  const computers = await tx.computer.findMany({
    where: { id: { in: [...new Set(leases.map((lease) => lease.computerId))] } },
    select: { id: true, homeKey: true, kind: true, providerRef: true },
  });
  const computerById = new Map(computers.map((computer) => [computer.id, computer]));
  const targets: RunTeardownTarget[] = [];
  const seen = new Set<string>();
  const addTarget = (computerId: string, botId: string, runId: string, fence: number) => {
    const computer = computerById.get(computerId);
    if (!computer || seen.has(`${computerId}:${runId}`)) return;
    seen.add(`${computerId}:${runId}`);
    const { id, homeKey, kind, providerRef } = computer;
    targets.push({ id, homeKey, kind, providerRef, botId, runId, fence });
  };
  for (const lease of leases) addTarget(lease.computerId, lease.botId, lease.runId, lease.fence);
  return { leasedRunIds, targets };
}

async function resumeArchivedGroupTeardown(tx: Prisma.TransactionClient, threadId: string) {
  const cancelled = await tx.run.findMany({
    where: { ...conversationRunsWhere(threadId), status: "cancelled" },
    select: { id: true },
  });
  // Cleanup sets expiresAt to epoch and leaves runId. A TTL lapse is still after that.
  const { leasedRunIds, targets } = await snapshotRunTeardownTargets(
    tx,
    cancelled.map((run) => run.id),
    new Date(0),
  );
  if (leasedRunIds.length === 0) throw new IsolationError();
  return { cancelledRunIds: leasedRunIds, computers: targets };
}

/**
 * Newest message for one group's preview. A top-level `take` is sent as LIMIT;
 * the content-encryption extension decrypts the row, so this read has no `select`.
 */
async function attachNewestGroupMessage<T extends { thread: { id: string } | null }>(
  client: PrismaClient | Prisma.TransactionClient,
  group: T,
) {
  if (!group.thread) return group;
  const messages = await client.message.findMany({
    where: { threadId: group.thread.id },
    orderBy: { seq: "desc" },
    take: 1,
  });
  return { ...group, thread: { ...group.thread, messages } };
}

export function createGroupRepos(prisma: PrismaClient) {
  async function listSpaceGroupsForSpaces(
    spaceIds: string[],
    userId: string,
  ): Promise<SpaceGroup[]> {
    if (spaceIds.length === 0) return [];
    const groups = await withNewestThreadMessages(
      prisma,
      await prisma.chatGroup.findMany({
        where: {
          spaceId: { in: spaceIds },
          archivedAt: null,
          ...groupVisibleWhere(userId),
        },
        select: {
          id: true,
          spaceId: true,
          name: true,
          pinned: true,
          sectionId: true,
          updatedAt: true,
          thread: { select: { id: true, reads: readStateFor(userId) } },
          members: groupMembersInclude,
        },
        orderBy: [{ pinned: "desc" }, { updatedAt: "desc" }],
      }),
      1,
    );
    return groups
      .filter((group) => hasMinimumActiveMembers(group.members))
      .map((group) => mapSpaceGroup(group));
  }

  /**
   * Archived groups, and groups left with too few active bots to open, whatever their member
   * count: this is the only list they appear in, so it's where they're restored.
   */
  async function listArchivedGroups(actor: Actor): Promise<Group[]> {
    const groups = await withNewestThreadMessages(
      prisma,
      await prisma.chatGroup.findMany({
        where: {
          spaceId: actor.spaceId,
          ...groupVisibleWhere(actor.userId),
          OR: [
            { archivedAt: { not: null } },
            { members: { some: { bot: { archivedAt: { not: null } } } } },
          ],
        },
        include: archivedGroupInclude(actor.userId),
        orderBy: [{ pinned: "desc" }, { updatedAt: "desc" }],
      }),
      1,
    );
    return groups
      .filter(
        (group) =>
          group.archivedAt !== null ||
          !hasMinimumActiveMembers(group.members.filter((member) => !member.bot?.archivedAt)),
      )
      .map((group) => mapGroup(group as GroupRecord));
  }

  return {
    async listGroups(actor: Actor, options: { archived?: boolean } = {}): Promise<Group[]> {
      if (options.archived) return listArchivedGroups(actor);
      const groups = await withNewestThreadMessages(
        prisma,
        await prisma.chatGroup.findMany({
          where: {
            spaceId: actor.spaceId,
            archivedAt: null,
            ...groupVisibleWhere(actor.userId),
          },
          include: groupInclude(actor.userId),
          orderBy: [{ pinned: "desc" }, { updatedAt: "desc" }],
        }),
        1,
      );
      return groups
        .filter((group) => hasMinimumActiveMembers(group.members))
        .map((group) => mapGroup(group as GroupRecord));
    },

    listSpaceGroupsForSpaces,

    async getGroup(actor: Actor, groupId: string, options: { includeArchived?: boolean } = {}) {
      const group = await prisma.chatGroup.findFirst({
        where: {
          id: groupId,
          spaceId: actor.spaceId,
          ...(options.includeArchived ? {} : { archivedAt: null }),
          ...groupVisibleWhere(actor.userId),
        },
        include: groupInclude(actor.userId),
      });
      if (!group || !hasMinimumActiveMembers(group.members)) throw new IsolationError();
      return (await attachNewestGroupMessage(prisma, group)) as GroupRecord;
    },

    async getGroupTarget(actor: Actor, groupId: string) {
      const group = await prisma.chatGroup.findFirst({
        where: {
          id: groupId,
          spaceId: actor.spaceId,
          archivedAt: null,
          ...groupVisibleWhere(actor.userId),
        },
        include: groupTargetInclude,
      });
      if (!group || !hasMinimumActiveMembers(group.members)) throw new IsolationError();
      return { ...group, members: presentMembers(group.members) };
    },

    async createGroup(
      actor: Actor,
      input: {
        name: string;
        botIds: string[];
        sourceThreadId?: string;
        extraLockBotIds?: string[];
        guard?: GroupWriteGuard;
      },
    ): Promise<Group> {
      const created = await withTransactionRetry(() =>
        prisma.$transaction(async (tx) => {
          await lockSpaceForContentCreation(tx, {
            spaceId: actor.spaceId,
            userId: actor.userId,
          });
          const sourceBotIds: string[] = [...(input.extraLockBotIds ?? [])];
          if (input.sourceThreadId) {
            const source = await tx.thread.findUnique({
              where: { id: input.sourceThreadId },
              select: { groupId: true },
            });
            if (source?.groupId) {
              await lockSpaceGroup(tx, actor, source.groupId, { viewerUserId: actor.userId });
              const speakers = await tx.chatGroupMember.findMany({
                where: { groupId: source.groupId, bot: { archivedAt: null } },
                select: { botId: true },
              });
              sourceBotIds.push(...speakers.map((member) => member.botId));
            }
          }
          const allLockBotIds = [...new Set([...input.botIds, ...sourceBotIds])].sort();
          if (allLockBotIds.length) {
            await tx.$queryRaw(
              Prisma.sql`SELECT id FROM "bots" WHERE id IN (${Prisma.join(allLockBotIds)}) ORDER BY id FOR NO KEY UPDATE`,
            );
          }
          const members = await assertSpaceBots(tx, actor, input.botIds);
          const [first, ...rest] = members.map((member) => member.botId);
          if (first && !(await sameAudience(tx, rest, first))) throw mixedAudienceError();
          if (input.guard) await input.guard(tx);
          const group = await tx.chatGroup.create({
            data: {
              spaceId: actor.spaceId,
              userId: actor.userId,
              name: displayName(input.name, ""),
            },
          });
          await tx.chatGroupMember.createMany({
            data: memberRowsInOrder(
              group.id,
              members.map((member) => member.botId),
            ),
          });
          await tx.thread.create({
            data: {
              spaceId: actor.spaceId,
              groupId: group.id,
              userId: actor.userId,
            },
          });
          const loaded = await tx.chatGroup.findFirstOrThrow({
            where: { id: group.id },
            include: groupInclude(actor.userId),
          });
          return attachNewestGroupMessage(tx, loaded);
        }),
      );
      return mapGroup(created as GroupRecord);
    },

    async updateGroup(
      actor: Actor,
      input: {
        groupId: string;
        name?: string;
        botIds?: string[];
        expectedBotIds?: string[];
        pinned?: boolean;
        sectionId?: string | null;
        /** The Space's section with this name, created if missing, in this transaction. */
        sectionName?: string;
        sourceThreadId?: string;
        extraLockBotIds?: string[];
        guard?: GroupWriteGuard;
      },
    ): Promise<{ group: Group; cancelledRunIds: string[]; computers: RunTeardownTarget[] }> {
      const updated = await withTransactionRetry(() =>
        prisma.$transaction(async (tx) => {
          // The Space lock comes before any group or bot lock (spaces -> chat_groups -> bots).
          const named = input.sectionName
            ? await findOrCreateBotSectionInTx(tx, actor, {
                groupId: input.groupId,
                name: input.sectionName,
              })
            : undefined;
          const source = input.sourceThreadId
            ? await tx.thread.findUnique({
                where: { id: input.sourceThreadId },
                select: { groupId: true },
              })
            : undefined;
          for (const groupId of [...new Set([input.groupId, source?.groupId])]
            .filter((id): id is string => Boolean(id))
            .sort()) {
            await lockSpaceGroup(tx, actor, groupId, { viewerUserId: actor.userId });
          }
          const current = await tx.chatGroup.findFirst({
            where: {
              id: input.groupId,
              spaceId: actor.spaceId,
              archivedAt: null,
              ...groupVisibleWhere(actor.userId),
            },
            include: {
              members: { select: { botId: true, bot: { select: { archivedAt: true } } } },
              thread: { select: { id: true } },
            },
          });
          if (!current?.thread) throw new IsolationError();
          const sourceSpeakers = source?.groupId
            ? (
                await tx.chatGroupMember.findMany({
                  where: { groupId: source.groupId, bot: { archivedAt: null } },
                  select: { botId: true },
                })
              ).map((member) => member.botId)
            : [];
          // Lock every bot involved (current, removed, added, and chat speakers) in one sorted
          // pass before validating or checking widening, so a concurrent sharing change cannot
          // deadlock or slip in.
          const involvedBotIds = [
            ...new Set([
              ...current.members.map((member) => member.botId),
              ...(input.botIds ?? []),
              ...sourceSpeakers,
              ...(input.extraLockBotIds ?? []),
            ]),
          ].sort();
          if (involvedBotIds.length) {
            await tx.$queryRaw(
              Prisma.sql`SELECT id FROM "bots" WHERE id IN (${Prisma.join(involvedBotIds)}) ORDER BY id FOR NO KEY UPDATE`,
            );
          }
          const members = input.botIds ? await assertSpaceBots(tx, actor, input.botIds) : undefined;
          if (input.guard) await input.guard(tx);
          await tx.$queryRaw`SELECT id FROM threads WHERE id = ${current.thread.id} FOR UPDATE`;
          if (input.expectedBotIds) {
            const expected = new Set(input.expectedBotIds);
            const active = current.members.filter((member) => member.bot.archivedAt === null);
            if (
              expected.size !== active.length ||
              active.some((member) => !expected.has(member.botId))
            ) {
              throw new ClientError("CONFLICT", "Group members changed. Refresh and try again.");
            }
          }
          if (
            !members &&
            !hasMinimumActiveMembers(
              current.members.filter((member) => member.bot.archivedAt === null),
            )
          ) {
            throw new IsolationError();
          }
          const nextBotIds = new Set(
            members?.map((member) => member.botId) ?? current.members.map((member) => member.botId),
          );
          const removedBotIds = current.members
            .map((member) => member.botId)
            .filter((botId) => !nextBotIds.has(botId));
          const currentBotIds = new Set(current.members.map((member) => member.botId));
          const keptBotIds = [...nextBotIds].filter((botId) => currentBotIds.has(botId));
          const addedBotIds = [...nextBotIds].filter((botId) => !currentBotIds.has(botId));
          const anchorBotIds = keptBotIds.length ? keptBotIds : addedBotIds.slice(0, 1);
          for (const addedBotId of addedBotIds) {
            if (!(await sameAudience(tx, anchorBotIds, addedBotId))) throw mixedAudienceError();
          }
          if (
            removedBotIds.length &&
            (await membersWidenGroup(tx, actor.spaceId, removedBotIds, [...nextBotIds]))
          ) {
            throw new ClientError(
              "CONFLICT",
              "Removing that bot would show this group's chat to people who couldn't see it. Start a new group instead.",
            );
          }
          const activeRuns = removedBotIds.length
            ? await tx.run.findMany({
                where: {
                  ...conversationRunsWhere(current.thread.id),
                  botId: { in: removedBotIds },
                  status: {
                    in: ["queued", "leased", "running", "waiting_input", "waiting_takeover"],
                  },
                },
                select: { id: true, taskId: true, userId: true, spaceId: true },
              })
            : [];
          const runIds = (await cancelRunsInTransaction(tx, activeRuns, new Date())).map(
            (run) => run.id,
          );
          // After cancelling: its row locks keep these runs from acquiring a computer, so every
          // lease they hold is in the snapshot.
          const { targets } = await snapshotRunTeardownTargets(tx, runIds);
          if (input.name !== undefined) {
            await tx.chatGroup.update({
              where: { id: input.groupId },
              data: { name: displayName(input.name, "") },
            });
          }
          if (members) {
            await tx.chatGroupMember.deleteMany({ where: { groupId: input.groupId } });
            await tx.chatGroupMember.createMany({
              data: memberRowsInOrder(
                input.groupId,
                members.map((member) => member.botId),
              ),
            });
          }
          await tx.chatGroup.update({
            where: { id: input.groupId },
            data: {
              updatedAt: new Date(),
              pinned: input.pinned,
              sectionId: named?.section.id ?? input.sectionId,
            },
          });
          const loaded = await tx.chatGroup.findFirstOrThrow({
            where: { id: input.groupId },
            include: groupInclude(actor.userId),
          });
          return {
            group: await attachNewestGroupMessage(tx, loaded),
            cancelledRunIds: runIds,
            computers: targets,
          };
        }),
      );
      if (!updated.group.thread) throw new IsolationError();
      return {
        group: mapGroup(updated.group as GroupRecord),
        cancelledRunIds: updated.cancelledRunIds,
        computers: updated.computers,
      };
    },

    async archiveGroup(actor: Actor, groupId: string) {
      return prisma.$transaction(async (tx) => {
        await lockSpaceGroup(tx, actor, groupId, { viewerUserId: actor.userId });
        const current = await tx.chatGroup.findFirst({
          where: {
            id: groupId,
            spaceId: actor.spaceId,
          },
          select: { archivedAt: true, thread: { select: { id: true } } },
        });
        if (!current?.thread) throw new IsolationError();
        await tx.$queryRaw`SELECT id FROM threads WHERE id = ${current.thread.id} FOR UPDATE`;
        if (current.archivedAt) return resumeArchivedGroupTeardown(tx, current.thread.id);

        const activeRuns = await tx.run.findMany({
          where: {
            ...conversationRunsWhere(current.thread.id),
            status: { in: activeRunStatuses },
          },
          select: { id: true, taskId: true, userId: true, spaceId: true },
        });
        const now = new Date();
        const runIds = (await cancelRunsInTransaction(tx, activeRuns, now)).map((run) => run.id);
        if (runIds.length) {
          await tx.event.deleteMany({
            where: { ...transientRunEventsWhere(), runId: { in: runIds } },
          });
        }
        // Snapshot after cancelling, before commit: the run row locks keep these runs from
        // acquiring a computer, and an expired lease not yet reclaimed still names a screen.
        const { targets } = await snapshotRunTeardownTargets(tx, runIds);

        await tx.chatGroup.update({
          where: { id: groupId },
          data: { archivedAt: now, pinned: false },
        });

        return { cancelledRunIds: runIds, computers: targets };
      });
    },

    /** After teardown: expire the cancelled runs' leases. */
    async releaseArchivedRunLeases(runIds: string[]) {
      if (runIds.length === 0) return;
      await expireComputerExecutionLeases(prisma, { runId: { in: runIds } });
    },

    /**
     * A group needs its bots to open, so its archived bots come back with it, each within its
     * computer's quota and all in one transaction: one that doesn't fit leaves everything archived.
     * Its bots must still be seen by the same people, since their sharing may have changed while
     * the group was archived.
     */
    async restoreGroup(actor: Actor, groupId: string) {
      await withTransactionRetry(() =>
        prisma.$transaction(async (tx) => {
          await lockSpaceGroup(tx, actor, groupId, { viewerUserId: actor.userId });
          const members = await tx.chatGroupMember.findMany({
            where: { groupId },
            select: { botId: true, bot: { select: { computer: { select: { userId: true } } } } },
          });
          // Canonical order: chat_groups -> user (computer quota) -> bots, each sorted.
          await lockComputerQuotaUsers(
            tx,
            members.flatMap((member) => (member.bot.computer ? [member.bot.computer.userId] : [])),
          );
          const botIds = members.map((member) => member.botId).sort();
          if (botIds.length) {
            await tx.$queryRaw(
              Prisma.sql`SELECT id FROM "bots" WHERE id IN (${Prisma.join(botIds)}) ORDER BY id FOR NO KEY UPDATE`,
            );
          }
          // The group lock checked visibility before the bots were held: sharing may have changed.
          if (!(await canSeeGroup(tx, actor, groupId))) throw new IsolationError();
          const [first, ...rest] = botIds;
          if (first && !(await sameAudience(tx, rest, first))) throw mixedAudienceError();
          const archived = await tx.chatGroupMember.findMany({
            where: { groupId, bot: { archivedAt: { not: null } } },
            select: {
              bot: { select: { id: true, computer: { select: { id: true, userId: true } } } },
            },
            orderBy: groupMemberOrder,
          });
          for (const { bot } of archived) {
            // The limit is the computer's owner's: a shared Team Computer is the space owner's.
            if (bot.computer) {
              await restoreBotUnderComputerQuota(tx, {
                userId: bot.computer.userId,
                botId: bot.id,
                computerId: bot.computer.id,
              });
            } else {
              await tx.bot.update({ where: { id: bot.id }, data: { archivedAt: null } });
            }
          }
          await tx.chatGroup.update({ where: { id: groupId }, data: { archivedAt: null } });
        }),
      );
    },

    async removeGroup(actor: Actor, groupId: string) {
      return prisma.$transaction(async (tx) => {
        await lockSpaceGroup(tx, actor, groupId, { viewerUserId: actor.userId });
        // Wait out the thread's writers before taking the group row exclusively: their
        // foreign-key share on the group would otherwise wait on this transaction.
        const thread = await tx.thread.findUnique({
          where: { groupId },
          select: { id: true, historyCompactionGeneration: true },
        });
        if (thread) {
          await tx.$queryRaw`SELECT id FROM threads WHERE id = ${thread.id} FOR UPDATE`;
        }
        // Exclusive from here, so no upload can reference the group after the snapshot below.
        await lockSpaceGroup(tx, actor, groupId, { forDelete: true });
        const group = await tx.chatGroup.findUnique({
          where: { id: groupId },
          select: {
            artifacts: { select: { storageKey: true } },
            members: { orderBy: groupMemberOrder, select: { botId: true } },
          },
        });
        const contextBotId = group?.members[0]?.botId;
        if (!contextBotId) throw new IsolationError();
        // The thread's runs cascade away with the group, but their computer leases don't:
        // cancel them first so the route can stop their work and release the leases.
        const activeRuns = thread
          ? await tx.run.findMany({
              where: {
                ...conversationRunsWhere(thread.id),
                status: { in: activeRunStatuses },
              },
              select: { id: true, taskId: true, userId: true, spaceId: true },
            })
          : [];
        const runIds = (await cancelRunsInTransaction(tx, activeRuns, new Date())).map(
          (run) => run.id,
        );
        const { targets } = await snapshotRunTeardownTargets(tx, runIds);
        const learnedBots = thread
          ? await tx.run.findMany({
              where: { threadId: thread.id },
              distinct: ["botId"],
              select: { botId: true },
            })
          : [];
        const pageShareSecrets = await deletePageShareSecrets(tx, { groupId });
        const pageImageKeys = await pageImageStorageKeys(tx, { groupId });
        await tx.chatGroup.delete({ where: { id: groupId } });
        return {
          contextBotId,
          memory: thread
            ? {
                threadId: thread.id,
                generation: thread.historyCompactionGeneration,
                botIds: [
                  ...new Set([...group.members, ...learnedBots].map((member) => member.botId)),
                ],
              }
            : undefined,
          artifactStorageKeys: [
            ...group.artifacts.map((artifact) => artifact.storageKey),
            ...pageImageKeys,
          ],
          cancelledRunIds: runIds,
          computers: targets,
          pageShareSecrets,
        };
      });
    },

    mapGroup,
  };
}

/**
 * Locks a group in the actor's space; every member of the space may change it.
 * Serializes writers of one group. Callers lock the group before its thread, while a
 * thread writer that writes the thread row twice (message, then event counter) takes a
 * foreign-key share on the group row under its thread lock. FOR NO KEY UPDATE lets that
 * share through so the two orders cannot deadlock. Deleting the group locks its thread
 * next and only then upgrades to FOR UPDATE, which keeps new rows from referencing it.
 */
/**
 * True if removing `removedBotIds` from a group would expose its existing chat to a Space member
 * who can see every remaining bot in `keptBotIds` but could not see one of the removed bots.
 */
async function membersWidenGroup(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  spaceId: string,
  removedBotIds: string[],
  keptBotIds: string[],
): Promise<boolean> {
  if (!removedBotIds.length || !keptBotIds.length) return false;
  const rows = await tx.$queryRaw<Array<{ exposed: boolean }>>(Prisma.sql`
    SELECT EXISTS (
      SELECT 1 FROM space_members sm
      WHERE sm."spaceId" = ${spaceId}
        AND NOT EXISTS (
          SELECT 1 FROM bots kb
          WHERE kb.id IN (${Prisma.join(keptBotIds)})
            AND NOT ${botVisibleSql(Prisma.raw("kb"), Prisma.sql`sm."userId"`)}
        )
        AND EXISTS (
          SELECT 1 FROM bots rb
          WHERE rb.id IN (${Prisma.join(removedBotIds)})
            AND NOT ${botVisibleSql(Prisma.raw("rb"), Prisma.sql`sm."userId"`)}
        )
    ) AS exposed
  `);
  return rows[0]?.exposed === true;
}

export async function lockSpaceGroup(
  prisma: Pick<Prisma.TransactionClient, "$queryRaw">,
  actor: Pick<Actor, "spaceId">,
  groupId: string,
  options: { forDelete?: boolean; viewerUserId?: string } = {},
) {
  const visibility = options.viewerUserId
    ? Prisma.sql`AND ${groupVisibleSql(Prisma.raw("chat_groups"), options.viewerUserId)}`
    : Prisma.empty;
  const locked = options.forDelete
    ? await prisma.$queryRaw<Array<{ id: string }>>`
        SELECT id
        FROM chat_groups
        WHERE id = ${groupId}
          AND "spaceId" = ${actor.spaceId}
          ${visibility}
        FOR UPDATE
      `
    : await prisma.$queryRaw<Array<{ id: string }>>`
        SELECT id
        FROM chat_groups
        WHERE id = ${groupId}
          AND "spaceId" = ${actor.spaceId}
          ${visibility}
        FOR NO KEY UPDATE
      `;
  if (locked.length !== 1) throw new IsolationError();
}

export async function touchGroupUpdatedAt(
  prisma: Pick<Prisma.TransactionClient, "chatGroup">,
  groupId: string,
) {
  await prisma.chatGroup.update({
    where: { id: groupId },
    data: { updatedAt: new Date() },
  });
}
