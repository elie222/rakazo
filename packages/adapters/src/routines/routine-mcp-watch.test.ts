import { expect, it } from "vitest";
import { mcpWatchOutcome } from "./routine-mcp-watch.js";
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
