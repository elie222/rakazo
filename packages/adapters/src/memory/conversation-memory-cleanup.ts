import type {
  AdapterContext,
  BackgroundJobPayloads,
  JobPublisher,
  JobTransaction,
  SemanticMemoryProvider,
  SemanticMemoryPurgeHistoryRequest,
} from "@rakazo/adapter-kit";
import { memoryPurgeHistoryJob } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { MemoryProviderResolver } from "./memory-provider-factory.js";

/**
 * Records, with the bot's deletion, a later purge of its direct chat and own store. It covers a
 * crash before the immediate purge, and a save in flight that recreates the store after it, so it
 * stays queued when that purge succeeds.
 */
export async function recordDeletedBotMemoryPurge(
  tx: JobTransaction,
  jobs: Pick<JobPublisher, "enqueueIn">,
  source: Omit<BackgroundJobPayloads["memory.purge-history"], "generations">,
  historyCompactionGeneration: number,
): Promise<void> {
  await jobs.enqueueIn(
    tx,
    memoryPurgeHistoryJob({
      ...source,
      generations: newestGenerations(historyCompactionGeneration),
      recheck: true,
      botDeleted: true,
    }),
  );
}

function newestGenerations(historyCompactionGeneration: number): number[] {
  return [Math.max(0, historyCompactionGeneration - 1), historyCompactionGeneration];
}

/** clearThread returns the generation before its increment. Summary providers only need that
 * generation and its predecessor. Conversation stores can still contain turns from every earlier
 * generation because automatic pruning advances the cursor without erasing learned memories.
 * Purge in pairs to bound concurrent provider requests. Never touch the new chat's generation. */
export async function purgeClearedConversationMemory(
  deps: {
    prisma: PrismaClient;
    memoryProviders: MemoryProviderResolver;
    jobs: Pick<JobPublisher, "enqueue" | "enqueueManyIn" | "cancel">;
  },
  context: AdapterContext,
  target:
    | { kind: "bot" | "group-member"; botId: string; threadId: string; botDeleted?: true }
    | { kind: "group"; memberBotIds: string[]; threadId: string },
  historyCompactionGeneration: number,
): Promise<void> {
  const configuredMemory = await deps.memoryProviders.resolve(context.spaceId).catch((error) => {
    getLogger().error("semantic memory resolution after thread clear failed", error);
    return null;
  });
  if (!configuredMemory) return;
  if (
    target.kind === "bot" &&
    target.botDeleted &&
    !configuredMemory.provider.describe().capabilities.deletesBotStore
  )
    getLogger().warn("A deleted bot's saved facts stay with the memory provider", {
      "memory.provider": configuredMemory.provider.describe().id,
    });
  // Group chats only feed memory through learned turns, which are keyed by thread. Providers that
  // purge by thread are purged even with learning off now, since earlier turns may be stored;
  // others key history by bot and generation alone, so purging a group's generations there would
  // delete the member bots' direct-chat summaries. A bot removed from the group still learned
  // from it, and its runs outlive the clear.
  if (
    target.kind !== "bot" &&
    configuredMemory.provider.describe().capabilities.purgesByThread !== true
  )
    return;
  let botIds: string[];
  if (target.kind === "group") {
    const ranHere = await deps.prisma.run
      .findMany({
        where: { threadId: target.threadId },
        distinct: ["botId"],
        select: { botId: true },
      })
      .catch((error) => {
        // Still purge the current members.
        getLogger().error("listing the bots that ran in a cleared group chat failed", error);
        return [];
      });
    botIds = [...new Set([...target.memberBotIds, ...ranHere.map((run) => run.botId)])];
  } else {
    // A departing member's cleanup must not widen to the other learners in a surviving group.
    botIds = [target.botId];
  }
  const { provider } = configuredMemory;
  const { connectionIdentity } = provider;
  await Promise.all(
    botIds.map(async (botId) => {
      const request = {
        botId,
        threadId: target.threadId,
        generations: newestGenerations(historyCompactionGeneration),
        ...(target.kind !== "group" && target.botDeleted && { botDeleted: true as const }),
      };
      const earlier: BackgroundJobPayloads["memory.purge-history"][] = [];
      if (provider.conversationStorage && connectionIdentity) {
        for (let generation = historyCompactionGeneration - 2; generation >= 0; generation -= 2) {
          earlier.push({
            ...request,
            spaceId: context.spaceId,
            userId: context.userId,
            connectionIdentity,
            generations: generation ? [generation - 1, generation] : [0],
          });
        }
      }
      // Persist all older pairs in one statement before the first network call. Allow one
      // purge deadline plus margin per pair, including the newest pair that clear waits for.
      if (earlier.length) {
        await bestEffort(
          "memory.purge-history backups",
          deps.jobs.enqueueManyIn(
            deps.prisma,
            earlier.map((payload, index) => ({
              ...memoryPurgeHistoryJob(payload),
              availableAt: new Date(Date.now() + (index + 2) * 15_000),
            })),
          ),
        );
      }
      try {
        await purgeConversation(deps.jobs, provider, request, {
          ...context,
          botId,
          operationId: `thread-clear:${target.threadId}`,
        });
      } catch (error) {
        getLogger().error("semantic memory purge after thread clear failed", error);
        // Providers without a stable connection identity cannot safely retry after replacement.
        if (!connectionIdentity) return;
        await bestEffort(
          "memory.purge-history retry",
          deps.jobs.enqueue(
            memoryPurgeHistoryJob({
              ...request,
              spaceId: context.spaceId,
              userId: context.userId,
              connectionIdentity,
            }),
          ),
        );
      }
      // Never hold the clear request open for earlier generations. Recheck the connection
      // between pairs, just as a worker taking over after a restart would.
      async function purgeEarlier() {
        for (const payload of earlier) {
          const job = memoryPurgeHistoryJob(payload);
          try {
            await retryConversationMemoryPurge(deps, payload);
          } catch {
            await bestEffort("memory.purge-history retry", deps.jobs.enqueue(job));
            continue;
          }
          if (job.replaceKey)
            await bestEffort("memory.purge-history retire", deps.jobs.cancel(job.replaceKey));
        }
      }
      void bestEffort("memory.purge-history earlier generations", purgeEarlier());
    }),
  );
}

