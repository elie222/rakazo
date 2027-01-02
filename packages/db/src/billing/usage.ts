import type { AgentRuntimeEvent, UsageOperationKind } from "@rakazo/adapter-kit";
import {
  CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS,
  withTransactionRetry,
} from "../database/transaction-retry.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import {
  hasFinalModelCost,
  RECONCILED_ESTIMATE_COST_SOURCE,
  settleCreditsTx,
} from "./model-credits.js";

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
      const created = await tx.usageRecord.createMany({ data: [data], skipDuplicates: true });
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
        ? await tx.billingEntry.findUnique({ where: { callId: event.callId } })
        : null;
      if (!entry) return;
      if (
        entry.userId !== attribution.userId ||
        entry.spaceId !== attribution.spaceId ||
        entry.provider !== event.provider ||
        entry.model !== event.model
      )
        throw new Error("Usage attribution does not match its credit reservation");
      let usage: {
        costUsd: number | null;
        costSource: string | null;
        usageSource: string | null;
        providerRequestId: string | null;
      };
      let correctsEstimate = false;
      if (created.count === 1 && !reconcile) {
        if (!entry.pending && entry.reconciliationState === "complete") return;
        usage = data;
      } else {
        const stored = await tx.usageRecord.findUniqueOrThrow({ where: { callId: event.callId! } });
        correctsEstimate =
          !reconcile &&
          stored.costSource === RECONCILED_ESTIMATE_COST_SOURCE &&
          event.costUsd != null &&
          event.costSource !== RECONCILED_ESTIMATE_COST_SOURCE;
        const keepsRecordedCost =
          reconcile &&
          event.costSource === RECONCILED_ESTIMATE_COST_SOURCE &&
          stored.costUsd != null &&
          stored.costSource !== RECONCILED_ESTIMATE_COST_SOURCE;
        if (
          (keepsRecordedCost && hasFinalModelCost(stored)) ||
          (!entry.pending &&
            entry.reconciliationState === "complete" &&
            !reconcile &&
            !correctsEstimate)
        )
          return;
        if (keepsRecordedCost) {
          usage = await tx.usageRecord.update({
            where: { id: stored.id },
            data: { costSource: RECONCILED_ESTIMATE_COST_SOURCE },
          });
        } else if (reconcile || correctsEstimate) {
          usage = await tx.usageRecord.update({
            where: { id: stored.id },
            data: observation,
          });
        } else {
          usage = stored;
        }
      }
      await settleCreditsTx(tx, entry.id, usage.costUsd, reconcile || correctsEstimate);
      const complete = correctsEstimate || hasFinalModelCost(usage);
      await tx.billingEntry.update({
        where: { id: entry.id },
        data: {
          reconciliationState: complete ? "complete" : "pending",
          ...(usage.providerRequestId ? { providerRequestId: usage.providerRequestId } : {}),
          ...(complete ? { nextReconcileAt: null } : {}),
        },
      });
    }, CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS),
  );
}
