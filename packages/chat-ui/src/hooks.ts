import type { ListSearchOptions } from "@rakazo/core";
import { formatActivityElapsed, listSearch } from "@rakazo/core";
import { useEffect, useEffectEvent, useState } from "react";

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

/**
 * Tracks elapsed time for the current live tool activity (`activityKey`) and returns a
 * formatted progress cue once it runs longer than 5s (e.g. "12s", then "Still working (34s)").
 * Resets whenever `activityKey` changes, and pauses its interval when `active` is false.
 */
export function useActivityElapsed(activityKey: string | undefined, active = true): string | null {
  const [started, setStarted] = useState<{ key: string | undefined; at: number }>(() => ({
    key: activityKey,
    at: Date.now(),
  }));
  useEffect(() => {
    setStarted({ key: activityKey, at: Date.now() });
  }, [activityKey]);
  const now = useNow(active && activityKey ? 1000 : null);
  if (!activityKey || started.key !== activityKey) return null;
  return formatActivityElapsed(Math.max(0, now - started.at));
}
