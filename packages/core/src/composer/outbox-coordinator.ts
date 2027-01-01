import { isModelRequiredSendError } from "../runs/run-error.js";
import type { SendState } from "./send-state.js";
import { sendAfterSeq, transitionSend } from "./send-state.js";

export type OutboxScope = {
  apiBase: string;
  spaceId: string | null;
  userId: string;
  cacheSession: string;
};

type OutboxAttemptPayload = {
  originThreadKey: string;
  expectedThreadId?: string;
  reroutedToGroup: boolean;
};

export type OutboxAttempt = SendState & {
  id: number;
  clientNonce: string;
  payload: OutboxAttemptPayload;
  afterSeq?: number;
  apiBase: string;
  spaceId: string | null;
  userId: string;
  cacheSession: string;
  session: number;
  error?: string;
  retry?: number;
  imageConfirmation?: boolean;
};

type OutboxRestoreState = "idle" | "ready" | "unreadable" | "clear-pending";

type OutboxDrainState =
  | { status: "idle" }
  | { status: "draining"; nextForce: boolean | null }
  | { status: "rate-limited"; force: boolean };

export type OutboxState<T extends OutboxAttempt = OutboxAttempt> = {
  restore: OutboxRestoreState;
  drain: OutboxDrainState;
  session: number;
  attempts: readonly T[];
  echoes: ReadonlyMap<string, ReadonlySet<number>>;
  screens: ReadonlyMap<string, number>;
};

export type OutboxEvent<T extends OutboxAttempt = OutboxAttempt> =
  | { type: "restore-succeeded"; loaded: readonly T[] }
  | { type: "restore-failed" }
  | { type: "clear"; diskCleared: boolean }
  | { type: "pending-clear-succeeded" }
  | { type: "enqueue"; attempt: T; scope: OutboxScope | null; force: boolean }
  | { type: "discard"; attemptId: number }
  | { type: "screen-mounted"; threadKey: string }
  | { type: "screen-unmounted"; threadKey: string }
  | { type: "confirm-echoes"; threadKey: string; seqs: Iterable<number> }
  | { type: "request-drain"; force: boolean }
  | { type: "rate-limit-elapsed" }
  | {
      type: "dispatch-next";
      scope: OutboxScope | null;
      serverReachable: boolean;
      allowUnreachable: boolean;
      hasMemoryOnly: boolean;
    }
  | {
      type: "dispatch-accepted";
      attemptId: number;
      seq: number | undefined;
      currentScope: OutboxScope | null;
      dispatchedScope: OutboxScope;
    }
  | {
      type: "dispatch-failed";
      attemptId: number;
      currentScope: OutboxScope | null;
      dispatchedScope: OutboxScope;
      outcome: "queue" | "refuse" | "fail";
      rateLimitDelayMs?: number;
      errorText: string;
      imageConfirmation: boolean;
    }
  | { type: "drain-pass-finished" };

export type OutboxEffect =
  | { type: "persist" }
  | { type: "notify" }
  | { type: "forget"; attemptId: number }
  | { type: "start-drain"; force: boolean }
  | { type: "continue-drain"; force: boolean }
  | { type: "stop-drain-pass" }
  | { type: "deliver"; attemptId: number; dispatchedScope: OutboxScope }
  | { type: "delivered"; attemptId: number; seq: number | undefined }
  | { type: "not-delivered"; attemptId: number }
  | { type: "schedule-rate-limit"; delayMs: number }
  | { type: "abort-rate-limit" };

type OutboxTransition<T extends OutboxAttempt = OutboxAttempt> = {
  state: OutboxState<T>;
  effects: OutboxEffect[];
};

export function createOutboxState<T extends OutboxAttempt = OutboxAttempt>(): OutboxState<T> {
  return {
    restore: "idle",
    drain: { status: "idle" },
    session: 0,
    attempts: [],
    echoes: new Map(),
    screens: new Map(),
  };
}

export function isOutboxRestored(state: OutboxState<OutboxAttempt>): boolean {
  return state.restore !== "idle";
}

export function isOutboxDiskReadable(state: OutboxState<OutboxAttempt>): boolean {
  return state.restore !== "unreadable";
}

export function isOutboxClearPending(state: OutboxState<OutboxAttempt>): boolean {
  return state.restore === "clear-pending";
}

export function waitingOutboxAttempts<T extends OutboxAttempt>(state: OutboxState<T>): T[] {
  return state.attempts.filter((attempt) => attempt.acceptedSeq === undefined);
}

export function isAttemptInScope(
  attempt: Pick<OutboxAttempt, "session" | "apiBase" | "userId" | "cacheSession">,
  scope: OutboxScope | null | undefined,
  session: number,
): boolean {
  return (
    !!scope &&
    attempt.session === session &&
    attempt.apiBase === scope.apiBase &&
    attempt.userId === scope.userId &&
    attempt.cacheSession === scope.cacheSession
  );
}

