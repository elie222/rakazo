import type { AgentRuntimeEvent, UsageOperationKind } from "@rakazo/adapter-kit";
import type { Actor, UsageList, UsageListInput, UsageRecord } from "@rakazo/contracts";
import { withTransactionRetry } from "../database/transaction-retry.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import {
  hasFinalModelCost,
  RECONCILED_ESTIMATE_COST_SOURCE,
  settleModelCreditsTx,
} from "./model-credits.js";

// Settling a call waits for the organization's wallet lock, which its other calls hold in turn.
// Prisma's 5s default counts that wait, and expiring fails a run whose reply already finished.
const USAGE_TRANSACTION_OPTIONS = { timeout: 20_000 };

type UsageEvent = Extract<AgentRuntimeEvent, { type: "usage" }>;
export interface UsageAttribution {
  fundingSource?: "customer" | "operator";
  spaceId: string;
  userId: string;
  botId?: string;
  runId?: string;
  parentRunId?: string;
  operationId?: string;
  operationKind?: UsageOperationKind;
}

/** Usage is financial history, independent from message clearing or bot deletion. */
export async function recordUsage(
  prisma: Pick<PrismaClient, "$transaction">,
  event: UsageEvent,
  attribution: UsageAttribution,
  reconcile = false,
) {
  const observation = {
    providerRequestId: event.providerRequestId ?? null,
    inputTokens: event.inputTokens,
    outputTokens: event.outputTokens,
    cacheReadTokens: event.cacheReadTokens ?? null,
    cacheWriteTokens: event.cacheWriteTokens ?? null,
    cacheWrite1hTokens: event.cacheWrite1hTokens ?? null,
    reasoningTokens: event.reasoningTokens ?? null,
    totalTokens: event.totalTokens ?? null,
    costUsd: event.costUsd ?? null,
    costSource: event.costSource ?? null,
    pricingVersion: event.pricingVersion ?? null,
    pricingSnapshot: event.pricingSnapshot
      ? JSON.parse(JSON.stringify(event.pricingSnapshot))
      : undefined,
    usageSource: event.usageSource ?? null,
    ...(event.billing ? { billing: event.billing } : {}),
  };
  const data = {
    fundingSource: attribution.fundingSource ?? "customer",
    provider: event.provider,
    model: event.model,
    spaceId: attribution.spaceId,
    userId: attribution.userId,
    botId: attribution.botId,
    runId: attribution.runId,
    operationId: attribution.operationId,
    parentRunId: attribution.parentRunId ?? attribution.runId,
    ...observation,
    callId: event.callId ?? null,
    operationKind: attribution.operationKind ?? event.operationKind ?? "answer",
    agentId: event.agentId ?? null,
  };
  return withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      await tx.usageRecord.createMany({ data: [data], skipDuplicates: true });
      if (attribution.fundingSource === "operator") {
        if (reconcile && event.callId)
          await tx.usageRecord.updateMany({
            where: {
              callId: event.callId,
              fundingSource: "operator",
              userId: attribution.userId,
              spaceId: attribution.spaceId,
            },
            data: observation,
          });
        return;
      }
      const entry = event.callId
        ? await tx.modelCreditEntry.findUnique({ where: { callId: event.callId } })
        : null;
      if (!entry) return;
      if (
        entry.userId !== attribution.userId ||
        entry.spaceId !== attribution.spaceId ||
        entry.provider !== event.provider ||
        entry.model !== event.model
      )
        throw new Error("Usage attribution does not match its credit reservation");
      let usage = await tx.usageRecord.findUniqueOrThrow({ where: { callId: event.callId! } });
      // A call that outlived the reconciler's patience replaces its fallback with real usage.
      const correctsEstimate =
        !reconcile &&
        usage.costSource === RECONCILED_ESTIMATE_COST_SOURCE &&
        event.costUsd != null &&
        event.costSource !== RECONCILED_ESTIMATE_COST_SOURCE;
      // Real usage recorded before the reconciler's fallback beats it: a final cost stands, and a
      // measured estimate is finalized as recorded rather than replaced.
      const keepsRecordedCost =
        reconcile &&
        event.costSource === RECONCILED_ESTIMATE_COST_SOURCE &&
        usage.costUsd != null &&
        usage.costSource !== RECONCILED_ESTIMATE_COST_SOURCE;
      if (
        (keepsRecordedCost && hasFinalModelCost(usage)) ||
        (!entry.pending &&
          entry.reconciliationState === "complete" &&
          !reconcile &&
          !correctsEstimate)
      )
        return;
      if (keepsRecordedCost) {
        usage = await tx.usageRecord.update({
          where: { id: usage.id },
          data: { costSource: RECONCILED_ESTIMATE_COST_SOURCE },
        });
      } else if (reconcile || correctsEstimate) {
        usage = await tx.usageRecord.update({
          where: { id: usage.id },
          data: observation,
        });
      }
      await settleModelCreditsTx(tx, entry.id, usage.costUsd, reconcile || correctsEstimate);
      const complete = correctsEstimate || hasFinalModelCost(usage);
      await tx.modelCreditEntry.update({
        where: { id: entry.id },
        data: {
          reconciliationState: complete ? "complete" : "pending",
          ...(usage.providerRequestId ? { providerRequestId: usage.providerRequestId } : {}),
          ...(complete ? { nextReconcileAt: null } : {}),
        },
      });
    }, USAGE_TRANSACTION_OPTIONS),
  );
}

/** The member's own usage in one Space, newest first, paged by a keyset on (createdAt, id). */
export async function listUsageRecords(
  prisma: Pick<PrismaClient, "usageRecord" | "run">,
  actor: Pick<Actor, "spaceId" | "userId">,
  input?: UsageListInput,
): Promise<UsageList> {
  const limit = input?.limit ?? 100;
  const threadRuns = input?.threadId
    ? (
        await prisma.run.findMany({
          where: { threadId: input.threadId, spaceId: actor.spaceId, userId: actor.userId },
          select: { id: true },
        })
      ).map((run) => run.id)
    : undefined;
  const cursor = input?.cursor;
  const rows = await prisma.usageRecord.findMany({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      fundingSource: "customer",
      AND: [
        ...(threadRuns
          ? [{ OR: [{ runId: { in: threadRuns } }, { parentRunId: { in: threadRuns } }] }]
          : []),
        ...(cursor
          ? [
              {
                OR: [
                  { createdAt: { lt: new Date(cursor.createdAt) } },
                  { createdAt: new Date(cursor.createdAt), id: { lt: cursor.id } },
                ],
              },
            ]
          : []),
      ],
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
  });
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map((row) => ({
      id: row.id,
      botId: row.botId,
      runId: row.runId,
      provider: row.provider,
      model: row.model,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      cacheReadTokens: row.cacheReadTokens,
      cacheWriteTokens: row.cacheWriteTokens,
      cacheWrite1hTokens: row.cacheWrite1hTokens,
      reasoningTokens: row.reasoningTokens,
      totalTokens: row.totalTokens,
      costUsd: row.costUsd,
      costSource: row.costSource,
      pricingVersion: row.pricingVersion,
      usageSource: row.usageSource,
      callId: row.callId,
      operationId: row.operationId,
      operationKind: row.operationKind as UsageRecord["operationKind"],
      parentRunId: row.parentRunId,
      agentId: row.agentId,
      createdAt: row.createdAt.toISOString(),
    })),
    nextCursor:
      rows.length > limit && last ? { createdAt: last.createdAt.toISOString(), id: last.id } : null,
  };
}
