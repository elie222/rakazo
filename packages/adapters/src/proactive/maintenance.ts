import type { JobPublisher } from "@rakazo/adapter-kit";
import { nextCronDate } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { Snapshot, SourceRow } from "./state.js";

export const jobKey = (id: string) => `proactive.check:${id}`;
export const maintenanceKey = (id: string) => `proactive.expire:${id}`;

export async function enqueueMaintenance(
  tx: Prisma.TransactionClient,
  jobs: JobPublisher,
  row: SourceRow,
  availableAt: Date,
) {
  const payload = { sourceId: row.id, revision: row.generation, maintenance: true };
  await jobs.enqueueIn(tx, {
    name: "proactive.check",
    replaceKey: maintenanceKey(row.id),
    availableAt,
    payload,
  });
  return payload;
}

/** Local expiry, snooze and quiet hours must not alter the regular discovery clock. */
export async function scheduleMaintenance(
  tx: Prisma.TransactionClient,
  jobs: JobPublisher,
  row: SourceRow,
  state: Snapshot | null,
) {
  const now = Date.now();
  const dates = Object.values(state?.reviewedUntil ?? {});
  for (const item of [...(state?.items ?? []), ...(state?.unconfirmed ?? [])]) {
    dates.push(item.expiresAt);
    if (!row.paused && item.laterUntil && item.laterUntil > now) dates.push(item.laterUntil);
  }
  if (!row.paused && state?.hours && state.items.some((i) => !state.notified?.includes(i.id))) {
    const zone =
      (await tx.user.findUnique({ where: { id: row.userId }, select: { timezone: true } }))
        ?.timezone ?? "UTC";
    const next = nextCronDate(`0 ${state.hours.start} * * *`, new Date(now), zone);
    dates.push(next.getTime());
    const usage = await tx.proactiveUsage.findUnique({
      where: { spaceId_userId: { spaceId: row.spaceId, userId: row.userId } },
    });
    if (usage?.lastAlertAt && usage.lastAlertAt.getTime() + 3600000 > now)
      dates.push(usage.lastAlertAt.getTime() + 3600000);
  }
  if (!dates.length) return jobs.cancelIn(tx, maintenanceKey(row.id));
  await enqueueMaintenance(tx, jobs, row, new Date(Math.min(...dates)));
}

// Only rescue abandoned backups. The normal check is scheduled at the source's own deadline.
export function createSourceReconciler(prisma: PrismaClient, jobs: JobPublisher) {
  let after: string | undefined;
  return async () => {
    const cutoff = new Date(Date.now() - 5 * 60000);
    const rows = await runAsSystem("recover overdue private checks", () =>
      prisma.proactiveSource.findMany({
        where: {
          paused: false,
          nextCheckAt: { lt: cutoff },
          id: after ? { gt: after } : undefined,
        },
        orderBy: { id: "asc" },
        select: { id: true, revision: true },
        take: 100,
      }),
    );
    after = rows.length === 100 ? rows.at(-1)?.id : undefined;
    for (const { id, revision } of rows) {
      await bestEffort(
        "recover a private check",
        jobs.enqueue({
          name: "proactive.check",
          replaceKey: jobKey(id),
          payload: { sourceId: id, revision },
          keepExisting: true,
          replaceLockedBefore: cutoff,
        }),
      );
    }
  };
}
