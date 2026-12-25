import type { JobPublisher, SandboxProvider } from "@rakazo/adapter-kit";
import type { Actor, MessageBlock } from "@rakazo/contracts";
import {
  BACKGROUND_HELPER_TRIGGER,
  BOT_MESSAGE_MAX_HOPS,
  parseMessagingCommand,
  runStatusSources,
} from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  cancelRunsInTransaction,
  clearEndedRunState,
  conversationRunsWhere,
  createPendingSteeringRun,
  createThreadMessageInTransaction,
  discardAnsweredSteering,
  expireComputerExecutionLeases,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  transientRunEventsWhere,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { enqueueCloudAgent } from "../../cloud-agents/cloud-agent-service.js";
import { screenLeaseIdForRun } from "../../computers/computer-execution-lease.js";
import { cancelComputerRunWork } from "../../computers/computer-idle.js";
import { toComputerRef } from "../../computers/screens/computer-support.js";
import { returnHelperOutcome } from "../../tasks/background-helpers.js";
import { wakeRun } from "../wakeups/wake-run.js";
import { startNextRunWaitingOnChat } from "./chat-wait.js";
import type { DelegationSource, LinkedRun } from "./delegated-work.js";
import { findDelegatedWork } from "./delegated-work.js";

type StopTarget =
  | { kind: "bot"; botId: string; threadId: string }
  | { kind: "group"; memberBotIds: string[]; threadId: string };

/** A bare "stop" or "stop now" with nothing attached: the owner's Stop, sent as text. */
export function isStopMessage(input: {
  text?: string;
  artifactIds?: string[];
  pointSources?: readonly unknown[];
}) {
  return (
    !input.artifactIds?.length &&
    !input.pointSources?.length &&
    parseMessagingCommand(input.text ?? "") === "stop"
  );
}

export const STOPPED_BY_MESSAGE_NOTE = "Stopped. Anything already done stays done.";

export function stoppedRoutineNote(routineName: string) {
  return `Stopped the routine "${routineName}".`;
}

const STOP_BACKUP_MS = 60_000;
const stopJobKey = ({ threadId, before }: DelegationSource) => `thread.stop:${threadId}:${before}`;

/** A helper card's message, the run selected in the routines list, or work handed on to this chat. */
type StopScope = string | { routineId: string; runId: string } | { delegatedRunIds: string[] };

type StopDeps = {
  prisma: PrismaClient;
  sandbox: SandboxProvider;
  events: Pick<ThreadEvents, "notify" | "publishSpaceChange">;
  jobs: Pick<JobPublisher, "enqueue" | "enqueueIn" | "cancel">;
};

const stopRunSelect = {
  id: true,
  taskId: true,
  botId: true,
  userId: true,
  spaceId: true,
  threadId: true,
  trigger: true,
  sourceMessageId: true,
  routineId: true,
  routine: { select: { name: true } },
} as const;

export async function stopThreadRuns(
  deps: StopDeps,
  actor: Actor,
  target: StopTarget,
  scope?: StopScope,
) {
  const stop = await deps.prisma.$transaction(
    (tx) => cancelThreadRuns(actor, target, undefined, scope)(tx, deps.jobs),
    THREAD_LOCK_TRANSACTION_OPTIONS,
  );
  await finishThreadStop(deps, actor, target, stop);
}

/**
 * Stop's database half, run in the caller's transaction: cancels the thread's active runs, and
 * the background helpers it started, and clears its pending steering under the thread lock.
 * `note` says so in the chat when anything was cancelled, or when only delegated work is left. A
 * scope limits Stop to the named helper or runs. Call finishThreadStop after commit, which, without
 * a scope, stops the work this chat handed on; `jobs` records its backup.
 */
