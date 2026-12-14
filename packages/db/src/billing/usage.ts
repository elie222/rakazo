import type { AgentRuntimeEvent, UsageOperationKind } from "@autobots/adapter-kit";
import { withTransactionRetry } from "../database/transaction-retry.js";
import type { PrismaClient } from "../generated/prisma/client.js";

type UsageEvent = Extract<AgentRuntimeEvent, { type: "usage" }>;
interface UsageAttribution {
  fundingSource?: "customer" | "operator";
  spaceId: string;
  userId: string;
  botId?: string;
  runId?: string;
  parentRunId?: string;
  operationId?: string;
  operationKind?: UsageOperationKind;
}

/** Usage is history, independent from message clearing or bot deletion. */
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
      if (reconcile && event.callId)
        await tx.usageRecord.updateMany({
          where: { callId: event.callId, userId: attribution.userId, spaceId: attribution.spaceId },
          data: observation,
        });
    }),
  );
}
