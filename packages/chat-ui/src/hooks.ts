export { AnswerMentionTargets, useAnswerMentions } from "./answer-mentions.js";
export {
  mcpApprovalSetup,
  useAppConnectAccount,
  useOAuthClientSignIn,
} from "./app-connect-account.js";
export { usePageRoutineConfirmation } from "./page-routine-action.js";

import type { AnalyticsSurface, StarterCreditRecoveryInput } from "@rakazo/contracts";
import type { LatestGate, ListSearchOptions, VoiceChatGroup } from "@rakazo/core";
import { createLatestGate, listSearch, nextChatWake, voiceChatDuration } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

/** Mount with the recovery button. A quick tap can precede the impression response. */
export function useStarterCreditRecovery(
  surface: AnalyticsSurface | undefined,
  send: (input: StarterCreditRecoveryInput) => Promise<{ attempt: number | null }>,
) {
  const shown = useRef<Promise<{ attempt: number | null } | undefined> | null>(null);
  const show = useEffectEvent((surface: AnalyticsSurface) => send({ step: "shown", surface }));
  useEffect(() => {
    if (surface) shown.current = bestEffort("report credit recovery offer", show(surface));
  }, [surface]);
  return () => {
    void bestEffort(
      "report credit recovery click",
      shown.current?.then((result) =>
        result?.attempt ? send({ step: "clicked", attempt: result.attempt }) : undefined,
      ),
    );
  };
}

/**
 * Tracks the latest async attempt in a component, invalidating any in-flight attempt on unmount
 * or whenever `scopeKey` changes.
 */
export function useLatestGate(scopeKey?: unknown): LatestGate {
  const gate = useRef<LatestGate | null>(null);
  if (gate.current === null) gate.current = createLatestGate();
  const prevScope = useRef(scopeKey);
  if (!Object.is(prevScope.current, scopeKey)) {
    prevScope.current = scopeKey;
    gate.current.invalidate();
  }
  useEffect(() => {
    const current = gate.current!;
    return () => current.invalidate();
  }, []);
  return gate.current;
}

function resolveDraft<T>(initial: T | (() => T)): T {
  return typeof initial === "function" ? (initial as () => T)() : initial;
}

/**
 * Holds a form draft that resets whenever `resetKey` changes and tracks edits made while a save
 * is in flight. Call `beginSave()` before saving so a late completion never discards newer edits.
 */
export function useDraft<T>(initial: T | (() => T), resetKey?: unknown) {
  const [value, setValue] = useState<T>(() => resolveDraft(initial));
  const edits = useLatestGate(resetKey);
  const prevKey = useRef(resetKey);
  if (!Object.is(prevKey.current, resetKey)) {
    prevKey.current = resetKey;
    setValue(resolveDraft(initial));
  }
  const set = useCallback(
    (next: T | ((current: T) => T)) => {
      edits.invalidate();
      setValue(next);
    },
    [edits],
  );
  const reset = useCallback(
    (next?: T) => {
      edits.invalidate();
      setValue(next !== undefined ? next : resolveDraft(initial));
    },
    [edits, initial],
  );
  return { value, set, reset, beginSave: edits.begin };
}

/**
 * Calls `callback` once, `ms` after mount. A new `ms` or `restartKey` starts the wait again and
 * `null` cancels it; the latest callback runs, and nothing runs after unmount.
 */
export function useTimeout(callback: () => void, ms: number | null, restartKey?: unknown): void {
  const fire = useEffectEvent(callback);
  useEffect(() => {
    if (ms === null) return;
    const timer = setTimeout(() => fire(), ms);
    return () => clearTimeout(timer);
  }, [ms, restartKey]);
}

/**
 * Imperative one-shot timer that never triggers a React re-render when scheduled or cancelled.
 * Always invokes the latest `callback` and cleans up automatically on unmount.
 */
