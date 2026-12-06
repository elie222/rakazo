import { deadlineSignal, withAbort } from "@rakazo/core";
import type { Fetch } from "./mac-runtime.js";

type StackProbe = (url: string, signal: AbortSignal, token: string) => Promise<string | null>;

/**
 * Polls for stack readiness under a single deadline combined with `signal`: optional API
 * `/health` check (latched once ok) followed by the authenticated web `probe`. Returns true
 * only when the stack answered with `imageTag` while `signal` stayed live.
 */
export async function waitForStackReady(options: {
  timeoutMs: number;
  intervalMs: number;
  signal: AbortSignal;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  webUrl: string;
  imageTag: string;
  stackToken: string;
  probe: StackProbe;
  apiHealth?: { url: string; fetch: Fetch };
  beforeAttempt?: () => void;
}): Promise<boolean> {
  if (options.signal.aborted) return false;
  const timeoutMs = Math.max(0, options.timeoutMs);
  const deadline = Date.now() + timeoutMs;
  const waitSignal = deadlineSignal(timeoutMs, options.signal);
  let apiHealthy = options.apiHealth === undefined;
  while (!waitSignal.aborted) {
    options.beforeAttempt?.();
    if (!apiHealthy && options.apiHealth) {
      apiHealthy = await fetchHealthOk(options.apiHealth.fetch, options.apiHealth.url, waitSignal);
    }
    if (
      apiHealthy &&
      !waitSignal.aborted &&
      (await probeStackTag(options.probe, options.webUrl, waitSignal, options.stackToken)) ===
        options.imageTag
    ) {
      return !options.signal.aborted;
    }
    const remaining = deadline - Date.now();
    if (waitSignal.aborted || remaining <= 0) break;
    await options.sleep(Math.min(options.intervalMs, remaining), waitSignal);
    if (Date.now() >= deadline) break;
  }
  return false;
}

/** Checks an HTTP health endpoint within `signal`, treating rejections as not ready yet. */
async function fetchHealthOk(fetchFn: Fetch, url: string, signal: AbortSignal): Promise<boolean> {
  try {
    return (await withAbort(fetchFn(url, { signal }), signal)).ok;
  } catch {
    return false;
  }
}

/** Calls `probe` within `signal`, treating rejections as not ready yet. */
async function probeStackTag(
  probe: StackProbe,
  url: string,
  signal: AbortSignal,
  token: string,
): Promise<string | null> {
  try {
    return await withAbort(probe(url, signal, token), signal);
  } catch {
    return null;
  }
}
