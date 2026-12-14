import { ClientError } from "@rakazo/core";
import { z } from "zod";
import { sandboxHostsOf } from "../../computers/cluster/cluster.js";
import {
  allowComputerEgress,
  parseEgressDestination,
} from "../../computers/cluster/computer-egress.js";
import type { ToolHandler } from "./run-tool-gate.js";

const requestEgressArgs = z.object({
  destinations: z.array(z.string().min(1).max(300)).min(1).max(16),
  minutes: z.number().int().min(1).max(120),
  reason: z.string().max(500),
});

/**
 * Runs only after the owner approved this exact request (request_egress always asks). The grant
 * names the approval, so a replay of the same approval opens nothing new, and the run, so the
 * grant closes when the run ends if its time has not run out first.
 */
export const requestEgress: ToolHandler = async (ctx, call) => {
  const input = requestEgressArgs.safeParse(call.args);
  if (!input.success) return call.finish({ error: "Give destinations, minutes and a reason." });
  const hosts = sandboxHostsOf(ctx.deps.sandbox);
  const computer = ctx.bot.computer;
  if (!hosts || !computer)
    return call.finish({ error: "This computer's network is not governed." });
  const effectId = call.applied?.effect.id;
  if (!effectId)
    return call.finish({ error: "Opening network access needs the owner's approval." });
  try {
    const { grant, created } = await allowComputerEgress(
      { prisma: ctx.deps.prisma, hosts },
      {
        computerId: computer.id,
        destinations: input.data.destinations.map(parseEgressDestination),
        ttlSeconds: input.data.minutes * 60,
        source: "approval",
        actor: `user:${ctx.run.userId}`,
        reason: input.data.reason,
        runId: ctx.runId,
        effectId,
      },
    );
    return call.finish({
      opened: input.data.destinations,
      until: grant.expiresAt.toISOString(),
      ...(created ? {} : { note: "Already opened for this approval." }),
    });
  } catch (error) {
    if (error instanceof ClientError) return call.finish({ error: error.message });
    throw error;
  }
};
