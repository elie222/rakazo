import type { AgentHomeStore, JobPublisher, SandboxProvider } from "@rakazo/adapter-kit";
import { memberComputerCleanupJob, memberComputerCleanupJobKey } from "@rakazo/adapter-kit";
import type { MeetingCalendarService, MeetingService } from "@rakazo/adapters";
import {
  deleteDepartedMemberComputers,
  expireComputerControl,
  stopCancelledGroupRuns,
  wakeRun,
} from "@rakazo/adapters";
import type { PrismaClient, SpaceDeparture, ThreadEvents } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";

/**
 * After someone leaves a Space, is removed, or deletes their account: tell clients their runs
 * were cancelled, stop those runs' work, release the screens they held, delete their own
 * computers with private bots, and start the follow-ups that waited behind them. The departure
 * is committed, so each failure is logged rather than reported; expired leases, the job
 * reconciler and the departure's backup job for those computers catch up.
 */
export async function afterSpaceDeparture(
  deps: {
    prisma: PrismaClient;
    sandbox: SandboxProvider;
    home: AgentHomeStore;
    dataDir?: string;
    jobs: JobPublisher;
    events: ThreadEvents;
    meetings?: Pick<MeetingService, "stopForDepartedMember">;
    meetingCalendar?: Pick<MeetingCalendarService, "disconnectOwner">;
  },
  actor: { spaceId: string; userId: string },
  departure: SpaceDeparture,
  departedUserId = actor.userId,
): Promise<void> {
  const calendar =
    deps.meetingCalendar &&
    bestEffort(
      "disconnect meeting calendar after Space departure",
      deps.meetingCalendar.disconnectOwner({ spaceId: actor.spaceId, userId: departedUserId }),
    );
  const meetings =
    deps.meetings &&
    bestEffort(
      "stop meetings after Space departure",
      deps.meetings.stopForDepartedMember({ spaceId: actor.spaceId, userId: departedUserId }),
    );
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
  await deleteDepartedComputers(deps, actor.spaceId, departedUserId, departure.memberComputerIds);
  await Promise.all(departure.continuationRunIds.map((runId) => wakeRun(deps.jobs, runId)));
  await Promise.all([calendar, meetings]);
}

/**
 * Deletes the departed member's own computers now. Success removes the backup job their
 * departure recorded; a failure brings it forward, so the queue retries with its backoff.
 */
async function deleteDepartedComputers(
  deps: Parameters<typeof deleteDepartedMemberComputers>[0] & {
    jobs: Pick<JobPublisher, "cancel" | "enqueue">;
  },
  spaceId: string,
  userId: string,
  computerIds: string[],
): Promise<void> {
  if (computerIds.length === 0) return;
  try {
    await deleteDepartedMemberComputers(
      deps,
      { spaceId, computerIds },
      {
        operationId: "space-departure",
        traceId: "space-departure",
        spaceId,
        userId,
        signal: new AbortController().signal,
      },
    );
    await deps.jobs.cancel(memberComputerCleanupJobKey(spaceId, userId));
  } catch (error) {
    getLogger().error("space departure member computers", error);
    await bestEffort(
      "retry a departed member's computer cleanup",
      deps.jobs.enqueue(memberComputerCleanupJob({ spaceId, userId, computerIds })),
    );
  }
}
