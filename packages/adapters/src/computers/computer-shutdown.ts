import type { AgentHomeStore, JobPublisher, SandboxProvider } from "@rakazo/adapter-kit";
import { deadlineSignal, pollUntil, withAbort } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { ABANDONED_SUSPEND_CLAIM_MS, sleepComputerIfIdle } from "./computer-idle.js";
import { sandboxKindsWhere } from "./sandbox/sandbox-kind-capabilities.js";

/**
 * One limit for all of them. Most saves take seconds, but a workspace over a gigabyte can take
 * well over a minute, and it is exactly the computer that should not be left running.
 */
const COMPUTER_SHUTDOWN_TIMEOUT_MS = 3 * 60_000;

/**
 * Saves and stops every bot computer this deployment runs, in parallel. One that cannot be saved
 * stays up, since stopping it could lose its files, and so does one the time limit cuts off; the
 * next worker takes both over.
 */
export async function stopRunningComputers(
  deps: {
    prisma: PrismaClient;
    sandbox: SandboxProvider;
    home: AgentHomeStore;
    jobs: JobPublisher;
    events: ThreadEvents;
  },
  timeoutMs = COMPUTER_SHUTDOWN_TIMEOUT_MS,
): Promise<void> {
  const computers = await deps.prisma.computer.findMany({
    where: {
      // An idle save already under way, or one an earlier process left with its computer up.
      state: { in: ["running", "suspending"] },
      providerRef: { not: null },
      maintenanceId: null,
      kind: { notIn: sandboxKindsWhere((capabilities) => capabilities.runsOnUserMachine) },
    },
    select: { id: true },
  });
  const deadline = deadlineSignal(timeoutMs);
  const saveAndStop = async (id: string) => {
    // A second save must not start beside one under way, which stops the computer itself.
    await pollUntil(
      async () =>
        !(await deps.prisma.computer.findFirst({
          where: {
            id,
            state: "suspending",
            updatedAt: { gt: new Date(Date.now() - ABANDONED_SUSPEND_CLAIM_MS) },
          },
          select: { id: true },
        })),
      { intervalMs: 250, timeoutMs, signal: deadline, waitingFor: "the save under way" },
    );
    await sleepComputerIfIdle(deps, id, "shutdown");
  };
  const stops = computers.map(({ id }) =>
    bestEffort(`save and stop computer ${id}`, saveAndStop(id)),
  );
  await bestEffort("stop running computers", withAbort(Promise.all(stops), deadline), deadline);
  if (deadline.aborted) getLogger().warn("computer.shutdown_timed_out", { timeoutMs });
}
