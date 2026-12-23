import type { JobPublisher } from "@rakazo/adapter-kit";
import type { LabFeature } from "@rakazo/contracts";
import {
  hasLab,
  isTicketCompletedStatus,
  resolveLabs,
  TicketStatusSchema,
} from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import { ticketWakePrompt } from "../runs/wakeups/wakes.prompt.js";

type TicketWake = { spaceId: string; ticketId: string; botId: string };

/** Record the assignment run inside the transaction that owns the change, if available. */
export async function queueTicketAssignment(
  tx: Prisma.TransactionClient,
  input: TicketWake,
  deploymentLabs?: readonly LabFeature[],
) {
  const ticket = await tx.ticket.findFirst({
    where: {
      id: input.ticketId,
      spaceId: input.spaceId,
      assigneeBotId: input.botId,
      archivedAt: null,
    },
    include: { board: { select: { ticketPrefix: true } } },
  });
  if (!ticket) return null;
  const status = TicketStatusSchema.safeParse(ticket.status);
  if (!status.success || isTicketCompletedStatus(status.data)) return null;
  const bot = await tx.bot.findFirst({
    where: { id: input.botId, spaceId: input.spaceId, archivedAt: null },
    select: { id: true, userId: true, thread: { select: { id: true } } },
  });
  if (!bot?.thread) return null;
  const owner = await tx.user.findUnique({ where: { id: bot.userId }, select: { labs: true } });
  if (!hasLab(resolveLabs(owner?.labs, deploymentLabs), "board")) return null;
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
      status: "queued",
    },
  });
}

/** Assignment wakes only its current owner, without posting a chat message. */
export async function wakeTicketAssignee(
  deps: { prisma: PrismaClient; jobs: JobPublisher; deploymentLabs?: readonly LabFeature[] },
  input: TicketWake,
): Promise<void> {
  const run = await deps.prisma.$transaction((tx) =>
    queueTicketAssignment(tx, input, deps.deploymentLabs),
  );
  if (run) await wakeRun(deps.jobs, run.id);
}
