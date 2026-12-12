import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { MessageBlock } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { currentDbContext, routineActorVisibleWhere, runAsSystem } from "@rakazo/db";
import { routineTestRunNonce, scheduledRunNonce } from "../routines/routine-coalescing.js";
import {
  isDelegatedRun,
  loadRunOrigin,
  retiredByTypedAnswer,
} from "../runs/lifecycle/run-origin.js";
import { ownerAssignedTicket } from "../tasks/ticket-wake.js";

/** A shared bot's model preference alone never authorizes spending someone's personal plan. */
export async function ownerCliRun(prisma: PrismaClient, request: AgentRunRequest, ownerId: string) {
  const resource = request.auxiliaryResource;
  const space = { memberships: { some: { userId: ownerId } } };
  if (resource?.kind === "speechSummary") {
    if (resource.requesterId !== ownerId) return false;
    return Boolean(
      await prisma.bot.findFirst({
        where: { id: request.botId, spaceId: resource.spaceId, space, archivedAt: null },
        select: { id: true },
      }),
    );
  }
  if (resource?.kind === "compaction") {
    if (resource.requesterId !== ownerId || !resource.sourceRunId) return false;
    const thread = await prisma.thread.findFirst({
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
    });
    if (!thread) return false;
  }
  if (resource?.kind === "pageRevision") {
    const tenant = currentDbContext();
    if (tenant?.kind !== "tenant" || tenant.userId !== ownerId) return false;
    // Revision requests are system-only. Limit this lookup to the owner's
    // pending request on their own page in the current Space.
    const revision = await runAsSystem("verify the page owner's CLI revision request", () =>
      prisma.pageRevisionRequest.findFirst({
        where: {
          id: resource.requestId,
          requesterId: ownerId,
          status: "pending",
          comment: {
            page: { userId: ownerId, botId: request.botId, spaceId: tenant.spaceId, space },
          },
        },
        select: { id: true },
      }),
    );
    return Boolean(revision);
  }
  const scope = { botId: request.botId, userId: ownerId, space };
  const select = {
    id: true,
    botId: true,
    spaceId: true,
    threadId: true,
    userId: true,
    trigger: true,
    taskId: true,
    status: true,
    clientNonce: true,
    routineId: true,
    delegatedFromRunId: true,
    sourceMessageId: true,
    sourceMessage: { select: { authorUserId: true, role: true } },
  } as const;
  let origin = await prisma.run.findFirst({
    where: {
      ...scope,
      threadId: request.threadId,
      ...(resource?.kind === "compaction"
        ? { id: resource.sourceRunId, spaceId: resource.spaceId, status: "completed" }
        : { id: request.runId }),
    },
    select,
  });
  const seen = new Set<string>();
  while (origin) {
    if (origin.userId !== ownerId || seen.has(origin.id)) return false;
    seen.add(origin.id);
    if (origin.trigger === "follow_up" && origin.sourceMessage?.role === "bot") {
      // Only in-group transfers record the sending run. The message alone
      // cannot authorize the receiving bot to spend a member's plan.
      if (!origin.sourceMessageId) return false;
      const message = await prisma.message.findFirst({
        where: { id: origin.sourceMessageId, threadId: origin.threadId, role: "bot" },
        select: { botId: true, runId: true, clientNonce: true, blocks: true },
      });
      if (
        !message?.runId ||
        !message.botId ||
        message.botId === origin.botId ||
        message.clientNonce !== `group-handoff:${message.runId}` ||
        !Array.isArray(message.blocks)
      )
        return false;
      const block = MessageBlock.safeParse(message.blocks[0]).data;
      if (
        block?.kind !== "handoff" ||
        block.fromBotId !== message.botId ||
        block.toBotId !== origin.botId
      )
        return false;
      origin = await prisma.run.findFirst({
        where: {
          id: message.runId,
          userId: ownerId,
          spaceId: origin.spaceId,
          space,
          botId: message.botId,
          threadId: origin.threadId,
          status: { in: ["running", "completed"] },
          thread: {
            group: {
              archivedAt: null,
              AND: [message.botId, origin.botId].map((botId) => ({
                members: { some: { botId, bot: { archivedAt: null } } },
              })),
            },
          },
        },
        select,
      });
    } else if (isDelegatedRun(origin.trigger)) {
      origin = await loadRunOrigin(prisma, origin);
    } else if (
      ["cloud_agent", "media", "phone_call", "purchase", "spawn"].includes(origin.trigger)
    ) {
      if (!origin.delegatedFromRunId) return false;
      const spawn = origin.trigger === "spawn";
      const parent = spawn
        ? await prisma.bot.findFirst({
            where: { id: origin.botId, spaceId: origin.spaceId },
            select: { parentBotId: true },
          })
        : null;
      const botId = spawn ? parent?.parentBotId : origin.botId;
      if (!botId) return false;
      origin = await prisma.run.findFirst({
        where: {
          userId: ownerId,
          space,
          botId,
          id: origin.delegatedFromRunId,
          spaceId: origin.spaceId,
          // The cloud agent poller binds each follow-up to its exact reply run.
          // That member can reply from a different chat with the same bot.
          ...(spawn || origin.trigger === "cloud_agent" ? {} : { threadId: origin.threadId }),
        },
        select,
      });
      if (origin?.status === "cancelled" && !(await retiredByTypedAnswer(prisma, origin)))
        return false;
    } else break;
  }
  if (!origin) return false;
  if (origin.trigger === "tickets") return ownerAssignedTicket(prisma, origin);
  if (origin.trigger === "routine") {
    // An unread handover is requeued with its original message. The scheduler's
    // completed run, not the steering row alone, proves who authorized the work.
    if (!origin.routineId && !origin.clientNonce && origin.sourceMessageId) {
      origin = await prisma.run.findFirst({
        where: {
          id: { not: origin.id },
          userId: ownerId,
          spaceId: origin.spaceId,
          threadId: origin.threadId,
          botId: origin.botId,
          sourceMessageId: origin.sourceMessageId,
          trigger: "routine",
          status: "completed",
        },
        orderBy: { createdAt: "asc" },
        select,
      });
      if (!origin) return false;
    }
    // Daily check-ins default on and any member can enable them on a shared bot.
    // Only a continuation can use the scheduler's durable proof after automatic deletion.
    if (!origin.routineId)
      return (
        origin.id !== request.runId &&
        origin.status === "completed" &&
        Boolean(scheduledRunNonce(origin.clientNonce))
      );
    return Boolean(
      await prisma.routine.findFirst({
        where: {
          id: origin.routineId,
          spaceId: origin.spaceId,
          botId: origin.botId,
          // Run now and chat mentions spend the caller's plan. Automatic work
          // still requires the routine to belong to the account being used.
          ...(origin.clientNonce?.startsWith(routineTestRunNonce(origin, ""))
            ? routineActorVisibleWhere(ownerId)
            : { userId: ownerId }),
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
