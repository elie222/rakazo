import { randomUUID } from "node:crypto";
import type {
  BillingProvider,
  BillingSubscriptionSnapshot,
  ProductAnalytics,
  RealtimeFanout,
  StoreBillingProvider,
} from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { BillingAccount, PrismaClient } from "@rakazo/db";
import {
  byokTierPriceCents,
  creditAccount,
  hasBillingAccess,
  needsBillingPortal,
  organizationOwnerHadTrial,
  ownedBillingAccounts,
  personalOrganizationIds,
  publishOrganizationChange,
  releaseByokTrialCheckouts,
  syncBillingSnapshot,
} from "@rakazo/db";
import type { ScheduleLifecycleEmail } from "../email/lifecycle-email.js";
import { byokTrialAvailable } from "./byok-terms.js";
import { scheduleUnfinishedCheckoutEmails } from "./checkout-emails.js";
import { withCheckoutLease } from "./checkout-lease.js";

export function storeCheckoutOpen(account: BillingAccount): boolean {
  return account.storeCheckoutUntil !== null && account.storeCheckoutUntil > new Date();
}

/** The billing accounts of the organizations that go when this user does. */
export async function departingAccounts(prisma: PrismaClient, userId: string) {
  const departing = new Set(await personalOrganizationIds(prisma, userId));
  return (await ownedBillingAccounts(prisma, userId)).filter((account) =>
    departing.has(account.organizationId),
  );
}

