import { randomBytes } from "node:crypto";
import { rename, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getHeapStatistics } from "node:v8";
import { bestEffort, getLogger, logSinkHealth } from "@rakazo/logging";

export const WORKER_HEALTH_FILE = join(tmpdir(), "rakazo-worker-health.json");

// A fatal allocation can kill the process before a stall monitor gets another turn.
// Keep a baseline per boot and report pressure even while jobs are draining.
export function watchWorkerMemory(
  activeRuns: () => number,
  shutdown: AbortSignal,
  heap: () => Pick<
    ReturnType<typeof getHeapStatistics>,
    "used_heap_size" | "heap_size_limit"
  > = getHeapStatistics,
) {
  const boot = randomBytes(8).toString("hex");
  let last = -Infinity;
  let peak = 0;
  let draining = false;
  const sample = () => {
    const { used_heap_size: used, heap_size_limit: limit } = heap();
    peak = Math.max(peak, used);
    const now = performance.now();
    const interval = peak >= limit * 0.7 ? 5_000 : 60_000;
    if (now - last < interval && draining === shutdown.aborted) return;
    const memory = process.memoryUsage();
    draining = shutdown.aborted;
    getLogger().info("worker.memory", {
      "worker.boot": boot,
      "worker.draining": draining,
      "worker.active_runs": activeRuns(),
      "memory.heap_used_bytes": used,
      "memory.heap_peak_bytes": peak,
      "memory.heap_limit_bytes": limit,
      "memory.external_bytes": memory.external,
      "memory.rss_bytes": memory.rss,
    });
    last = now;
    peak = 0;
  };
  sample();
  const timer = setInterval(sample, 1000);
  timer.unref();
  return () => clearInterval(timer);
}

/** Longer than the relaunches a database blip causes, so those never count as down. */
export const JOBS_DOWN_LIMIT_MS = 5 * 60_000;

/**
 * Writes the heartbeat through a fresh file renamed over the path. "wx" refuses a name already
 * taken, and rename replaces the entry at the destination itself: an entry another process put at
 * the heartbeat path is never written through. The old write followed a planted symlink, so a
 * process sharing /tmp could choose the file the worker truncated.
 */
async function writeHeartbeat(file: string, contents: string) {
  const temporary = `${file}.${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(temporary, contents, { flag: "wx", mode: 0o600 });
    await rename(temporary, file);
  } catch (error) {
    // A write that failed after creating the file, or a rename that could not land, would
    // otherwise leave one temporary behind per attempt in the shared directory.
    await bestEffort("remove worker heartbeat temp file", unlink(temporary));
    throw error;
  }
}

/** A separate Docker process can detect a dead or blocked worker even when it cannot log. */
export function startWorkerHealth(
  status: { reconciled: () => number; jobsDownSince: () => number | undefined },
  onJobsDown: (downMs: number) => void,
) {
  let stopped = false;
  let writing: Promise<void> | undefined;
  const publish = () => {
    if (writing || stopped) return;
    const now = Date.now();
    const jobsDownSince = status.jobsDownSince();
    if (jobsDownSince !== undefined && now - jobsDownSince > JOBS_DOWN_LIMIT_MS)
      onJobsDown(now - jobsDownSince);
    writing = writeHeartbeat(
      WORKER_HEALTH_FILE,
      JSON.stringify({
        heartbeat: now,
        reconciled: status.reconciled(),
        jobsDownSince: jobsDownSince ?? null,
        telemetry: logSinkHealth(),
      }),
    )
      .catch((error) => {
        getLogger().error("worker heartbeat failed", error);
      })
      .finally(() => {
        writing = undefined;
      });
  };
  void publish();
  const timer = setInterval(() => void publish(), 30_000);
  timer.unref();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await writing;
    await unlink(WORKER_HEALTH_FILE).catch(() => undefined);
  };
}

export function workerHealthIsFresh(value: unknown, now = Date.now()): boolean {
  if (!value || typeof value !== "object") return false;
  const health = value as Record<string, unknown>;
  const { jobsDownSince } = health;
  if (typeof jobsDownSince === "number" && now - jobsDownSince > JOBS_DOWN_LIMIT_MS) return false;
  const checks = [
    ["heartbeat", 90_000],
    ["reconciled", 300_000],
  ] as const;
  return checks.every(([key, limit]) => {
    const timestamp = health[key];
    return (
      typeof timestamp === "number" &&
      Number.isFinite(timestamp) &&
      timestamp > 0 &&
      timestamp <= now + 5_000 &&
      now - timestamp <= limit
    );
  });
}