export function useImperativeTimeout(callback: () => void): {
  schedule: (ms: number) => void;
  cancel: () => void;
} {
  const fire = useEffectEvent(callback);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancel = useCallback(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);
  const schedule = useCallback(
    (ms: number) => {
      cancel();
      timer.current = setTimeout(() => {
        timer.current = null;
        fire();
      }, ms);
    },
    [cancel],
  );
  useEffect(() => cancel, [cancel]);
  return useMemo(() => ({ schedule, cancel }), [schedule, cancel]);
}

/** `Date.now()`, refreshed every `ms` while it is not `null` and at once when it resumes. */
export function useNow(ms: number | null): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (ms === null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms]);
  return now;
}

export interface CallClock {
  subscribe: (listener: () => void) => () => void;
  startedAt: (id: string) => number | null;
}

export function useVoiceChatDuration(group: VoiceChatGroup, clock: CallClock) {
  const snapshot = () => clock.startedAt(group.callId);
  const start = useSyncExternalStore(clock.subscribe, snapshot, snapshot);
  const now = useNow(start === null ? null : 1000);
  return start === null ? voiceChatDuration(group) : Math.max(0, Math.floor((now - start) / 1000));
}

/** Whole seconds since this component first saw the current `key`, ticking while `running`. */
export function useSecondsSince(key: unknown, running: boolean): number {
  const [since, setSince] = useState(() => ({ key, at: Date.now() }));
  if (!Object.is(since.key, key)) setSince({ key, at: Date.now() });
  const now = useNow(running ? 1000 : null);
  return Math.max(0, Math.floor((now - since.at) / 1000));
}

/** An action of unknown length counts down once this little of its time is left. */
const COUNTDOWN_SECONDS = 60;

/**
 * Seconds left before `endsAt`, the end the server set for an action of unknown length; null until
 * the countdown starts and once it is over. It ticks only while counting down. `onStart` runs as
 * the countdown is due, so a caller can read again whether a renewal moved the end.
 */
export function useCountdown(
  endsAt: string | null | undefined,
  onStart?: () => void,
): number | null {
  const end = endsAt ? Date.parse(endsAt) : Number.NaN;
  const [woken, wake] = useState(0);
  const windowMs = COUNTDOWN_SECONDS * 1000;
  const left = Number.isFinite(end) ? end - Date.now() : null;
  const counting = left !== null && left > 0 && left <= windowMs;
  const wait = left !== null && left > windowMs ? Math.min(left - windowMs, MAX_WAIT_MS) : null;
  useTimeout(
    () => {
      wake((n) => n + 1);
      if (end - Date.now() <= windowMs) onStart?.();
    },
    wait,
    `${end}:${woken}`,
  );
  useNow(counting ? 1000 : null);
  return counting ? Math.max(0, Math.ceil((end - Date.now()) / 1000)) : null;
}

/**
 * A computer's countdown while it runs, or the time its credits allow before it starts. Its status
 * is read again when its updates signal and as the countdown is due, since a renewal moves the end.
 */
export function useComputerTimeLimit(
  status: { endsAt?: string; availableSeconds?: number } | undefined,
  refetch: () => unknown,
  updates: { subscribe: (listener: () => void) => () => void },
): { countdown: number | null; availableSeconds?: number } {
  useEffect(() => updates.subscribe(() => void refetch()), [updates, refetch]);
  const countdown = useCountdown(status?.endsAt, () => void refetch());
  return { countdown, availableSeconds: status?.availableSeconds };
}

/** A list filtered by a search box's query, with the query state the box binds to. */
export function useListSearch<T>(items: readonly T[], options: ListSearchOptions<T>) {
  const [query, setQuery] = useState("");
  return { query, setQuery, ...listSearch(items, query, options) };
}

// Longer waits re-check, since suspended apps can miss timers.
const MAX_WAIT_MS = 60 * 60 * 1000;

