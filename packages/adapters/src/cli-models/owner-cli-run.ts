import type { AgentRunRequest } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { isDelegatedRun, loadRunOrigin } from "../runs/lifecycle/run-origin.js";

/** A shared bot's model preference alone never authorizes spending someone's personal plan. */
export async function ownerCliRun(prisma: PrismaClient, request: AgentRunRequest, ownerId: string) {
  const resource = request.auxiliaryResource;
  const space = { memberships: { some: { userId: ownerId } } };
  if (resource?.kind === "compaction") {
    if (resource.requesterId !== ownerId) return false;
    return Boolean(
      await prisma.thread.findFirst({
        where: {
          id: request.threadId,
          spaceId: resource.spaceId,
          space,
          OR: [
            { botId: request.botId, memberUserId: null },
            { memberBotId: request.botId, memberUserId: ownerId },
          ],
        },
        select: { id: true },
      }),
    );
  }
  if (resource?.kind === "pageRevision") {
    return Boolean(
      await prisma.pageRevisionRequest.findFirst({
        where: {
          id: resource.requestId,
          requesterId: ownerId,
          status: "pending",
          comment: { page: { userId: ownerId, botId: request.botId, space } },
        },
        select: { id: true },
      }),
    );
  }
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
      sourceMessage: { select: { authorUserId: true, role: true } },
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
  if (
    origin.trigger === "messaging" ||
    origin.trigger === "reaction" ||
    (origin.trigger === "follow_up" && origin.sourceMessage)
  ) {
    return origin.sourceMessage?.role === "user" && origin.sourceMessage.authorUserId === ownerId;
  }
  if (!["user", "follow_up", "call_end", "created", "skill"].includes(origin.trigger)) return false;
  return (
    !origin.sourceMessage ||
    (origin.sourceMessage.role === "user" && origin.sourceMessage.authorUserId === ownerId)
  );
}
