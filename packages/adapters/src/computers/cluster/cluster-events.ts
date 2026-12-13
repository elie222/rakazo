import type { Prisma, PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

/** Every change to sandbox hosts, placements, computer lifecycle and egress lands here. */
export type ClusterEventAction =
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
  | "egress.applied"
  | "egress.refused"
  | "egress.observed";

export interface ClusterEventInput {
  action: ClusterEventAction;
  hostName?: string | null;
  botId?: string | null;
  computerId?: string | null;
  egressIp?: string | null;
  destinations?: unknown;
  actor?: string | null;
  runId?: string | null;
  detail?: Record<string, unknown>;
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
        detail: (input.detail ?? {}) as Prisma.InputJsonValue,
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

export async function readClusterEvents(
  prisma: Pick<PrismaClient, "clusterEvent">,
  options: { after?: bigint; limit?: number; computerId?: string; botId?: string } = {},
) {
  return runAsSystem("read cluster events", () =>
    prisma.clusterEvent.findMany({
      where: {
        ...(options.after !== undefined ? { seq: { gt: options.after } } : {}),
        ...(options.computerId ? { computerId: options.computerId } : {}),
        ...(options.botId ? { botId: options.botId } : {}),
      },
      orderBy: { seq: "asc" },
      take: Math.min(options.limit ?? 500, 5000),
    }),
  );
}
