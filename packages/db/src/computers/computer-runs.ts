import { getLogger } from "@rakazo/logging";
import type { ComputerTime } from "../billing/computer-holds.js";
import {
  computerTimeLeft,
  holdComputerRun,
  settleComputerRuns,
} from "../billing/computer-holds.js";
import type { PrismaClient } from "../generated/prisma/client.js";

/**
 * How a computer run ended.
 * - `stopped`: stopped on request (the stop button, a computer switch, an archived bot).
 * - `idle` / `active_limit`: idle shutdown, or the cap on one continuous stretch.
 * - `allowance`: its organization's credits could not pay for more of its time.
 * - `replaced`: torn down by update, recovery or reset; the replacement starts a new run.
 * - `gone`: the provider had already stopped or lost the sandbox.
 * - `deleted`: destroyed with its computer, bot, space or account.
 * - `reconciled`: the end was never seen; a later start or the reconciler found the computer
 *   no longer running.
 *
 * A `gone` or `reconciled` end, noticed only later, is the run's `lastSeenAt` when there is one,
 * else when it was noticed.
 */
type ComputerRunEnd =
  | "stopped"
  | "idle"
  | "active_limit"
  | "allowance"
  | "replaced"
  | "gone"
  | "deleted"
  | "reconciled";

/** Settles what ended runs owe, never failing the transition that ended them. */
async function settleEndedRuns(prisma: PrismaClient, computerId: string) {
  try {
    await settleComputerRuns(prisma, computerId);
  } catch (error) {
    // The credit reconciler settles it later.
    getLogger().error("computer.run_settle_failed", error, { "computer.id": computerId });
  }
}

/**
 * Records the run that began at the computer's `runningSince`, and closes an earlier run whose
 * end was missed with `previousEnd`. Idempotent: a reconnect within the same stretch is a no-op.
 * A new run that costs `hourlyPriceMicros` an hour is held on the credit ledger; returns its time
 * left, or null when it is not charged there. Never fails the lifecycle transition that calls it.
 */
export async function recordComputerRunStart(
  prisma: PrismaClient,
  computer: {
    id: string;
    spaceId: string;
    userId: string;
    kind: string;
    providerRef: string | null;
    runningSize?: string | null;
    runningSizeSince?: Date | null;
    ownConnection?: boolean;
    hourlyPriceMicros?: number;
  },
  startedAt: Date,
  previousEnd: ComputerRunEnd = "reconciled",
): Promise<ComputerTime | null> {
  // Host computers run on the user's own machine, and Electron, not Rakazo, sees them stop.
  if (computer.kind === "desktop") return null;
  let started = false;
  try {
    await prisma.$executeRaw`
      UPDATE "computer_runs"
      SET "endedAt" = COALESCE("lastSeenAt", ${startedAt}::timestamp(3)), "endReason" = ${previousEnd}
      WHERE "computerId" = ${computer.id} AND "endedAt" IS NULL
        AND "startedAt" < ${startedAt}::timestamp(3)`;
    const created = await prisma.computerRun.createMany({
      data: [
        {
          computerId: computer.id,
          spaceId: computer.spaceId,
          userId: computer.userId,
          kind: computer.kind,
          providerRef: computer.providerRef,
          ownConnection: computer.ownConnection ?? false,
          ...(computer.runningSizeSince?.getTime() === startedAt.getTime() && {
            size: computer.runningSize,
          }),
          startedAt,
        },
      ],
      skipDuplicates: true,
    });
    started = created.count === 1;
  } catch (error) {
    getLogger().error("computer.run_record_failed", error, {
      "computer.id": computer.id,
      transition: "start",
    });
  }
  await recordComputerRunSeen(prisma, { id: computer.id, runningSince: startedAt });
  await settleEndedRuns(prisma, computer.id);
  if (!computer.hourlyPriceMicros || computer.ownConnection) return null;
  try {
    // A reconnect within a stretch an older release started, or whose first hold failed, takes
    // it over from now.
    return started
      ? await holdComputerRun(
          prisma,
          { computerId: computer.id, startedAt },
          computer.hourlyPriceMicros,
        )
      : await computerTimeLeft(prisma, computer.id, new Date(), computer.hourlyPriceMicros);
  } catch (error) {
    // Unheld, the next check finds no time left and stops it.
    getLogger().error("computer.run_hold_failed", error, { "computer.id": computer.id });
    return { usedUp: true, checkAt: new Date() };
  }
}

/**
 * Notes that the stretch that began at `runningSince` was just seen running, so an end noticed
 * only later is placed here rather than at the moment it was noticed. Never fails its caller.
 */
export async function recordComputerRunSeen(
  prisma: Pick<PrismaClient, "computerRun">,
  computer: { id: string; runningSince?: Date | null },
): Promise<void> {
  if (!computer.runningSince) return;
  try {
    await prisma.computerRun.updateMany({
      where: { computerId: computer.id, startedAt: computer.runningSince, endedAt: null },
      data: { lastSeenAt: new Date() },
    });
  } catch (error) {
    getLogger().error("computer.run_record_failed", error, {
      "computer.id": computer.id,
      transition: "seen",
    });
  }
}

