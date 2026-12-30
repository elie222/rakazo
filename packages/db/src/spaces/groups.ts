import type { Actor, Group, GroupMember, SpaceGroup } from "@rakazo/contracts";
import { GROUP_MEMBER_MAX, GROUP_MEMBER_MIN, resolveBotAvatarSet } from "@rakazo/contracts";
import { ClientError, displayName } from "@rakazo/core";
import { deletePageShareSecrets } from "../artifacts/page-shares.js";
import { isOwnerRole } from "../billing/billing.js";
import { businessVisibleWhere } from "../bots/business-chats.js";
import {
  expireComputerExecutionLeases,
  restoreBotUnderComputerQuota,
} from "../computers/computers.js";
import type { Prisma, PrismaClient } from "../database/client.js";
import { lockRows } from "../database/row-locks.js";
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
import type { ThreadReadState } from "../threads/thread-reads.js";
import { mutedFor, readStateFor, snoozedUntilFor, unreadFor } from "../threads/thread-reads.js";
import { lockSpaceForContentCreation } from "./spaces.js";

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
    reads: ThreadReadState[];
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

/** A group as one viewer sees it, with whether they may delete or clear it. */
type ViewedGroupRecord = GroupRecord & { canDelete: boolean };

type SpaceGroupRecord = Pick<
  GroupRecord,
  "id" | "spaceId" | "userId" | "name" | "pinned" | "sectionId" | "updatedAt" | "members"
> & {
  thread: {
    reads: ThreadReadState[];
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

function mapGroup(group: ViewedGroupRecord): Group {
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
    muted: mutedFor(group.thread),
    canDelete: group.canDelete,
    updatedAt: group.updatedAt.toISOString(),
    createdAt: group.createdAt.toISOString(),
  };
}

function mapSpaceGroup(group: SpaceGroupRecord, canDelete: boolean): SpaceGroup {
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
    muted: mutedFor(group.thread),
    canDelete,
    updatedAt: group.updatedAt.toISOString(),
  };
}

/** The spaces among `spaceIds` that `userId` owns. */
async function ownedSpaceIds(
  db: Pick<Prisma.TransactionClient, "spaceMember">,
  userId: string,
  spaceIds: string[],
): Promise<Set<string>> {
  const memberships = await db.spaceMember.findMany({
    where: { userId, spaceId: { in: spaceIds } },
    select: { spaceId: true, role: true },
  });
  return new Set(memberships.filter((m) => isOwnerRole(m.role)).map((m) => m.spaceId));
}

/** Deleting a group or clearing its history erases it for everyone, so only its creator or a Space owner may. */
function canDeleteGroup(group: { userId: string }, userId: string, spaceOwner: boolean) {
  return spaceOwner || group.userId === userId;
}

class GroupDeleteForbiddenError extends ClientError {
  constructor() {
    super(
      "FORBIDDEN",
      "Only this group's creator or a Space owner can delete it or clear its history",
    );
    this.name = "GroupDeleteForbiddenError";
  }
}

export async function assertCanDeleteGroup(
  db: Pick<Prisma.TransactionClient, "chatGroup" | "spaceMember">,
  actor: Pick<Actor, "userId" | "spaceId">,
  groupId: string,
) {
  const group = await db.chatGroup.findFirst({
    where: { id: groupId, spaceId: actor.spaceId },
    select: { userId: true },
  });
  if (!group) throw new IsolationError();
  if (group.userId === actor.userId) return;
  const owned = await ownedSpaceIds(db, actor.userId, [actor.spaceId]);
  if (!canDeleteGroup(group, actor.userId, owned.has(actor.spaceId))) {
    throw new GroupDeleteForbiddenError();
  }
}

function hasMinimumActiveMembers(members: Array<{ bot: object | null }>) {
  return presentMembers(members).length >= GROUP_MEMBER_MIN;
}

const RESTRICTED_BOT_GROUP_ERROR = "Bots with restricted access cannot be added to group chats.";

