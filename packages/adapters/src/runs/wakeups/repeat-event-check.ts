import type { BackgroundJobPayloads } from "@rakazo/adapter-kit";
import { routineEventCheckJobKey } from "@rakazo/adapter-kit";
import { SpaceDeletionInProgressError } from "@rakazo/db";
import { repeatSpaceEvents } from "../../events/space-events.js";
import { deliverChannelMessage } from "../../messaging/channel-message.js";
import type { StoredEvents } from "../../routines/event-check-job.js";
import { startAppEventRoutines } from "../../triggers/app-events.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { openJobText } from "./job-text.js";

type RepeatDeps = Pick<ExecutorDeps, "prisma" | "jobs" | "events" | "eventJudge">;

/** The backup for events a stopped process left unchecked; what already started starts no second time. */
export async function repeatEventCheck(
  deps: RepeatDeps,
  { spaceId, userId, key, text }: BackgroundJobPayloads["routine_event.check"],
): Promise<void> {
  // A deleted Space took the key of its events with it.
  if (!(await deps.prisma.space.count({ where: { id: spaceId } }))) return;
  const place = { key: routineEventCheckJobKey(key), owner: userId };
  const stored = JSON.parse(await openJobText(deps.prisma, spaceId, place, text)) as StoredEvents;
  try {
    if (stored.kind === "space_event") await repeatSpaceEvents(deps, stored.sender, stored.events);
    else if (stored.kind === "app_trigger") await startAppEventRoutines(deps, stored.events);
    else await deliverChannelMessage(deps, stored.message);
  } catch (error) {
    // A Space being deleted takes no events, now or on another try.
    if (!(error instanceof SpaceDeletionInProgressError)) throw error;
  }
}
