import { describe, expect, it } from "vitest";
import type { OutboxAttempt, OutboxScope } from "./outbox-coordinator.js";
import {
  createOutboxState,
  isOutboxClearPending,
  isOutboxDiskReadable,
  isOutboxRestored,
  reduceOutbox,
} from "./outbox-coordinator.js";
import { unmatchedSends } from "./send-state.js";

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

  it("requeues a stale receipt instead of settling when scope changes in flight (remove-receipt-scope-guard trace)", () => {
    let state = reduceOutbox(createOutboxState(), {
      type: "restore-succeeded",
      loaded: [makeAttempt(1, "nonce-1")],
    }).state;
    state = reduceOutbox(state, { type: "screen-mounted", threadKey: "bot-1" }).state;

    const dispatched = reduceOutbox(state, {
      type: "dispatch-next",
      scope: SCOPE_A,
      serverReachable: true,
      allowUnreachable: false,
      hasMemoryOnly: false,
    });
    state = dispatched.state;
    expect(state.attempts[0]!.state).toBe("pending");

    // Session refreshes with a new scope object while the RPC is in flight.
    const nextScope: OutboxScope = { ...SCOPE_A };
    const settled = reduceOutbox(state, {
      type: "dispatch-accepted",
      attemptId: 1,
      seq: 1,
      currentScope: nextScope,
      dispatchedScope: SCOPE_A,
    });
    state = settled.state;
    expect(state.attempts[0]!.state).toBe("queued");
    expect(state.attempts[0]!.acceptedSeq).toBeUndefined();
    expect(settled.effects).not.toContainEqual(expect.objectContaining({ type: "delivered" }));
  });

  it("keeps a second identical pending send visible after the first echo retires the first send (drop-after-seq-floor trace)", () => {
    let state = reduceOutbox(createOutboxState(), {
      type: "restore-succeeded",
      loaded: [],
    }).state;
    state = reduceOutbox(state, { type: "screen-mounted", threadKey: "bot-1" }).state;
    state = reduceOutbox(state, {
      type: "confirm-echoes",
      threadKey: "bot-1",
      seqs: [],
    }).state;
    state = reduceOutbox(state, {
      type: "enqueue",
      attempt: makeAttempt(1, "nonce-1"),
      scope: SCOPE_A,
      force: false,
    }).state;
    state = reduceOutbox(state, {
      type: "enqueue",
      attempt: makeAttempt(2, "nonce-2"),
      scope: SCOPE_A,
      force: false,
    }).state;

    // Message 1 dispatches, is accepted at seq 1, and its echo retires it.
    state = reduceOutbox(state, {
      type: "dispatch-next",
      scope: SCOPE_A,
      serverReachable: true,
      allowUnreachable: false,
      hasMemoryOnly: false,
    }).state;
    state = reduceOutbox(state, {
      type: "dispatch-accepted",
      attemptId: 1,
      seq: 1,
      currentScope: SCOPE_A,
      dispatchedScope: SCOPE_A,
    }).state;
    state = reduceOutbox(state, {
      type: "confirm-echoes",
      threadKey: "bot-1",
      seqs: [1],
    }).state;
    expect(state.attempts.map((a) => a.clientNonce)).toEqual(["nonce-2"]);
    expect(state.attempts[0]!.afterSeq).toBe(1);

    // Message 2 dispatches with identical text; echo seq 1 must NOT hide message 2.
    state = reduceOutbox(state, {
      type: "dispatch-next",
      scope: SCOPE_A,
      serverReachable: true,
      allowUnreachable: false,
      hasMemoryOnly: false,
    }).state;
    expect(state.attempts[0]!.state).toBe("pending");
    expect(state.attempts[0]!.afterSeq).toBe(1);

    const visible = unmatchedSends(
      [
        {
          id: "durable-1",
          role: "user",
          seq: 1,
          blocks: [{ kind: "text", text: "hi" }],
        },
      ],
      state.attempts,
      undefined,
      () => "hi",
    );
    expect(visible).toHaveLength(1);
    expect(visible[0]!.clientNonce).toBe("nonce-2");
  });
});