export function cancelThreadRuns(
  actor: Pick<Actor, "spaceId" | "userId">,
  target: StopTarget,
  note?: { botId: string; delegated?: boolean },
  scope?: StopScope,
) {
  // Background helpers this chat started work in threads of their own.
  const helpers = {
    trigger: BACKGROUND_HELPER_TRIGGER,
    sourceMessage: { threadId: target.threadId },
  };
  const helperMessageId = typeof scope === "string" ? scope : undefined;
  const namedRuns = typeof scope === "object" ? scope : undefined;
  const delegated = namedRuns && "delegatedRunIds" in namedRuns;
  const work = helperMessageId
    ? { ...helpers, sourceMessageId: helperMessageId }
    : namedRuns
      ? {
          spaceId: actor.spaceId,
          threadId: target.threadId,
          ...("delegatedRunIds" in namedRuns
            ? { id: { in: namedRuns.delegatedRunIds } }
            : { id: namedRuns.runId, routineId: namedRuns.routineId }),
        }
      : conversationRunsWhere(target.threadId);
  return async (tx: Prisma.TransactionClient, jobs?: Pick<JobPublisher, "enqueueIn">) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${target.threadId} FOR UPDATE`;
    const where = { ...work, status: runStatusSources("cancelled") };
    const stoppedAt = new Date();
    const { spaceId, userId } = actor;
    const { threadId } = target;
    const handedOn = scope ? null : { spaceId, userId, threadId, before: stoppedAt.getTime() };
    if (handedOn) {
      await jobs?.enqueueIn(tx, {
        name: "thread.stop",
        payload: handedOn,
        availableAt: new Date(handedOn.before + STOP_BACKUP_MS),
        replaceKey: stopJobKey(handedOn),
      });
    }
    const cancelled = namedRuns
      ? await cancelRunsInTransaction(
          tx,
          await tx.run.findMany({ where, select: stopRunSelect }),
          stoppedAt,
        )
      : await tx.run.updateManyAndReturn({
          where,
          data: { status: "cancelled", completedAt: stoppedAt },
          select: stopRunSelect,
        });
    const ids = cancelled.map((run) => run.id);
    if (!namedRuns) await clearEndedRunState(tx, ids);
    if (!scope) {
      await tx.steeringMessage.deleteMany({
        where: {
          botId: { in: target.kind === "bot" ? [target.botId] : target.memberBotIds },
          message: { threadId: target.threadId },
        },
      });
    }
    // Someone may have written to this chat while the delegated run held it. What it has not
    // answered, even if it was read, gets the next turn.
    const continuationRunIds: string[] = [];
    if (delegated) {
      for (const runId of ids)
        await discardAnsweredSteering(tx, { runId, threadId: target.threadId });
      await tx.steeringMessage.updateMany({
        where: { runId: { in: ids }, message: { threadId: target.threadId } },
        data: { runId: null, claimedAt: null },
      });
      for (const botId of new Set(cancelled.map((run) => run.botId))) {
        const next = await createPendingSteeringRun(tx, {
          spaceId: actor.spaceId,
          threadId: target.threadId,
          botId,
        });
        if (next) continuationRunIds.push(next);
      }
    }
    // Snapshot teardown coordinates before commit. Once cancellation becomes
    // visible, a worker can release its lease immediately; a later lookup would
    // then miss the sandbox work this request must stop.
    const leases = ids.length
      ? await tx.computerExecutionLease.findMany({
          where: { runId: { in: ids } },
          select: { computerId: true, botId: true, runId: true, fence: true },
        })
      : [];
    const computers = leases.length
      ? await tx.computer.findMany({
          where: { id: { in: [...new Set(leases.map((lease) => lease.computerId))] } },
          select: { id: true, homeKey: true, kind: true, providerRef: true },
        })
      : [];
    // One terminal event per cancelled run, in the same commit as the status
    // flip and the progress purge below. Other clients learn the run ended, and
    // the fresh seq keeps max(seq) above every deleted progress row so a client
    // whose cursor pointed at one never discards later refreshes as stale.
    // Not for a helper in a thread of its own: in the chat it would read as the bot stopping,
    // and the helper's card update tells the chat instead.
    let eventSeq: number | null = null;
    for (const run of cancelled) {
      if (run.threadId !== target.threadId) continue;
      const event = await appendEventInTransaction(tx, {
        spaceId: actor.spaceId,
        threadId: target.threadId,
        botId: run.botId,
        type: "run.cancelled",
        runId: run.id,
        payload: {},
      });
      eventSeq = event.seq;
    }
    const named = (run: (typeof cancelled)[number]) =>
      run.trigger === "routine" && run.routine && run.routineId ? run.routine.name : undefined;
    const routineNotes = [
      ...new Map(
        cancelled.flatMap((run) => {
          const name = named(run);
          return name
            ? [[run.routineId, { botId: run.botId, text: stoppedRoutineNote(name) }] as const]
            : [];
        }),
      ).values(),
    ];
    const notes = [
      ...routineNotes,
      ...(note && (note.delegated || cancelled.some((run) => !named(run)))
        ? [{ botId: note.botId, text: STOPPED_BY_MESSAGE_NOTE }]
        : []),
    ];
    for (const { botId, text } of notes) {
      const blocks: MessageBlock[] = [{ kind: "meta", text }];
      const message = await createThreadMessageInTransaction(tx, {
        threadId: target.threadId,
        role: "system",
        blocks,
        botId,
      });
      const event = await appendEventInTransaction(tx, {
        spaceId: actor.spaceId,
        threadId: target.threadId,
        botId,
        type: "thread.message.created",
        payload: { messageId: message.id, role: "system", blocks },
      });
      eventSeq = event.seq;
    }
    if (ids.length) {
      await tx.event.deleteMany({
        where: {
          ...transientRunEventsWhere(),
          runId: { in: ids },
        },
      });
    }
    return {
      handedOn,
      continuationRunIds,
      runIds: ids,
      computers,
      leases,
      eventSeq,
      stoppedHelpers: cancelled.filter((run) => run.trigger === BACKGROUND_HELPER_TRIGGER),
    };
  };
}

type Stopped = Awaited<ReturnType<ReturnType<typeof cancelThreadRuns>>>;

/** Stop's after-commit half: settles the stopped chat and stops the work it handed on. */
export async function finishThreadStop(
  deps: StopDeps,
  actor: Pick<Actor, "spaceId" | "userId">,
  target: { threadId: string },
  stop: Stopped,
) {
  const { handedOn } = stop;
  await Promise.all([
    settleStoppedRuns(deps, actor, target, stop),
    handedOn &&
      stopDelegatedWork(deps, handedOn)
        .then(() => deps.jobs.cancel(stopJobKey(handedOn)))
        // The backup job finishes what is left.
        .catch((error) => getLogger().error("stop handed-on work", error)),
  ]);
}

/**
 * Cancels what the chat's runs handed to other bots and coding agents. One chat is locked at a
 * time, so it never waits on a delivery that locks two. Work handed on or answered meanwhile is
 * found by the next pass. Slow computer cleanup waits until every chat is cancelled. Throws at
 * the end when a chat could not be cancelled; running it again is safe.
 */
export async function stopDelegatedWork(deps: StopDeps, source: DelegationSource) {
  const failed = new Map<string, unknown>();
  const stopped: Array<{ delegated: LinkedRun[]; stop: Stopped }> = [];
  for (let pass = 0; pass < BOT_MESSAGE_MAX_HOPS; pass++) {
    const { runs, agents } = await findDelegatedWork(deps.prisma, source);
    if (!agents.length && runs.every((run) => failed.has(run.threadId))) break;
    for (const { id, generation } of agents) {
      // Its card still settles, but a cancelled agent has no news to wake its bot for.
      await deps.prisma.cloudAgent.updateMany({
        where: { id, generation, status: "running" },
        data: {
          cancelRequested: true,
          wakeGeneration: generation,
          version: { increment: 1 },
          nextPollAt: new Date(),
        },
      });
      await enqueueCloudAgent(deps, id);
    }
    for (const threadId of new Set(runs.map((run) => run.threadId))) {
      if (failed.has(threadId)) continue;
      const delegated = runs.filter((run) => run.threadId === threadId);
      const target = { kind: "bot" as const, botId: delegated[0]!.botId, threadId };
      const scope = { delegatedRunIds: delegated.map((run) => run.id) };
      try {
        const stop = await deps.prisma.$transaction(
          cancelThreadRuns(source, target, undefined, scope),
          THREAD_LOCK_TRANSACTION_OPTIONS,
        );
        stopped.push({ delegated, stop });
      } catch (error) {
        failed.set(threadId, error);
      }
    }
  }
  await Promise.all(
    stopped.map(async ({ delegated, stop }) => {
      await settleStoppedRuns(deps, source, delegated[0]!, stop);
      for (const runId of stop.continuationRunIds) await wakeRun(deps.jobs, runId);
      for (const run of delegated) await startNextRunWaitingOnChat(deps, run);
    }),
  );
  if (failed.size) throw new AggregateError(failed.values(), "Some chats could not be stopped");
}

/** Wakes subscribers, settles stopped helpers' cards, and tears down the cancelled runs' computer work. */
async function settleStoppedRuns(
  deps: StopDeps,
  actor: Pick<Actor, "spaceId" | "userId">,
  target: { threadId: string },
  { runIds, computers, leases, eventSeq, stoppedHelpers }: Stopped,
) {
  if (eventSeq !== null) {
    // The events are durable; subscribers refetch from their persisted cursor.
    await deps.events.notify(target.threadId, eventSeq);
  }
  if (runIds.length > 0) await deps.events.publishSpaceChange?.(actor.spaceId, "runs");
  for (const helper of stoppedHelpers) {
    await returnHelperOutcome(deps, helper, { status: "stopped", text: "" }).catch((error) => {
      getLogger().error("stopped helper card", error);
    });
  }
  // Keep the DB lease until after teardown so a replacement run cannot claim the
  // screen while we still need the cancelled run's screenLeaseId to release it.
  const computerById = new Map(computers.map((computer) => [computer.id, computer]));
  const teardownTargets: Array<{
    computer: (typeof computers)[number];
    botId: string;
    runId: string;
    lease: (typeof leases)[number];
  }> = [];
  const seenTargets = new Set<string>();
  for (const lease of leases) {
    const computer = computerById.get(lease.computerId);
    if (!computer) continue;
    const key = `${computer.id}:${lease.runId}`;
    if (seenTargets.has(key)) continue;
    seenTargets.add(key);
    teardownTargets.push({
      computer,
      botId: lease.botId,
      runId: lease.runId,
      lease,
    });
  }
  await Promise.all(
    teardownTargets.map(async ({ computer, botId, runId, lease }) => {
      if (!computer.providerRef) return;
      const context = {
        operationId: "stop",
        traceId: "stop",
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId,
        runId,
        screenLeaseId: screenLeaseIdForRun(lease, runId),
        cancelRunWork: true,
        signal: new AbortController().signal,
      };
      const ref = toComputerRef(computer);
      await cancelComputerRunWork(deps.sandbox, ref, computer.id, runId, context);
      await deps.sandbox.releaseScreen?.(ref, context).catch(() => undefined);
    }),
  );
  if (runIds.length > 0)
    await expireComputerExecutionLeases(deps.prisma, { runId: { in: runIds } });
}