/** The time the roster reads snoozes against, moved forward when one of these chats wakes. */
export function useChatWakeTimer(chats: Iterable<{ snoozedUntil?: string | null }>) {
  const [now, setNow] = useState(Date.now);
  // Against the clock the roster reads, so a wake that passed since it last moved ticks at once.
  const next = nextChatWake(chats, now);
  const wait = useMemo(
    () => (next === null ? null : Math.min(Math.max(next - Date.now(), 0), MAX_WAIT_MS)),
    [next, now],
  );
  const tick = useCallback(() => setNow(Date.now()), []);
  useTimeout(tick, wait, now);
  return { now, tick, hasWake: next !== null };
}

/**
 * The one connection to sign in to again after a run failed on an expired sign-in, and whether
 * it was renewed while this failure was showing. Several expired connections name none.
 */
export function useExpiredModelSignIn<T extends { id: string; reconnectRequired?: boolean }>(
  credentials: { data?: readonly T[]; refetch: () => Promise<unknown> },
  failedRunId: string | null,
): { expired: T | undefined; renewed: boolean } {
  const { data, refetch } = credentials;
  // A list read before the failure does not know the sign-in expired.
  useEffect(() => {
    if (failedRunId) void refetch();
  }, [failedRunId, refetch]);
  const required = failedRunId ? (data?.filter((entry) => entry.reconnectRequired) ?? []) : [];
  const expired = required.length === 1 ? required[0] : undefined;
  const [seen, setSeen] = useState<{ runId: string; id: string } | null>(null);
  if (failedRunId && expired && (seen?.runId !== failedRunId || seen.id !== expired.id)) {
    setSeen({ runId: failedRunId, id: expired.id });
  }
  const renewed =
    seen !== null &&
    seen.runId === failedRunId &&
    data?.some((entry) => entry.id === seen.id && !entry.reconnectRequired) === true;
  return { expired, renewed };
}

/**
 * The earliest-expiring active subscription sign-in, with a per-expiry dismiss
 * action so the user is warned calmly without nagging after dismissing it.
 */
export function useExpiringModelSignIn<
  T extends { id: string; reconnectRequired?: boolean; signInExpiresAt?: string },
>(credentials?: readonly T[]): { expiring: T | undefined; dismiss: () => void } {
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const candidate = credentials
    ?.filter(
      (entry): entry is T & { signInExpiresAt: string } =>
        !entry.reconnectRequired && typeof entry.signInExpiresAt === "string",
    )
    .sort((left, right) => left.signInExpiresAt.localeCompare(right.signInExpiresAt))[0];
  const key = candidate ? `${candidate.id}:${candidate.signInExpiresAt}` : null;
  const expiring = key && key !== dismissedKey ? candidate : undefined;
  return {
    expiring,
    dismiss: () => {
      if (key) setDismissedKey(key);
    },
  };
}

/**
 * Calls `onDismiss` when the active chat switches to a different model while the same failed run's
 * model/provider error is still shown, so switching to a working model clears the stale banner.
 */
export function useDismissOnModelChange({
  botId,
  runId,
  modelKey,
  shouldDismiss,
  onDismiss,
}: {
  botId?: string | undefined;
  runId: string | null;
  modelKey: string;
  shouldDismiss: boolean;
  onDismiss: () => void;
}): void {
  const errorModelRef = useRef<{ botId: string; runId: string; modelKey: string } | null>(null);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  useEffect(() => {
    if (!botId || !runId || !shouldDismiss) {
      errorModelRef.current = null;
      return;
    }
    const prev = errorModelRef.current;
    if (prev && prev.botId === botId && prev.runId === runId) {
      if (modelKey && prev.modelKey !== modelKey) {
        const hadPrevious = Boolean(prev.modelKey);
        errorModelRef.current = { botId, runId, modelKey };
        if (hadPrevious) onDismissRef.current();
      }
      return;
    }
    errorModelRef.current = { botId, runId, modelKey };
  }, [botId, runId, modelKey, shouldDismiss]);
}

export { useReplyChain } from "./use-reply-chain.js";
