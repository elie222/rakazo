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
  let checkouts = 0;
  let failures = 0;
  let maxWait = 0;
  let maxSession = 0;
  let closed = false;
  function snapshot(end = now()) {
    return { count, busy: busy + (active ? end - since : 0) };
  }
  return {
    snapshot,
    checkout(start: number, acquired: number | undefined, failed: boolean) {
      if (closed) return;
      const end = now();
      checkouts++;
      if (failed) failures++;
      maxWait = Math.max(maxWait, (acquired ?? end) - start);
      if (acquired !== undefined) maxSession = Math.max(maxSession, end - acquired);
    },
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
        ...(checkouts
          ? {
              "run.pool_checkouts": checkouts,
              "run.pool_failures": failures,
              "run.pool_max_wait_ms": Math.round(maxWait),
              "run.pool_max_session_ms": Math.round(maxSession),
            }
          : {}),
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

// Bind before pg queues the checkout. A different request may release the client.
export function checkoutTimer() {
  return current.getStore()?.checkout;
}
