import { describe, expect, it } from "vitest";
import type { OutboxAttempt, OutboxScope } from "./outbox-coordinator.js";
import {
  createOutboxState,
  isOutboxClearPending,
  isOutboxDiskReadable,
  isOutboxRestored,
  reduceOutbox,
} from "./outbox-coordinator.js";

const SCOPE_A: OutboxScope = {
  apiBase: "https://api.example.test",
  spaceId: "space-a",
  userId: "user-a",
  cacheSession: "ns-a",
};

function makeAttempt(id: number, nonce: string, session = 0): OutboxAttempt {
  return {
    id,
    clientNonce: nonce,
    payload: { originThreadKey: "bot-1", reroutedToGroup: false },
    state: "queued",
    session,
    ...SCOPE_A,
  };
}

describe("outbox coordinator state machine", () => {
  it("tracks explicit restore states across unreadable disk and pending clear recovery", () => {
    let state = createOutboxState();
    expect(state.restore).toBe("idle");
    expect(isOutboxRestored(state)).toBe(false);
    expect(isOutboxDiskReadable(state)).toBe(true);

    // Failed restore marks disk unreadable while allowing in-memory sends.
    state = reduceOutbox(state, { type: "restore-failed" }).state;
    expect(state.restore).toBe("unreadable");
    expect(isOutboxRestored(state)).toBe(true);
    expect(isOutboxDiskReadable(state)).toBe(false);

    // A failed clear transitions to clear-pending (never reloads old disk entries).
    const cleared = reduceOutbox(state, { type: "clear", diskCleared: false });
    state = cleared.state;
    expect(state.restore).toBe("clear-pending");
    expect(state.session).toBe(1);
    expect(isOutboxRestored(state)).toBe(true);
    expect(isOutboxClearPending(state)).toBe(true);
    expect(isOutboxDiskReadable(state)).toBe(true);

    // Once the pending clear finishes, storage becomes ready.
    state = reduceOutbox(state, { type: "pending-clear-succeeded" }).state;
    expect(state.restore).toBe("ready");
    expect(isOutboxClearPending(state)).toBe(false);
  });

  it("coalesces drain requests and pauses cleanly on rate limit", () => {
    let state = reduceOutbox(createOutboxState(), {
      type: "restore-succeeded",
      loaded: [makeAttempt(1, "nonce-1")],
    }).state;

    const first = reduceOutbox(state, { type: "request-drain", force: false });
    state = first.state;
    expect(state.drain).toEqual({ status: "draining", nextForce: null });
    expect(first.effects).toEqual([{ type: "start-drain", force: false }]);

    // Concurrent forced drain coalesces onto the active drain.
    const coalesced = reduceOutbox(state, { type: "request-drain", force: true });
    state = coalesced.state;
    expect(state.drain).toEqual({ status: "draining", nextForce: true });
    expect(coalesced.effects).toEqual([]);

    // Dispatch then hit 429 rate limit: carries coalesced force into rate-limited state.
    state = reduceOutbox(state, {
      type: "dispatch-next",
      scope: SCOPE_A,
      serverReachable: true,
      allowUnreachable: false,
      hasMemoryOnly: false,
    }).state;
    const rateLimited = reduceOutbox(state, {
      type: "dispatch-failed",
      attemptId: 1,
      currentScope: SCOPE_A,
      dispatchedScope: SCOPE_A,
      outcome: "queue",
      rateLimitDelayMs: 2_000,
      errorText: "Too many requests",
      imageConfirmation: false,
    });
    state = rateLimited.state;
    expect(state.drain).toEqual({ status: "rate-limited", force: true });
    expect(rateLimited.effects).toContainEqual({ type: "schedule-rate-limit", delayMs: 2_000 });
    expect(rateLimited.effects).toContainEqual({ type: "stop-drain-pass" });

    // Elapsed timer resumes drain with the preserved force flag.
    const resumed = reduceOutbox(state, { type: "rate-limit-elapsed" });
    expect(resumed.state.drain).toEqual({ status: "draining", nextForce: null });
    expect(resumed.effects).toEqual([{ type: "start-drain", force: true }]);
  });
});
