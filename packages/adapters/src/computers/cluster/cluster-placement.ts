import type { AgentHomeStore, SandboxProvider } from "@rakazo/adapter-kit";
import { ACTIVE_RUN_STATUSES, ClientError, computerUsingRuns, stoppedComputer } from "@rakazo/core";
import type { Computer, PrismaClient, SandboxHost } from "@rakazo/db";
import {
  computerScopeKey,
  ensureComputerRecord,
  hasActiveComputerControl,
  isPrivateBot,
  runAsSystem,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { checkpointAndStopComputer } from "../computer-workspace.js";
import { toComputerRef } from "../screens/computer-support.js";
import { clusterContext, recordClusterEvent } from "./cluster-events.js";
import { CLUSTER_KIND } from "./cluster-sandbox.js";
import type { SandboxHostClients } from "./sandbox-hosts.js";
import { findSandboxHost } from "./sandbox-hosts.js";

/**
 * Placement: pinning a bot's own computer to a sandbox host. The bot gets a dedicated computer
 * (it never waits on another bot's lease), started on that host the next time it is needed.
 * Moving a bot to another host deletes its computer on the old one, home included: homes stay
 * on their host and are not copied between hosts.
 */

interface PlacementDeps {
  prisma: PrismaClient;
  sandbox: SandboxProvider;
  home: AgentHomeStore;
  hosts: SandboxHostClients;
}

async function assertIdle(prisma: PrismaClient, botId: string, computer: Computer | null) {
  if (computer?.state === "booting" || computer?.state === "suspending")
    throw new ClientError("CONFLICT", "The bot's computer is starting or stopping; try again.");
  if (computer?.controlBotId === botId && hasActiveComputerControl(computer))
    throw new ClientError("CONFLICT", "A person is using the bot's computer; release it first.");
  const active = await prisma.run.findFirst({
    where: { botId, status: { in: [...ACTIVE_RUN_STATUSES] }, ...computerUsingRuns() },
    select: { id: true },
  });
  if (active) throw new ClientError("CONFLICT", "The bot is working; stop it first.");
}

/**
 * Deletes a computer's machine wherever it runs now, so it can start afresh elsewhere. A machine
 * on a host that is down is left there: moving off a dead host is when placement matters most.
 */
async function releaseMachine(deps: PlacementDeps, computer: Computer, hostDown: boolean) {
  // A computer imported from another deployment names a machine on hosts this one never had.
  if (!computer.providerRef || (computer.kind === CLUSTER_KIND && !computer.hostId)) return false;
  const ref = toComputerRef(computer);
  const context = clusterContext(computer, "computer.placement");
  if (!hostDown) {
    // Saved first, as a computer switch does: the bot starts from this on its new host.
    if (computer.state === "running") await checkpointAndStopComputer(deps, computer, ref, context);
    // Removal must be confirmed: the reference is cleared next, and nothing would find it again.
    await deps.sandbox.destroy(ref, context, { requireRemoval: true });
    return false;
  }
  // A host that is down keeps what it had: the bot starts from its last saved workspace.
  await bestEffort(
    "delete a computer on a host that is down",
    deps.sandbox.destroy(ref, context, { requireRemoval: true }),
  );
  return true;
}

export async function placeBot(
  deps: PlacementDeps,
  input: { botId: string; hostName: string; actor: string },
) {
  return runAsSystem("an operator places a bot on a sandbox host", async () => {
    const host = await findSandboxHost(deps.prisma, input.hostName);
    const bot = await deps.prisma.bot.findUnique({ where: { id: input.botId } });
    if (!bot) throw new ClientError("NOT_FOUND", "No such bot.");
    // A private bot's chats each run on that member's own computer, which placement never reaches.
    if (isPrivateBot(bot))
      throw new ClientError(
        "BAD_REQUEST",
        "Private bots use each member's computer; place a shared bot.",
      );
    // The claim a computer switch takes: no run starts on this bot and no other move runs until
    // this one is done. What the move acts on is read only once the claim is held.
    const claimed = await deps.prisma.bot.updateMany({
      // As a computer switch does: not while a repair or update holds the computer.
      where: {
        id: bot.id,
        computerSwitching: false,
        OR: [{ computerId: null }, { computer: { maintenanceId: null } }],
      },
      data: { computerSwitching: true },
    });
    if (claimed.count !== 1)
      throw new ClientError("CONFLICT", "The bot's computer is busy; try again in a moment.");
    try {
      const current = await deps.prisma.computer.findFirst({
        where: { bots: { some: { id: bot.id } } },
      });
      if (
        current?.scope === "dedicated" &&
        current.kind === CLUSTER_KIND &&
        current.hostId === host.id
      )
        return { computerId: current.id, changed: false };
      // The bot's own computer: the one it has, or the one a dedicated bot of its key would get.
      const own =
        current?.scope === "dedicated"
          ? current
          : await deps.prisma.computer.findUnique({
              where: {
                scopeKey: computerScopeKey({
                  mode: "dedicated",
                  spaceId: bot.spaceId,
                  userId: bot.userId,
                  botId: bot.id,
                }),
              },
            });
      return await moveBot(deps, { bot, current, own, host, actor: input.actor });
    } finally {
      await deps.prisma.bot.updateMany({
        where: { id: bot.id },
        data: { computerSwitching: false },
      });
    }
  });
}

async function moveBot(
  deps: PlacementDeps,
  input: {
    bot: { id: string; spaceId: string; userId: string };
    current: Computer | null;
    own: Computer | null;
    host: SandboxHost;
    actor: string;
  },
) {
  const { bot, current, own, host } = input;
  await assertIdle(deps.prisma, bot.id, own);
  const previousHost = own?.hostId
    ? await deps.prisma.sandboxHost.findUnique({ where: { id: own.hostId } })
    : null;
  const leftBehind = own
    ? await releaseMachine(deps, own, previousHost?.status === "unavailable")
    : false;
  const computer = await deps.prisma.$transaction(async (tx) => {
    const record =
      own ??
      (await ensureComputerRecord(tx, {
        mode: "dedicated",
        spaceId: bot.spaceId,
        userId: bot.userId,
        botId: bot.id,
        kind: CLUSTER_KIND,
      }));
    const placed = await tx.computer.update({
      where: { id: record.id },
      data: {
        ...stoppedComputer({ machine: "gone", control: "release" }),
        kind: CLUSTER_KIND,
        hostId: host.id,
        screenUrl: null,
        screenGeneration: { increment: 1 },
        egressIp: null,
        egressIpAt: null,
      },
    });
    // Grants were for the old machine and its network identity.
    await tx.computerEgressGrant.updateMany({
      where: { computerId: record.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await tx.bot.update({ where: { id: bot.id }, data: { computerId: placed.id } });
    // In the same transaction: a move cannot commit without its record of the machine it left.
    await recordClusterEvent(tx, {
      action: previousHost ? "placement.moved" : "placement.set",
      hostName: host.name,
      botId: bot.id,
      computerId: placed.id,
      actor: input.actor,
      facts: {
        from: previousHost?.name ?? (current ? `${current.scope}:${current.kind}` : null),
        ...(leftBehind && own
          ? {
              leftOnHost: own.providerRef,
              leftFor: { homeKey: own.homeKey, userId: own.userId, spaceId: own.spaceId },
            }
          : {}),
      },
    });
    return placed;
  });
  return { computerId: computer.id, changed: true };
}

interface PlacementView {
  botId: string;
  botName: string;
  host: string;
  hostStatus: string;
  computerId: string;
  providerRef: string | null;
  state: string;
  egressIp: string | null;
  egressIpAt: Date | null;
  liveGrants: number;
}

/** Every placed bot: agent → host → computer → state → egress address. */
export async function listPlacements(
  deps: Pick<PlacementDeps, "prisma" | "hosts">,
  options: { live?: boolean } = {},
): Promise<PlacementView[]> {
  const computers = await runAsSystem("list placed computers", () =>
    deps.prisma.computer.findMany({
      where: { kind: CLUSTER_KIND, hostId: { not: null } },
      include: {
        host: true,
        bots: { select: { id: true, name: true } },
        _count: {
          select: { egressGrants: { where: { revokedAt: null, expiresAt: { gt: new Date() } } } },
        },
      },
      orderBy: { createdAt: "asc" },
    }),
  );
  return Promise.all(
    computers.map(async (computer) => {
      const bot = computer.bots[0];
      let state = computer.host!.status === "unavailable" ? "unavailable" : computer.state;
      if (options.live && state !== "unavailable" && computer.providerRef) {
        const provider = await deps.hosts.forHost(computer.host!);
        state = await provider
          .isRunning(toComputerRef(computer), clusterContext(computer, "cluster.status"))
          .then((running) => (running ? "running" : "stopped"))
          .catch(() => "unavailable");
      }
      return {
        botId: bot?.id ?? "",
        botName: bot?.name ?? "",
        host: computer.host!.name,
        hostStatus: computer.host!.status,
        computerId: computer.id,
        providerRef: computer.providerRef,
        state,
        egressIp: computer.egressIp,
        egressIpAt: computer.egressIpAt,
        liveGrants: computer._count.egressGrants,
      };
    }),
  );
}

/** The placed computer a bot uses. */
export async function placedComputerOf(prisma: PrismaClient, botId: string) {
  const bot = await runAsSystem("find a bot's placed computer", () =>
    prisma.bot.findUnique({ where: { id: botId }, include: { computer: true } }),
  );
  if (!bot) throw new ClientError("NOT_FOUND", "No such bot.");
  if (bot.computer?.kind !== CLUSTER_KIND || !bot.computer.hostId)
    throw new ClientError("CONFLICT", "The bot is not placed on a sandbox host.");
  return bot.computer;
}
