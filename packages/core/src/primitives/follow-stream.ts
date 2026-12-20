import { isRetryableError, reconnectDelayMs, retryDelayMs } from "./retry-policy.js";
import { errorCode } from "./user-error.js";

/** The first wait between failed stream opens, doubling per consecutive failure. */
const OPEN_RETRY_BASE_MS = 1_000;
/** Longest a stream loop waits between failed opens. */
const OPEN_RETRY_MAX_MS = 30_000;

/**
 * The wait before another stream open after `consecutiveFailures` opens failed in a row: the wait
 * the server asked for when it did, otherwise the jittered backoff.
 */
function streamOpenRetryMs(error: unknown, consecutiveFailures: number): number {
  return retryDelayMs(
    error,
    Math.min(OPEN_RETRY_BASE_MS * 2 ** consecutiveFailures, OPEN_RETRY_MAX_MS),
  );
}

// The account subscription stays live while a Space is paused. Remember a
// signal that races the refusal so a quick resume cannot strand a reader.
let generation = 0;
const waiting = new Set<() => void>();

export function signalSpaceAvailabilityChange() {
  generation++;
  for (const wake of waiting) wake();
}

export function spaceAvailabilityGeneration() {
  return generation;
}

export async function readWhenSpaceAvailable<T>(read: () => Promise<T>, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    const seen = generation;
    try {
      return await read();
    } catch (error) {
      const resume = waitForSpaceChange(error, seen, signal);
      if (!resume) throw error;
      await resume;
    }
  }
}

export function waitForSpaceChange(error: unknown, seen: number, signal: AbortSignal) {
  if (errorCode(error) !== "SPACE_PAUSED") return undefined;
  return new Promise<void>((resolve) => {
    if (seen !== generation || signal.aborted) return resolve();
    const wake = () => {
      waiting.delete(wake);
      signal.removeEventListener("abort", wake);
      resolve();
    };
    waiting.add(wake);
    signal.addEventListener("abort", wake, { once: true });
  });
}

/**
 * Follows a server stream until stopped: reconnects after it drops, backs off while it cannot
 * open, and gives up on a refusal, calling `onRefused`. Returns the stop function.
 */
export function followStream<T>(
  open: (signal: AbortSignal) => Promise<AsyncIterable<T>>,
  onFrame: (frame: T) => void,
  onRefused?: () => void,
): () => void {
  let active = true;
  let controller: AbortController | undefined;
  let cancelRetry: (() => void) | undefined;
  let openFailures = 0;
  void (async () => {
    while (active) {
      controller = new AbortController();
      const seen = generation;
      let failure: unknown;
      let opened = false;
      try {
        const stream = await open(controller.signal);
        if (!active) return;
        opened = true;
        openFailures = 0;
        for await (const frame of stream) {
          if (!active) return;
          onFrame(frame);
          if (!active) return;
        }
      } catch (cause) {
        const paused = waitForSpaceChange(cause, seen, controller.signal);
        if (paused) {
          await paused;
          continue;
        }
        failure = cause;
      } finally {
        controller.abort();
      }
      if (!active) return;
      if (failure !== undefined && !isRetryableError(failure)) {
        onRefused?.();
        return;
      }
      // Opens back off while they keep failing; an open stream starts the count over.
      const wait = opened ? reconnectDelayMs(failure) : streamOpenRetryMs(failure, openFailures);
      if (!opened) openFailures++;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, wait);
        cancelRetry = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      cancelRetry = undefined;
    }
  })();
  return () => {
    active = false;
    controller?.abort();
    cancelRetry?.();
  };
}
