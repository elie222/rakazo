import type { ProductAnalytics } from "@rakazo/adapter-kit";
import { BillingEmulator, InMemoryRealtimeFanout } from "@rakazo/adapters";
import type { Actor, AnalyticsEvent, AnalyticsPersonProperties } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { billingAccountForOrganization, createBillingAccount, createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  BILLING_RETURN_PATH,
  createBillingService,
  INVITED_TRIAL_DAYS,
  TRIAL_DAYS,
} from "./billing.js";
import { parseBlockedTrialCards } from "./blocked-trial-cards.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("billing service (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const ownerId = `billing-svc-owner-${suffix}`;
  const memberId = `billing-svc-member-${suffix}`;
  const organizationId = `billing-svc-organization-${suffix}`;
  const spaceId = `billing-svc-space-${suffix}`;
  const webOrigin = "https://app.example.com";
  const owner: Actor = {
    userId: ownerId,
    spaceId,
    email: `${ownerId}@rakazo.test`,
    isDeploymentOwner: false,
  };
  const member: Actor = { ...owner, userId: memberId, email: `${memberId}@rakazo.test` };
  const emulator = new BillingEmulator();
  const events: Array<[string, AnalyticsEvent]> = [];
  const people: Array<[string, AnalyticsPersonProperties]> = [];
  const analytics: ProductAnalytics = {
    capture: (userId, event) => events.push([userId, event]),
    setPersonProperties: (userId, properties) => people.push([userId, properties]),
    flush: async () => {},
  };
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  const realtime = new InMemoryRealtimeFanout();
  let billing: ReturnType<typeof createBillingService>;

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    close = async () => {
      await db.prisma.$disconnect();
      await db.pool.end();
    };
    billing = createBillingService({
      prisma,
      provider: emulator,
      webOrigin,
      analytics,
      seatBackups: true,
      realtime,
    });
    const createdAt = new Date();
    for (const id of [ownerId, memberId]) {
      await prisma.user.create({
        data: { id, name: id, email: `${id}@rakazo.test`, emailVerified: false },
      });
    }
    await prisma.organization.create({
      data: { id: organizationId, name: "Billing Org", slug: organizationId, createdAt },
    });
    await prisma.space.create({
      data: { id: spaceId, organizationId, name: "General", isDefault: true },
    });
    await prisma.member.create({
      data: { id: `m-${ownerId}`, organizationId, userId: ownerId, role: "owner", createdAt },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: { in: [ownerId, memberId] } } });
    await close();
  });

  it("offers a trial before the organization has subscribed", async () => {
    await expect(billing.status(owner)).resolves.toEqual({
      access: false,
      canManage: true,
      canEndTrial: true,
      trialAvailable: true,
      trialDays: TRIAL_DAYS,
      state: "none",
      price: emulator.price,
      seats: 1,
      trialEndsAt: null,
      currentPeriodEndsAt: null,
      cancelAtPeriodEnd: false,
      hasCustomer: false,
    });
  });

  it("requires a subscription for admins too", async () => {
    await expect(billing.status({ ...owner, isDeploymentOwner: true })).resolves.toMatchObject({
      access: false,
    });
  });

  it("creates the customer before checkout and syncs the completed subscription", async () => {
    const { url } = await billing.checkout(owner);
    expect(url).toContain("checkout");
    const account = await billingAccountForOrganization(prisma, organizationId);
    expect(account).not.toBeNull();
    const customerId = account!.customerId;
    expect(emulator.checkouts.get(customerId)).toEqual({
      customerId,
      seats: 1,
      trialDays: TRIAL_DAYS,
      successUrl: `${webOrigin}${BILLING_RETURN_PATH}`,
      cancelUrl: `${webOrigin}/app`,
    });

    // Checkout can activate and finish counting before a concurrent join commits.
    // The joining API may exit before its immediate reconciliation.
    const remove = await addTemporaryMember();
    try {
      expect(await seatBackup()).toEqual({ due: false, timely: true });
    } finally {
      await remove();
    }

    emulator.completeCheckout(customerId);
    await billing.syncForActor(owner);
    await expect(billing.status(owner)).resolves.toMatchObject({
      access: true,
      state: "trialing",
      trialAvailable: false,
      hasCustomer: true,
      seats: 1,
    });
    await expect(billing.checkout(owner)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(billing.portal(owner)).resolves.toMatchObject({
      url: expect.stringContaining("portal"),
    });
  });

  it("only lets owners manage billing", async () => {
    await prisma.member.create({
      data: {
        id: `m-${memberId}`,
        organizationId,
        userId: memberId,
        role: "member",
        createdAt: new Date(),
      },
    });
    await expect(billing.status(member)).resolves.toMatchObject({
      access: true,
      canManage: false,
    });
    await expect(billing.checkout(member)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(billing.portal(member)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it.each([-1, 10])(
    "refuses a seat write when the provider lookup leaves %i seconds on the lease",
    async (remainingSeconds) => {
      const { customerId } = (await billingAccountForOrganization(prisma, organizationId))!;
      const update = emulator.updateSeats.bind(emulator);
      const writes = vi
        .spyOn(emulator, "updateSeats")
        .mockImplementationOnce(async (id, seats, beforeWrite) => {
          await prisma.$executeRaw`
          UPDATE leases SET "expiresAt" = clock_timestamp() + ${remainingSeconds}::int * interval '1 second'
          WHERE key = ${`billing-seats:${organizationId}`}`;
          await update(id, seats, beforeWrite);
        });
      try {
        await expect(billing.syncSeats(organizationId)).rejects.toMatchObject({ code: "CONFLICT" });
        expect(emulator.subscriptions.find((s) => s.customerId === customerId)?.seats).toBe(1);
      } finally {
        writes.mockRestore();
      }
    },
  );

  it("pushes member count changes to the subscription", async () => {
    const changed = deferred<void>();
    const unsubscribe = await realtime.subscribe(`organization-changes:${ownerId}`, () =>
      changed.resolve(),
    );
    try {
      await billing.syncSeats(organizationId);
      await changed.promise;
      const account = await billingAccountForOrganization(prisma, organizationId);
      expect(account?.seats).toBe(2);
    } finally {
      await unsubscribe();
    }
  });

  it("refreshes a matching seat snapshot overwritten during a provider update", async () => {
    const account = (await billingAccountForOrganization(prisma, organizationId))!;
    const update = emulator.updateSeats.bind(emulator);
    const write = vi.spyOn(emulator, "updateSeats").mockImplementationOnce(async (...args) => {
      await prisma.billingAccount.update({ where: { organizationId }, data: { seats: 1 } });
      await update(...args);
    });
    try {
      await billing.syncSeats(organizationId);
      expect((await billingAccountForOrganization(prisma, organizationId))?.seats).toBe(
        account.seats,
      );
    } finally {
      write.mockRestore();
    }
  });

  it("notifies members when a refresh corrects an intervening seat write", async () => {
    const { customerId } = (await billingAccountForOrganization(prisma, organizationId))!;
    const changed = deferred<void>();
    const unsubscribe = await realtime.subscribe(`organization-changes:${ownerId}`, () =>
      changed.resolve(),
    );
    const lookup = emulator.getCustomerSubscription.bind(emulator);
    const read = vi
      .spyOn(emulator, "getCustomerSubscription")
      .mockImplementationOnce(async (id) => {
        await prisma.billingAccount.update({ where: { organizationId }, data: { seats: 1 } });
        return lookup(id);
      });
    try {
      await billing.sync(customerId);
      await changed.promise;
      expect((await billingAccountForOrganization(prisma, organizationId))?.seats).toBe(2);
    } finally {
      read.mockRestore();
      await unsubscribe();
    }
  });

  it("queues account deletion recounts in team order regardless of join order", async () => {
    const userId = `leaving-${suffix}`;
    const teams = ["b", "a"].map((prefix) => `${prefix}-${suffix}`);
    const keys = teams.map((id) => `billing.sync-seats:${id}`);
    const createdAt = new Date();
    try {
      await prisma.user.create({
        data: { id: userId, name: "Member", email: `${userId}@rakazo.test`, emailVerified: true },
      });
      for (const id of teams) {
        await prisma.organization.create({ data: { id, name: "Team", slug: id, createdAt } });
        await prisma.member.create({
          data: { id: `m-${id}`, organizationId: id, userId, role: "member", createdAt },
        });
        await createBillingAccount(prisma, { organizationId: id, customerId: `cus-${id}` });
      }
      await prisma.user.delete({ where: { id: userId } });
      const jobs = await prisma.$queryRaw<{ key: string }[]>`
        SELECT key FROM graphile_worker.jobs WHERE key IN (${keys[0]}, ${keys[1]}) ORDER BY id
      `;
      expect(jobs.map((job) => job.key)).toEqual([keys[1], keys[0]]);
    } finally {
      await prisma.organization.deleteMany({ where: { id: { in: teams } } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$executeRaw`DELETE FROM graphile_worker._private_jobs WHERE key IN (${keys[0]}, ${keys[1]})`;
    }
  });

  async function seatBackup() {
    const [job] = await prisma.$queryRaw<{ due: boolean; timely: boolean }[]>`
      SELECT run_at <= now() AS due, run_at <= now() OR run_at BETWEEN now() + interval '60 seconds' AND now() + interval '90 seconds' AS timely
      FROM graphile_worker.jobs
      WHERE key = ${`billing.sync-seats:${organizationId}`}
    `;
    return job;
  }

  async function addTemporaryMember() {
    const userId = `${memberId}-removed`;
    await prisma.user.create({
      data: { id: userId, name: "Temporary", email: `${userId}@rakazo.test`, emailVerified: true },
    });
    await prisma.member.create({
      data: { id: `m-${userId}`, userId, organizationId, role: "member", createdAt: new Date() },
    });
    return () => prisma.user.delete({ where: { id: userId } });
  }

  it("corrects a provider change even when its snapshot failed and the stored count matches again", async () => {
    const { customerId } = (await billingAccountForOrganization(prisma, organizationId))!;
    const subscription = () => emulator.subscriptions.find((s) => s.customerId === customerId)!;
    const remove = await addTemporaryMember();
    expect(await seatBackup()).toEqual({ due: false, timely: true });
    const failure = new Error("provider snapshot unavailable");
    const lookup = vi.spyOn(emulator, "getCustomerSubscription").mockRejectedValueOnce(failure);
    try {
      await expect(billing.syncSeats(organizationId)).rejects.toBe(failure);
      expect(await seatBackup()).toEqual({ due: true, timely: true });
      expect(subscription().seats).toBe(3);
      expect((await billingAccountForOrganization(prisma, organizationId))?.seats).toBe(2);
    } finally {
      lookup.mockRestore();
      await remove();
    }
    // Removing the member must not defer the retry made due by the failed snapshot.
    expect(await seatBackup()).toEqual({ due: true, timely: true });
    await billing.syncSeats(organizationId);
    expect(await seatBackup()).toBeUndefined();
    expect(subscription().seats).toBe(2);
  });

  it.each([false, true])(
    "recounts a removal during a seat increase (second writer available: %s)",
    async (secondWriter) => {
      const { customerId } = (await billingAccountForOrganization(prisma, organizationId))!;
      const remove = await addTemporaryMember();
      const updating = deferred<void>();
      const resume = deferred<void>();
      const update = emulator.updateSeats.bind(emulator);
      const writes = vi
        .spyOn(emulator, "updateSeats")
        .mockImplementationOnce(async (id, seats, beforeWrite) => {
          updating.resolve();
          await resume.promise;
          await update(id, seats, beforeWrite);
        });
      const join = billing.syncSeats(organizationId);
      try {
        await updating.promise;
        await remove();
        // The provider still has two seats. A refresh already matching both members
        // need not wait behind the paused write, which will recount before it returns.
        const refreshed = vi.fn();
        const refresh = billing.syncForActor(owner).then(refreshed);
        await vi.waitFor(() => expect(refreshed).toHaveBeenCalledOnce());
        await refresh;
        // A burst while the provider is busy needs only one trailing pass.
        const removal = secondWriter
          ? Promise.all(Array.from({ length: 8 }, () => billing.syncSeats(organizationId)))
          : undefined;
        const drained = vi.fn();
        const shutdown = billing.drainSeatUpdates().then(drained);
        await flush();
        expect(drained).not.toHaveBeenCalled();
        resume.resolve();
        await shutdown;
        await Promise.all([join, removal]);
        expect(writes).toHaveBeenCalledTimes(secondWriter ? 3 : 2);
        // A join finishing late cannot cancel the removal’s newer retry.
        expect(await seatBackup()).toEqual(secondWriter ? undefined : { due: false, timely: true });
        expect(emulator.subscriptions.find((s) => s.customerId === customerId)?.seats).toBe(2);
        expect((await billingAccountForOrganization(prisma, organizationId))?.seats).toBe(2);
      } finally {
        resume.resolve();
        writes.mockRestore();
      }
    },
  );

  it("corrects a missed seat recount at the next billing sync", async () => {
    const { customerId } = (await billingAccountForOrganization(prisma, organizationId))!;
    const subscription = () => emulator.subscriptions.find((s) => s.customerId === customerId)!;
    // A member joined, and the recount after it never ran.
    const joinedId = `${memberId}-unrecounted`;
    await prisma.user.create({
      data: { id: joinedId, name: "Late", email: `${joinedId}@rakazo.test`, emailVerified: false },
    });
    await prisma.member.create({
      data: {
        id: `m-${joinedId}`,
        organizationId,
        userId: joinedId,
        role: "member",
        createdAt: new Date(),
      },
    });
    await expect(billingAccountForOrganization(prisma, organizationId)).resolves.toMatchObject({
      seats: 2,
    });

    await billing.sync(customerId);
    expect(subscription().seats).toBe(3);
    await expect(billingAccountForOrganization(prisma, organizationId)).resolves.toMatchObject({
      seats: 3,
    });

    // Leaving is corrected the same way, also while a payment is overdue, so the subscription
    // resumes with the right count.
    emulator.setStatus(customerId, "unpaid");
    await prisma.user.delete({ where: { id: joinedId } });
    await billing.sync(customerId);
    expect(subscription().seats).toBe(2);
    await expect(billingAccountForOrganization(prisma, organizationId)).resolves.toMatchObject({
      status: "unpaid",
      seats: 2,
    });
    emulator.setStatus(customerId, "trialing");
    await billing.sync(customerId);
  });

  it("stores the cancellation answer and reports it to the owner once", async () => {
    const { customerId } = (await billingAccountForOrganization(prisma, organizationId))!;
    const subscription = emulator.subscriptions.find((s) => s.customerId === customerId)!;
    Object.assign(subscription, {
      cancelAtPeriodEnd: true,
      cancellationReason: "missing_features",
      cancellationComment: "Needs a calendar",
    });
    await billing.sync(customerId);
    await billing.sync(customerId);
    await expect(billingAccountForOrganization(prisma, organizationId)).resolves.toMatchObject({
      cancellationReason: "missing_features",
      cancellationComment: "Needs a calendar",
    });
    expect(events).toEqual([
      [
        ownerId,
        {
          name: "subscription_cancel_feedback",
          billingCustomerId: customerId,
          billingProvider: emulator.describe().id,
          reason: "missing_features",
          commented: true,
        },
      ],
    ]);
    expect(people).toEqual([[ownerId, { billingCustomerId: customerId }]]);
    Object.assign(subscription, {
      cancelAtPeriodEnd: false,
      cancellationReason: undefined,
      cancellationComment: undefined,
    });
    await billing.sync(customerId);
    await expect(billingAccountForOrganization(prisma, organizationId)).resolves.toMatchObject({
      cancellationReason: null,
      cancellationComment: null,
    });
  });

  it("does not offer a second trial after the subscription ends", async () => {
    const { customerId } = (await billingAccountForOrganization(prisma, organizationId))!;
    emulator.setStatus(customerId, "canceled");
    await billing.sync(customerId);
    await expect(billing.status(owner)).resolves.toMatchObject({
      access: false,
      state: "canceled",
      trialAvailable: false,
    });
    await billing.checkout(owner);
    expect(emulator.checkouts.get(customerId)?.trialDays).toBeUndefined();
  });

  it("cancels subscriptions only for organizations that go with a deleted account", async () => {
    const { customerId } = (await billingAccountForOrganization(prisma, organizationId))!;
    emulator.completeCheckout(customerId, "active");
    await billing.sync(customerId);
    await expect(billing.status(owner)).resolves.toMatchObject({ access: true });

    await billing.cancelForDeletedUser(memberId);
    await expect(billing.status(owner)).resolves.toMatchObject({ access: true });

    const membership = { id: `m-${memberId}` };
    try {
      await prisma.member.update({ where: membership, data: { role: "owner" } });
      await billing.cancelForDeletedUser(ownerId);
      await expect(billing.status(member)).resolves.toMatchObject({ access: true });

      await prisma.member.update({ where: membership, data: { role: "guest" } });
      await billing.cancelForDeletedUser(ownerId);
    } finally {
      await prisma.member.update({ where: membership, data: { role: "member" } });
    }
    await expect(billing.status(owner)).resolves.toMatchObject({
      access: false,
      state: "canceled",
    });
  });

  it("replaces a customer the provider deleted instead of locking billing", async () => {
    const previous = (await billingAccountForOrganization(prisma, organizationId))!;
    emulator.deleteCustomer(previous.customerId);
    await billing.sync(previous.customerId);

    await expect(billing.checkout(owner)).resolves.toMatchObject({
      url: expect.stringContaining("checkout"),
    });
    const account = (await billingAccountForOrganization(prisma, organizationId))!;
    expect(account.customerId).not.toBe(previous.customerId);
    expect(account.subscribedAt).toEqual(previous.subscribedAt);
    expect(emulator.checkouts.get(account.customerId)?.trialDays).toBeUndefined();

    emulator.deleteCustomer(account.customerId);
    await expect(billing.portal(owner)).resolves.toMatchObject({
      url: expect.stringContaining("portal"),
    });
    expect((await billingAccountForOrganization(prisma, organizationId))!.customerId).not.toBe(
      account.customerId,
    );
  });

  it("sends an unpaid subscription to the portal instead of a second checkout", async () => {
    const { customerId } = (await billingAccountForOrganization(prisma, organizationId))!;
    await billing.checkout(owner);
    emulator.completeCheckout(customerId, "unpaid");
    await billing.sync(customerId);
    await expect(billing.status(owner)).resolves.toMatchObject({
      access: false,
      state: "unpaid",
    });
    await expect(billing.checkout(owner)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(billing.portal(owner)).resolves.toMatchObject({
      url: expect.stringContaining("portal"),
    });
  });

  it("waits for an in-flight membership before the first checkout counts seats", async () => {
    const id = `${organizationId}-first`;
    const createdAt = new Date();
    await prisma.organization.create({ data: { id, name: "New", slug: id, createdAt } });
    try {
      const checkout = deferred<void>();
      const roster = prisma.$transaction(async (tx) => {
        await tx.member.create({
          data: { id, organizationId: id, userId: ownerId, role: "owner", createdAt },
        });
        const [row] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        checkout.resolve();
        await vi.waitFor(async () => {
          const [waiting] = await tx.$queryRaw<{ blocked: boolean }[]>`
            SELECT EXISTS (SELECT 1 FROM pg_stat_activity
              WHERE ${row!.pid}::int = ANY(pg_blocking_pids(pid))) AS blocked
          `;
          expect(waiting?.blocked).toBe(true);
        });
      });
      await Promise.race([checkout.promise, roster]);
      await Promise.all([
        roster,
        createBillingAccount(prisma, { organizationId: id, customerId: `cus-${id}` }),
      ]);
      expect(await prisma.member.count({ where: { organizationId: id } })).toBe(1);
    } finally {
      await prisma.organization.deleteMany({ where: { id } });
    }
  });

  it("keeps the first customer when two creates race", async () => {
    const raced = `${organizationId}-race`;
    await prisma.organization.create({
      data: { id: raced, name: "Race Org", slug: raced, createdAt: new Date() },
    });
    try {
      const accounts = await Promise.all(
        ["cus_race_a", "cus_race_b"].map((customerId) =>
          createBillingAccount(prisma, { organizationId: raced, customerId }),
        ),
      );
      expect(accounts[0]!.customerId).toBe(accounts[1]!.customerId);
    } finally {
      await prisma.organization.deleteMany({ where: { id: raced } });
    }
  });

  it("gives an invited organization a longer first trial", async () => {
    const invited = `${organizationId}-invited`;
    const referrer = `${organizationId}-referrer`;
    // A trial is once per person, so the invited organization belongs to someone new.
    const inviteeId = `${ownerId}-invitee`;
    const createdAt = new Date();
    await prisma.user.create({
      data: {
        id: inviteeId,
        name: "Invitee",
        email: `${inviteeId}@rakazo.test`,
        emailVerified: true,
      },
    });
    for (const id of [invited, referrer])
      await prisma.organization.create({ data: { id, name: id, slug: id, createdAt } });
    try {
      await prisma.space.create({
        data: { id: invited, organizationId: invited, name: "General", isDefault: true },
      });
      await prisma.member.create({
        data: { id: invited, organizationId: invited, userId: inviteeId, role: "owner", createdAt },
      });
      await prisma.referralCode.create({
        data: { organizationId: referrer, code: `ref-${suffix}` },
      });
      const actor = {
        ...owner,
        userId: inviteeId,
        email: `${inviteeId}@rakazo.test`,
        spaceId: invited,
      };
      await billing.claimReferral(actor, `ref-${suffix}`);
      await expect(billing.status(actor)).resolves.toMatchObject({
        trialDays: INVITED_TRIAL_DAYS,
      });
      await billing.checkout(actor);
      const account = await billingAccountForOrganization(prisma, invited);
      expect(emulator.checkouts.get(account!.customerId)?.trialDays).toBe(INVITED_TRIAL_DAYS);
    } finally {
      await prisma.organization.deleteMany({ where: { id: { in: [invited, referrer] } } });
      await prisma.user.deleteMany({ where: { id: inviteeId } });
    }
  });

  it("cancels an unpaid trial whose card matches BILLING_BLOCKED_TRIAL_CARDS", async () => {
    const blockedOrg = `org-blocked-card-${suffix}`;
    const blockedOwnerId = `owner-blocked-card-${suffix}`;
    const createdAt = new Date();
    try {
      await prisma.user.create({
        data: {
          id: blockedOwnerId,
          name: "Blocked Card Owner",
          email: `${blockedOwnerId}@rakazo.test`,
          emailVerified: false,
        },
      });
      await prisma.organization.create({
        data: { id: blockedOrg, name: "Blocked Card Org", slug: blockedOrg, createdAt },
      });
      await prisma.space.create({
        data: { id: blockedOrg, organizationId: blockedOrg, name: "General", isDefault: true },
      });
      await prisma.member.create({
        data: {
          id: blockedOrg,
          organizationId: blockedOrg,
          userId: blockedOwnerId,
          role: "owner",
          createdAt,
        },
      });
      const guarded = createBillingService({
        prisma,
        provider: emulator,
        webOrigin,
        blockedTrialCards: parseBlockedTrialCards("prepaid"),
      });
      const actor = {
        ...owner,
        userId: blockedOwnerId,
        email: `${blockedOwnerId}@rakazo.test`,
        spaceId: blockedOrg,
      };
      await guarded.checkout(actor);
      const account = await billingAccountForOrganization(prisma, blockedOrg);
      const customerId = account!.customerId;
      const subscriptionId = emulator.completeCheckout(customerId);
      const sub = emulator.subscriptions.find((s) => s.subscriptionId === subscriptionId)!;
      sub.cardBrand = "visa";
      sub.cardFunding = "prepaid";
      sub.cardCountry = "US";

      await guarded.sync(customerId);

      const synced = await billingAccountForOrganization(prisma, blockedOrg);
      expect(synced?.status).toBe("canceled");
      expect(synced?.trialCardBlocked).toBe(true);
      expect(sub.status).toBe("canceled");
      await expect(guarded.status(actor)).resolves.toMatchObject({
        access: false,
        trialAvailable: false,
        trialCardBlocked: true,
      });

      // A follow-up webhook for the already-canceled subscription preserves the blocked-trial notice.
      await guarded.sync(customerId);
      await expect(guarded.status(actor)).resolves.toMatchObject({
        access: false,
        trialAvailable: false,
        trialCardBlocked: true,
      });

      // Subscribing immediately (no trial) succeeds and clears the blocked-trial notice.
      await guarded.checkout(actor);
      const paidSubId = emulator.completeCheckout(customerId);
      const paidSub = emulator.subscriptions.find((s) => s.subscriptionId === paidSubId)!;
      expect(paidSub.status).toBe("active");
      await guarded.sync(customerId);
      const active = await billingAccountForOrganization(prisma, blockedOrg);
      expect(active?.trialCardBlocked).toBe(false);
      const activeStatus = await guarded.status(actor);
      expect(activeStatus.access).toBe(true);
      expect(activeStatus.trialCardBlocked).toBeUndefined();
    } finally {
      await prisma.organization.deleteMany({ where: { id: blockedOrg } });
      await prisma.user.deleteMany({ where: { id: blockedOwnerId } });
    }
  });
});
