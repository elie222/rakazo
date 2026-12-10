import type {
  McpRoutineEvent,
  RoutineEventFilter,
  StoredRoutineWatchState,
} from "@rakazo/contracts";
import { StoredRoutineWatchStateSchema } from "@rakazo/contracts";
import type { RoutineEvent } from "@rakazo/core";
import { eventPassesFilter, jsonEventField } from "@rakazo/core";
import { readJsonColumn } from "@rakazo/db";
import type { McpEventClient, McpWatchCheck } from "../mcp/events/event-client.js";
import {
  isMcpEventRetryable,
  McpEventRequestError,
  mcpEventHash,
} from "../mcp/events/event-client.js";
import { MAX_EVENTS_PER_POLL } from "../mcp/events/event-protocol.js";
import type { RoutineWatchTarget } from "./routine-watch.js";
import { RoutineWatchError, RoutineWatchRetry } from "./routine-watch-errors.js";

/**
 * Pushed events start a run at once, but no sooner than this after the routine's last run, so a
 * burst becomes one run that reads the events together instead of a run per event.
 */
export const PUSHED_RUN_GAP_MS = 60_000;

export type RoutineMcpEvents = Pick<McpEventClient, "poll" | "stillAuthorized"> &
  Partial<Pick<McpEventClient, "watch" | "pendingDeliveries">>;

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
    const check: McpWatchCheck = client.watch
      ? await client.watch(routine, event, previous?.mcp, now)
      : { mode: "poll", poll: await client.poll(routine, event, previous?.mcp) };
    if (check.mode === "webhook" && client.pendingDeliveries) {
      return webhookOutcome(
        await client.pendingDeliveries(routine.id, MAX_EVENTS_PER_POLL + 1),
        check,
        previous,
        now,
        filter,
      );
    }
    if (check.mode === "webhook") throw new RoutineWatchError("MCP events are unavailable.");
    return mcpWatchOutcome(check.poll, previous, now, filter);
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

type Poll = Omit<Awaited<ReturnType<McpEventClient["poll"]>>, "events"> & {
  events: Array<Awaited<ReturnType<McpEventClient["poll"]>>["events"][number] & { hash?: string }>;
};
type Pending = Awaited<ReturnType<McpEventClient["pendingDeliveries"]>>;

/**
 * A pushed watch's check: the events its subscription received, read like a poll's batch. The
 * next check is the renewal, or at once while more events wait. The deliveries read are deleted
 * with the run, or with the state when none starts one, so each is read once.
 */
export function webhookOutcome(
  pending: Pending,
  webhook: { revision: number; renewAt: Date },
  previous: StoredRoutineWatchState | null,
  now: Date,
  filter?: RoutineEventFilter,
) {
  const read = pending.slice(0, MAX_EVENTS_PER_POLL);
  const outcome = mcpWatchOutcome(
    {
      revision: webhook.revision,
      cursor: null,
      truncated: false,
      nextPollMs: Math.max(0, webhook.renewAt.getTime() - now.getTime()),
      events: read.map(({ eventHash, timestamp, data }) => ({
        eventId: "",
        hash: eventHash,
        timestamp,
        data,
      })),
    },
    previous,
    now,
    filter,
  );
  // More events wait: read them next, after the gap when this check starts a run.
  const delayMs =
    pending.length > read.length ? (outcome.changed ? PUSHED_RUN_GAP_MS : 0) : outcome.delayMs;
  return {
    ...outcome,
    delayMs,
    state: { ...outcome.state, delivery: "webhook" as const },
    instant: true,
    consume: read.map(({ id }) => id),
  };
}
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
    const id = event.hash ?? mcpEventHash(event.eventId);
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
