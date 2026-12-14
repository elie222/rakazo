import { createHash } from "node:crypto";
import type {
  McpRoutineEvent,
  RoutineEventFilter,
  StoredRoutineWatchState,
} from "@autobots/contracts";
import { StoredRoutineWatchStateSchema } from "@autobots/contracts";
import type { RoutineEvent } from "@autobots/core";
import { eventPassesFilter, jsonEventField } from "@autobots/core";
import { readJsonColumn } from "@autobots/db";
import type { McpEventClient } from "../mcp/events/event-client.js";
import { isMcpEventRetryable, McpEventRequestError } from "../mcp/events/event-client.js";
import type { RoutineWatchTarget } from "./routine-watch.js";
import { RoutineWatchError, RoutineWatchRetry } from "./routine-watch-errors.js";

export type RoutineMcpEvents = Pick<McpEventClient, "poll" | "stillAuthorized">;

export async function checkRoutineMcpWatch(
  client: RoutineMcpEvents | undefined,
  routine: RoutineWatchTarget,
  event: McpRoutineEvent | undefined,
  now: Date,
  filter?: RoutineEventFilter,
) {
  if (!client || !event) throw new RoutineWatchError("MCP events are unavailable.");
  const previous = storedMcpWatchState(routine);
  try {
    return mcpWatchOutcome(await client.poll(routine, event, previous?.mcp), previous, now, filter);
  } catch (error) {
    if (isMcpEventRetryable(error)) {
      throw new RoutineWatchRetry(
        error instanceof McpEventRequestError ? error.message : "Could not check for MCP events.",
      );
    }
    if (error instanceof McpEventRequestError) throw new RoutineWatchError(error.message);
    throw error;
  }
}

export function storedMcpWatchState(routine: { id: string; watchState: unknown }) {
  return readJsonColumn(
    StoredRoutineWatchStateSchema.nullable(),
    routine.watchState,
    { table: "routines", column: "watchState", id: routine.id },
    "reject",
  );
}

/** What a check records when events came but none the condition asks for. */
const NO_MATCHING_EVENT = "No new event matched the condition.";

/** An event's payload as a condition reads it: its fields when it is a JSON object. */
function mcpRoutineEvent(data: string): RoutineEvent {
  try {
    const value: unknown = JSON.parse(data);
    return { text: data, field: (name) => jsonEventField(value, name) };
  } catch {
    return { text: data };
  }
}

type Poll = Awaited<ReturnType<McpEventClient["poll"]>>;
export type RoutineMcpEventBatch = {
  events: Poll["events"];
  gap: boolean;
};

/**
 * The cursor and recent event IDs commit with the run, so replay after an interrupted check is safe.
 * With a condition, only events that pass it start the run; the rest are still marked seen and the
 * cursor moves past them.
 */
export function mcpWatchOutcome(
  poll: Poll,
  previous: StoredRoutineWatchState | null,
  now: Date,
  filter?: RoutineEventFilter,
) {
  const sameRevision = previous?.mcp?.revision === poll.revision;
  const seen = new Set(sameRevision ? previous?.mcp?.seen : []);
  const events: Poll["events"] = [];
  let skipped = 0;
  for (const event of poll.events) {
    const id = createHash("sha256").update(event.eventId).digest("base64url");
    if (seen.has(id)) continue;
    seen.add(id);
    if (!filter || eventPassesFilter(filter, mcpRoutineEvent(event.data))) events.push(event);
    else skipped++;
  }
  const gap = poll.truncated || Boolean(previous?.mcp && !sameRevision);
  const changed = events.length > 0 || (!filter && gap);
  const state: StoredRoutineWatchState = {
    checkedAt: now.toISOString(),
    outcome: changed ? "changed" : sameRevision || gap || skipped ? "unchanged" : "baseline",
    fingerprint: null,
    detail: gap
      ? "Some MCP events may have been missed."
      : skipped && !changed
        ? NO_MATCHING_EVENT
        : null,
    mcp: { revision: poll.revision, cursor: poll.cursor, seen: [...seen].slice(-256) },
  };
  return {
    changed,
    state,
    batch: { events, gap },
    delayMs: poll.nextPollMs,
  };
}
