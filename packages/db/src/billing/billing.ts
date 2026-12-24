import type { BillingSubscriptionSnapshot } from "@rakazo/adapter-kit";
import type { ByokTier, EXPERIMENTS } from "@rakazo/contracts";
import { BYOK_TIERS, ByokTierSchema } from "@rakazo/contracts";
import type { BillingAccount, PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import { isUniqueViolation } from "../database/prisma-errors.js";
import { cachedRead } from "../database/read-cache.js";
import { IsolationError } from "../database/scope.js";

const ACCESS_STATUSES = new Set(["trialing", "active"]);

export function hasBillingAccess(status: string | null): boolean {
  return status !== null && ACCESS_STATUSES.has(status);
}

/**
 * Whether a model-credit organization can run bots. Any live subscription grants it, as does a
 * credit balance outside own-key mode. Otherwise only a free own-key plan or free period does.
 */
export function hasModelAccess(
  credits: { mode: string | null; balanceMicros: bigint; byokFreeUntil: Date | null },
  subscriptionStatus: string | null,
  now = new Date(),
): boolean {
  if (hasBillingAccess(subscriptionStatus)) return true;
  if (credits.mode === "byok")
    return (
      BYOK_TIERS.standard.monthlyPriceCents === null ||
      (!needsBillingPortal(subscriptionStatus) && byokFreeUntil(credits, now) !== null)
    );
  if (credits.balanceMicros > 0n) return true;
  return BYOK_TIERS.standard.monthlyPriceCents === null && credits.mode === "credits";
}

/** The free period's end while it is still running. */
export function byokFreeUntil(credits: { byokFreeUntil: Date | null }, now = new Date()) {
  return credits.byokFreeUntil && credits.byokFreeUntil > now ? credits.byokFreeUntil : null;
}

export type FreeByokTiers = {
  mode: string | null;
  freeByokTiers: readonly { tier: string; expiresAt: Date }[];
};

export const FREE_BYOK_ACCOUNT_SELECT = {
  mode: true,
  freeByokTiers: { select: { tier: true, expiresAt: true } },
} as const;

/** The highest unexpired named grant applies in own-key mode without an ongoing subscription. */
export function activeFreeByokTier(
  account: FreeByokTiers | null | undefined,
  subscriptionStatus: string | null,
  now = new Date(),
) {
  if (
    account?.mode !== "byok" ||
    hasBillingAccess(subscriptionStatus) ||
    needsBillingPortal(subscriptionStatus)
  )
    return null;
  for (const tier of [...ByokTierSchema.options].reverse()) {
    const grant = account.freeByokTiers?.find(
      (grant) => grant.tier === tier && grant.expiresAt > now,
    );
    if (grant) return { tier, expiresAt: grant.expiresAt };
  }
  return null;
}

export const FREE_MONTH_DAYS = 30;
/** How long an open checkout session holds the owner's trial; sessions live about a day. */
const BYOK_TRIAL_CHECKOUT_HOLD_MS = 24 * 60 * 60 * 1000;

/** One statement, so concurrent grants each add their days. */
export async function extendByokFreePeriod(
  tx: Prisma.TransactionClient,
  organizationId: string,
  days: number,
  tier?: ByokTier,
) {
  if (tier) {
    // Keep the tier's own term and project the latest end for existing access checks.
    await tx.$executeRaw`
      WITH grant_expiry AS (
        INSERT INTO free_byok_tiers ("organizationId", "tier", "expiresAt")
        VALUES (${organizationId}, ${tier}, now() + make_interval(days => ${days}::int))
        ON CONFLICT ("organizationId", "tier") DO UPDATE
        SET "expiresAt" = GREATEST(free_byok_tiers."expiresAt", now()) + make_interval(days => ${days}::int)
        RETURNING "expiresAt"
      )
      UPDATE model_credit_accounts
      SET "byokFreeUntil" = GREATEST("byokFreeUntil", grant_expiry."expiresAt")
      FROM grant_expiry
      WHERE "organizationId" = ${organizationId}`;
  } else {
    await tx.$executeRaw`
      UPDATE model_credit_accounts
      SET "byokFreeUntil" = GREATEST(COALESCE("byokFreeUntil", now()), now()) + make_interval(days => ${days}::int)
      WHERE "organizationId" = ${organizationId}`;
  }
  // The free days are the owners' own-key trial, used even if the organization later goes away.
  await markOwnersByokTrialUsed(tx, { id: organizationId });
}

const SUBSCRIBED: Prisma.OrganizationWhereInput = {
  billing: { is: { subscribedAt: { not: null } } },
};
const HAD_FREE_DAYS: Prisma.OrganizationWhereInput = {
  modelCredits: { is: { byokFreeUntil: { not: null } } },
};

/** Survives the organization, so deleting it never earns its owner another trial. */
async function markOwnersTrialUsed(
  db: Pick<PrismaClient, "user"> | Prisma.TransactionClient,
  organization: Prisma.OrganizationWhereInput,
) {
  await db.user.updateMany({
    where: {
      billingTrialUsedAt: null,
      members: { some: { organization, role: { contains: "owner" } } },
    },
    data: { billingTrialUsedAt: new Date() },
  });
}

/** Free own-key days use up only the own-key trial, and survive the organization they belonged to. */
async function markOwnersByokTrialUsed(
  db: Pick<PrismaClient, "user"> | Prisma.TransactionClient,
  organization: Prisma.OrganizationWhereInput,
) {
  await db.user.updateMany({
    where: {
      byokTrialUsedAt: null,
      members: { some: { organization, role: { contains: "owner" } } },
    },
    data: { byokTrialUsedAt: new Date() },
  });
}

/** A hold one checkout attempt took on the owners' one own-key trial. */
export type ByokTrialCheckoutHold = {
  /** Identifies this attempt's hold, so giving it back cannot touch another session's. */
  expiresAt: Date;
};

/**
 * Takes the owners' one own-key trial for this organization's checkout session, so another
 * organization of theirs cannot take it while the session is open. The hold lasts as long as
 * the session can still be paid, and moving to the same organization's newest session renews
 * it. Returns null when a fresh hold for another organization wins the race.
 */
export async function reserveByokTrialCheckout(
  prisma: PrismaClient | Prisma.TransactionClient,
  organizationId: string,
): Promise<ByokTrialCheckoutHold | null> {
  const owners = await prisma.member.findMany({
    where: { organizationId, role: { contains: "owner" } },
    select: { userId: true, role: true },
  });
  const ownerIds = owners.filter((owner) => isOwnerRole(owner.role)).map((owner) => owner.userId);
  if (ownerIds.length === 0) return null;
  const expiresAt = new Date(Date.now() + BYOK_TRIAL_CHECKOUT_HOLD_MS);
  const { count } = await prisma.user.updateMany({
    where: {
      id: { in: ownerIds },
      billingTrialUsedAt: null,
      byokTrialUsedAt: null,
      OR: [
        { byokTrialCheckoutOrganizationId: null },
        { byokTrialCheckoutOrganizationId: organizationId },
        { byokTrialCheckoutExpiresAt: { lte: new Date() } },
      ],
    },
    data: {
      byokTrialCheckoutOrganizationId: organizationId,
      byokTrialCheckoutExpiresAt: expiresAt,
    },
  });
  return count === ownerIds.length ? { expiresAt } : null;
}

/**
 * Gives back a hold `reserveByokTrialCheckout` returned once the provider refused to create
 * the session. A newer attempt's hold has another expiry and stays.
 */
export async function releaseByokTrialCheckout(
  prisma: PrismaClient,
  organizationId: string,
  hold: ByokTrialCheckoutHold,
): Promise<void> {
  await prisma.user.updateMany({
    where: {
      byokTrialCheckoutOrganizationId: organizationId,
      byokTrialCheckoutExpiresAt: hold.expiresAt,
    },
    data: { byokTrialCheckoutOrganizationId: null, byokTrialCheckoutExpiresAt: null },
  });
}

/** Moves the hold to the moment the session was created, which is when it starts expiring. */
export async function extendByokTrialCheckout(
  prisma: PrismaClient,
  organizationId: string,
  hold: ByokTrialCheckoutHold,
): Promise<void> {
  await prisma.user.updateMany({
    where: {
      byokTrialCheckoutOrganizationId: organizationId,
      byokTrialCheckoutExpiresAt: hold.expiresAt,
    },
    data: { byokTrialCheckoutExpiresAt: new Date(Date.now() + BYOK_TRIAL_CHECKOUT_HOLD_MS) },
  });
}

/** Releases every hold the organization's open checkout sessions had on their owners' trial. */
export async function releaseByokTrialCheckouts(
  prisma: PrismaClient | Prisma.TransactionClient,
  organizationId: string,
): Promise<void> {
  await prisma.user.updateMany({
    where: { byokTrialCheckoutOrganizationId: organizationId },
    data: { byokTrialCheckoutOrganizationId: null, byokTrialCheckoutExpiresAt: null },
  });
}

const MODEL_ACCESS_SELECT = {
  modelCredits: { select: { mode: true, balanceMicros: true, byokFreeUntil: true } },
  billing: { select: { status: true } },
} as const;

function organizationModelAccess(organization: {
  modelCredits: { mode: string | null; balanceMicros: bigint; byokFreeUntil: Date | null } | null;
  billing: { status: string | null } | null;
}) {
  return hasModelAccess(
    organization.modelCredits ?? { mode: null, balanceMicros: 0n, byokFreeUntil: null },
    organization.billing?.status ?? null,
  );
}

export async function spaceHasModelAccess(prisma: PrismaClient, spaceId: string) {
  const space = await prisma.space.findUnique({
    where: { id: spaceId },
    select: { organization: { select: MODEL_ACCESS_SELECT } },
  });
  return space ? organizationModelAccess(space.organization) : false;
}

type MemberBillingSummary = {
  organizationId: string;
  isOwner: boolean;
  isSpaceMember: boolean;
  hasCreditAccount: boolean;
  creditMode: string | null;
  balanceMicros: bigint;
  byokFreeUntil: Date | null;
  grantSpentAt: Date | null;
  billingStatus: string | null;
};

type MemberBillingSummaryRow = {
  spaceOrganizationId: string;
  memberRole: string;
  isSpaceMember: boolean;
  creditOrgId: string | null;
  creditMode: string | null;
  balanceMicros: bigint | number | string | null;
  byokFreeUntil: Date | null;
  grantSpentAt: Date | null;
  billingStatus: string | null;
};

type MemberLookup = Pick<PrismaClient, "space" | "member">;

function supportsRawQueries(prisma: MemberLookup | PrismaClient): prisma is PrismaClient {
  return (
    "$queryRaw" in prisma &&
    "$connect" in prisma &&
    typeof prisma.$queryRaw === "function" &&
    typeof prisma.$connect === "function"
  );
}

/**
 * Resolves a member's paying organization, Space membership, credit account, and billing status in
 * one joined query (with a guest fallback to their own organization). Cached per read-cache scope.
 * Returns `undefined` when called with a partial unit-test mock that lacks a real Prisma client.
 */
export async function memberBillingSummary(
  prisma: MemberLookup | PrismaClient,
  scope: { spaceId: string; userId: string },
): Promise<MemberBillingSummary | null | undefined> {
  if (!supportsRawQueries(prisma)) return undefined;
  return cachedRead(prisma, `memberBillingSummary:${scope.spaceId}:${scope.userId}`, async () => {
    const rows = await prisma.$queryRaw<MemberBillingSummaryRow[]>`
      SELECT
        s."organizationId" AS "spaceOrganizationId",
        m.role AS "memberRole",
        (sm."spaceId" IS NOT NULL) AS "isSpaceMember",
        mca."organizationId" AS "creditOrgId",
        mca.mode AS "creditMode",
        mca."balanceMicros" AS "balanceMicros",
        mca."byokFreeUntil" AS "byokFreeUntil",
        mca."grantSpentAt" AS "grantSpentAt",
        ba.status AS "billingStatus"
      FROM spaces s
      JOIN member m
        ON m."organizationId" = s."organizationId" AND m."userId" = ${scope.userId}
      LEFT JOIN space_members sm
        ON sm."spaceId" = s.id AND sm."userId" = ${scope.userId}
      LEFT JOIN model_credit_accounts mca
        ON mca."organizationId" = s."organizationId"
      LEFT JOIN billing_accounts ba
        ON ba."organizationId" = s."organizationId"
      WHERE s.id = ${scope.spaceId}
      LIMIT 1
    `;
    const row = rows[0];
    if (!row) return null;
    if (row.memberRole === GUEST_ROLE) {
      const organizationId = await ownedOrganizationId(prisma, scope.userId);
      const guestRows = await prisma.$queryRaw<
        Array<{
          creditOrgId: string | null;
          creditMode: string | null;
          balanceMicros: bigint | number | string | null;
          byokFreeUntil: Date | null;
          grantSpentAt: Date | null;
          billingStatus: string | null;
        }>
      >`
        SELECT
          mca."organizationId" AS "creditOrgId",
          mca.mode AS "creditMode",
          mca."balanceMicros" AS "balanceMicros",
          mca."byokFreeUntil" AS "byokFreeUntil",
          mca."grantSpentAt" AS "grantSpentAt",
          ba.status AS "billingStatus"
        FROM organization o
        LEFT JOIN model_credit_accounts mca ON mca."organizationId" = o.id
        LEFT JOIN billing_accounts ba ON ba."organizationId" = o.id
        WHERE o.id = ${organizationId}
        LIMIT 1
      `;
      const guest = guestRows[0];
      return {
        organizationId,
        isOwner: true,
        isSpaceMember: Boolean(row.isSpaceMember),
        hasCreditAccount: guest?.creditOrgId != null,
        creditMode: guest?.creditMode ?? null,
        balanceMicros: guest?.balanceMicros == null ? 0n : BigInt(guest.balanceMicros),
        byokFreeUntil: guest?.byokFreeUntil ?? null,
        grantSpentAt: guest?.grantSpentAt ?? null,
        billingStatus: guest?.billingStatus ?? null,
      };
    }
    return {
      organizationId: row.spaceOrganizationId,
      isOwner: isOwnerRole(row.memberRole),
      isSpaceMember: Boolean(row.isSpaceMember),
      hasCreditAccount: row.creditOrgId != null,
      creditMode: row.creditMode,
      balanceMicros: row.balanceMicros == null ? 0n : BigInt(row.balanceMicros),
      byokFreeUntil: row.byokFreeUntil,
      grantSpentAt: row.grantSpentAt,
      billingStatus: row.billingStatus,
    };
  });
}

/** Whether this member's paying organization has a credit account in credits mode or with balance. */
export async function memberModelCredits(
  prisma: Prisma.TransactionClient,
  scope: { spaceId: string; userId: string },
): Promise<{ mode: string | null; balanceMicros: bigint } | null> {
  const summary = await memberBillingSummary(prisma, scope);
  if (summary !== undefined) {
    return summary?.hasCreditAccount
      ? { mode: summary.creditMode, balanceMicros: summary.balanceMicros }
      : null;
  }
  const space = await prisma.space.findFirst({
    where: {
      id: scope.spaceId,
      organization: { members: { some: { userId: scope.userId, role: { not: GUEST_ROLE } } } },
    },
    select: {
      organization: { select: { modelCredits: { select: { mode: true, balanceMicros: true } } } },
    },
  });
  // A guest in someone's shared Space is paid for by their own organization.
  const guestPayer = space ? null : await organizationForMember(prisma, scope);
  return space
    ? space.organization.modelCredits
    : guestPayer
      ? await prisma.modelCreditAccount.findUnique({
          where: { organizationId: guestPayer.organizationId },
          select: { mode: true, balanceMicros: true },
        })
      : null;
}

/** Access for one person's run: their own organization's plan when they are a guest. */
export async function memberHasModelAccess(
  prisma: PrismaClient,
  scope: { spaceId: string; userId: string },
) {
  const summary = await memberBillingSummary(prisma, scope);
  if (summary !== undefined) {
    if (!summary || !summary.isSpaceMember) return false;
    return hasModelAccess(
      summary.hasCreditAccount
        ? {
            mode: summary.creditMode,
            balanceMicros: summary.balanceMicros,
            byokFreeUntil: summary.byokFreeUntil,
          }
        : { mode: null, balanceMicros: 0n, byokFreeUntil: null },
      summary.billingStatus,
    );
  }
  // A member's org is the Space's, read with the membership in one query.
  const membership = await prisma.spaceMember.findUnique({
    where: { spaceId_userId: { spaceId: scope.spaceId, userId: scope.userId } },
    select: { member: { select: { role: true, organization: { select: MODEL_ACCESS_SELECT } } } },
  });
  if (!membership) return false;
  if (membership.member.role !== GUEST_ROLE) {
    return organizationModelAccess(membership.member.organization);
  }
  const organization = await prisma.organization.findUnique({
    where: { id: await ownedOrganizationId(prisma, scope.userId) },
    select: MODEL_ACCESS_SELECT,
  });
  return organization ? organizationModelAccess(organization) : false;
}

export function billingAccountForOrganization(
  prisma: PrismaClient,
  organizationId: string,
): Promise<BillingAccount | null> {
  return prisma.billingAccount.findUnique({ where: { organizationId } });
}

/** Idempotent per organization: a concurrent create keeps the first stored customer. */
export async function createBillingAccount(
  prisma: PrismaClient,
  input: { organizationId: string; customerId: string },
): Promise<BillingAccount> {
  try {
    return await prisma.billingAccount.upsert({
      where: { organizationId: input.organizationId },
      create: input,
      update: {},
    });
  } catch (error) {
    // An empty update is not a native upsert, so a concurrent create can still collide.
    if (!isUniqueViolation(error)) {
      throw error;
    }
    const existing = await billingAccountForOrganization(prisma, input.organizationId);
    if (!existing) throw error;
    return existing;
  }
}

/**
 * Points the organization at a new customer after the provider deleted the old one, clearing the
 * old subscription snapshot but keeping `subscribedAt` so no second trial is offered. When a
 * concurrent request already swapped it, that swap wins. Returns the stored account.
 */
export async function replaceBillingCustomer(
  prisma: PrismaClient,
  input: { organizationId: string; previousCustomerId: string; customerId: string },
): Promise<BillingAccount> {
  await prisma.billingAccount.updateMany({
    where: { organizationId: input.organizationId, customerId: input.previousCustomerId },
    data: {
      customerId: input.customerId,
      creditAmountCents: null,
      byokPriceCents: null,
      byokInterval: null,
      byokTier: null,
      subscriptionId: null,
      subscriptionItemId: null,
      priceId: null,
      status: null,
      seats: null,
      trialEndsAt: null,
      currentPeriodStartsAt: null,
      currentPeriodEndsAt: null,
      cancelAtPeriodEnd: false,
      endedAt: null,
      cancellationReason: null,
      cancellationComment: null,
      syncedAt: null,
    },
  });
  return prisma.billingAccount.findUniqueOrThrow({
    where: { organizationId: input.organizationId },
  });
}

/**
 * Bounds every lock wait in the transaction, so a write stuck behind another lock fails and rolls
 * back instead of holding the checkout lease's row while its renewals queue behind it.
 */
export async function boundLockWaits(tx: Prisma.TransactionClient): Promise<void> {
  // Row locks on these tables last milliseconds; 2s stays below Prisma's 5s transaction
  // timeout, which ends the transaction without cancelling a statement still waiting.
  await tx.$executeRaw(Prisma.sql`SET LOCAL lock_timeout = '2s'`);
}

/** Whether `error` is a lock wait that ran past the bound `boundLockWaits` sets. */
export function isLockTimeout(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  const meta = error.meta as { driverAdapterError?: { cause?: { originalCode?: string } } };
  return meta?.driverAdapterError?.cause?.originalCode === "55P03";
}

/** The subscription exists but has no access until the owner settles it in the billing portal. */
export function needsBillingPortal(status: string | null): boolean {
  return status === "past_due" || status === "unpaid" || status === "paused";
}

/**
 * Loads the customer's current subscription and overwrites the stored snapshot (`null` clears
 * it). The write only lands if no sync that started later has written first, so an older read
 * never replaces a newer one. Returns the row locked immediately before the write for change notifications.
 */
export async function syncBillingSnapshot(
  prisma: PrismaClient,
  customerId: string,
  load: () => Promise<BillingSubscriptionSnapshot | null>,
  store?: { accountId: string; token: string; replaces: string | null },
  trialPicker?: (userId: string) => (typeof EXPERIMENTS)["trial-model-picker"][number],
) {
  // The database clock, so API instances with skewed clocks still order correctly.
  const [{ startedAt }] = await prisma.$queryRaw<[{ startedAt: Date }]>(
    Prisma.sql`SELECT clock_timestamp() AS "startedAt"`,
  );
  const snapshot = await load();
  const result = await prisma.$transaction(async (tx) => {
    const [previous] = await tx.$queryRaw<BillingAccount[]>`
      SELECT * FROM billing_accounts WHERE "customerId" = ${customerId} FOR UPDATE
    `;
    if (!previous) return null;
    // Webhook deliveries from a previous provider must never replace a newer subscription.
    if (store) {
      if (previous.storeAccountId !== store.accountId) return null;
      if (previous.storePurchaseToken !== store.token) {
        // A pending first payment reserves the workspace but cannot replace a live plan.
        if (
          !snapshot ||
          !(
            hasBillingAccess(snapshot.status) ||
            (snapshot.status === "incomplete" && !previous.storePurchaseToken)
          )
        )
          return null;
        if (
          previous.storePurchaseToken
            ? previous.storePurchaseToken !== store.replaces
            : hasBillingAccess(previous.status) || needsBillingPortal(previous.status)
        )
          return null;
      }
      // A pending token has not earned a trial yet. Only a repeat of an accepted trial
      // can skip the owner check. Race other workspaces through the same hold as web checkout.
      const continuingTrial =
        previous.storePurchaseToken === store.token && previous.status === "trialing";
      if (snapshot?.status === "trialing" && !continuingTrial) {
        const { organizationId } = previous;
        if (previous.subscribedAt || (await organizationOwnerHadTrial(tx, organizationId, "byok")))
          return null;
        const hold = await reserveByokTrialCheckout(tx, organizationId);
        // The owner rows stay locked through the transaction, even for a partial claim.
        await releaseByokTrialCheckouts(tx, organizationId);
        if (!hold) return null;
      }
    } else if (previous.storePurchaseToken) return null;
    const written = await tx.billingAccount.updateMany({
      where: { customerId, OR: [{ syncedAt: null }, { syncedAt: { lt: startedAt } }] },
      data: {
        ...(store && {
          storePurchaseToken: snapshot?.status === "canceled" ? null : store.token,
          storeCheckoutUntil: null,
        }),
        creditAmountCents: snapshot?.creditAmountCents ?? null,
        byokPriceCents: snapshot?.byokPriceCents ?? null,
        byokInterval: snapshot?.byokInterval ?? null,
        byokTier: snapshot?.byokTier ?? null,
        subscriptionId: snapshot?.subscriptionId ?? null,
        subscriptionItemId: snapshot?.subscriptionItemId ?? null,
        priceId: snapshot?.priceId ?? null,
        status: snapshot?.status ?? null,
        seats: snapshot?.seats ?? null,
        // Play stops reporting the trial once it ends; its outcome still needs it until paid.
        trialEndsAt:
          snapshot?.trialEndsAt ??
          (snapshot?.subscriptionId === previous.subscriptionId &&
          !snapshot?.paidAt &&
          !previous.paidAt
            ? previous.trialEndsAt
            : null),
        currentPeriodStartsAt: snapshot?.currentPeriodStartsAt ?? null,
        currentPeriodEndsAt: snapshot?.currentPeriodEndsAt ?? null,
        cancelAtPeriodEnd: snapshot?.cancelAtPeriodEnd ?? false,
        endedAt: snapshot?.endedAt ?? null,
        cancellationReason: snapshot?.cancellationReason ?? null,
        cancellationComment: snapshot?.cancellationComment ?? null,
        syncedAt: startedAt,
      },
    });
    // Assign under the snapshot lock, before either client can see trial access. A later
    // refresh of an existing trial must never change the owner's picker.
    let enrolledOwner: string | undefined;
    if (
      trialPicker &&
      written.count > 0 &&
      snapshot?.status === "trialing" &&
      (previous.subscriptionId !== snapshot.subscriptionId || previous.status === "incomplete")
    ) {
      const owner = await organizationOwnerId(tx, previous.organizationId);
      if (owner) {
        const enrolled = await tx.user.updateMany({
          where: { id: owner, trialModelPicker: null },
          data: { trialModelPicker: trialPicker(owner) },
        });
        if (enrolled.count) enrolledOwner = owner;
      }
    }
    // Record use before releasing the owner locks. Pending and abandoned payments do not count.
    if (snapshot && (!store || (written.count > 0 && hasBillingAccess(snapshot.status)))) {
      await tx.billingAccount.updateMany({
        where: { customerId, subscribedAt: null },
        data: { subscribedAt: startedAt },
      });
      await markOwnersTrialUsed(tx, { id: previous.organizationId });
    }
    return { previous, snapshot, applied: written.count > 0, enrolledOwner };
  });
  if (!result) return null;
  if (snapshot?.paidAt) {
    await prisma.billingAccount.updateMany({
      where: { customerId, paidAt: null },
      data: { paidAt: snapshot.paidAt },
    });
  }
  return result;
}

/** Billable seats: every organization member but guests, never fewer than one. */
export async function organizationSeatCount(
  prisma: PrismaClient,
  organizationId: string,
): Promise<number> {
  const members = await prisma.member.count({
    where: { organizationId, role: { not: GUEST_ROLE } },
  });
  return Math.max(1, members);
}

/** An organization that is not being deleted: its default Space is not being torn down. */
export const LIVE_ORGANIZATION: Prisma.OrganizationWhereInput = {
  spaces: { some: { isDefault: true, deletingAt: null } },
};

/** The org role of someone who belongs to an organization only through Spaces they were invited to. */
export const GUEST_ROLE = "guest";

/** The oldest organization the user owns that is not being deleted, where their own Spaces live. */
export async function ownedOrganizationId(
  db: Pick<PrismaClient, "member">,
  userId: string,
): Promise<string> {
  const memberships = await db.member.findMany({
    where: {
      userId,
      organization: LIVE_ORGANIZATION,
    },
    select: { organizationId: true, role: true },
    orderBy: { createdAt: "asc" },
  });
  const owned = memberships.find((membership) => isOwnerRole(membership.role));
  if (!owned) throw new IsolationError();
  return owned.organizationId;
}

/**
 * The organization that pays for this person's work in a Space: the Space's own, or for a guest
 * their own oldest organization, so a shared Space never bills its owner for someone else.
 */
export async function organizationForMember(
  prisma: MemberLookup,
  input: { spaceId: string; userId: string },
): Promise<{ organizationId: string; isOwner: boolean } | null> {
  const summary = await memberBillingSummary(prisma, input);
  if (summary !== undefined) {
    return summary ? { organizationId: summary.organizationId, isOwner: summary.isOwner } : null;
  }
  return cachedRead(prisma, `organizationForMember:${input.spaceId}:${input.userId}`, async () => {
    const space = await prisma.space.findUnique({
      where: { id: input.spaceId },
      select: { organizationId: true },
    });
    if (!space) return null;
    const member = await prisma.member.findUnique({
      where: {
        organizationId_userId: { organizationId: space.organizationId, userId: input.userId },
      },
      select: { role: true },
    });
    if (!member) return null;
    if (member.role === GUEST_ROLE) {
      return { organizationId: await ownedOrganizationId(prisma, input.userId), isOwner: true };
    }
    return { organizationId: space.organizationId, isOwner: isOwnerRole(member.role) };
  });
}

export async function ownedBillingAccounts(
  prisma: PrismaClient,
  userId: string,
): Promise<BillingAccount[]> {
  const memberships = await prisma.member.findMany({
    where: { userId, organization: { billing: { isNot: null } } },
    select: { role: true, organization: { select: { billing: true } } },
  });
  return memberships.flatMap((membership) =>
    isOwnerRole(membership.role) && membership.organization.billing
      ? [membership.organization.billing]
      : [],
  );
}

/** Before an organization's billing rows go, so a subscription that predates the user-level mark still counts. */
export async function keepOrganizationTrialUse(prisma: PrismaClient, organizationId: string) {
  await markOwnersTrialUsed(prisma, { id: organizationId, ...SUBSCRIBED });
  // Free own-key days granted before the owner-level mark existed also outlast the rows.
  await markOwnersByokTrialUsed(prisma, { id: organizationId, ...HAD_FREE_DAYS });
}

/**
 * One trial per person: any subscription uses it up. Free own-key days also use up the own-key
 * trial, but not the managed plan's, and so does another organization's still-open trial
 * checkout. Organizations that subscribed before the user-level mark existed still count, so
 * older accounts need no backfill.
 */
export async function ownerHadTrial(
  prisma: PrismaClient | Prisma.TransactionClient,
  userId: string,
  plan: "byok" | "managed",
  forOrganizationId?: string,
): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      billingTrialUsedAt: true,
      byokTrialUsedAt: true,
      byokTrialCheckoutOrganizationId: true,
      byokTrialCheckoutExpiresAt: true,
    },
  });
  if (user?.billingTrialUsedAt) return true;
  if (plan === "byok") {
    if (user?.byokTrialUsedAt) return true;
    // The owner's own open session keeps their trial available; another organization's holds it.
    if (
      user?.byokTrialCheckoutExpiresAt &&
      user.byokTrialCheckoutExpiresAt > new Date() &&
      user.byokTrialCheckoutOrganizationId !== forOrganizationId
    )
      return true;
  }
  const used = await prisma.member.findFirst({
    where: {
      userId,
      role: { contains: "owner" },
      organization: plan === "byok" ? { OR: [SUBSCRIBED, HAD_FREE_DAYS] } : SUBSCRIBED,
    },
    select: { id: true },
  });
  return used !== null;
}

/** Whether the organization's owner has used their one trial, whichever member is asking. */
export async function organizationOwnerHadTrial(
  prisma: PrismaClient | Prisma.TransactionClient,
  organizationId: string,
  plan: "byok" | "managed",
): Promise<boolean> {
  const members = await prisma.member.findMany({
    where: { organizationId, role: { contains: "owner" } },
    select: { userId: true, role: true },
  });
  for (const member of members) {
    if (
      isOwnerRole(member.role) &&
      (await ownerHadTrial(prisma, member.userId, plan, organizationId))
    )
      return true;
  }
  return false;
}

/** The organization's first owner, who its billing analytics are reported for. */
export async function organizationOwnerId(
  prisma: Pick<PrismaClient, "member">,
  organizationId: string,
): Promise<string | undefined> {
  const members = await prisma.member.findMany({
    where: { organizationId, role: { contains: "owner" } },
    orderBy: { createdAt: "asc" },
    select: { userId: true, role: true },
  });
  return members.find((member) => isOwnerRole(member.role))?.userId;
}

/** Better Auth stores roles as a comma-separated list. */
export function isOwnerRole(role: string): boolean {
  return role
    .split(",")
    .map((value) => value.trim())
    .includes("owner");
}
