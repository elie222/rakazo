import type { AgentHomeStore, JobPublisher, SandboxProvider } from "@rakazo/adapter-kit";
import {
  expireComputerControl,
  stopCancelledGroupRuns,
  switchBotComputer,
  wakeRun,
} from "@rakazo/adapters";
import type { Actor, BotShareMode, BotSharing, SetBotSharingInput } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, ClientError } from "@rakazo/core";
import type { createRepos, PrismaClient, RunTeardownTarget, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  cancelRunsInTransaction,
  createPendingSteeringRun,
  IsolationError,
  Prisma,
  snapshotRunTeardownTargets,
  visibleBotsWhere,
  withTransactionRetry,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";

const SELECTED: BotShareMode = "selected";

type SharingBot = {
  id: string;
  spaceId: string;
  name: string;
  userId: string;
  access: string;
  archivedAt: Date | null;
  computer: { scope: string } | null;
};

export type SetBotSharingResult = {
  sharing: BotSharing;
  cancelledRunIds: string[];
  continuationRunIds: string[];
  computers: RunTeardownTarget[];
  heldControls: Array<{ computerId: string; leaseId: string }>;
  events: Array<{ threadId: string; seq: number }>;
};

async function loadSharingBot(
  prisma: PrismaClient,
  actor: Actor,
  botId: string,
): Promise<SharingBot> {
  const bot = await prisma.bot.findFirst({
    where: { id: botId, ...visibleBotsWhere(actor) },
    select: {
      id: true,
      spaceId: true,
      name: true,
      userId: true,
      access: true,
      archivedAt: true,
      computer: { select: { scope: true } },
    },
  });
  if (!bot) throw new IsolationError();
  return bot;
}

/** Everyone who sees a bot shared with chosen people; undefined when the whole Space sees it. */
function effectiveAudience(
  mode: string,
  creatorId: string,
  memberIds: string[],
  ownerIds: string[],
): Set<string> | undefined {
  return mode === SELECTED ? new Set([creatorId, ...memberIds, ...ownerIds]) : undefined;
}

/**
 * Bots in an active group are seen by the same people, so the sharing of an active bot in a group
 * with another active bot may change only when exactly the same people keep seeing it.
 */
async function assertGroupedAudienceKept(
  prisma: Pick<Prisma.TransactionClient, "chatGroup" | "botMember">,
  bot: Pick<SharingBot, "id" | "name" | "userId" | "access" | "archivedAt">,
  input: { mode: BotShareMode; memberIds: string[] },
  ownerIds: string[],
) {
  if (bot.archivedAt) return;
  const group = await prisma.chatGroup.findFirst({
    where: {
      archivedAt: null,
      AND: [
        { members: { some: { botId: bot.id } } },
        { members: { some: { botId: { not: bot.id }, bot: { archivedAt: null } } } },
      ],
    },
    orderBy: { id: "asc" },
    select: { name: true },
  });
  if (!group) return;
  const storedMemberIds = (
    await prisma.botMember.findMany({ where: { botId: bot.id }, select: { userId: true } })
  ).map((member) => member.userId);
  const current = effectiveAudience(bot.access, bot.userId, storedMemberIds, ownerIds);
  const requested = effectiveAudience(input.mode, bot.userId, input.memberIds, ownerIds);
  const same =
    current === undefined || requested === undefined
      ? current === requested
      : current.size === requested.size && [...current].every((userId) => requested.has(userId));
  if (same) return;
  throw new ClientError(
    "CONFLICT",
    `${bot.name} is in the group ${group.name}. Bots in a group must be shared with the same people. Archive the group first.`,
  );
}

/** Only the person who made a bot and the Space's owners decide who it is shared with. */
async function canManageSharing(
  prisma: PrismaClient,
  actor: Actor,
  bot: Pick<SharingBot, "userId">,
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
  bot: Pick<SharingBot, "id" | "spaceId" | "userId" | "access" | "computer">,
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
    ownComputer: bot.computer?.scope === "dedicated",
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
 * Refuses a sharing request before anything else moves for it (such as moving the bot off the
 * shared Team Computer) and reports whether the bot needs its own computer first.
 * `setBotSharing` checks the same rules again under the bot's row lock.
 */
export async function assertBotSharingChange(
  prisma: PrismaClient,
  actor: Actor,
  input: SetBotSharingInput,
): Promise<{ needsDedicatedComputer: boolean }> {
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
  const owners = await prisma.spaceMember.findMany({
    where: { spaceId: bot.spaceId, role: { contains: "owner" } },
    select: { userId: true },
  });
  await assertGroupedAudienceKept(
    prisma,
    bot,
    input,
    owners.map((owner) => owner.userId),
  );
  return {
    needsDedicatedComputer: input.mode === SELECTED && bot.computer?.scope !== "dedicated",
  };
}

export async function setBotSharing(
  prisma: PrismaClient,
  actor: Actor,
  input: SetBotSharingInput,
): Promise<SetBotSharingResult> {
  const bot = await loadSharingBot(prisma, actor, input.botId);
  if (!(await canManageSharing(prisma, actor, bot))) {
    throw new ClientError(
      "FORBIDDEN",
      "Only the bot's creator or a Space owner can change who it is shared with.",
    );
  }
  const memberIds = [...new Set(input.memberIds)];

  const teardown = await withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      // Serialise with bot-to-bot delivery, group mutations, and ticket handoffs, which hold this
      // row while checking that the audience still fits. FOR NO KEY UPDATE still allows FK checks.
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "bots" WHERE id = ${bot.id} FOR NO KEY UPDATE`);

      const current = await tx.bot.findFirst({
        where: { id: bot.id, ...visibleBotsWhere(actor) },
        select: {
          id: true,
          spaceId: true,
          name: true,
          userId: true,
          access: true,
          archivedAt: true,
          computerId: true,
          computer: {
            select: {
              id: true,
              scope: true,
              controlHolder: true,
              controlUserId: true,
              controlLeaseId: true,
            },
          },
        },
      });
      if (!current) throw new IsolationError();

      // Lock every space_members row in sorted userId order FOR SHARE so no one can leave, be
      // chosen, or become an owner between reading who keeps access and cancelling everyone else.
      const lockedMemberships = await tx.$queryRaw<Array<{ userId: string; role: string }>>(
        Prisma.sql`
          SELECT "userId", role FROM "space_members"
          WHERE "spaceId" = ${actor.spaceId}
          ORDER BY "userId"
          FOR SHARE
        `,
      );
      const lockedByUser = new Map(lockedMemberships.map((row) => [row.userId, row.role]));
      const actorIsOwner = Boolean(lockedByUser.get(actor.userId)?.includes("owner"));
      if (current.userId !== actor.userId && !actorIsOwner) {
        throw new ClientError(
          "FORBIDDEN",
          "Only the bot's creator or a Space owner can change who it is shared with.",
        );
      }

      if (input.mode === SELECTED) {
        if (current.computer?.scope !== "dedicated") {
          throw new ClientError(
            "CONFLICT",
            `Give ${current.name} its own computer before sharing it with only some people. A Team Computer's files are shared by everyone in the Space.`,
          );
        }
        if (memberIds.some((userId) => !lockedByUser.has(userId))) {
          throw new ClientError(
            "BAD_REQUEST",
            "Some of the people chosen are not in this Space. Reload the member list and try again.",
          );
        }
      }
      await assertGroupedAudienceKept(
        tx,
        current,
        { mode: input.mode, memberIds },
        lockedMemberships.filter((row) => row.role.includes("owner")).map((row) => row.userId),
      );

      await tx.bot.update({
        where: { id: current.id },
        data: { access: input.mode, screenGeneration: { increment: 1 } },
      });

      const savedBot = {
        id: current.id,
        spaceId: current.spaceId,
        userId: current.userId,
        computer: current.computer,
      };
      if (input.mode !== SELECTED) {
        await tx.botMember.deleteMany({ where: { botId: current.id } });
        return {
          bot: savedBot,
          cancelledRunIds: [] as string[],
          continuationRunIds: [] as string[],
          computers: [] as RunTeardownTarget[],
          heldControls: [] as SetBotSharingResult["heldControls"],
          events: [] as SetBotSharingResult["events"],
        };
      }

      const allowed = new Set([
        current.userId,
        ...memberIds,
        ...lockedMemberships.filter((row) => row.role.includes("owner")).map((row) => row.userId),
      ]);
      const allowedList = [...allowed];
      const removedFrom = {
        userId: { notIn: allowedList },
        OR: [{ botId: bot.id }, { thread: { group: { members: { some: { botId: bot.id } } } } }],
      };

      // Routines belong to the person who made them: pause any whose owner lost access to the bot
      // or to a group containing it (archived, or with no other active bot, as only those allow
      // a change).
      await tx.routine.updateMany({
        where: removedFrom,
        data: { active: false, nextRunAt: null, resumeOnRestore: false },
      });

      // Cancel active runs and drop queued steering messages from people who lost access, then
      // emit run.cancelled and resume any remaining members' queued follow-ups.
      const removedRuns = await tx.run.findMany({
        where: { ...removedFrom, status: { in: [...ACTIVE_RUN_STATUSES] } },
        select: {
          id: true,
          taskId: true,
          threadId: true,
          botId: true,
          userId: true,
          spaceId: true,
        },
      });
      const removedRunIds = removedRuns.map((run) => run.id);
      const { targets } = removedRunIds.length
        ? await snapshotRunTeardownTargets(tx, removedRunIds)
        : { targets: [] as RunTeardownTarget[] };
      const cancelled = removedRuns.length
        ? await cancelRunsInTransaction(tx, removedRuns, new Date())
        : [];
      const cancelledRunIds = cancelled.map((run) => run.id);
      // A run that finished before it could be cancelled keeps its computer work.
      const cancelledIds = new Set(cancelledRunIds);
      const computers = targets.filter((target) => cancelledIds.has(target.runId));

      await tx.steeringMessage.deleteMany({
        where: {
          userId: { notIn: allowedList },
          OR: [
            { botId: bot.id },
            { message: { thread: { group: { members: { some: { botId: bot.id } } } } } },
          ],
        },
      });

      const latestSeq = new Map<string, number>();
      const continuationRunIds: string[] = [];
      if (cancelled.length) {
        await tx.event.deleteMany({
          where: { type: "thread.progress", runId: { in: cancelledRunIds } },
        });
        const sortedCancelled = [...cancelled].sort((a, b) => a.threadId.localeCompare(b.threadId));
        for (const run of sortedCancelled) {
          const event = await appendEventInTransaction(tx, {
            spaceId: actor.spaceId,
            threadId: run.threadId,
            botId: run.botId,
            runId: run.id,
            type: "run.cancelled",
            payload: {},
          });
          latestSeq.set(run.threadId, event.seq);
        }
        const waiting = new Map(
          sortedCancelled.map(({ threadId, botId }) => [
            `${threadId}:${botId}`,
            { threadId, botId },
          ]),
        );
        for (const target of waiting.values()) {
          const id = await createPendingSteeringRun(tx, { spaceId: actor.spaceId, ...target });
          if (id) continuationRunIds.push(id);
        }
      }

      const heldControls: Array<{ computerId: string; leaseId: string }> = [];
      if (
        current.computer &&
        current.computer.controlHolder === "user" &&
        current.computer.controlUserId &&
        !allowed.has(current.computer.controlUserId)
      ) {
        await tx.computer.update({
          where: { id: current.computer.id },
          data: { controlLeaseExpiresAt: new Date(), screenGeneration: { increment: 1 } },
        });
        if (current.computer.controlLeaseId) {
          heldControls.push({
            computerId: current.computer.id,
            leaseId: current.computer.controlLeaseId,
          });
        }
      } else if (current.computer) {
        await tx.computer.update({
          where: { id: current.computer.id },
          data: { screenGeneration: { increment: 1 } },
        });
      }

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

      return {
        bot: savedBot,
        cancelledRunIds,
        continuationRunIds,
        computers,
        heldControls,
        events: [...latestSeq].map(([threadId, seq]) => ({ threadId, seq })),
      };
    }),
  );

  const { bot: savedBot, ...effects } = teardown;
  const sharing = await sharingOf(prisma, { ...savedBot, access: input.mode }, true);
  return { sharing, ...effects };
}

