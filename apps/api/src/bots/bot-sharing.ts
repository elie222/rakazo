import type { AgentHomeStore, JobPublisher, SandboxProvider } from "@rakazo/adapter-kit";
import { expireComputerControl, stopCancelledGroupRuns, switchBotComputer } from "@rakazo/adapters";
import type { Actor, BotShareMode, BotSharing, SetBotSharingInput } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, ClientError } from "@rakazo/core";
import type { createRepos, PrismaClient, ThreadEvents } from "@rakazo/db";
import { cancelRunsInTransaction, IsolationError, Prisma, visibleBotsWhere } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";

const SELECTED: BotShareMode = "selected";

type SharingBot = {
  id: string;
  spaceId: string;
  name: string;
  userId: string;
  access: string;
  computer: { scope: string } | null;
};

export type SetBotSharingResult = {
  sharing: BotSharing;
  cancelledRunIds: string[];
  computers: Array<{
    id: string;
    kind: string;
    homeKey: string;
    providerRef: string | null;
    hostId: string | null;
    botId: string;
    runId: string;
    fence: number;
  }>;
  heldControls: Array<{ computerId: string; leaseId: string }>;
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
      computer: { select: { scope: true } },
    },
  });
  if (!bot) throw new IsolationError();
  return bot;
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
  bot: Pick<SharingBot, "id" | "spaceId" | "userId" | "access">,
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

  const teardown = await prisma.$transaction(async (tx) => {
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

    // Hold the membership row while deciding so a concurrent departure cannot strip ownership.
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
      if (current.computer?.scope !== "dedicated") {
        throw new ClientError(
          "CONFLICT",
          `Give ${current.name} its own computer before sharing it with only some people. A Team Computer's files are shared by everyone in the Space.`,
        );
      }
      await assertMembersInSpace(tx, actor.spaceId, memberIds);
    }

    await tx.bot.update({
      where: { id: current.id },
      data: { access: input.mode, screenGeneration: { increment: 1 } },
    });

    if (input.mode !== SELECTED) {
      await tx.botMember.deleteMany({ where: { botId: current.id } });
      return {
        cancelledRunIds: [] as string[],
        computers: [] as SetBotSharingResult["computers"],
        heldControls: [] as SetBotSharingResult["heldControls"],
      };
    }

    const owners = await tx.spaceMember.findMany({
      where: { spaceId: actor.spaceId, role: { contains: "owner" } },
      select: { userId: true },
    });
    const allowed = new Set([current.userId, ...memberIds, ...owners.map((owner) => owner.userId)]);
    const allowedList = [...allowed];
    const removedFrom = {
      userId: { notIn: allowedList },
      OR: [{ botId: bot.id }, { thread: { group: { members: { some: { botId: bot.id } } } } }],
    };

    // Routines belong to the person who made them: pause any whose owner lost access to the bot
    // or to a group containing the bot.
    await tx.routine.updateMany({
      where: removedFrom,
      data: { active: false, nextRunAt: null, resumeOnRestore: false },
    });

    // Cancel active runs and drop queued steering messages from people who lost access.
    const removedRuns = await tx.run.findMany({
      where: { ...removedFrom, status: { in: [...ACTIVE_RUN_STATUSES] } },
      select: { id: true, taskId: true, userId: true, spaceId: true },
    });
    const cancelled = removedRuns.length
      ? await cancelRunsInTransaction(tx, removedRuns, new Date())
      : [];
    const cancelledRunIds = cancelled.map((run) => run.id);

    const leases = cancelledRunIds.length
      ? await tx.computerExecutionLease.findMany({
          where: { runId: { in: cancelledRunIds } },
          select: {
            botId: true,
            runId: true,
            fence: true,
            computer: {
              select: { id: true, kind: true, homeKey: true, providerRef: true, hostId: true },
            },
          },
        })
      : [];
    const computers = leases.map((lease) => ({
      id: lease.computer.id,
      kind: lease.computer.kind,
      homeKey: lease.computer.homeKey,
      providerRef: lease.computer.providerRef,
      hostId: lease.computer.hostId,
      botId: lease.botId,
      runId: lease.runId,
      fence: lease.fence,
    }));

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

    await tx.steeringMessage.deleteMany({
      where: {
        userId: { notIn: allowedList },
        OR: [
          { botId: bot.id },
          { message: { thread: { group: { members: { some: { botId: bot.id } } } } } },
        ],
      },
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

    return { cancelledRunIds, computers, heldControls };
  });

  const sharing = await sharingOf(prisma, { ...bot, access: input.mode }, true);
  return { sharing, ...teardown };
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
  await deps.events.publishSpaceChange?.(actor.spaceId, "routines");
  return result.sharing;
}
