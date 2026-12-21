import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { MessageBlock } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, isQuietPeerRequest } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  currentDbContext,
  routineActorVisibleWhere,
  runAsSystem,
  teamChatRunFromOwner,
} from "@rakazo/db";
import { USER_CLOUD_AGENT_KEY_PREFIX } from "../cloud-agents/cloud-agent-factory.js";
import { routineTestRunNonce, scheduledRunNonce } from "../routines/routine-coalescing.js";
import {
  isDelegatedRun,
  loadRunOrigin,
  retiredByTypedAnswer,
} from "../runs/lifecycle/run-origin.js";
import { ownerAssignedTicket } from "../tasks/ticket-wake.js";

/** Only a deployment connection accepts replies from another bot. The poller
 * records the exact reply run on each wake, even if a newer reply follows. */
async function crossBotCloudReply(
  prisma: PrismaClient,
  wake: {
    clientNonce: string | null;
    userId: string;
    spaceId: string;
    botId: string;
    threadId: string;
  },
) {
  const match = /^cloud-agent-wake-run:([^:]+):([1-9]\d*)$/.exec(wake.clientNonce ?? "");
  if (!match) return false;
  const agent = await prisma.cloudAgent.findUnique({
    where: { id: match[1]! },
    select: {
      providerKey: true,
      userId: true,
      spaceId: true,
      botId: true,
      threadId: true,
      wakeGeneration: true,
    },
  });
  return (
    agent &&
    agent.userId === wake.userId &&
    agent.spaceId === wake.spaceId &&
    agent.botId === wake.botId &&
    agent.threadId === wake.threadId &&
    agent.wakeGeneration >= Number(match[2]) &&
    !agent.providerKey.startsWith(USER_CLOUD_AGENT_KEY_PREFIX)
  );
}

// Only a reply linked by delivery to this bot's own request can resume its CLI account.
async function peerRequestRun(
  prisma: PrismaClient,
  wake: { id: string; sourceMessageId: string | null; threadId: string; botId: string },
) {
  if (!wake.sourceMessageId) return null;
  const receipt = await prisma.message.findFirst({
    where: {
      id: wake.sourceMessageId,
      threadId: wake.threadId,
      role: "user",
      authorUserId: null,
      runId: wake.id,
    },
    select: { blocks: true, replyToMessageId: true },
  });
  if (!receipt?.replyToMessageId || !Array.isArray(receipt.blocks)) return null;
  const reply = MessageBlock.safeParse(receipt.blocks[0]).data;
  if (
    reply?.kind !== "bot_message_received" ||
    reply.fromBotId === wake.botId ||
    !reply.returnToMessageId ||
    isQuietPeerRequest(reply.intent)
  )
    return null;
  const request = await prisma.message.findFirst({
    where: {
      id: receipt.replyToMessageId,
      threadId: wake.threadId,
      botId: wake.botId,
      role: "bot",
    },
    select: { blocks: true, runId: true },
  });
  if (!request?.runId || !Array.isArray(request.blocks)) return null;
  const sent = MessageBlock.safeParse(request.blocks[0]).data;
  return sent?.kind === "bot_message_sent" &&
    sent.toBotId === reply.fromBotId &&
    isQuietPeerRequest(sent.intent)
    ? request.runId
    : null;
}

