import type {
  BackgroundJobAttempt,
  JobPublisher,
  SandboxProvider,
  UnreferencedMachine,
  UnreferencedMachineRecords,
} from "@rakazo/adapter-kit";
import { machineCleanupJob, machineCleanupJobKey } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { hasLiveForeignRunLease, isAbandonedLifecycleClaim } from "./computer-execution-lease.js";

/** One try's provider budget; the queue's backoff spaces the tries. */
const ATTEMPT_MS = 30_000;
const STARTING = "A start that may keep this machine is still in progress";

/** Keeps each record as its keyed cleanup job, whose payload is the record. */
export function machineCleanupRecords(
  jobs: Pick<JobPublisher, "enqueue" | "cancel">,
): UnreferencedMachineRecords {
  return {
    record: (machine, deleteAt) => jobs.enqueue(machineCleanupJob(machine, deleteAt)),
    clear: (machine) => jobs.cancel(machineCleanupJobKey(machine.provider, machine.machineId)),
  };
}

/**
 * The cleanup job, which runs only for a record nothing removed: a start that stores the machine
 * removes its record in that write. It finishes once the machine is gone or a stored computer
 * points at it, and rejects otherwise so the queue tries again; the last try to fail reports the
 * machine.
 */
export async function retryMachineCleanup(
  deps: { prisma: PrismaClient; sandbox: SandboxProvider },
  machine: UnreferencedMachine,
  attempt?: BackgroundJobAttempt,
): Promise<void> {
  try {
    await deleteUnlessKept(deps, machine);
  } catch (error) {
    if (attempt && attempt.number >= attempt.max)
      getLogger().error("sandbox.cleanup_exhausted", error, {
        provider: machine.provider,
        machineId: machine.machineId,
      });
    throw error;
  }
}

async function deleteUnlessKept(
  deps: { prisma: PrismaClient; sandbox: SandboxProvider },
  machine: UnreferencedMachine,
): Promise<void> {
  const { provider, machineId, homeKey } = machine;
  // Some providers use the durable create key as their machine ID.
  // A delayed job must fence a pending reservation before deleting by key.
  const [holders, devHolder] = await runAsSystem(
    "check whether a computer or dev sandbox keeps a provider machine",
    () =>
      Promise.all([
        deps.prisma.computer.findMany({
          where: {
            OR: [
              { kind: provider, providerRef: machineId },
              ...(homeKey
                ? [
                    { homeKey, state: "booting" },
                    { homeKey, pendingCreateKey: machineId },
                  ]
                : []),
            ],
          },
          select: {
            id: true,
            userId: true,
            scope: true,
            memberBotId: true,
            state: true,
            pendingCreateKey: true,
            providerRef: true,
            updatedAt: true,
          },
        }),
        deps.prisma.devSandbox?.findFirst({
          where: { kind: provider, providerRef: machineId, state: { not: "deleted" } },
          select: { id: true },
        }) ?? null,
      ]),
  );
  if (devHolder) return;
  const pending = holders.find((holder) => holder.pendingCreateKey === machineId);
  if (pending && !holders.some((holder) => holder.providerRef === machineId)) {
    await runAsSystem("retire an unclaimed allocation before cleanup", async () => {
      // Reset and Recover fence their writes on updatedAt until the claim is released.
      if (pending.state === "suspending") throw new Error(STARTING);
      const booting = pending.state === "booting";
      if (
        booting &&
        (!isAbandonedLifecycleClaim(pending.updatedAt) ||
          (await hasLiveForeignRunLease(deps.prisma, pending)))
      )
        throw new Error(STARTING);
      const retired = await deps.prisma.computer.updateMany({
        where: {
          id: pending.id,
          maintenanceId: null,
          pendingCreateKey: machineId,
          state: pending.state,
          updatedAt: pending.updatedAt,
          executionLeases: { none: { expiresAt: { gt: new Date() } } },
        },
        data: {
          pendingCreateKey: null,
          pendingCreateTemplate: null,
          ...(booting ? { state: "error" } : {}),
        },
      });
      if (retired.count !== 1) throw new Error(STARTING);
    });
  } else {
    if (holders.some((holder) => holder.state === "booting")) throw new Error(STARTING);
    if (holders.length > 0) return;
  }

  if (!deps.sandbox.deleteMachine)
    throw new Error("This computer provider cannot delete a machine by its id");
  await deps.sandbox.deleteMachine(machine, AbortSignal.timeout(ATTEMPT_MS));
}
