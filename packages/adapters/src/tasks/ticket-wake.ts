import type { JobPublisher } from "@rakazo/adapter-kit";
import type { LabFeature } from "@rakazo/contracts";
import {
  hasLab,
  isTicketCompletedStatus,
  resolveLabs,
  TicketStatusSchema,
} from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import { ticketWakePrompt } from "../runs/wakeups/wakes.prompt.js";

function openTicket(value: string) {
  const status = TicketStatusSchema.safeParse(value);
  return status.success && !isTicketCompletedStatus(status.data);
}

const ownerAssignmentPrefix = (taskId: string) => `owner-ticket:${taskId}:`;

/** A wake from a bot tool has no owner assignment marker, even if it ran as the owner. */
export async function ownerAssignedTicket(
  prisma: PrismaClient,
  run: {
    taskId: string;
    clientNonce: string | null;
    spaceId: string;
    threadId: string;
    botId: string;
    userId: string;
  },
) {
  const prefix = ownerAssignmentPrefix(run.taskId);
  if (!run.clientNonce?.startsWith(prefix)) return false;
  const ticket = await prisma.ticket.findFirst({
    where: {
      id: run.clientNonce.slice(prefix.length),
      spaceId: run.spaceId,
      archivedAt: null,
      assigneeBot: {
        id: run.botId,
        spaceId: run.spaceId,
        userId: run.userId,
        archivedAt: null,
        thread: { id: run.threadId },
      },
    },
    select: { status: true },
  });
  return !!ticket && openTicket(ticket.status);
}

/** Assignment wakes only its current owner, without posting a chat message. */
export async function wakeTicketAssignee(
  deps: { prisma: PrismaClient; jobs: JobPublisher; deploymentLabs?: readonly LabFeature[] },
  input: { spaceId: string; ticketId: string; botId: string; assignedByUserId?: string },
): Promise<void> {
  const run = await deps.prisma.$transaction(async (tx) => {
    const ticket = await tx.ticket.findFirst({
      where: {
        id: input.ticketId,
        spaceId: input.spaceId,
        assigneeBotId: input.botId,
        archivedAt: null,
      },
      include: { board: { select: { ticketPrefix: true } } },
    });
    if (!ticket || !openTicket(ticket.status)) return null;
    const bot = await tx.bot.findFirst({
      where: { id: input.botId, spaceId: input.spaceId, archivedAt: null },
      select: { id: true, userId: true, thread: { select: { id: true } } },
    });
    if (!bot?.thread) return null;
    const owner = await tx.user.findUnique({ where: { id: bot.userId }, select: { labs: true } });
    if (!hasLab(resolveLabs(owner?.labs, deps.deploymentLabs), "board")) return null;
    const task = await tx.task.create({
      data: {
        spaceId: input.spaceId,
        botId: bot.id,
        threadId: bot.thread.id,
        userId: bot.userId,
        prompt: ticketWakePrompt(`${ticket.board.ticketPrefix}-${ticket.number}`),
        status: "queued",
      },
    });
    return tx.run.create({
      data: {
        spaceId: input.spaceId,
        botId: bot.id,
        threadId: bot.thread.id,
        userId: bot.userId,
        taskId: task.id,
        trigger: "tickets",
        ...(input.assignedByUserId === bot.userId
          ? { clientNonce: `${ownerAssignmentPrefix(task.id)}${ticket.id}` }
          : {}),
        status: "queued",
      },
    });
  });
  if (!run) return;
  await wakeRun(deps.jobs, run.id);
}
