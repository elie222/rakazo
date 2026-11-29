import { createHash } from "node:crypto";
import type { McpRoutineEvent, StoredRoutineWatchState } from "@rakazo/contracts";
import { StoredRoutineWatchStateSchema } from "@rakazo/contracts";
import { readJsonColumn } from "@rakazo/db";
import type { McpEventClient, McpEventRedactions } from "../mcp/events/event-client.js";
import { isMcpEventRetryable, McpEventRequestError } from "../mcp/events/event-client.js";
import type { RoutineWatchTarget } from "./routine-watch.js";
import { RoutineWatchError, RoutineWatchRetry } from "./routine-watch-errors.js";

export type RoutineMcpEvents = Pick<McpEventClient, "poll" | "stillAuthorized">;

export async function checkRoutineMcpWatch(
  client: RoutineMcpEvents | undefined,
  routine: RoutineWatchTarget,
  event: McpRoutineEvent | undefined,
  now: Date,
  redactions: McpEventRedactions = async () => [],
) {
  if (!client || !event) throw new RoutineWatchError("MCP events are unavailable.");
  const previous = storedMcpWatchState(routine);
  try {
    return mcpWatchOutcome(
      await client.poll(routine, event, previous?.mcp, redactions),
      previous,
      now,
    );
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

type Poll = Awaited<ReturnType<McpEventClient["poll"]>>;
export type RoutineMcpEventBatch = {
  events: Poll["events"];
  gap: boolean;
};

/** The cursor and recent event IDs commit with the run, so replay after an interrupted check is safe. */
export function mcpWatchOutcome(poll: Poll, previous: StoredRoutineWatchState | null, now: Date) {
  const sameRevision = previous?.mcp?.revision === poll.revision;
  const seen = new Set(sameRevision ? previous?.mcp?.seen : []);
  const events: Poll["events"] = [];
  for (const event of poll.events) {
    const id = createHash("sha256").update(event.eventId).digest("base64url");
    if (seen.has(id)) continue;
    seen.add(id);
    events.push(event);
  }
  const gap = poll.truncated || Boolean(previous?.mcp && !sameRevision);
  const changed = events.length > 0 || gap;
  const state: StoredRoutineWatchState = {
    checkedAt: now.toISOString(),
    outcome: changed ? "changed" : sameRevision ? "unchanged" : "baseline",
    fingerprint: null,
    detail: gap ? "Some MCP events may have been missed." : null,
    mcp: { revision: poll.revision, cursor: poll.cursor, seen: [...seen].slice(-256) },
  };
  return {
    changed,
    state,
    batch: { events, gap },
    delayMs: poll.nextPollMs,
  };
}
