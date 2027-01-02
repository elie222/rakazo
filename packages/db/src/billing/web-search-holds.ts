import type { PrismaClient } from "../database/client.js";
import { CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS } from "../database/transaction-retry.js";
import type { Prisma } from "../generated/prisma/client.js";
import { customerPriceUsd } from "./billing-configuration.js";
import { reserveCredits, settleCreditsTx } from "./model-credits.js";

/** The ledger call one hosted web search is held under, keyed by the tool call that made it. */
const webSearchCallId = (key: string) => `web_search:${key}`;

/**
 * Holds the most a hosted search can cost, its provider price times the kind's multiple, before
 * it is sent. Refuses as any reservation does.
 */
export function reserveWebSearch(
  prisma: PrismaClient,
  organizationId: string,
  key: string,
  providerCostUsd: number,
  attribution: { userId: string; spaceId: string; botId: string; runId: string; provider: string },
) {
  const multiple = customerPriceUsd("web_search", 1);
  return reserveCredits(prisma, "web_search", organizationId, providerCostUsd * multiple, {
    ...attribution,
    model: "search",
    callId: webSearchCallId(key),
    priceMultiple: multiple,
  });
}

async function settleTx(tx: Prisma.TransactionClient, id: string, costUsd: number) {
  await settleCreditsTx(tx, id, costUsd);
  await tx.billingEntry.updateMany({
    where: { id },
    data: { reconciliationState: "complete", nextReconcileAt: null },
  });
}

/**
 * Charges a search what its provider charged times the multiple it was held at; zero, for a search
 * that failed or that a free fallback answered, returns the hold.
 */
export async function settleWebSearch(prisma: PrismaClient, key: string, providerCostUsd: number) {
  const id = webSearchCallId(key);
  await prisma.$transaction(async (tx) => {
    const entry = await tx.billingEntry.findUnique({
      where: { id },
      select: { priceMultiple: true },
    });
    if (entry) await settleTx(tx, id, providerCostUsd * (entry.priceMultiple ?? 1));
  }, CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS);
}

/**
 * Settles a search hold its request never settled, at the hold: a search lasts seconds, so one
 * still held when the reconciler looks was sent by a process that stopped before it heard back,
 * and the provider charged for it. Runs as system.
 */
export async function reconcileWebSearchHold(prisma: PrismaClient, id: string) {
  await prisma.$transaction(async (tx) => {
    const entry = await tx.billingEntry.findUnique({
      where: { id },
      select: { amountMicros: true },
    });
    // A settled hold keeps its charge; settling only marks it done.
    if (entry) await settleTx(tx, id, Number(-entry.amountMicros) / 1_000_000);
  }, CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS);
}
