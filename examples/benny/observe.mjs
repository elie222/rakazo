import { digest, reconcile } from "./coordinator.mjs";

// Subscribe before catch-up. A run completion signal may precede the provider receipt.
// Coalesce notifications during a scan, then scan again before sleeping.
export async function observe({ subscribe, discover, signal, onResult, ...options }) {
  let dirty = false;
  let resume;
  const wake = () => {
    dirty = true;
    resume?.();
  };
  const unsubscribe = await subscribe(wake);
  signal.addEventListener("abort", wake);
  let delay = 1000;
  try {
    while (!signal.aborted) {
      dirty = false;
      let pending = false;
      try {
        const batch = await discover();
        pending = batch.pending;
        for (const report of batch.reports) {
          if (signal.aborted) break;
          const id = digest([options.scope, report.root]);
          try {
            const state = await reconcile({ ...options, report, signal });
            pending ||= state === "busy" || state === "stale";
            onResult(state, id);
          } catch {
            pending = true;
            onResult("read-error", id);
          }
        }
      } catch {
        pending = true;
        onResult("source-error");
      }
      if (dirty || signal.aborted) continue;
      const wait = pending ? delay : 300_000;
      if (!pending) delay = 1000;
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (pending) delay = Math.min(60_000, delay * 2);
          resolve();
        }, wait);
        resume = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      resume = undefined;
    }
  } finally {
    signal.removeEventListener("abort", wake);
    await unsubscribe();
  }
}
