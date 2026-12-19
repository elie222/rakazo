export { AnswerMentionTargets, useAnswerMentions } from "./answer-mentions.js";
export { useAppConnectAccount, useOAuthClientSignIn } from "./app-connect-account.js";
export { usePageRoutineConfirmation } from "./page-routine-action.js";

import type { AnalyticsSurface, StarterCreditRecoveryInput } from "@rakazo/contracts";
import type { ListSearchOptions, VoiceChatGroup } from "@rakazo/core";
import { formatCompactDuration, listSearch, voiceChatDuration } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";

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

/** A run can predate this screen, and the working line can disappear while text streams. */
export function useRunElapsed(startedAt?: string | null) {
  const now = useNow(startedAt ? 1000 : null);
  if (!startedAt) return null;
  const seconds = Math.floor((now - Date.parse(startedAt)) / 1000);
  return seconds >= 5 ? formatCompactDuration(seconds * 1000) : null;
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

/** A list filtered by a search box's query, with the query state the box binds to. */
export function useListSearch<T>(items: readonly T[], options: ListSearchOptions<T>) {
  const [query, setQuery] = useState("");
  return { query, setQuery, ...listSearch(items, query, options) };
}
