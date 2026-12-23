import type { AgentHomeStore, JobPublisher, SandboxProvider } from "@rakazo/adapter-kit";
import { deadlineSignal, withAbort } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { sleepComputerIfIdle } from "./computer-idle.js";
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
      // A suspend claim abandoned by an earlier process may still have its computer up.
      state: { in: ["running", "suspending"] },
      providerRef: { not: null },
      maintenanceId: null,
      kind: { notIn: sandboxKindsWhere((capabilities) => capabilities.runsOnUserMachine) },
    },
    select: { id: true },
  });
  const deadline = deadlineSignal(timeoutMs);
  const stops = computers.map(({ id }) =>
    bestEffort(`save and stop computer ${id}`, sleepComputerIfIdle(deps, id, "shutdown")),
  );
  await bestEffort("stop running computers", withAbort(Promise.all(stops), deadline), deadline);
  if (deadline.aborted) getLogger().warn("computer.shutdown_timed_out", { timeoutMs });
}
