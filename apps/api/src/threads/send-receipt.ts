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
    select: { id: true, seq: true, runId: true },
  });
}

export async function replayExistingSend(
  deps: { prisma: PrismaClient; events: ThreadEvents; jobs: JobPublisher },
  threadId: string,
  clientNonce: string | undefined,
  {
    releaseTakeover,
    preserveTakeover,
    verifyRoute,
  }: {
    releaseTakeover?: (runId: string) => Promise<void>;
    preserveTakeover: boolean;
    verifyRoute?: (
      runs: Array<{ externalChatId: string | null; externalChatRevision: number | null }>,
    ) => Promise<void>;
  },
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
  // A new nonce should never load a run. Even for a replay the event normally
  // names all runs, so look up source links only for the legacy fallback.
  let runs = orderedReceiptRuns;
  if (!runs.length) {
    runs = await deps.prisma.run.findMany({
      where: { sourceMessageId: message.id },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    if (!runs.length && message.runId) {
      const linked = await deps.prisma.run.findUnique({ where: { id: message.runId } });
      if (linked) runs = [linked];
    }
  }
  // An explicit empty list is the receipt for a message addressed only to people.
  if (!runs.length && receiptRunIds?.length !== 0) return null;
  await verifyRoute?.(runs);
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
