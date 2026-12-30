import { HOUR_MS } from "@rakazo/core";
/**
 * Runs the sweep at startup and periodically; every API instance may run it, so sweeps claim their work.
 * Stopping aborts the signal a running sweep was given and waits for it to return.
 */
export function startPeriodicSweep(
  sweep: (signal: AbortSignal) => Promise<void>,
  onError: (error: unknown) => void,
  intervalMs = HOUR_MS,
) {
  const stopping = new AbortController();
  let running: Promise<void> | undefined;
  const tick = () => {
    running ??= sweep(stopping.signal)
      .catch(onError)
      .finally(() => {
        running = undefined;
      });
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick();
  return async () => {
    clearInterval(timer);
    stopping.abort();
    await running;
  };
}