/**
 * Closes the run of the stretch that began at `runningSince`, read before the stop. A restart
 * that lands before this write opens a run with a newer start, which stays open. An explicit
 * null means the stretch already ended. Deletion can close any orphaned runs. Never fails
 * the transition that calls it.
 */
export async function recordComputerRunEnd(
  prisma: PrismaClient,
  computer: { id: string; runningSince?: Date | null },
  reason: ComputerRunEnd,
  endedAt = new Date(),
): Promise<void> {
  if (computer.runningSince === null && reason !== "deleted") return;
  try {
    if (reason === "gone") {
      const runningSince = computer.runningSince ?? null;
      await prisma.$executeRaw`
        UPDATE "computer_runs"
        SET "endedAt" = COALESCE("lastSeenAt", ${endedAt}::timestamp(3)), "endReason" = ${reason}
        WHERE "computerId" = ${computer.id} AND "endedAt" IS NULL
          AND CASE WHEN ${runningSince}::timestamp(3) IS NULL
            THEN "startedAt" <= ${endedAt}::timestamp(3)
            ELSE "startedAt" = ${runningSince}::timestamp(3) END`;
      return await settleEndedRuns(prisma, computer.id);
    }
    await prisma.computerRun.updateMany({
      where: {
        computerId: computer.id,
        endedAt: null,
        startedAt: computer.runningSince ?? { lte: endedAt },
      },
      data: { endedAt, endReason: reason },
    });
    await settleEndedRuns(prisma, computer.id);
  } catch (error) {
    getLogger().error("computer.run_record_failed", error, {
      "computer.id": computer.id,
      transition: "end",
      reason,
    });
  }
}

/**
 * Repairs what the lifecycle did not record. Closes open runs whose computer row is gone, is no
 * longer running, or has begun a newer stretch, and opens the run of a running computer that
 * has none. Covers a crash or deploy between a provider call and its usage write, a failed
 * usage write, and paths that stop a computer without recording it.
 */
export async function reconcileComputerRuns(prisma: PrismaClient, now = new Date()): Promise<void> {
  const closed = await prisma.$queryRaw<
    Array<{ computerId: string; hourlyPriceMicros: bigint | null }>
  >`
    UPDATE "computer_runs" AS r
    SET "endedAt" = CASE
          WHEN c."id" IS NOT NULL THEN GREATEST(COALESCE(r."lastSeenAt", ${now}::timestamp(3)), r."startedAt")
          WHEN d."id" IS NOT NULL AND d."state" = 'active'
            THEN LEAST(${now}::timestamp(3), GREATEST(d."lastUsedAt" + interval '15 minutes', r."startedAt"))
          ELSE ${now}::timestamp(3)
        END,
        "endReason" = CASE
          WHEN c."id" IS NOT NULL THEN 'reconciled'
          WHEN d."id" IS NOT NULL AND d."state" = 'active' THEN 'idle'
          ELSE 'deleted'
        END
    FROM "computer_runs" AS o
    LEFT JOIN "computers" AS c ON c."id" = o."computerId"
    LEFT JOIN "dev_sandboxes" AS d ON d."id" = o."computerId"
    WHERE r."id" = o."id"
      AND o."endedAt" IS NULL
      AND (
        (c."id" IS NULL AND d."id" IS NULL)
        OR (
          c."id" IS NOT NULL AND (
            c."state" NOT IN ('running', 'booting', 'suspending')
            OR c."runningSince" IS DISTINCT FROM o."startedAt"
          )
        )
        OR (
          d."id" IS NOT NULL AND (
            d."state" <> 'active'
            OR d."runningSince" IS DISTINCT FROM o."startedAt"
            OR (
              d."lastUsedAt" + interval '15 minutes' <= ${now}::timestamp(3)
              AND NOT (d."activeOperations" > 0 AND d."busyUntil" > ${now}::timestamp(3))
            )
          )
        )
      )
    RETURNING r."computerId", r."hourlyPriceMicros"`;
  for (const computerId of new Set(
    closed.filter((run) => run.hourlyPriceMicros !== null).map((run) => run.computerId),
  ))
    await settleEndedRuns(prisma, computerId);
  // A booting computer may still carry the start of its previous stretch, so only rows that
  // finished starting count. The start is the one time it was seen; this pass reads only the row. Host computers are never recorded (see recordComputerRunStart).
  await prisma.$executeRaw`
    INSERT INTO "computer_runs" ("id", "computerId", "spaceId", "userId", "kind", "providerRef", "ownConnection", "startedAt", "lastSeenAt", "size")
    SELECT gen_random_uuid()::text, c."id", c."spaceId", c."userId", c."kind", c."providerRef", c."ownConnection", c."runningSince", c."runningSince",
      CASE WHEN c."runningSizeSince" = c."runningSince" THEN c."runningSize" END
    FROM "computers" AS c
    WHERE c."state" IN ('running', 'suspending')
      AND c."runningSince" IS NOT NULL
      AND c."kind" <> 'desktop'
      AND NOT EXISTS (
        SELECT 1 FROM "computer_runs" AS r
        WHERE r."computerId" = c."id" AND r."startedAt" = c."runningSince"
      )
    ON CONFLICT ("computerId", "startedAt") DO NOTHING`;
}
