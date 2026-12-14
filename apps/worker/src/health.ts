import { unlink, writeFile } from "node:fs/promises";
import { getLogger, logSinkHealth } from "@autobots/logging";

export const WORKER_HEALTH_FILE = "/tmp/autobots-worker-health.json";

/** Longer than the relaunches a database blip causes, so those never count as down. */
export const JOBS_DOWN_LIMIT_MS = 5 * 60_000;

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
    writing = writeFile(
      WORKER_HEALTH_FILE,
      JSON.stringify({
        heartbeat: now,
        reconciled: status.reconciled(),
        jobsDownSince: jobsDownSince ?? null,
        telemetry: logSinkHealth(),
      }),
      { mode: 0o600 },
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
