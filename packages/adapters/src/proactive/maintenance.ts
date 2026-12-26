import type { JobPublisher } from "@rakazo/adapter-kit";
import { nextCronDate } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import type { Snapshot, SourceRow } from "./state.js";

export const maintenanceKey = (id: string) => `proactive.expire:${id}`;

/** Local expiry, snooze and quiet hours must not alter the regular discovery clock. */
export async function scheduleMaintenance(
  tx: Prisma.TransactionClient,
  jobs: JobPublisher,
  row: SourceRow,
  state: Snapshot | null,
) {
  const replaceKey = maintenanceKey(row.id);
  const now = Date.now();
  const dates: number[] = [];
  if (state?.forgetAt) dates.push(state.forgetAt);
  for (const item of state?.items ?? []) {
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
  if (!dates.length) return jobs.cancelIn(tx, replaceKey);
  await jobs.enqueueIn(tx, {
    name: "proactive.check",
    replaceKey,
    availableAt: new Date(Math.min(...dates)),
    payload: { sourceId: row.id, revision: row.generation, maintenance: true },
  });
}