/** Runs once the bot's deletion committed; its rows are gone, so the threads were read with it. */
export async function purgeDeletedBotMemory(
  deps: Parameters<typeof purgeClearedConversationMemory>[0],
  context: AdapterContext,
  botId: string,
  deletion: {
    groupMemory: { threadId: string; botIds: string[]; generation: number }[];
    groupMemberMemory: { id: string; historyCompactionGeneration: number }[];
    directMemory: { id: string; historyCompactionGeneration: number } | null;
  },
): Promise<void> {
  await Promise.all(
    deletion.groupMemory.map((group) =>
      purgeClearedConversationMemory(
        deps,
        context,
        { kind: "group", threadId: group.threadId, memberBotIds: group.botIds },
        group.generation,
      ).catch((error) => getLogger().error("dissolved group memory cleanup", error)),
    ),
  );
  await Promise.all(
    deletion.groupMemberMemory.map((thread) =>
      purgeClearedConversationMemory(
        deps,
        context,
        { kind: "group-member", botId, threadId: thread.id },
        thread.historyCompactionGeneration,
      ).catch((error) => getLogger().error("deleted bot group memory cleanup", error)),
    ),
  );
  if (deletion.directMemory) {
    await purgeClearedConversationMemory(
      deps,
      context,
      { kind: "bot", botId, threadId: deletion.directMemory.id, botDeleted: true },
      deletion.directMemory.historyCompactionGeneration,
    ).catch((error) => getLogger().error("deleted bot conversation memory cleanup", error));
  }
}

/** Extraction already in flight can recreate a document, even after a partial purge. */
export async function purgeConversation(
  jobs: Pick<JobPublisher, "enqueue">,
  provider: SemanticMemoryProvider,
  request: SemanticMemoryPurgeHistoryRequest,
  context: AdapterContext,
  recheck = false,
) {
  const result = await provider.purgeHistory(request, context);
  if (!recheck && result.recheck && provider.connectionIdentity) {
    await jobs.enqueue(
      memoryPurgeHistoryJob({
        ...request,
        spaceId: context.spaceId,
        userId: context.userId,
        connectionIdentity: provider.connectionIdentity,
        recheck: true,
      }),
    );
  }
  if (!result.ok) throw new Error(result.error);
}

/** The queue retries failures; a revoked or replaced connection must never receive the old purge. */
export async function retryConversationMemoryPurge(
  deps: { memoryProviders: MemoryProviderResolver; jobs: Pick<JobPublisher, "enqueue"> },
  payload: BackgroundJobPayloads["memory.purge-history"],
): Promise<void> {
  const configured = await deps.memoryProviders.resolve(payload.spaceId, { retryOnFailure: true });
  if (!configured || configured.provider.connectionIdentity !== payload.connectionIdentity) return;
  const operationId = `memory.purge-history:${payload.threadId}:${payload.botId}`;
  await purgeConversation(
    deps.jobs,
    configured.provider,
    {
      botId: payload.botId,
      threadId: payload.threadId,
      generations: payload.generations,
      ...(payload.botDeleted && { botDeleted: true as const }),
    },
    {
      spaceId: payload.spaceId,
      userId: payload.userId,
      botId: payload.botId,
      operationId,
      traceId: operationId,
      signal: new AbortController().signal,
    },
    payload.recheck,
  );
}