async function assertSpaceBots(
  prisma: PrismaClient,
  actor: Actor,
  botIds: string[],
): Promise<GroupMember[]> {
  const unique = [...new Set(botIds)];
  if (unique.length < GROUP_MEMBER_MIN || unique.length > GROUP_MEMBER_MAX) {
    throw new IsolationError(
      `Groups require ${GROUP_MEMBER_MIN} to ${GROUP_MEMBER_MAX} distinct bots`,
    );
  }
  const spaceOwner =
    typeof prisma.spaceMember?.findFirst === "function" &&
    Boolean(
      await prisma.spaceMember.findFirst({
        where: { spaceId: actor.spaceId, userId: actor.userId, role: { contains: "owner" } },
        select: { id: true },
      }),
    );
  const bots = await prisma.bot.findMany({
    where: {
      id: { in: unique },
      spaceId: actor.spaceId,
      archivedAt: null,
      ...(spaceOwner
        ? {}
        : {
            OR: [
              { access: "space" },
              { userId: actor.userId },
              { members: { some: { userId: actor.userId } } },
            ],
          }),
    },
    select: { id: true, name: true, color: true, avatarSet: true, access: true },
  });
  if (bots.length !== unique.length) throw new IsolationError();
  if (bots.some((bot) => bot.access === "selected")) {
    throw new ClientError("CONFLICT", RESTRICTED_BOT_GROUP_ERROR);
  }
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
 * Locks every candidate bot row in stable id order inside the group mutation transaction
 * so concurrent `setBotAccess(..., { access: "selected" })` and group edits cannot race.
 */
async function lockAndRevalidateGroupBots(
  tx: Prisma.TransactionClient,
  actor: Actor,
  botIds: string[],
): Promise<void> {
  const sorted = [...new Set(botIds)].sort();
  if (sorted.length === 0) return;
  const rows = await tx.$queryRaw<
    Array<{
      id: string;
      access: string;
      externalChatId: string | null;
      externalChatRevision: number | null;
    }>
  >`
    SELECT id, "access", "externalChatId", "externalChatRevision" FROM bots
    WHERE id = ANY(${sorted}::text[])
      AND "spaceId" = ${actor.spaceId}
      AND "archivedAt" IS NULL
    ORDER BY id ASC
    FOR UPDATE
  `;
  if (rows.length !== sorted.length) throw new IsolationError();
  if (rows.some((row) => row.access === "selected")) {
    throw new ClientError("CONFLICT", RESTRICTED_BOT_GROUP_ERROR);
  }
  if (rows.some((row) => row.externalChatId != null || row.externalChatRevision != null))
    throw new ClientError("CONFLICT", "An external assistant chat cannot take part in a group.");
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

function groupMembersInclude(userId: string) {
  return {
    where: { bot: { archivedAt: null } },
    include: {
      bot: {
        select: {
          id: true,
          name: true,
          color: true,
          avatarSet: true,
          runs: {
            ...activeRunSelection,
            where: { ...activeRunSelection.where, thread: businessVisibleWhere(userId) },
          },
        },
      },
    },
    orderBy: groupMemberOrder,
  } as const;
}

/** A group as `userId` sees it: their own read state, and its bots' work they may know of. */
function groupInclude(userId: string) {
  return {
    thread: { include: { reads: readStateFor(userId) } },
    members: groupMembersInclude(userId),
  } as const;
}

// Every member, archived bots included, so a group that can't be opened still names its bots.
function archivedGroupInclude(userId: string) {
  return {
    thread: groupInclude(userId).thread,
    members: {
      include: {
        bot: { select: { ...groupMembersInclude(userId).include.bot.select, archivedAt: true } },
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
    const [owned, rows] = await Promise.all([
      ownedSpaceIds(prisma, userId, spaceIds),
      prisma.chatGroup.findMany({
        where: {
          spaceId: { in: spaceIds },
          archivedAt: null,
        },
        select: {
          id: true,
          spaceId: true,
          userId: true,
          name: true,
          pinned: true,
          sectionId: true,
          updatedAt: true,
          thread: { select: { id: true, reads: readStateFor(userId) } },
          members: groupMembersInclude(userId),
        },
        orderBy: [{ pinned: "desc" }, { updatedAt: "desc" }],
      }),
    ]);
    const groups = await withNewestThreadMessages(prisma, rows, 1);
    return groups
      .filter((group) => hasMinimumActiveMembers(group.members))
      .map((group) =>
        mapSpaceGroup(group, canDeleteGroup(group, userId, owned.has(group.spaceId))),
      );
  }

  const ownsSpace = async (actor: Actor) =>
    (await ownedSpaceIds(prisma, actor.userId, [actor.spaceId])).has(actor.spaceId);
  const viewedBy = (group: GroupRecord, actor: Actor, spaceOwner: boolean) => ({
    ...group,
    canDelete: canDeleteGroup(group, actor.userId, spaceOwner),
  });

  /**
   * Archived groups, and groups left with too few active bots to open, whatever their member
   * count: this is the only list they appear in, so it's where they're restored.
   */
  async function listArchivedGroups(actor: Actor): Promise<Group[]> {
    const [spaceOwner, rows] = await Promise.all([
      ownsSpace(actor),
      prisma.chatGroup.findMany({
        where: {
          spaceId: actor.spaceId,
          OR: [
            { archivedAt: { not: null } },
            { members: { some: { bot: { archivedAt: { not: null } } } } },
          ],
        },
        include: archivedGroupInclude(actor.userId),
        orderBy: [{ pinned: "desc" }, { updatedAt: "desc" }],
      }),
    ]);
    const groups = await withNewestThreadMessages(prisma, rows, 1);
    return groups
      .filter(
        (group) =>
          group.archivedAt !== null ||
          !hasMinimumActiveMembers(group.members.filter((member) => !member.bot?.archivedAt)),
      )
      .map((group) => mapGroup(viewedBy(group as GroupRecord, actor, spaceOwner)));
  }

  return {
    async listGroups(actor: Actor, options: { archived?: boolean } = {}): Promise<Group[]> {
      if (options.archived) return listArchivedGroups(actor);
      const [spaceOwner, rows] = await Promise.all([
        ownsSpace(actor),
        prisma.chatGroup.findMany({
          where: {
            spaceId: actor.spaceId,
            archivedAt: null,
          },
          include: groupInclude(actor.userId),
          orderBy: [{ pinned: "desc" }, { updatedAt: "desc" }],
        }),
      ]);
      const groups = await withNewestThreadMessages(prisma, rows, 1);
      return groups
        .filter((group) => hasMinimumActiveMembers(group.members))
        .map((group) => mapGroup(viewedBy(group as GroupRecord, actor, spaceOwner)));
    },

    listSpaceGroupsForSpaces,

    async groupExists(actor: Actor, groupId: string) {
      const group = await prisma.chatGroup.findFirst({
        where: { id: groupId, spaceId: actor.spaceId },
        select: { id: true },
      });
      return group !== null;
    },

    async getGroup(actor: Actor, groupId: string, options: { includeArchived?: boolean } = {}) {
      const group = await prisma.chatGroup.findFirst({
        where: {
          id: groupId,
          spaceId: actor.spaceId,
          ...(options.includeArchived ? {} : { archivedAt: null }),
        },
        include: groupInclude(actor.userId),
      });
      if (!group || !hasMinimumActiveMembers(group.members)) throw new IsolationError();
      const record = (await attachNewestGroupMessage(prisma, group)) as GroupRecord;
      return viewedBy(record, actor, group.userId !== actor.userId && (await ownsSpace(actor)));
    },

    async getGroupTarget(actor: Actor, groupId: string) {
      const group = await prisma.chatGroup.findFirst({
        where: {
          id: groupId,
          spaceId: actor.spaceId,
          archivedAt: null,
        },
        include: groupTargetInclude,
      });
      if (!group || !hasMinimumActiveMembers(group.members)) throw new IsolationError();
      return { ...group, members: presentMembers(group.members) };
    },

    async createGroup(actor: Actor, input: { name: string; botIds: string[] }): Promise<Group> {
      const members = await assertSpaceBots(prisma, actor, input.botIds);
      const created = await prisma.$transaction(async (tx) => {
        await lockSpaceForContentCreation(tx, {
          spaceId: actor.spaceId,
          userId: actor.userId,
        });
        await lockAndRevalidateGroupBots(
          tx,
          actor,
          members.map((member) => member.botId),
        );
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
      });
      return mapGroup({ ...(created as GroupRecord), canDelete: true });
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
      },
    ): Promise<{ group: Group; cancelledRunIds: string[]; computers: RunTeardownTarget[] }> {
      const members = input.botIds ? await assertSpaceBots(prisma, actor, input.botIds) : undefined;
      const updated = await prisma.$transaction(async (tx) => {
        await lockSpaceGroup(tx, actor, input.groupId);
        const current = await tx.chatGroup.findFirst({
          where: {
            id: input.groupId,
            spaceId: actor.spaceId,
            archivedAt: null,
          },
          include: {
            members: { select: { botId: true, bot: { select: { archivedAt: true } } } },
            thread: { select: { id: true } },
          },
        });
        if (!current?.thread) throw new IsolationError();
        await lockRows(tx, { threads: current.thread.id });
        if (members) {
          await lockAndRevalidateGroupBots(
            tx,
            actor,
            members.map((member) => member.botId),
          );
        }
        if (input.expectedBotIds) {
          const expected = new Set(input.expectedBotIds);
          const active = current.members.filter((member) => member.bot.archivedAt === null);
          if (
            expected.size !== active.length ||
            active.some((member) => !expected.has(member.botId))
          ) {
            throw new IsolationError("Group members changed. Refresh and try again.");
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
            sectionId: input.sectionId,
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
      });
      if (!updated.group.thread) throw new IsolationError();
      const group = updated.group as GroupRecord;
      return {
        group: mapGroup(
          viewedBy(group, actor, group.userId !== actor.userId && (await ownsSpace(actor))),
        ),
        cancelledRunIds: updated.cancelledRunIds,
        computers: updated.computers,
      };
    },

    async archiveGroup(actor: Actor, groupId: string) {
      return prisma.$transaction(async (tx) => {
        await lockSpaceGroup(tx, actor, groupId);
        const current = await tx.chatGroup.findFirst({
          where: {
            id: groupId,
            spaceId: actor.spaceId,
          },
          select: { archivedAt: true, thread: { select: { id: true } } },
        });
        if (!current?.thread) throw new IsolationError();
        await lockRows(tx, { threads: current.thread.id });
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
     * computer's quota and all in one transaction: one that doesn't fit, or that the actor couldn't
     * restore on its own, leaves everything archived. The caller passes that check
     * (`assertCanRestoreLockedBot`), which this module can't import without a cycle. Returns the
     * group's bot ids.
     */
    async restoreGroup(
      actor: Actor,
      groupId: string,
      assertCanRestoreBot: (
        tx: Prisma.TransactionClient,
        actor: Actor,
        botId: string,
      ) => Promise<unknown>,
    ): Promise<string[]> {
      return withTransactionRetry(() =>
        prisma.$transaction(async (tx) => {
          await lockSpaceGroup(tx, actor, groupId);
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
            await assertCanRestoreBot(tx, actor, bot.id);
          }
          await tx.chatGroup.update({ where: { id: groupId }, data: { archivedAt: null } });
          const members = await tx.chatGroupMember.findMany({
            where: { groupId },
            select: { botId: true },
          });
          return members.map((member) => member.botId);
        }),
      );
    },

    async removeGroup(actor: Actor, groupId: string) {
      return prisma.$transaction(async (tx) => {
        await lockSpaceGroup(tx, actor, groupId);
        await assertCanDeleteGroup(tx, actor, groupId);
        // Wait out the thread's writers before taking the group row exclusively: their
        // foreign-key share on the group would otherwise wait on this transaction.
        const thread = await tx.thread.findUnique({
          where: { groupId },
          select: { id: true, historyCompactionGeneration: true },
        });
        if (thread) {
          await lockRows(tx, { threads: thread.id });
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
 * Locks a group in the actor's space; every member of the space may change it, though only
 * its creator or a Space owner may delete it (`assertCanDeleteGroup`).
 * Serializes writers of one group. Callers lock the group before its thread, while a
 * thread writer that writes the thread row twice (message, then event counter) takes a
 * foreign-key share on the group row under its thread lock. FOR NO KEY UPDATE lets that
 * share through so the two orders cannot deadlock. Deleting the group locks its thread
 * next and only then upgrades to FOR UPDATE, which keeps new rows from referencing it.
 */
export async function lockSpaceGroup(
  prisma: Pick<Prisma.TransactionClient, "$queryRaw">,
  actor: Pick<Actor, "spaceId">,
  groupId: string,
  options: { forDelete?: boolean } = {},
) {
  const locked = options.forDelete
    ? await prisma.$queryRaw<Array<{ id: string }>>`
        SELECT id
        FROM chat_groups
        WHERE id = ${groupId}
          AND "spaceId" = ${actor.spaceId}
        FOR UPDATE
      `
    : await prisma.$queryRaw<Array<{ id: string }>>`
        SELECT id
        FROM chat_groups
        WHERE id = ${groupId}
          AND "spaceId" = ${actor.spaceId}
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
