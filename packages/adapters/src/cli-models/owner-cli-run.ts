import type { AgentRunRequest } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { isDelegatedRun, loadRunOrigin } from "../runs/lifecycle/run-origin.js";

/** A shared bot's model preference alone never authorizes spending someone's personal plan. */
export async function ownerCliRun(prisma: PrismaClient, request: AgentRunRequest, ownerId: string) {
  const run = await prisma.run.findFirst({
    where: {
      id: request.runId,
      botId: request.botId,
      threadId: request.threadId,
      userId: ownerId,
      space: { memberships: { some: { userId: ownerId } } },
    },
    select: {
      id: true,
      botId: true,
      spaceId: true,
      userId: true,
      trigger: true,
      routineId: true,
      delegatedFromRunId: true,
      sourceMessage: { select: { authorUserId: true } },
    },
  });
  if (!run) return false;
  const origin = isDelegatedRun(run.trigger) ? await loadRunOrigin(prisma, run) : run;
  if (!origin || origin.userId !== ownerId) return false;
  if (origin.trigger === "routine") {
    if (!origin.routineId) return false;
    return Boolean(
      await prisma.routine.findFirst({
        where: {
          id: origin.routineId,
          spaceId: origin.spaceId,
          botId: origin.botId,
          userId: ownerId,
        },
        select: { id: true },
      }),
    );
  }
  if (origin.trigger !== "user" && origin.trigger !== "follow_up") return false;
  return !origin.sourceMessage?.authorUserId || origin.sourceMessage.authorUserId === ownerId;
}