export async function applyBotSharing(
  deps: {
    prisma: PrismaClient;
    home: AgentHomeStore;
    sandbox: SandboxProvider;
    jobs: JobPublisher;
    events: ThreadEvents;
    repos: Pick<ReturnType<typeof createRepos>, "getBot" | "setBotComputer">;
  },
  actor: Actor,
  input: SetBotSharingInput,
): Promise<BotSharing> {
  const { needsDedicatedComputer } = await assertBotSharingChange(deps.prisma, actor, input);
  if (needsDedicatedComputer) {
    await switchBotComputer(deps, actor, input.botId, "dedicated");
  }
  const result = await setBotSharing(deps.prisma, actor, input);
  await Promise.all(
    result.events.map(({ threadId, seq }) =>
      bestEffort("notify cancelled run after sharing change", deps.events.notify(threadId, seq)),
    ),
  );
  if (result.cancelledRunIds.length || result.computers.length) {
    await bestEffort(
      "stop runs cancelled by sharing change",
      stopCancelledGroupRuns(deps, actor, result),
    );
  }
  await Promise.all(
    result.heldControls.map(({ computerId, leaseId }) =>
      bestEffort(
        "release computer control after sharing change",
        expireComputerControl(deps, computerId, leaseId),
      ),
    ),
  );
  await Promise.all(
    result.continuationRunIds.map((runId) =>
      bestEffort("wake continuation run after sharing change", wakeRun(deps.jobs, runId)),
    ),
  );
  await Promise.all(
    (["routines", "runs", "artifacts", "board", "pages"] as const).map((kind) =>
      deps.events.publishSpaceChange?.(actor.spaceId, kind),
    ),
  );
  return result.sharing;
}
