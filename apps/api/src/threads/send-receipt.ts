import type { JobPublisher, ProductAnalytics } from "@rakazo/adapter-kit";
import { wakeRun } from "@rakazo/adapters";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import { clearEndedRunState } from "@rakazo/db";

const RUNS_NEEDING_CONTINUE = new Set(["queued", "waiting_takeover"]);

export function sendRunClientNonce(
  clientNonce: string | undefined,
  messageId: string,
  botId?: string,
): string | undefined {
  if (!clientNonce) return undefined;
  return botId ? `send:${messageId}:${botId}` : `send:${messageId}`;
}

export async function enqueueRunsNeedingContinue(
  jobs: JobPublisher,
  runs: Array<{ id: string; status: string }>,
) {
  await Promise.all(
    runs.filter((run) => RUNS_NEEDING_CONTINUE.has(run.status)).map((run) => wakeRun(jobs, run.id)),
  );
}

async function findSendReceipt(prisma: PrismaClient, threadId: string, clientNonce: string) {
  return prisma.message.findUnique({
    where: { threadId_clientNonce: { threadId, clientNonce } },
    include: { sourceRuns: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } },
  });
}

export async function replayExistingSend(
  deps: { prisma: PrismaClient; events: ThreadEvents; jobs: JobPublisher },
  threadId: string,
  clientNonce: string | undefined,
  {
    releaseTakeover,
    preserveTakeover,
  }: { releaseTakeover?: (runId: string) => Promise<void>; preserveTakeover: boolean },
) {
  if (!clientNonce) return null;
  const message = await findSendReceipt(deps.prisma, threadId, clientNonce);
  if (!message) return null;
  const receiptEvent = await deps.prisma.event.findFirst({
    where: {
      threadId,
      type: "thread.message.created",
      payload: { path: ["messageId"], equals: message.id },
    },
    orderBy: { seq: "desc" },
    select: { payload: true },
  });
  const receiptRunIds = sendEventRunIds(receiptEvent?.payload);
  const receiptRuns = receiptRunIds?.length
    ? await deps.prisma.run.findMany({ where: { id: { in: receiptRunIds } } })
    : [];
  const receiptRunById = new Map(receiptRuns.map((run) => [run.id, run]));
  const orderedReceiptRuns = (receiptRunIds ?? []).flatMap((id) => {
    const run = receiptRunById.get(id);
    return run ? [run] : [];
  });
  const linkedRun =
    message.sourceRuns[0] ??
    (message.runId ? await deps.prisma.run.findUnique({ where: { id: message.runId } }) : null);
  // An explicit empty list is the receipt for a message addressed only to people.
  if (!linkedRun && !orderedReceiptRuns.length && receiptRunIds?.length !== 0) return null;
  const runs = orderedReceiptRuns.length
    ? orderedReceiptRuns
    : message.sourceRuns.length
      ? message.sourceRuns
      : linkedRun
        ? [linkedRun]
        : [];
  const pendingSteering =
    !preserveTakeover && releaseTakeover
      ? await deps.prisma.steeringMessage.findFirst({
          where: { messageId: message.id, claimedAt: null },
          select: { runId: true },
        })
      : null;
  if (releaseTakeover && pendingSteering?.runId) await releaseTakeover(pendingSteering.runId);
  await enqueueRunsNeedingContinue(
    deps.jobs,
    preserveTakeover ? runs.filter((run) => run.status !== "waiting_takeover") : runs,
  );
  const latestEvent = await deps.prisma.event.findFirst({
    where: { threadId },
    orderBy: { seq: "desc" },
    select: { seq: true },
  });
  if (latestEvent) {
    await deps.events.notify(threadId, latestEvent.seq);
  }
  return sendResult(message, runs);
}

function sendEventRunIds(payload: Prisma.JsonValue | undefined) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
  const ids = payload.runIds;
  if (Array.isArray(ids) && ids.every((id): id is string => typeof id === "string")) return ids;
}

export function sendResult(message: { seq: number }, runs: Array<{ id: string; taskId: string }>) {
  const first = runs[0];

  return {
    taskId: first?.taskId,
    runId: first?.id,
    seq: message.seq,
    runIds: runs.map((run) => run.id),
  };
}

export async function cancelSupersededQueuedRuns(
  tx: Prisma.TransactionClient,
  input: { threadId: string; botIds: string[]; keepRunIds: string[] },
) {
  const superseded = await tx.run.findMany({
    where: {
      threadId: input.threadId,
      botId: { in: input.botIds },
      status: "queued",
      OR: [{ trigger: "user", sourceMessage: { role: "user" } }, { trigger: "reaction" }],
      id: { notIn: input.keepRunIds },
    },
    select: { id: true },
  });
  if (superseded.length === 0) return;
  // A worker may have claimed one since the read: that run keeps going.
  const cancelled = await tx.run.updateManyAndReturn({
    where: { id: { in: superseded.map((run) => run.id) }, status: "queued" },
    data: { status: "cancelled", completedAt: new Date() },
    select: { id: true, taskId: true },
  });
  if (cancelled.length === 0) return;
  await clearEndedRunState(
    tx,
    cancelled.map((run) => run.id),
  );
  await tx.task.updateMany({
    where: { id: { in: cancelled.map((run) => run.taskId) } },
    data: { status: "cancelled" },
  });
}

export function captureSend(
  analytics: ProductAnalytics | undefined,
  userId: string,
  message: { id: string; createdAt: Date },
  answeredIntro: boolean,
) {
  analytics?.capture(
    userId,
    { name: "message_sent", trigger: "user" },
    { id: message.id, at: message.createdAt },
  );
  if (answeredIntro) {
    analytics?.capture(userId, {
      name: "onboarding_opener_answered",
      opener: "intro_ask",
      method: "freeform",
    });
  }
}