function sameOutboxChat(
  a: Pick<OutboxAttempt, "spaceId" | "payload">,
  b: Pick<OutboxAttempt, "spaceId" | "payload">,
): boolean {
  return (
    a.spaceId === b.spaceId &&
    a.payload.originThreadKey === b.payload.originThreadKey &&
    a.payload.expectedThreadId === b.payload.expectedThreadId
  );
}

function isDispatchStale(
  attempt: Pick<OutboxAttempt, "session" | "apiBase" | "userId" | "cacheSession">,
  currentScope: OutboxScope | null | undefined,
  dispatchedScope: OutboxScope,
  session: number,
): boolean {
  return !isAttemptInScope(attempt, currentScope, session) || currentScope !== dispatchedScope;
}

function applySendState<T extends OutboxAttempt>(attempt: T, next: SendState): T {
  if (next.state === "accepted") {
    return { ...attempt, state: "accepted", acceptedSeq: next.acceptedSeq };
  }
  const { acceptedSeq: _dropped, ...rest } = attempt;
  return { ...rest, state: next.state } as T;
}

function removeAttempts<T extends OutboxAttempt>(
  attempts: readonly T[],
  idsToRemove: ReadonlySet<number>,
): { attempts: T[]; removedIds: number[] } {
  if (idsToRemove.size === 0) return { attempts: [...attempts], removedIds: [] };
  const removedList = attempts.filter((attempt) => idsToRemove.has(attempt.id));
  if (removedList.length === 0) return { attempts: [...attempts], removedIds: [] };

  // The last screen can close before the echo arrives. A queued send may then
  // resume against a cached transcript that still predates this receipt.
  const nextAttempts = attempts
    .filter((attempt) => !idsToRemove.has(attempt.id))
    .map((other) => {
      if (other.state !== "queued") return other;
      let floor = other.afterSeq;
      for (const removed of removedList) {
        if (
          removed.state === "accepted" &&
          !removed.payload.reroutedToGroup &&
          sameOutboxChat(removed, other)
        ) {
          floor = Math.max(floor ?? -1, removed.acceptedSeq);
        }
      }
      return floor === other.afterSeq ? other : { ...other, afterSeq: floor };
    });

  return {
    attempts: nextAttempts,
    removedIds: removedList.map((attempt) => attempt.id),
  };
}

function requeueAttempt<T extends OutboxAttempt>(
  state: OutboxState<T>,
  attemptId: number,
): OutboxTransition<T> {
  const index = state.attempts.findIndex((attempt) => attempt.id === attemptId);
  if (index === -1) return { state, effects: [] };
  const attempt = state.attempts[index]!;
  const updated = applySendState(attempt, transitionSend(attempt, { type: "queue" }));
  const nextAttempts = [...state.attempts];
  nextAttempts[index] = updated;
  return {
    state: { ...state, attempts: nextAttempts },
    effects: [{ type: "persist" }, { type: "notify" }],
  };
}

/**
 * Pure state machine for the offline outbox coordinator.
 * Keeps restore, drain, session scoping, receipt settlement, and echo retirement deterministic
 * while delegating disk and network I/O to the boundary via returned effects.
 */
