import type { PrismaClient } from "../database/client.js";
import type { Prisma } from "../generated/prisma/client.js";
import { customerPriceUsd } from "./billing-configuration.js";
import { MICROS_PER_DOLLAR, reserveCredits, settleCreditsTx } from "./model-credits.js";

/** The ledger call a hosted generation's hold is reserved under, one per media job. */
const mediaCallId = (jobId: string) => `media:${jobId}`;

/**
 * Holds the most a hosted generation can cost, its provider price times the kind's multiple,
 * before it is submitted. Refuses as any reservation does.
 */
export function reserveMediaHold(
  prisma: PrismaClient,
  kind: "image" | "video",
  organizationId: string,
  jobId: string,
  providerMicros: number,
  attribution: { userId: string; spaceId: string; botId: string; runId: string; provider: string },
) {
  const multiple = customerPriceUsd(kind, 1);
  return reserveCredits(
    prisma,
    kind,
    organizationId,
    (providerMicros * multiple) / MICROS_PER_DOLLAR,
    { ...attribution, model: kind, callId: mediaCallId(jobId), priceMultiple: multiple },
  );
}

async function closeMediaHold(tx: Prisma.TransactionClient, id: string) {
  await tx.billingEntry.updateMany({
    where: { id },
    data: { reconciliationState: "complete", nextReconcileAt: null },
  });
}

/**
 * Charges a finished generation its provider cost times the multiple it was reserved at, in the
 * transaction that stores its output. One whose hold was already released is still charged;
 * `pendingOnly` settles only a hold nothing has settled yet, so recovery never replaces a charge.
 */
export async function settleMediaHold(
  tx: Prisma.TransactionClient,
  jobId: string,
  providerCostMicros: number,
  pendingOnly = false,
) {
  const id = mediaCallId(jobId);
  const entry = await tx.billingEntry.findUnique({
    where: { id },
    select: { priceMultiple: true },
  });
  if (!entry) return;
  const costUsd = (providerCostMicros * (entry.priceMultiple ?? 1)) / MICROS_PER_DOLLAR;
  await settleCreditsTx(tx, id, costUsd, !pendingOnly);
  await closeMediaHold(tx, id);
}

/** Returns a generation's hold when it ended without output; a settled charge stays. */
export async function releaseMediaHold(tx: Prisma.TransactionClient, jobId: string) {
  const id = mediaCallId(jobId);
  await settleCreditsTx(tx, id, 0);
  await closeMediaHold(tx, id);
}
