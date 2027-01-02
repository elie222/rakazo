import type { JobPublisher } from "@rakazo/adapter-kit";
import { phoneCallHangupJob, phoneCallWakeJob } from "@rakazo/adapter-kit";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { lockRows, runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { phoneCallWakePrompt } from "../runs/wakeups/wakes.prompt.js";
import { phoneCallCardNonce } from "./phone-call-cards.js";

export async function createCallWake(
  tx: Prisma.TransactionClient,
  call: {
    id: string;
    spaceId: string;
    botId: string;
    threadId: string;
    userId: string;
    runId: string;
    toLabel: string;
  },
  reason: string,
) {
  // A stop ends the work a wake would report to.
  if (await placingRunStopped(tx, call.runId)) return;
  // Both paths hold the thread lock. A cleared chat must not regain a call follow-up.
  const card = await tx.message.findUnique({
    where: {
      threadId_clientNonce: { threadId: call.threadId, clientNonce: phoneCallCardNonce(call.id) },
    },
    select: { id: true },
  });
  if (!card) return;
  const clientNonce = `phone-call-wake:${call.id}`;
  const wake = await tx.run.create({
    data: {
      spaceId: call.spaceId,
      botId: call.botId,
      threadId: call.threadId,
      userId: call.userId,
      prompt: phoneCallWakePrompt(call.id, call.toLabel, reason),
      status: "queued",
      trigger: "phone_call",
      clientNonce,
    },
    select: { id: true },
  });
  return wake.id;
}

/** Replace missing, exhausted or abandoned backups. Page past persistent failures. */
export function createPhoneCallWakeReconciler(prisma: PrismaClient, jobs: JobPublisher) {
  let cursor: string | undefined;
  const batch = 100;
  return async () => {
    const pending = await runAsSystem("recover pending phone call work", () =>
      prisma.phoneCall.findMany({
        where: {
          OR: [
            { wakePending: true },
            { userHangupPending: true, OR: [{ endedAt: null }, { externalId: { not: null } }] },
            { endedAt: null, endReason: { not: null } },
          ],
          id: cursor ? { gt: cursor } : undefined,
        },
        select: {
          id: true,
          threadId: true,
          wakePending: true,
          userHangupPending: true,
          externalId: true,
        },
        orderBy: { id: "asc" },
        take: batch,
      }),
    );
    cursor = pending.length === batch ? pending.at(-1)?.id : undefined;
    const now = new Date();
    const replaceLockedBefore = new Date(now.getTime() - 5 * 60_000);
    const restore = (job: ReturnType<typeof phoneCallWakeJob | typeof phoneCallHangupJob>) =>
      bestEffort(
        "recover a pending phone call job",
        jobs.enqueue({ ...job, keepExisting: true, replaceLockedBefore }),
      );
    for (const call of pending) {
      if (!call.wakePending || (call.userHangupPending && call.externalId))
        await restore(phoneCallHangupJob(call.id, now));
      if (call.wakePending) await restore(phoneCallWakeJob(call.id, call.threadId, now));
    }
  };
}

/**
 * The share lock holds off a stop until the caller commits, so a stop that lands meanwhile still
 * sees the call settled.
 */
async function placingRunStopped(
  tx: Pick<PrismaClient, "$queryRaw">,
  runId: string,
): Promise<boolean> {
  await lockRows(tx, { runs: runId }, { mode: "share" });
  const [run] = await tx.$queryRaw<
    { status: string }[]
  >`SELECT status FROM runs WHERE id = ${runId}`;
  return run?.status === "cancelled";
}

/** Whether the run that placed a call was stopped, read under the same share lock. */
export function callRunStopped(prisma: PrismaClient, callId: string): Promise<boolean> {
  return runAsSystem("check the run that placed a call", () =>
    prisma.$transaction(async (tx) => {
      const call = await tx.phoneCall.findUnique({
        where: { id: callId },
        select: { runId: true },
      });
      return Boolean(call && (await placingRunStopped(tx, call.runId)));
    }),
  );
}
