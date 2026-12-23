import { AsyncLocalStorage } from "node:async_hooks";

const current = new AsyncLocalStorage<ReturnType<typeof queryTiming>>();

// Track only the union of intervals in the driver, including pool waits.
// An overlapping application task may be doing useful work at the same time.
export function queryTiming(now = () => performance.now()) {
  const start = now();
  let active = 0;
  let count = 0;
  let since = start;
  let busy = 0;
  let closed = false;
  function snapshot(end = now()) {
    return { count, busy: busy + (active ? end - since : 0) };
  }
  return {
    snapshot,
    begin() {
      if (closed) return;
      count++;
      if (!active++) since = now();
      return () => {
        if (!--active) busy += now() - since;
      };
    },
    finish() {
      if (closed) return;
      closed = true;
      const end = now();
      const db = snapshot(end).busy;
      return {
        "run.setup_driver_calls": count,
        "run.setup_driver_active_ms": Math.round(db),
        "run.setup_driver_idle_ms": Math.round(end - start - db),
      };
    },
  };
}

export function withQueryTiming<T>(work: () => T) {
  return current.run(queryTiming(), work);
}

export function finishQueryTiming() {
  return current.getStore()?.finish();
}

export function beginDriverCall() {
  return current.getStore()?.begin();
}

export function queryTimingSnapshot() {
  return current.getStore()?.snapshot();
}
