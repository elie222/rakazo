import type {
  AdapterContext,
  BackgroundJobPayloads,
  CloudAgentProvider,
  CloudAgentSnapshot,
} from "@rakazo/adapter-kit";
import { CloudAgentRequestRejected, CloudAgentRetryLater } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import {
  cloudAgentHttpsUrl,
  deadlineSignal,
  inferAttachmentMimeType,
  withAbort,
} from "@rakazo/core";
import type { CloudAgent, HeldLease } from "@rakazo/db";
import {
  appendEventInTransaction,
  assertLeaseHeld,
  changeMessageBlocks,
  LeaseHeldError,
  Prisma,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  withLease,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { GENERATED_VIDEO_MAX_BYTES } from "../media/media-generation-provider.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import { cloudAgentWakePrompt } from "../runs/wakeups/wakes.prompt.js";
import { attachWorkspaceFileToThread } from "../storage/thread-artifacts.js";
import { CloudAgentPermissionDenied } from "./cloud-agent-factory.js";
import type { CloudAgentDeps } from "./cloud-agent-service.js";
import { cloudAgentBlock, cloudAgentFor, enqueueCloudAgent } from "./cloud-agent-service.js";
import { cloudAgentLaunchSchema, cloudAgentPromptSchema } from "./cloud-agent-tools.js";

const FOLLOWUP_SETTLE_MS = 5 * 60_000;
const LEASE_MS = 90_000;
/** A demo video outlasts one status check, so copying files has its own limit. */
const FILES_MS = 2 * 60_000;
const MAX_FILES = 10;

type Polled = CloudAgent & { lease: HeldLease };
type FileBlock = Extract<MessageBlock, { kind: "image" | "file" }>;

/** Reconcile one persisted intent. A lease serializes remote mutations across workers. */
export async function pollCloudAgent(
  deps: CloudAgentDeps,
  payload: BackgroundJobPayloads["cloud_agent.poll"],
) {
  const stored = await deps.prisma.cloudAgent.findUnique({ where: { id: payload.agentId } });
  if (!stored?.nextPollAt) return;
  const connection = await cloudAgentFor(deps, stored);
  if (!connection) return;
  await withLease(deps.prisma, `cloud-agent:${stored.id}`, { ttlMs: LEASE_MS }, async (lease) => {
    // Changed since the read: whatever changed it scheduled its own poll.
    const current = await deps.prisma.cloudAgent.findUnique({ where: { id: stored.id } });
    if (current?.version === stored.version)
      await reconcile(deps, { ...current, lease }, connection.provider);
  }).catch((error: unknown) => {
    // Another worker is reconciling it and schedules the next poll itself.
    if (!(error instanceof LeaseHeldError)) throw error;
  });
}

async function reconcile(deps: CloudAgentDeps, agent: Polled, provider: CloudAgentProvider) {
  const context: AdapterContext = {
    operationId: agent.id,
    traceId: agent.id,
    spaceId: agent.spaceId,
    userId: agent.userId,
    botId: agent.botId,
    signal: deadlineSignal(60_000, agent.lease.signal),
  };
  try {
    const [card, member, bot] = await Promise.all([
      deps.prisma.message.findFirst({
        where: { id: agent.messageId ?? "", threadId: agent.threadId },
        select: { id: true },
      }),
      deps.prisma.spaceMember.findUnique({
        where: { spaceId_userId: { spaceId: agent.spaceId, userId: agent.userId } },
        select: { id: true },
      }),
      deps.prisma.bot.findFirst({
        where: { id: agent.botId, spaceId: agent.spaceId, archivedAt: null },
      }),
    ]);
    const abandoned = !card || !member || !bot;
    if (!agent.remoteId) {
      // A refused launch created nothing remote, so a later cancel has nothing to stop.
      if (agent.status !== "running") {
        await finishPoll(deps, agent, {}, abandoned);
        return;
      }
      if ((abandoned || agent.cancelRequested) && !agent.launchDispatched) {
        await finishPoll(
          deps,
          agent,
          { status: "cancelled", cancelRequested: false, launchRequest: {} },
          abandoned,
        );
        return;
      }
      // Write dispatch intent before I/O; a crash replays the same idempotent create.
      const marked = await fenced(deps, agent, { launchDispatched: true });
      if (!marked.count) return;
      const request = cloudAgentLaunchSchema.parse(agent.launchRequest);
      try {
        const snapshot = await provider.launch({ ...request, idempotencyKey: agent.id }, context);
        await finishPoll(
          deps,
          agent,
          {
            ...snapshotData(snapshot),
            remoteId: snapshot.id,
            launchRequest: {},
            cancelRequested: abandoned || agent.cancelRequested,
          },
          abandoned,
        );
      } catch (error) {
        if (error instanceof CloudAgentPermissionDenied) {
          // A blocked replay cannot tell us whether the first dispatch was accepted.
          // A cleared chat still needs the remote id to cancel the accepted launch.
          if (agent.launchDispatched && member && bot)
            await retryPoll(deps, agent, undefined, {
              cancelRequested: abandoned || agent.cancelRequested,
            });
          else
            await finishPoll(
              deps,
              agent,
              { status: "failed", launchRequest: {}, launchDispatched: agent.launchDispatched },
              abandoned,
            );
          return;
        }
        if (!(error instanceof CloudAgentRequestRejected)) throw error;
        await finishPoll(
          deps,
          agent,
          { status: rejectedStatus(error), launchRequest: {} },
          abandoned,
        );
      }
      return;
    }
    const dispatchedAt = agent.followup ? agent.followupDispatchedAt : null;
    // An ambiguous follow-up appears in the newest-first run list once accepted.
    // The client abandons its request long before this window ends, so a run that
    // still has not appeared was never accepted and can be resent or dropped.
    const unsent =
      dispatchedAt !== null && Date.now() - dispatchedAt.getTime() >= FOLLOWUP_SETTLE_MS;
    if (abandoned || agent.cancelRequested) {
      if (agent.followup && !dispatchedAt) {
        await finishPoll(
          deps,
          agent,
          { status: "cancelled", followup: Prisma.DbNull, cancelRequested: false },
          abandoned,
        );
        return;
      }
      const snapshot = await provider.cancel(
        agent.remoteId,
        context,
        dispatchedAt ? undefined : (agent.latestRunId ?? undefined),
      );
      const pending = dispatchedAt !== null && snapshot.latestRunId === agent.latestRunId;
      if (pending && !unsent) {
        // An old terminal run cannot confirm cancellation of a run that may still appear.
        await retryPoll(deps, agent);
        return;
      }
      await finishPoll(
        deps,
        agent,
        {
          ...(pending ? { status: "cancelled" } : snapshotData(snapshot)),
          cancelRequested: !pending && snapshot.status === "running",
          followup: Prisma.DbNull,
          followupDispatchedAt: null,
        },
        abandoned,
      );
      return;
    }
    if (agent.followup) {
      if (dispatchedAt) {
        // Follow-ups have no idempotency key: resend only once the run list has settled.
        const snapshot = await provider.get(agent.remoteId, context);
        if (snapshot.latestRunId === agent.latestRunId) {
          await retryPoll(deps, agent, undefined, unsent ? { followupDispatchedAt: null } : {});
          return;
        }
        await finishPoll(deps, agent, {
          ...snapshotData(snapshot),
          followup: Prisma.DbNull,
          followupDispatchedAt: null,
        });
      } else {
        // The card stops polling once it finishes, so a run started since then, as by a person in
        // the provider, is newer than the run it knows. Recovery compares against the newest run
        // at send time, or it would take that run for this follow-up and drop the follow-up.
        const { latestRunId = agent.latestRunId } = await provider.get(agent.remoteId, context);
        const marked = await fenced(deps, agent, { followupDispatchedAt: new Date(), latestRunId });
        if (!marked.count) return;
        try {
          const snapshot = await provider.reply(
            agent.remoteId,
            cloudAgentPromptSchema.parse(agent.followup),
            context,
          );
          if (!snapshot.latestRunId || snapshot.latestRunId === latestRunId)
            throw new Error("Cloud agent follow-up did not identify a new run");
          await finishPoll(deps, agent, {
            ...snapshotData(snapshot),
            followup: Prisma.DbNull,
            followupDispatchedAt: null,
          });
        } catch (error) {
          if (
            error instanceof CloudAgentRetryLater ||
            error instanceof CloudAgentPermissionDenied
          ) {
            // The reply was not sent. Keep it cancellable and recheck access before each retry.
            await retryPoll(
              deps,
              agent,
              error instanceof CloudAgentRetryLater ? error.retryAfterMs : undefined,
              { followupDispatchedAt: null },
            );
            return;
          }
          if (!(error instanceof CloudAgentRequestRejected)) throw error;
          await finishPoll(deps, agent, {
            status: rejectedStatus(error),
            followup: Prisma.DbNull,
            followupDispatchedAt: null,
          });
        }
      }
      return;
    }
    // A specific run cannot regress to stale agent-level metadata after a follow-up.
    const snapshot = await provider.get(agent.remoteId, context, agent.latestRunId ?? undefined);
    const files = await saveFiles(deps, agent, provider, snapshot);
    await finishPoll(deps, agent, snapshotData(snapshot), false, files);
  } catch (error) {
    if (agent.lease.signal.aborted) throw error;
    if (error instanceof CloudAgentRequestRejected && error.reason !== "invalid") {
      // The remote agent or run is gone. Polling it again can never succeed.
      await finishPoll(deps, agent, {
        status:
          agent.cancelRequested && error.reason === "not_found"
            ? "cancelled"
            : rejectedStatus(error),
        followup: Prisma.DbNull,
        followupDispatchedAt: null,
      });
      return;
    }
    // Provider response bodies and secrets never enter logs, cards, or model context.
    if (error instanceof CloudAgentRetryLater && error.reason === "credential")
      getLogger().warn("cloud agent credential rejected; check the provider connection");
    else getLogger().warn("cloud agent operation deferred to reconciliation");
    await retryPoll(
      deps,
      agent,
      error instanceof CloudAgentRetryLater ? error.retryAfterMs : undefined,
    );
  }
}

function fence(agent: CloudAgent) {
  return { id: agent.id, version: agent.version };
}

/** Writes only while this worker still holds the agent's lease. */
function fenced(
  deps: CloudAgentDeps,
  agent: Polled,
  data: Prisma.CloudAgentUpdateManyMutationInput,
) {
  return deps.prisma.$transaction(async (tx) => {
    await assertLeaseHeld(tx, agent.lease);
    const updated = await tx.cloudAgent.updateMany({ where: fence(agent), data });
    // Cancellation can advance the version while this lease holder is refused a send.
    // Clear only the unsent reply marker, leaving the cancellation scheduled.
    if (!updated.count && data.followupDispatchedAt === null && !agent.followupDispatchedAt)
      await tx.cloudAgent.updateMany({
        where: { id: agent.id, cancelRequested: true, remoteId: agent.remoteId },
        data: { followupDispatchedAt: null },
      });
    return updated;
  });
}

function snapshotData(snapshot: CloudAgentSnapshot): Prisma.CloudAgentUpdateManyMutationInput {
  return {
    title: snapshot.title,
    status: snapshot.status,
    url: cloudAgentHttpsUrl(snapshot.url) ?? "",
    branch: snapshot.branch,
    prUrl: snapshot.prUrl ? (cloudAgentHttpsUrl(snapshot.prUrl) ?? "") : undefined,
    latestRunId: snapshot.latestRunId,
  };
}

/**
 * Copy the files an ended run's report cites, pictures first, then videos. A file that cannot be
 * copied is left out: the run ends the same way with or without it.
 */
async function saveFiles(
  deps: CloudAgentDeps,
  agent: Polled,
  provider: CloudAgentProvider,
  snapshot: CloudAgentSnapshot,
): Promise<FileBlock[]> {
  const { artifacts } = deps;
  if (!artifacts || !provider.files || !snapshot.report) return [];
  if (snapshot.status === "running" || snapshot.status === "cancelled") return [];
  const signal = deadlineSignal(FILES_MS, agent.lease.signal);
  const { spaceId, userId, botId } = agent;
  const operationId = `cloud-agent-files:${agent.id}`;
  const context = { operationId, traceId: agent.id, spaceId, userId, botId, signal };
  const saved: FileBlock[] = [];
  // Provider errors can hold a signed link, so only the fact of a failure is logged.
  const skipped = () => getLogger().warn("cloud agent file not copied");
  try {
    const card = await deps.prisma.message.findFirst({
      where: { id: agent.messageId ?? "", threadId: agent.threadId },
      select: { runId: true, thread: { select: { groupId: true } } },
    });
    if (!card?.runId) return [];
    const cited = await provider.files(snapshot.id, snapshot.report, context);
    const uploadLimit = deps.maxUploadSizeBytes ?? ATTACHMENT_MAX_BYTES;
    const files = cited
      .flatMap((file) => {
        const type = inferAttachmentMimeType(file.path);
        const maxBytes = type === "video/mp4" ? GENERATED_VIDEO_MAX_BYTES : uploadLimit;
        if (!type || file.size > maxBytes) return [];
        const order = type.startsWith("image/") ? 0 : type.startsWith("video/") ? 1 : 2;
        return [{ ...file, maxBytes, order }];
      })
      .sort((a, b) => a.order - b.order)
      .slice(0, MAX_FILES);
    for (const file of files) {
      if (signal.aborted) break;
      try {
        const attached = attachWorkspaceFileToThread(
          { ...deps, artifacts, maxUploadSizeBytes: file.maxBytes },
          {
            spaceId,
            userId,
            botId,
            groupId: card.thread.groupId ?? undefined,
            runId: card.runId,
            filePath: file.path,
            bytes: await file.read(file.maxBytes),
            operationId,
          },
        );
        saved.push((await withAbort(attached, signal)).block);
      } catch {
        skipped();
      }
    }
  } catch {
    skipped();
  }
  return saved;
}

/** The card's message with `files` right after the card, in place of an earlier run's. */
function withCardFiles(stored: Prisma.InputJsonArray, files: FileBlock[]): Prisma.InputJsonArray {
  const kinds = stored.map((entry) => (entry as { kind?: unknown } | null)?.kind);
  const start = kinds.indexOf("cloud_agent") + 1;
  let end = start;
  while (kinds[end] === "image" || kinds[end] === "file") end += 1;
  return [...stored.slice(0, start), ...files, ...stored.slice(end)];
}

function rejectedStatus(error: CloudAgentRequestRejected) {
  return error.reason === "expired" ? "expired" : "failed";
}

async function retryPoll(
  deps: CloudAgentDeps,
  agent: Polled,
  retryAfterMs?: number,
  data: Prisma.CloudAgentUpdateManyMutationInput = {},
) {
  const backoff = Math.min(60_000, 5_000 * 2 ** Math.min(agent.errorCount, 4));
  // Honor a provider's Retry-After, bounded so one response cannot park an agent for long.
  const delay =
    retryAfterMs === undefined ? backoff : Math.min(15 * 60_000, Math.max(backoff, retryAfterMs));
  const nextPollAt = new Date(Date.now() + delay);
  const saved = await fenced(deps, agent, {
    ...data,
    nextPollAt,
    errorCount: { increment: 1 },
  });
  if (saved.count) await enqueueCloudAgent(deps, agent.id, nextPollAt);
}

async function finishPoll(
  deps: CloudAgentDeps,
  agent: Polled,
  data: Prisma.CloudAgentUpdateManyMutationInput,
  abandoned = false,
  files: FileBlock[] = [],
) {
  const committed = await deps.prisma.$transaction(async (tx) => {
    // Same lock order as clearing chat: thread first, then message/run changes.
    const thread = await tx.thread.updateMany({
      where: {
        id: agent.threadId,
        spaceId: agent.spaceId,
      },
      data: { nextEventSeq: { increment: 0 } },
    });
    const message = thread.count
      ? await tx.message.findFirst({
          where: {
            id: agent.messageId ?? "",
            threadId: agent.threadId,
          },
        })
      : null;
    const [member, bot] = await Promise.all([
      tx.spaceMember.findUnique({
        where: { spaceId_userId: { spaceId: agent.spaceId, userId: agent.userId } },
        select: { id: true },
      }),
      tx.bot.findFirst({
        where: { id: agent.botId, spaceId: agent.spaceId, archivedAt: null },
        select: { id: true },
      }),
    ]);
    const detached = abandoned || !message || !member || !bot;
    const status = typeof data.status === "string" ? data.status : agent.status;
    const terminal = status !== "running";
    const cancelRequested =
      !terminal && (detached || data.cancelRequested === true || agent.cancelRequested);
    const nextPollAt = terminal ? null : new Date(Date.now() + 5_000);
    await assertLeaseHeld(tx, agent.lease);
    const updated = await tx.cloudAgent.updateMany({
      where: fence(agent),
      data: {
        ...data,
        cancelRequested,
        nextPollAt,
        errorCount: 0,
        version: { increment: 1 },
      },
    });
    if (!updated.count) {
      // A cancellation can advance the version during a locally refused launch.
      // Under this lease only the first attempt can prove nothing was sent.
      if (data.launchDispatched === false && !agent.launchDispatched)
        await tx.cloudAgent.updateMany({
          where: { id: agent.id, remoteId: null, cancelRequested: true },
          data: { launchDispatched: false },
        });
      return null;
    }
    const saved = await tx.cloudAgent.findUniqueOrThrow({ where: { id: agent.id } });
    let seq: number | undefined;
    let wakeRunId: string | undefined;
    if (message && !detached) {
      const nextBlock = cloudAgentBlock(saved);
      const next = changeMessageBlocks(message, (block) =>
        block.kind === "cloud_agent" &&
        block.agentId === agent.id &&
        JSON.stringify(block) !== JSON.stringify(nextBlock)
          ? nextBlock
          : block,
      );
      if (next) {
        const stored = files.length ? withCardFiles(next.stored, files) : next.stored;
        await tx.message.update({ where: { id: message.id }, data: { blocks: stored } });
        const event = await appendEventInTransaction(tx, {
          spaceId: agent.spaceId,
          threadId: agent.threadId,
          botId: agent.botId,
          ...(files.length
            ? {
                type: "thread.message.updated" as const,
                // Clients take the message's run from this event, even one that was stopped.
                runId: message.runId ?? undefined,
                allowCancelledRun: true,
                payload: {
                  messageId: message.id,
                  role: "bot",
                  blocks: storedMessageBlocks({ id: message.id, blocks: stored }),
                },
              }
            : {
                type: "thread.cloud_agent" as const,
                payload: { messageId: message.id, ...nextBlock },
              }),
        });
        seq = event.seq;
      }
      if (terminal && saved.wakeGeneration < saved.generation) {
        // Provider text is untrusted. Wake with local identity and status only.
        const task = await tx.task.create({
          data: {
            spaceId: agent.spaceId,
            botId: agent.botId,
            threadId: agent.threadId,
            userId: agent.userId,
            prompt: cloudAgentWakePrompt(agent.id, status),
            status: "queued",
          },
        });
        const run = await tx.run.create({
          data: {
            spaceId: agent.spaceId,
            botId: agent.botId,
            threadId: agent.threadId,
            userId: agent.userId,
            taskId: task.id,
            status: "queued",
            trigger: "cloud_agent",
            clientNonce: `cloud-agent-wake-run:${agent.id}:${saved.generation}`,
          },
        });
        await tx.cloudAgent.update({
          where: { id: agent.id },
          data: { wakeGeneration: saved.generation },
        });
        wakeRunId = run.id;
      }
    }
    return { seq, wakeRunId, nextPollAt };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (!committed) return;
  if (committed.seq !== undefined) await deps.events.notify(agent.threadId, committed.seq);
  if (committed.wakeRunId) await wakeRun(deps.jobs, committed.wakeRunId);
  if (committed.nextPollAt) await enqueueCloudAgent(deps, agent.id, committed.nextPollAt);
}
