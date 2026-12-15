import type { BillingProvider, BillingSubscriptionStatus } from "@rakazo/adapter-kit";
import { SEAT_JOB_PREFIX, SEAT_SYNC_TASK } from "@rakazo/adapter-kit";
import { GraphileJobWorkerHost, holdsBillingSubscription } from "@rakazo/adapters";
import { createRefreshCoalescer, settleWithTimeout } from "@rakazo/core";
import type { BillingAccount, Pool, PrismaClient } from "@rakazo/db";
import {
  createListenerPool,
  DatabaseOutage,
  organizationSeatCount,
  retryWhileDatabaseUnavailable,
} from "@rakazo/db";
import type { BillingService } from "./billing.js";
import { withSeatLease } from "./checkout-lease.js";

function seatPlan(account: BillingAccount | null): account is BillingAccount {
  const status = account?.status as BillingSubscriptionStatus | null | undefined;
  return Boolean(
    status &&
      holdsBillingSubscription(status) &&
      account?.creditAmountCents == null &&
      account?.byokPriceCents == null,
  );
}

export function createSeatReconciliation(
  prisma: PrismaClient,
  provider: BillingProvider,
  pull: (customerId: string) => Promise<void>,
  seatBackups = false,
) {
  type Target = { customerId: string } | { organizationId: string };
  const pending = new Set<Promise<void>>();

  // Keep one local lease contender per team. A change during a write needs a
  // trailing pass to settle its own backup revision, even after the final recount.
  const teams = new Map<string, { invalidate: () => Promise<void>; active: Promise<void> }>();

  async function updateSeats(where: Target) {
    const account = await prisma.billingAccount.findUnique({ where });
    if (!seatPlan(account)) return;
    // A provider refresh already in sync need not wait behind a membership update.
    // That writer recounts before releasing the lease, even when membership changed mid-call.
    if (
      "customerId" in where &&
      account.seats === (await organizationSeatCount(prisma, account.organizationId))
    )
      return;
    await withSeatLease(prisma, account.organizationId, async (assertCurrent) => {
      let seats = await organizationSeatCount(prisma, account.organizationId);
      for (;;) {
        const current = await prisma.billingAccount.findUnique({ where });
        if (!seatPlan(current) || current.customerId !== account.customerId) return;
        // A billing event just pulled the provider snapshot. A membership change cannot
        // trust a matching local count: an earlier write may have succeeded without its pull.
        if ("customerId" in where && current.seats === seats) return;
        await assertCurrent();
        await provider.updateSeats(current.customerId, seats, assertCurrent);
        await assertCurrent();
        // A refresh can have saved the old provider count while the update was in flight.
        await pull(current.customerId);

        // A waiting writer can time out while this lease keeps renewing. Pick up
        // membership changes that committed during the provider calls before releasing it.
        const latest = await organizationSeatCount(prisma, account.organizationId);
        if (latest === seats) return;
        seats = latest;
      }
    });
  }

  async function withBackup(where: Target) {
    if (!seatBackups || !("organizationId" in where)) return updateSeats(where);
    // A concurrent join replaces the same key. Only settle the revision this attempt covers.
    const [job] = await prisma.$queryRaw<{ id: bigint; revision: number }[]>`
      SELECT id, revision FROM graphile_worker.jobs
      WHERE key = ${SEAT_JOB_PREFIX + where.organizationId} AND locked_at IS NULL
    `;
    if (!job) return updateSeats(where);
    try {
      await updateSeats(where);
    } catch (error) {
      await prisma.$executeRaw`
        UPDATE graphile_worker._private_jobs SET run_at = now()
        WHERE id = ${job.id} AND revision = ${job.revision} AND locked_at IS NULL
      `;
      throw error;
    }
    await prisma.$executeRaw`
      DELETE FROM graphile_worker._private_jobs
      WHERE id = ${job.id} AND revision = ${job.revision} AND locked_at IS NULL
    `;
  }

  return {
    async reconcileSeats(where: Target) {
      const team = "organizationId" in where ? where.organizationId : undefined;
      const invalidate = team
        ? (teams.get(team)?.invalidate ??
          createRefreshCoalescer(() => withBackup(where)).invalidate)
        : undefined;
      const update = invalidate ? invalidate() : withBackup(where);
      if (team && invalidate) teams.set(team, { invalidate, active: update });
      pending.add(update);
      try {
        await update;
      } finally {
        pending.delete(update);
        if (team && teams.get(team)?.active === update) teams.delete(team);
      }
    },
    async drainSeatUpdates() {
      await Promise.allSettled(pending);
    },
  };
}

// The membership trigger writes durable billing jobs on migrated databases even
// when this API handles ordinary run wakeups in memory.
export async function migratedSeatPool(pool?: Pool) {
  if (!pool) return;
  const { rows } = await retryWhileDatabaseUnavailable(
    () =>
      pool.query<{ installed: boolean }>(
        "SELECT to_regnamespace('graphile_worker') IS NOT NULL AS installed",
      ),
    { source: "seat queue discovery", waitMs: 5_000 },
  );
  return rows[0]?.installed ? pool : undefined;
}

// The general worker has no billing credentials. Only a configured API claims this task.
export async function startSeatWorker(
  pool: Pool | undefined,
  billing: BillingService | undefined,
  drainTimeoutMs: number,
  directUrl?: string,
) {
  if (!pool || !billing) return;
  // Graphile needs a session for LISTEN, which a transaction pooler cannot provide.
  const listenerPool = directUrl
    ? createListenerPool(directUrl, "rakazo-api-seat-listener")
    : undefined;
  const host = new GraphileJobWorkerHost(pool, {
    listenerPool,
    embedded: true,
    // Listener failures must not throttle unrelated API recovery work.
    outage: new DatabaseOutage(),
    pollInterval: 5_000,
    drainTimeoutMs,
  });
  try {
    await host.start({
      [SEAT_SYNC_TASK]: ({ organizationId }) => billing.syncSeats(organizationId),
    });
  } catch (error) {
    await settleWithTimeout(listenerPool?.end(), drainTimeoutMs);
    throw error;
  }
  return {
    down: () => host.jobsDownSince() !== undefined,
    async stop() {
      try {
        await host.stop();
      } finally {
        await settleWithTimeout(listenerPool?.end(), drainTimeoutMs);
      }
    },
  };
}