export function reduceOutbox<T extends OutboxAttempt>(
  state: OutboxState<T>,
  event: OutboxEvent<T>,
): OutboxTransition<T> {
  switch (event.type) {
    case "restore-succeeded": {
      if (state.restore !== "idle") return { state, effects: [] };
      const normalized = event.loaded.map((attempt) =>
        attempt.state === "refused" && isModelRequiredSendError(attempt.error)
          ? ({ ...attempt, state: "failed" } as T)
          : attempt,
      );
      return {
        state: { ...state, restore: "ready", attempts: normalized },
        effects: [{ type: "persist" }, { type: "notify" }],
      };
    }

    case "restore-failed": {
      if (state.restore !== "idle") return { state, effects: [] };
      return {
        state: { ...state, restore: "unreadable", attempts: [] },
        effects: [{ type: "persist" }, { type: "notify" }],
      };
    }

    case "clear": {
      const effects: OutboxEffect[] = [];
      if (state.drain.status === "rate-limited") effects.push({ type: "abort-rate-limit" });
      if (!event.diskCleared) effects.push({ type: "persist" });
      effects.push({ type: "notify" });
      return {
        state: {
          ...state,
          session: state.session + 1,
          restore: event.diskCleared ? "idle" : "clear-pending",
          drain: { status: "idle" },
          attempts: [],
          echoes: new Map(),
        },
        effects,
      };
    }

    case "pending-clear-succeeded": {
      if (state.restore !== "clear-pending") return { state, effects: [] };
      return {
        state: { ...state, restore: "ready" },
        effects: [],
      };
    }

    case "enqueue": {
      const { attempt, scope, force } = event;
      if (
        !isAttemptInScope(attempt, scope, state.session) ||
        (attempt.state !== "queued" && attempt.state !== "failed")
      ) {
        return { state, effects: [] };
      }
      const index = state.attempts.findIndex((existing) => existing.id === attempt.id);
      const nextAttempts = [...state.attempts];
      const base =
        index === -1
          ? attempt
          : force
            ? { ...state.attempts[index]!, retry: (state.attempts[index]!.retry ?? 0) + 1 }
            : state.attempts[index]!;
      const updated = applySendState(base, transitionSend(base, { type: "queue" }));
      if (index === -1) nextAttempts.push(updated);
      else nextAttempts[index] = updated;
      return {
        state: { ...state, attempts: nextAttempts },
        effects: [{ type: "persist" }, { type: "notify" }],
      };
    }

    case "discard": {
      const attempt = state.attempts.find((candidate) => candidate.id === event.attemptId);
      if (
        !attempt ||
        (attempt.state !== "queued" && attempt.state !== "failed" && attempt.state !== "refused")
      ) {
        return { state, effects: [] };
      }
      const { attempts, removedIds } = removeAttempts(state.attempts, new Set([attempt.id]));
      return {
        state: { ...state, attempts },
        effects: [
          ...removedIds.map((attemptId): OutboxEffect => ({ type: "forget", attemptId })),
          { type: "persist" },
          { type: "notify" },
        ],
      };
    }

    case "screen-mounted": {
      const screens = new Map(state.screens);
      screens.set(event.threadKey, (screens.get(event.threadKey) ?? 0) + 1);
      return { state: { ...state, screens }, effects: [] };
    }

    case "screen-unmounted": {
      const remaining = (state.screens.get(event.threadKey) ?? 1) - 1;
      const screens = new Map(state.screens);
      if (remaining > 0) {
        screens.set(event.threadKey, remaining);
        return { state: { ...state, screens }, effects: [] };
      }
      screens.delete(event.threadKey);
      const echoes = new Map(state.echoes);
      echoes.delete(event.threadKey);
      const toRemove = new Set(
        state.attempts
          .filter(
            (attempt) =>
              attempt.payload.originThreadKey === event.threadKey &&
              attempt.acceptedSeq !== undefined,
          )
          .map((attempt) => attempt.id),
      );
      if (toRemove.size === 0) {
        return { state: { ...state, screens, echoes }, effects: [] };
      }
      const { attempts, removedIds } = removeAttempts(state.attempts, toRemove);
      return {
        state: { ...state, screens, echoes, attempts },
        effects: [
          ...removedIds.map((attemptId): OutboxEffect => ({ type: "forget", attemptId })),
          { type: "persist" },
          { type: "notify" },
        ],
      };
    }

    case "confirm-echoes": {
      const seen = new Set(event.seqs);
      const echoes = new Map(state.echoes);
      echoes.set(event.threadKey, seen);
      const toRemove = new Set(
        state.attempts
          .filter(
            (attempt) =>
              attempt.payload.originThreadKey === event.threadKey &&
              attempt.acceptedSeq !== undefined &&
              seen.has(attempt.acceptedSeq),
          )
          .map((attempt) => attempt.id),
      );
      if (toRemove.size === 0) {
        return { state: { ...state, echoes }, effects: [] };
      }
      const { attempts, removedIds } = removeAttempts(state.attempts, toRemove);
      return {
        state: { ...state, echoes, attempts },
        effects: [
          ...removedIds.map((attemptId): OutboxEffect => ({ type: "forget", attemptId })),
          { type: "persist" },
          { type: "notify" },
        ],
      };
    }

    case "request-drain": {
      if (state.drain.status === "rate-limited") {
        return {
          state: {
            ...state,
            drain: { status: "rate-limited", force: state.drain.force || event.force },
          },
          effects: [],
        };
      }
      if (state.drain.status === "draining") {
        return {
          state: {
            ...state,
            drain: {
              status: "draining",
              nextForce: state.drain.nextForce === true || event.force,
            },
          },
          effects: [],
        };
      }
      return {
        state: { ...state, drain: { status: "draining", nextForce: null } },
        effects: [{ type: "start-drain", force: event.force }],
      };
    }

    case "rate-limit-elapsed": {
      if (state.drain.status !== "rate-limited") return { state, effects: [] };
      const { force } = state.drain;
      return {
        state: { ...state, drain: { status: "draining", nextForce: null } },
        effects: [{ type: "start-drain", force }],
      };
    }

    case "dispatch-next": {
      const { scope, serverReachable, allowUnreachable, hasMemoryOnly } = event;
      if (!scope || (!allowUnreachable && !serverReachable)) {
        return { state, effects: [] };
      }
      const index = state.attempts.findIndex(
        (attempt) => attempt.state === "queued" && isAttemptInScope(attempt, scope, state.session),
      );
      if (index === -1) return { state, effects: [] };
      const attempt = state.attempts[index]!;
      const seen = state.echoes.get(attempt.payload.originThreadKey);
      const afterSeq = seen
        ? Math.max(
            attempt.afterSeq ?? -1,
            sendAfterSeq(
              seen,
              state.attempts.filter(
                (other) =>
                  sameOutboxChat(attempt, other) && isAttemptInScope(other, scope, state.session),
              ),
            ),
          )
        : undefined;
      const dispatched = {
        ...applySendState(attempt, transitionSend(attempt, { type: "dispatch" })),
        afterSeq,
      };
      const nextAttempts = [...state.attempts];
      nextAttempts[index] = dispatched;
      const effects: OutboxEffect[] = [];
      if (hasMemoryOnly) effects.push({ type: "persist" });
      effects.push({ type: "notify" });
      effects.push({ type: "deliver", attemptId: dispatched.id, dispatchedScope: scope });
      return { state: { ...state, attempts: nextAttempts }, effects };
    }

    case "dispatch-accepted": {
      const index = state.attempts.findIndex((candidate) => candidate.id === event.attemptId);
      if (index === -1) return { state, effects: [] };
      const attempt = state.attempts[index]!;
      if (isDispatchStale(attempt, event.currentScope, event.dispatchedScope, state.session)) {
        return requeueAttempt(state, attempt.id);
      }
      const accepted =
        event.seq !== undefined
          ? applySendState(attempt, transitionSend(attempt, { type: "accept", seq: event.seq }))
          : attempt;
      const nextAttempts = [...state.attempts];
      nextAttempts[index] = accepted;
      const shouldRemove =
        !state.screens.has(accepted.payload.originThreadKey) ||
        event.seq === undefined ||
        accepted.payload.reroutedToGroup ||
        state.echoes.get(accepted.payload.originThreadKey)?.has(event.seq) === true;

      if (shouldRemove) {
        const { attempts, removedIds } = removeAttempts(nextAttempts, new Set([accepted.id]));
        return {
          state: { ...state, attempts },
          effects: [
            { type: "delivered", attemptId: accepted.id, seq: event.seq },
            ...removedIds.map((attemptId): OutboxEffect => ({ type: "forget", attemptId })),
            { type: "persist" },
            { type: "notify" },
          ],
        };
      }

      return {
        state: { ...state, attempts: nextAttempts },
        effects: [
          { type: "delivered", attemptId: accepted.id, seq: event.seq },
          { type: "persist" },
          { type: "notify" },
        ],
      };
    }

    case "dispatch-failed": {
      const index = state.attempts.findIndex((candidate) => candidate.id === event.attemptId);
      if (index === -1) return { state, effects: [] };
      const attempt = state.attempts[index]!;
      if (isDispatchStale(attempt, event.currentScope, event.dispatchedScope, state.session)) {
        return requeueAttempt(state, attempt.id);
      }
      const effects: OutboxEffect[] = [];
      let drain = state.drain;
      if (event.rateLimitDelayMs !== undefined) {
        const force = state.drain.status === "draining" && state.drain.nextForce === true;
        drain = { status: "rate-limited", force };
        effects.push({ type: "schedule-rate-limit", delayMs: event.rateLimitDelayMs });
      }
      const updated: T = {
        ...applySendState(attempt, transitionSend(attempt, { type: event.outcome })),
        imageConfirmation: event.imageConfirmation,
        error: event.errorText,
      };
      const nextAttempts = [...state.attempts];
      nextAttempts[index] = updated;
      effects.push({ type: "persist" }, { type: "notify" });
      if (updated.state === "queued" || drain.status === "rate-limited") {
        effects.push({ type: "stop-drain-pass" });
      } else if (!updated.retry) {
        effects.push({ type: "not-delivered", attemptId: updated.id });
      }
      return { state: { ...state, drain, attempts: nextAttempts }, effects };
    }

    case "drain-pass-finished": {
      if (state.drain.status !== "draining") return { state, effects: [] };
      if (state.drain.nextForce !== null) {
        const force = state.drain.nextForce;
        return {
          state: { ...state, drain: { status: "draining", nextForce: null } },
          effects: [{ type: "continue-drain", force }],
        };
      }
      return {
        state: { ...state, drain: { status: "idle" } },
        effects: [],
      };
    }
  }
}
