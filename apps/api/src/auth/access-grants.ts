import { ORPCError } from "@orpc/server";
import type { AccessGrant, AccessGrantInput, ByokTier, CreditCodeSummary } from "@rakazo/contracts";
import { AccessGrantInputSchema, ByokTierSchema } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  byokTierName,
  extendByokFreePeriod,
  FREE_MONTH_DAYS,
  isUniqueViolation,
  reconcileCreditPurchase,
} from "@rakazo/db";
import type { CreditCode } from "../billing/credit-codes.js";

const LIST_LIMIT = 200;
const WITH_CREATOR = { createdBy: { select: { email: true } } } as const;

function accessGrantDto(
  row: Prisma.AccessGrantGetPayload<{ include: typeof WITH_CREATOR }>,
): AccessGrant {
  const byokTier = ByokTierSchema.safeParse(row.byokTier).data;
  return {
    id: row.id,
    email: row.email,
    creditCents: row.creditCents,
    freeMonths: row.freeMonths,
    ...(byokTier && { byokTier, planName: byokTierName(byokTier) }),
    createdBy: row.createdBy?.email ?? null,
    status: row.revokedAt ? "revoked" : row.appliedAt ? "applied" : "pending",
    createdAt: row.createdAt.toISOString(),
    appliedAt: row.appliedAt?.toISOString() ?? null,
  };
}

export async function listAccessGrants(prisma: PrismaClient): Promise<AccessGrant[]> {
  const rows = await prisma.accessGrant.findMany({
    // Code redemptions are applied as they are made, so only grants an admin wrote are listed.
    where: { code: null },
    orderBy: { createdAt: "desc" },
    take: LIST_LIMIT,
    include: WITH_CREATOR,
  });
  return rows.map(accessGrantDto);
}

export async function listCreditCodes(
  prisma: PrismaClient,
  codes: ReadonlyMap<string, CreditCode> | undefined,
  webOrigin: string,
): Promise<CreditCodeSummary[]> {
  if (!codes || codes.size === 0) return [];
  const entries = [...codes.values()];
  const grouped = await prisma.accessGrant.groupBy({
    by: ["code"],
    where: { code: { in: entries.map((entry) => entry.code) } },
    _count: { _all: true },
  });
  const counts = new Map(grouped.map((row) => [row.code, row._count._all]));
  return entries.map((entry) => ({
    code: entry.code,
    url: new URL(`/redeem/${encodeURIComponent(entry.code)}`, webOrigin).href,
    creditCents: entry.creditCents,
    claims: counts.get(entry.code) ?? 0,
    maxClaims: entry.maxClaims,
  }));
}

export async function createAccessGrant(
  prisma: PrismaClient,
  createdById: string | null,
  input: AccessGrantInput,
  byokTier?: ByokTier,
): Promise<AccessGrant> {
  const data = AccessGrantInputSchema.parse(input);
  return accessGrantDto(
    await prisma.accessGrant.create({
      data: { ...data, createdById, byokTier },
      include: WITH_CREATOR,
    }),
  );
}

export async function revokeAccessGrant(prisma: PrismaClient, id: string): Promise<AccessGrant> {
  const revoked = await prisma.accessGrant.updateMany({
    where: { id, organizationId: null, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  const row = await prisma.accessGrant.findUnique({ where: { id }, include: WITH_CREATOR });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Grant not found" });
  if (revoked.count === 0 && !row.revokedAt)
    throw new ORPCError("CONFLICT", { message: "Already applied" });
  return accessGrantDto(row);
}

export async function applyAccessGrants(
  prisma: PrismaClient,
  input: { userId: string; email: string; organizationId: string },
): Promise<boolean> {
  const { organizationId } = input;
  const pending = {
    appliedAt: null,
    revokedAt: null,
    OR: [{ organizationId: null }, { organizationId }],
  };
  const grants = await prisma.accessGrant.findMany({
    where: { email: input.email.toLowerCase(), ...pending },
  });
  if (grants.length === 0) return false;
  const user = await prisma.user.findUnique({
    where: { id: input.userId },
    select: { emailVerified: true },
  });
  // Otherwise anyone could sign up as the address and take its grants.
  if (!user?.emailVerified) return false;
  for (const grant of grants) {
    const claimed = await prisma.accessGrant.updateMany({
      where: { id: grant.id, ...pending },
      data: { organizationId },
    });
    if (claimed.count === 0) continue;
    if (grant.creditCents > 0)
      await reconcileCreditPurchase(prisma, organizationId, {
        id: `grant_${grant.id}`,
        amountCents: grant.creditCents,
        allowedKinds: grant.allowedKinds,
      });
    await prisma.$transaction(async (tx) => {
      const applied = await tx.accessGrant.updateMany({
        where: { id: grant.id, appliedAt: null },
        data: { appliedAt: new Date() },
      });
      if (applied.count === 0) return;
      await tx.modelCreditAccount.upsert({
        where: { organizationId },
        create: { organizationId },
        update: {},
      });
      if (grant.freeMonths > 0)
        await extendByokFreePeriod(
          tx,
          organizationId,
          grant.freeMonths * FREE_MONTH_DAYS,
          ByokTierSchema.safeParse(grant.byokTier).data,
        );
      await tx.modelCreditAccount.updateMany({
        where: { organizationId, mode: null },
        data: { mode: grant.creditCents > 0 ? "credits" : "byok" },
      });
    });
  }
  return true;
}

/**
 * Grants the code's credits to the organization the account owns, once per account, and returns
 * the organization credited.
 */
export async function grantCreditCode(
  prisma: PrismaClient,
  input: { userId: string; organizationId: string; code: CreditCode },
): Promise<string> {
  const { code, creditCents, maxClaims } = input.code;
  const user = await prisma.user.findUnique({
    where: { id: input.userId },
    select: { email: true, emailVerified: true },
  });
  if (!user?.emailVerified)
    throw new ClientError(
      "FORBIDDEN",
      "Verify your email to redeem a code",
      "CREDIT_CODE_EMAIL_UNVERIFIED",
    );
  const email = user.email.toLowerCase();
  const redeemed = await prisma.accessGrant.findUnique({
    where: { code_email: { code, email } },
    select: { appliedAt: true, organizationId: true },
  });
  if (redeemed?.appliedAt)
    throw new ClientError("CONFLICT", "You already redeemed this code", "CREDIT_CODE_REDEEMED");
  // A redemption saved but not yet applied is finished below rather than refused.
  if (!redeemed) {
    // Concurrent redemptions can pass the limit by a few; the per-account limit is exact.
    if (maxClaims !== null && (await prisma.accessGrant.count({ where: { code } })) >= maxClaims)
      throw new ClientError("CONFLICT", "This code has been fully redeemed", "CREDIT_CODE_USED_UP");
    try {
      await prisma.accessGrant.create({
        data: { email, code, creditCents, organizationId: input.organizationId },
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      throw new ClientError("CONFLICT", "You already redeemed this code", "CREDIT_CODE_REDEEMED");
    }
  }
  // A saved redemption goes to the organization it was made for.
  const organizationId = redeemed?.organizationId ?? input.organizationId;
  await applyAccessGrants(prisma, { userId: input.userId, email, organizationId });
  return organizationId;
}
