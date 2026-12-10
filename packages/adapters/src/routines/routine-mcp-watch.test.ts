import { expect, it } from "vitest";
import { MAX_EVENTS_PER_POLL } from "../mcp/events/event-protocol.js";
import { mcpWatchOutcome, PUSHED_RUN_GAP_MS, webhookOutcome } from "./routine-mcp-watch.js";
import { routineMcpEventNote } from "./routine-watch.prompt.js";

const now = new Date("2026-11-29T09:00:00Z");
const empty = {
  revision: 1,
  cursor: "current",
  truncated: false,
  nextPollMs: 0,
  events: [],
};
const event = { eventId: "one", timestamp: now.toISOString(), data: '{"result":"passed"}' };

it("bootstraps without a run and suppresses replayed IDs when the opaque cursor advances", () => {
  const initial = mcpWatchOutcome(empty, null, now);
  const delivered = mcpWatchOutcome(
    { ...empty, cursor: "next", events: [event] },
    initial.state,
    now,
  );
  const replayed = mcpWatchOutcome(
    { ...empty, cursor: null, events: [event] },
    delivered.state,
    now,
  );

  expect(initial).toMatchObject({ changed: false, state: { outcome: "baseline" } });
  expect(delivered).toMatchObject({ changed: true, batch: { events: [event] } });
  expect(replayed).toMatchObject({ changed: false, state: { mcp: { cursor: null } } });
});

it("runs with a gap notice when the server advances past events during reconnect", () => {
  const initial = mcpWatchOutcome(empty, null, now);
  const resumed = mcpWatchOutcome(
    { ...empty, cursor: "reset", truncated: true },
    initial.state,
    now,
  );

  expect(resumed.changed).toBe(true);
  expect(routineMcpEventNote(resumed.batch)).toContain("Some events may have been missed");
});

it("starts only on events that pass the condition, moving its cursor past the rest", () => {
  const initial = mcpWatchOutcome(empty, null, now);
  const failed = { ...event, eventId: "two", data: '{"result":"failed"}' };
  const filter = { where: { result: ["failed"] } };
  const quiet = mcpWatchOutcome(
    { ...empty, cursor: "next", events: [event] },
    initial.state,
    now,
    filter,
  );
  expect(quiet).toMatchObject({
    changed: false,
    state: {
      outcome: "unchanged",
      detail: "No new event matched the condition.",
      mcp: { cursor: "next" },
    },
  });
  const matched = mcpWatchOutcome(
    { ...empty, cursor: "after", events: [event, failed] },
    quiet.state,
    now,
    filter,
  );
  expect(matched).toMatchObject({ changed: true, batch: { events: [failed] } });
});

it("records a delivery gap without running when there is no confirmed match", () => {
  const initial = mcpWatchOutcome(empty, null, now);
  const filter = { where: { result: ["failed"] } };
  const result = mcpWatchOutcome(
    { ...empty, cursor: "next", truncated: true, events: [event] },
    initial.state,
    now,
    filter,
  );
  expect(result).toMatchObject({
    changed: false,
    state: { outcome: "unchanged", mcp: { cursor: "next" } },
  });
});

it("runs pushed deliveries at once, skips seen ones, and schedules the renewal when none wait", () => {
  const initial = mcpWatchOutcome(empty, null, now);
  const renewAt = new Date(now.getTime() + 60 * 60_000);
  const webhook = { revision: 1, renewAt };
  const pending = [{ id: "d1", eventHash: "hash-1", timestamp: now.toISOString(), data: "{}" }];
  const first = webhookOutcome(pending, webhook, initial.state, now);
  expect(first).toMatchObject({
    changed: true,
    instant: true,
    consume: ["d1"],
    delayMs: 60 * 60_000,
    state: { delivery: "webhook" },
  });
  const again = webhookOutcome([{ ...pending[0]!, id: "d2" }], webhook, first.state, now);
  expect(again).toMatchObject({ changed: false, consume: ["d2"] });
});

it("reads a burst together: the next pushed run waits out the gap after this one", () => {
  const initial = mcpWatchOutcome(empty, null, now);
  const webhook = { revision: 1, renewAt: new Date(now.getTime() + 60 * 60_000) };
  const pending = Array.from({ length: MAX_EVENTS_PER_POLL + 1 }, (_, index) => ({
    id: `d${index}`,
    eventHash: `hash-${index}`,
    timestamp: now.toISOString(),
    data: "{}",
  }));
  const result = webhookOutcome(pending, webhook, initial.state, now);
  expect(result).toMatchObject({ changed: true, delayMs: PUSHED_RUN_GAP_MS });
  expect(result.consume).toHaveLength(MAX_EVENTS_PER_POLL);
});
