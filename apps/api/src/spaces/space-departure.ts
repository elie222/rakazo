import type { JobPublisher, SandboxProvider } from "@autobots/adapter-kit";
import { expireComputerControl, stopCancelledGroupRuns, wakeRun } from "@autobots/adapters";
import type { PrismaClient, SpaceDeparture, ThreadEvents } from "@autobots/db";
import { getLogger } from "@autobots/logging";

/**
 * After someone leaves a Space, is removed, or deletes their account: tell clients their runs
 * were cancelled, stop those runs' work, release the screens they held, and start the follow-ups
 * that waited behind them. The departure is committed, so each failure is logged rather than
 * reported; expired leases and the job reconciler catch up.
 */
export async function afterSpaceDeparture(
  deps: {
    prisma: PrismaClient;
    sandbox: SandboxProvider;
    jobs: JobPublisher;
    events: ThreadEvents;
  },
  actor: { spaceId: string; userId: string },
  departure: SpaceDeparture,
  _departedUserId = actor.userId,
): Promise<void> {
  await Promise.all(departure.events.map(({ threadId, seq }) => deps.events.notify(threadId, seq)));
  // Their routines pass to the owner, paused.
  await deps.events.publishSpaceChange?.(actor.spaceId, "routines");
  await stopCancelledGroupRuns(deps, actor, departure).catch((error) => {
    getLogger().error("space departure run teardown", error);
  });
  await Promise.all(
    departure.heldControls.map(({ computerId, leaseId }) =>
      expireComputerControl(deps, computerId, leaseId).catch((error) => {
        getLogger().error("space departure control release", error);
      }),
    ),
  );
  await Promise.all(departure.continuationRunIds.map((runId) => wakeRun(deps.jobs, runId)));
}
