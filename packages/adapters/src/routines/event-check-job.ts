import type { JobPublisher, NormalizedAppTriggerEvent } from "@rakazo/adapter-kit";
import { routineEventCheckJob, routineEventCheckJobKey } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { SpaceEventSender, StoredSpaceEvent } from "../events/space-events.js";
import type { ChannelMessage } from "../messaging/channel-message.js";
import { sealJobText } from "../runs/wakeups/job-text.js";
import { eventCheckBudgetMs } from "./routine-event-check.js";

/** Events as their backup job keeps them, to be repeated under their own keys. */
export type StoredEvents =
  | { kind: "space_event"; sender: SpaceEventSender; events: StoredSpaceEvent[] }
  | { kind: "app_trigger"; events: NormalizedAppTriggerEvent[] }
  | { kind: "channel_message"; message: ChannelMessage };

/** Past the checks' own time, so the backup never races a process still at work on them. */
const CHECK_JOB_MARGIN_MS = 60_000;

/**
 * Does the work for events that need a check, without keeping their sender waiting for it: a sealed
 * backup job is recorded first, the work runs right here after the return, and the job goes once it
 * is done. After a stopped process or a failure the job repeats the events.
 */
export async function checkInBackground(
  deps: { prisma: PrismaClient; jobs: Pick<JobPublisher, "enqueue" | "cancel"> },
  {
    owner: { spaceId, userId },
    key,
    stored,
    checks,
  }: {
    owner: { spaceId: string; userId: string };
    key: string;
    stored: StoredEvents;
    /** How many events are checked. */
    checks?: number;
  },
  work: () => Promise<unknown>,
): Promise<void> {
  const place = { key: routineEventCheckJobKey(key), owner: userId };
  const text = await sealJobText(deps.prisma, spaceId, place, JSON.stringify(stored));
  const job = (dueAt: number) =>
    routineEventCheckJob({ spaceId, userId, key, text }, new Date(dueAt));
  await deps.jobs.enqueue(job(Date.now() + eventCheckBudgetMs(checks) + CHECK_JOB_MARGIN_MS));
  void bestEffort(
    "start routines for checked events",
    work().then(
      () => deps.jobs.cancel(place.key),
      async (error: unknown) => {
        await deps.jobs.enqueue(job(Date.now()));
        throw error;
      },
    ),
  );
}
