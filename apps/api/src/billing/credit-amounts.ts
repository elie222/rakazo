import type { ModelCreditAmount } from "@rakazo/contracts";
import { MODEL_CREDIT_AMOUNTS } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";

/** Large first purchases are often reversed, so an organization that has not paid yet buys less. */
const FIRST_PURCHASE_MAX_CENTS = 10_000;
/** Referral rewards and access grants are stored as purchases but were never paid for. */
const UNPAID_PURCHASE_PREFIXES = ["purchase:referral_", "purchase:grant_"];

class CreditAmountNotOfferedError extends ClientError {
  constructor() {
    super(
      "FORBIDDEN",
      "Choose a smaller amount for your first purchase.",
      "CREDIT_AMOUNT_NOT_OFFERED",
    );
  }
}

/**
 * A paid plan invoice, or a credit purchase that kept some of its payment after refunds and
 * disputes. Top-ups never create a plan invoice, so both are read.
 */
async function hasPaid(prisma: PrismaClient, organizationId: string): Promise<boolean> {
  const plan = await prisma.billingAccount.findFirst({
    where: { organizationId, paidAt: { not: null } },
    select: { organizationId: true },
  });
  if (plan) return true;
  const purchase = await prisma.modelCreditEntry.findFirst({
    where: {
      organizationId,
      source: { startsWith: "purchase:" },
      NOT: UNPAID_PURCHASE_PREFIXES.map((prefix) => ({ source: { startsWith: prefix } })),
      amountMicros: { gt: 0n },
    },
    select: { id: true },
  });
  return purchase !== null;
}

export async function creditAmountsFor(
  prisma: PrismaClient,
  organizationId: string,
): Promise<ModelCreditAmount[]> {
  if (await hasPaid(prisma, organizationId)) return [...MODEL_CREDIT_AMOUNTS];
  return MODEL_CREDIT_AMOUNTS.filter((amount) => amount <= FIRST_PURCHASE_MAX_CENTS);
}

export async function assertCreditAmountOffered(
  prisma: PrismaClient,
  organizationId: string,
  amountCents: number,
): Promise<void> {
  if (amountCents > FIRST_PURCHASE_MAX_CENTS && !(await hasPaid(prisma, organizationId)))
    throw new CreditAmountNotOfferedError();
}