/** A shared bot's model preference alone never authorizes spending someone's personal plan. */
export async function ownerCliRun(
  prisma: PrismaClient,
  request: AgentRunRequest,
  ownerId: string,
  onTicket?: (run: Parameters<typeof ownerAssignedTicket>[1]) => void,
  onRoutine?: (where: Prisma.RoutineWhereInput & { id: string }) => void,
) {
  const resource = request.auxiliaryResource;
  const space = { memberships: { some: { userId: ownerId } } };
  if (resource?.kind === "speechSummary" || resource?.kind === "meeting") {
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
    const botThreads = [
      { botId: request.botId, memberUserId: null },
      { memberBotId: request.botId, memberUserId: ownerId },
    ];
    const thread = await prisma.thread.findFirst({
      where: {
        id: request.threadId,
        spaceId: resource.spaceId,
        space,
        OR: [
          ...botThreads,
          {
            botId: null,
            memberBotId: null,
            memberUserId: ownerId,
            sideChatOfMessage: { thread: { spaceId: resource.spaceId, OR: botThreads } },
          },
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
    retryOfRunId: true,
    delegatedFromRunId: true,
    sourceMessageId: true,
    thread: { select: { externalConversationId: true } },
    sourceMessage: {
      select: { authorUserId: true, role: true, threadId: true, clientNonce: true },
    },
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
      // Direct handoffs record their sender on the receiving run, never on the public message.
      if (!origin.sourceMessageId) return false;
      const message = await prisma.message.findFirst({
        where: { id: origin.sourceMessageId, threadId: origin.threadId, role: "bot" },
        select: { botId: true, runId: true, clientNonce: true, blocks: true },
      });
      const senderRunId = message?.runId ?? origin.delegatedFromRunId;
      if (
        !senderRunId ||
        !message?.botId ||
        message.botId === origin.botId ||
        !(message.runId
          ? message.clientNonce === `group-handoff:${message.runId}`
          : message.clientNonce?.startsWith("group-handoff:")) ||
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
      const group = {
        archivedAt: null,
        AND: [message.botId, origin.botId].map((botId) => ({
          members: { some: { botId, bot: { archivedAt: null } } },
        })),
      };
      if (
        !message.runId &&
        !(await prisma.thread.findFirst({
          where: { id: origin.threadId, spaceId: origin.spaceId, group },
          select: { id: true },
        }))
      )
        return false;
      origin = await prisma.run.findFirst({
        where: {
          id: senderRunId,
          userId: ownerId,
          spaceId: origin.spaceId,
          space,
          botId: message.botId,
          // Delivery already required a running sender. It can pause or resume
          // before the recipient starts, but failure and cancellation revoke it.
          status: { in: [...ACTIVE_RUN_STATUSES, "completed"] },
          ...(message.runId
            ? { threadId: origin.threadId, thread: { group } }
            : { thread: { groupId: null } }),
        },
        select,
      });
    } else if (origin.trigger === "bot_message") {
      const requestRunId = await peerRequestRun(prisma, origin);
      if (!requestRunId) return false;
      origin = await prisma.run.findFirst({
        where: {
          id: requestRunId,
          userId: ownerId,
          spaceId: origin.spaceId,
          space,
          botId: origin.botId,
          threadId: origin.threadId,
          status: { in: [...ACTIVE_RUN_STATUSES, "completed"] },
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
      const wake = origin;
      const cloud = wake.trigger === "cloud_agent";
      origin = await prisma.run.findFirst({
        where: {
          userId: ownerId,
          space,
          ...(!cloud ? { botId } : {}),
          id: origin.delegatedFromRunId,
          spaceId: origin.spaceId,
          ...(spawn || cloud ? {} : { threadId: origin.threadId }),
        },
        select,
      });
      if (
        cloud &&
        origin &&
        origin.botId !== wake.botId &&
        !(await crossBotCloudReply(prisma, wake))
      )
        return false;
      if (origin?.status === "cancelled" && !(await retiredByTypedAnswer(prisma, origin)))
        return false;
    } else break;
  }
  if (!origin) return false;
  if (origin.trigger === "tickets") {
    onTicket?.(origin);
    return ownerAssignedTicket(prisma, origin);
  }
  if (origin.trigger === "routine") {
    // An unread handover is requeued with its original message. The scheduler's
    // completed run, not the steering row alone, proves who authorized the work.
    if (
      !origin.routineId &&
      !origin.clientNonce &&
      !origin.retryOfRunId &&
      origin.sourceMessageId
    ) {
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
    const manual = origin.clientNonce?.startsWith(routineTestRunNonce(origin, ""));
    // After deletion a manual run proves consent only for its own summary.
    // Daily check-ins default on and any member can enable them on a shared bot.
    if (!origin.routineId) {
      if (origin.id === request.runId || origin.status !== "completed") return false;
      // An automatic retry has no nonce of its own. Its failed scheduler run
      // outlives the routine and proves the same owner authorized this work.
      if (origin.retryOfRunId) {
        const first = await prisma.run.findFirst({
          where: {
            id: origin.retryOfRunId,
            spaceId: origin.spaceId,
            botId: origin.botId,
            threadId: origin.threadId,
            userId: ownerId,
            trigger: "routine",
            status: "failed",
            retryOfRunId: null,
          },
          select: { clientNonce: true },
        });
        return Boolean(first && scheduledRunNonce(first.clientNonce));
      }
      return (
        Boolean(scheduledRunNonce(origin.clientNonce)) ||
        (resource?.kind === "compaction" && resource.sourceRunId === origin.id && manual === true)
      );
    }
    const where = {
      // Run now and chat mentions spend the caller's plan. Automatic work
      // still requires the routine to belong to the account being used.
      ...(manual ? routineActorVisibleWhere(ownerId) : { userId: ownerId }),
      id: origin.routineId,
      spaceId: origin.spaceId,
      botId: origin.botId,
    };
    onRoutine?.(where);
    return Boolean(await prisma.routine.findFirst({ where, select: { id: true } }));
  }
  // Team chat generates the prompt. Its linked event and the entire batch
  // establish authorship, even when the generated message has no member author.
  if (origin.trigger === "messaging" && origin.thread?.externalConversationId) {
    const source = origin.sourceMessage;
    if (
      source?.role !== "user" ||
      source.threadId !== origin.threadId ||
      (source.authorUserId && source.authorUserId !== ownerId)
    )
      return false;
    return teamChatRunFromOwner(prisma, {
      externalConversationId: origin.thread.externalConversationId,
      sourceClientNonce: source.clientNonce,
      run: origin,
    });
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
