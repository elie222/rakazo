import type { AgentHomeStore, JobPublisher, SandboxProvider } from "@rakazo/adapter-kit";
import type { AppTriggerService, MeetingCalendarService, MeetingService } from "@rakazo/adapters";
import {
  clearRunningSpaceBrowsers,
  deleteRetiredMemberComputers,
  expireComputerControl,
  revokeMemberBrowserSync,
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
 * reconciler and the departure's backup jobs for those computers catch up.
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
    appTriggers?: Pick<AppTriggerService, "disconnectTriggersForScope">;
  },
  actor: { spaceId: string; userId: string },
  departure: SpaceDeparture,
  departedUserId = actor.userId,
): Promise<void> {
  const appTriggers =
    deps.appTriggers &&
    bestEffort(
      "disconnect app triggers after Space departure",
      deps.appTriggers.disconnectTriggersForScope({
        spaceId: actor.spaceId,
        userId: departedUserId,
      }),
    );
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
  // A remaining member may have inherited owner permissions.
  await deps.events.publishSpaceChange?.(actor.spaceId, "capabilities");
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
  await deleteRetiredMemberComputers(deps, departure.memberComputers, {
    operationId: "space-departure",
    traceId: "space-departure",
    spaceId: actor.spaceId,
    userId: departedUserId,
    signal: new AbortController().signal,
  });
  await Promise.all(departure.continuationRunIds.map((runId) => wakeRun(deps.jobs, runId)));
  const browserSyncRevoked = await bestEffort(
    "revoke browser sync after Space departure",
    revokeMemberBrowserSync(deps.prisma, actor.spaceId, departedUserId),
  );
  if (browserSyncRevoked) {
    await bestEffort(
      "clear running browsers after Space departure",
      clearRunningSpaceBrowsers({ prisma: deps.prisma, sandbox: deps.sandbox }, actor.spaceId),
    );
    await deps.events.publishSpaceChange?.(actor.spaceId, "browserSync");
  }
  await Promise.all([calendar, meetings, appTriggers]);
}
