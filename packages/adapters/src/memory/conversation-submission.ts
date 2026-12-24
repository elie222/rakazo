import type { BackgroundJobPayloads, JobTransaction } from "@rakazo/adapter-kit";
import { memoryRetainTurnJob, memoryRetainTurnRecoveryJobKey } from "@rakazo/adapter-kit";
import { spacePaused } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { RunContext } from "../runs/assembly/run-context.js";
import {
  answeredSteeringMessageIds,
  retainRunConversation,
  retainsConversationTurn,
} from "./conversation-memory.js";

export const RETAIN_TURN_FIRST_CHECK_MS = 5_000;

/** Finalization deletes steering claims. Capture them first, then commit the backup with the reply. */
export async function prepareConversationRetention(ctx: RunContext) {
  const { run, thread, deps, runId } = ctx;
  const { semantic, scope } = ctx.memory;
  const connectionIdentity = semantic?.connectionIdentity;
  if (
    !connectionIdentity ||
    !scope ||
    !retainsConversationTurn({
      trigger: run.trigger,
      sourceMessageId: run.sourceMessageId,
      runBotId: run.botId,
      threadBotId: thread.botId,
      threadGroupId: thread.groupId,
      nonOwnerChatRun: ctx.source.messagingChannelRun,
      provider: semantic,
    })
  )
    return;
  const target = {
    connectionIdentity,
    scope,
    storage: semantic.conversationStorage,
    generation: thread.historyCompactionGeneration,
  };
  const backup = {
    name: "memory.submit-turn" as const,
    payload: { runId, messageIds: await answeredSteeringMessageIds(deps, runId), target },
    replaceKey: `memory.submit-turn:${runId}`,
    maxAttempts: 16,
  };
  async function deliver() {
    try {
      if (await spacePaused(deps.prisma, run.spaceId)) return;
      await submitConversation(deps, backup.payload);
    } catch {
      // The worker retries the same target. If rescheduling fails, the original backup remains.
      await deps.jobs.enqueue({ ...backup, availableAt: new Date() });
      return;
    }
    await deps.jobs.cancel(backup.replaceKey);
  }
  return {
    // Allow the provider's submission and post-clear cleanup deadlines plus a margin.
    enqueue: (tx: JobTransaction) =>
      deps.jobs.enqueueIn(tx, { ...backup, availableAt: new Date(Date.now() + 60_000) }),
    start: () => void bestEffort("memory.submit-turn", deliver()),
  };
}

/** The immediate attempt and the worker hand off the same cleanup record before retiring the backup. */
export async function submitConversation(
  deps: Pick<RunContext["deps"], "jobs" | "prisma" | "memoryProviders">,
  payload:
    | BackgroundJobPayloads["memory.submit-turn"]
    | BackgroundJobPayloads["memory.retain-turn"],
) {
  const { runId, messageIds } = payload;
  const { pending } = await retainRunConversation(
    deps,
    runId,
    messageIds,
    "target" in payload ? payload.target : undefined,
  );
  if (!pending) return;
  await deps.jobs.enqueue(
    memoryRetainTurnJob(runId, messageIds, {
      pending: { ...pending, checks: 0 },
      availableAt: new Date(Date.now() + RETAIN_TURN_FIRST_CHECK_MS),
    }),
  );
  // A running recovery may requeue itself. Its separate key cannot erase the confirmed token.
  await bestEffort(
    "memory.retain-turn recovery cancellation",
    deps.jobs.cancel(memoryRetainTurnRecoveryJobKey(runId)),
  );
}
