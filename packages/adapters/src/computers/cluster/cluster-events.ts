import { createAdapterContext } from "@rakazo/adapter-kit";
import type { Computer, Prisma, PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

/** Every change to sandbox hosts, placements, computer lifecycle and egress lands here. */
type ClusterEventAction =
  | "host.registered"
  | "host.updated"
  | "host.removed"
  | "host.healthy"
  | "host.unavailable"
  | "placement.set"
  | "placement.moved"
  | "computer.provisioned"
  | "computer.stopped"
  | "computer.destroyed"
  | "computer.unavailable"
  | "egress.allowed"
  | "egress.revoked"
  | "egress.expired"
  | "egress.refused"
  | "egress.observed";

interface ClusterEventInput {
  action: ClusterEventAction;
  hostName?: string | null;
  botId?: string | null;
  computerId?: string | null;
  egressIp?: string | null;
  destinations?: unknown;
  actor?: string | null;
  runId?: string | null;
  facts?: Record<string, unknown>;
}

type EventClient = Pick<PrismaClient, "clusterEvent"> | Prisma.TransactionClient;

export async function recordClusterEvent(prisma: EventClient, input: ClusterEventInput) {
  await runAsSystem("record a cluster event", () =>
    prisma.clusterEvent.create({
      data: {
        action: input.action,
        hostName: input.hostName ?? null,
        botId: input.botId ?? null,
        computerId: input.computerId ?? null,
        egressIp: input.egressIp ?? null,
        destinations: (input.destinations ?? undefined) as Prisma.InputJsonValue | undefined,
        actor: input.actor ?? null,
        runId: input.runId ?? null,
        facts: (input.facts ?? {}) as Prisma.InputJsonValue,
      },
    }),
  );
  getLogger().info("cluster.event", {
    action: input.action,
    "host.name": input.hostName ?? undefined,
    "bot.id": input.botId ?? undefined,
    "computer.id": input.computerId ?? undefined,
  });
}

export const CLUSTER_EVENTS_PAGE = 500;

export async function readClusterEvents(prisma: Pick<PrismaClient, "clusterEvent">, after = 0n) {
  return runAsSystem("read cluster events", () =>
    prisma.clusterEvent.findMany({
      where: { seq: { gt: after } },
      orderBy: { seq: "asc" },
      take: CLUSTER_EVENTS_PAGE,
    }),
  );
}

/** The bot a placed computer serves: its own dedicated one. */
export async function servedBot(prisma: Pick<PrismaClient, "bot">, computer: Pick<Computer, "id">) {
  const bot = await runAsSystem("find a computer's bot", () =>
    prisma.bot.findFirst({ where: { computerId: computer.id }, select: { id: true } }),
  );
  return bot?.id ?? null;
}

/** The context for work the control plane does on a placed computer, on no one's behalf. */
export function clusterContext(computer: Pick<Computer, "userId" | "spaceId">, operation: string) {
  return {
    ...createAdapterContext({ userId: computer.userId, spaceId: computer.spaceId }, "", operation),
    // A host call that hangs must not hold up the rest of the fleet's upkeep.
    signal: AbortSignal.timeout(60_000),
  };
}