export function createStoreBilling(deps: {
  prisma: PrismaClient;
  activatePlan: (previous: BillingAccount, live: BillingSubscriptionSnapshot) => Promise<void>;
  reportSync: (
    previous: BillingAccount,
    live: BillingSubscriptionSnapshot,
    paymentDate?: (subscriptionId: string) => Promise<Date | null>,
    billingProvider?: string,
  ) => Promise<void>;
  provider: BillingProvider;
  stores?: StoreBillingProvider[];
  analytics?: ProductAnalytics;
  realtime?: RealtimeFanout;
  managedOrganization: (actor: Actor) => Promise<{ organizationId: string }>;
  organizationBeingDeleted: (id: string) => Promise<boolean>;
  billingAccountFor: (actor: Actor, id: string) => Promise<BillingAccount>;
  sync: (customerId: string) => Promise<void>;
  scheduleLifecycleEmail?: ScheduleLifecycleEmail;
}) {
  const {
    prisma,
    provider,
    managedOrganization,
    organizationBeingDeleted,
    billingAccountFor,
    sync,
  } = deps;
  const stores = provider.describe().capabilities.modelCredits ? (deps.stores ?? []) : [];

  function storeFor(token: string) {
    const store = stores.find((candidate) => candidate.ownsToken(token));
    if (!store) throw new ClientError("NOT_FOUND", "Store billing is unavailable.");
    return store;
  }

  /** Whether only the subscriber can stop this account's renewals, in the store. */
  function storeCancelRequired(account: BillingAccount) {
    const token = account.storePurchaseToken;
    const store = token ? stores.find((candidate) => candidate.ownsToken(token)) : undefined;
    return Boolean(store && !store.cancel && !account.cancelAtPeriodEnd);
  }

  async function syncStorePurchase(token: string, actor?: Actor) {
    const store = storeFor(token);
    const organizationId = actor ? (await managedOrganization(actor)).organizationId : undefined;
    const purchase = await store.readPurchase(token);
    const accountId = purchase?.accountId;
    const account = accountId
      ? await prisma.billingAccount.findUnique({ where: { storeAccountId: accountId } })
      : null;
    if (
      !account ||
      !accountId ||
      !purchase?.snapshot ||
      (actor && account.organizationId !== organizationId)
    ) {
      if (actor)
        throw new ClientError("FORBIDDEN", "This purchase doesn't belong to this workspace.");
      return;
    }
    await withCheckoutLease(prisma, account.organizationId, async () => {
      if (await organizationBeingDeleted(account.organizationId)) return;
      // Re-read under the lease. An earlier notification can arrive after a replacement or expiry.
      const current = await store.readPurchase(token);
      if (!current?.snapshot || current.accountId !== accountId) return;
      if (
        account.storePurchaseToken !== token &&
        (hasBillingAccess(current.snapshot.status) || current.snapshot.status === "incomplete")
      ) {
        await provider.expireOpenCheckouts(account.customerId);
        await sync(account.customerId);
      }
      const result = await syncBillingSnapshot(
        prisma,
        account.customerId,
        async () => current.snapshot,
        {
          accountId,
          token,
          replaces: current.linkedPurchaseToken,
        },
      );
      if (!result?.applied) {
        if (actor)
          throw new ClientError(
            "CONFLICT",
            "Your subscription changed. Check Billing and try again.",
          );
        return;
      }
      await deps.reportSync(result.previous, current.snapshot, undefined, store.describe().id);
      if (hasBillingAccess(current.snapshot.status)) {
        await deps.activatePlan(result.previous, current.snapshot);
        if (!current.acknowledged) await store.acknowledge(token);
      }
      await publishOrganizationChange(prisma, deps.realtime, account.organizationId);
    });
  }

  return {
    stores,
    storeFor,
    storeCancelRequired,
    deletionNeedsStoreCancel: async (userId: string) =>
      (await departingAccounts(prisma, userId)).some(storeCancelRequired),
    syncStorePurchase,
    verifyStorePurchase: (actor: Actor, token: string) => syncStorePurchase(token, actor),
    async abandonStorePurchase(actor: Actor) {
      const { organizationId } = await managedOrganization(actor);
      await prisma.billingAccount.updateMany({
        where: { organizationId },
        data: { storeCheckoutUntil: null },
      });
    },
    async startStorePurchase(actor: Actor, replacePurchaseToken?: string) {
      if (!stores.length) throw new ClientError("NOT_FOUND", "Store billing is unavailable.");
      const { organizationId } = await managedOrganization(actor);
      return withCheckoutLease(prisma, organizationId, async (underLease) => {
        if ((await managedOrganization(actor)).organizationId !== organizationId)
          throw new ClientError("FORBIDDEN", "Open billing again.");
        const account = await billingAccountFor(actor, organizationId);
        const retrying = storeCheckoutOpen(account);
        const [credits, hadTrial] = await Promise.all([
          creditAccount(prisma, organizationId),
          organizationOwnerHadTrial(prisma, organizationId, "byok"),
        ]);
        await provider.expireOpenCheckouts(account.customerId);
        await sync(account.customerId);
        const opened = await underLease(async (tx) => {
          const latest = await tx.billingAccount.findUniqueOrThrow({ where: { organizationId } });
          // Replacing an active store trial verifies the device's token belongs to this workspace
          // before the store payment sheet opens.
          if (replacePurchaseToken) {
            if (
              !latest.storePurchaseToken ||
              latest.status !== "trialing" ||
              latest.cancelAtPeriodEnd ||
              !latest.storeAccountId
            )
              throw new ClientError("CONFLICT", "Manage your existing subscription in Billing.");
            if (latest.storePurchaseToken !== replacePurchaseToken)
              throw new ClientError("FORBIDDEN", "This purchase belongs to a different workspace.");
            return { accountId: latest.storeAccountId };
          }
          if (
            latest.storePurchaseToken ||
            hasBillingAccess(latest.status) ||
            needsBillingPortal(latest.status)
          )
            throw new ClientError("CONFLICT", "Manage your existing subscription in Billing.");
          // A retry keeps the original deadline, even if it passed during the provider sync.
          if (retrying && latest.storeAccountId) return { accountId: latest.storeAccountId };
          const accountId = latest.storeAccountId ?? randomUUID();
          await tx.billingAccount.update({
            where: { organizationId },
            data: {
              storeAccountId: accountId,
              // Only covers an abandoned sheet. A verified pending token holds checkout until settled.
              storeCheckoutUntil: new Date(Date.now() + 15 * 60_000),
            },
          });
          await releaseByokTrialCheckouts(tx, organizationId);
          return { accountId };
        });
        if (byokTrialAvailable(account, credits, hadTrial))
          await scheduleUnfinishedCheckoutEmails(deps.scheduleLifecycleEmail, {
            organizationId,
            userId: actor.userId,
          });
        if (!retrying) {
          const amountCents = byokTierPriceCents("standard", "month");
          if (amountCents) {
            const billingProvider = replacePurchaseToken
              ? storeFor(replacePurchaseToken).describe().id
              : stores.length === 1
                ? stores[0]!.describe().id
                : "store";
            deps.analytics?.capture(actor.userId, {
              name: "checkout_opened",
              plan: "own_key",
              tier: "standard",
              interval: "month",
              amountCents,
              billingProvider,
            });
          }
        }
        return opened;
      });
    },
  };
}
