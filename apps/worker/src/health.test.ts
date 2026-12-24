import { readFileSync } from "node:fs";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  JOBS_DOWN_LIMIT_MS,
  startWorkerHealth,
  WORKER_HEALTH_FILE,
  watchWorkerMemory,
  workerHealthIsFresh,
} from "./health.js";

const files = vi.hoisted(() => ({
  writeFile: vi.fn(async (_path: string, _data: string, _options: unknown) => {}),
  rename: vi.fn(async (_from: string, _to: string) => {}),
  unlink: vi.fn(async () => {}),
}));
vi.mock("node:fs/promises", () => files);
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("worker health", () => {
  it("captures short heap spikes, rate limits samples and follows the worker through drain", async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers();
    const previous = getLogger();
    onTestFinished(() => installLogger(previous));
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-worker", sinks: [sink], level: "info" }));
    const shutdown = new AbortController();
    let used = 10;
    const stop = watchWorkerMemory(
      () => 2,
      shutdown.signal,
      () => ({ used_heap_size: used, heap_size_limit: 100 }),
    );
    used = 85;
    await vi.advanceTimersByTimeAsync(1000);
    used = 20;
    await vi.advanceTimersByTimeAsync(4000);
    expect(sink.events[1]).toMatchObject({
      "memory.heap_peak_bytes": 85,
      "memory.heap_used_bytes": 20,
      "worker.active_runs": 2,
    });
    await vi.advanceTimersByTimeAsync(58_000);
    expect(sink.events).toHaveLength(2);
    shutdown.abort();
    await vi.advanceTimersByTimeAsync(1000);
    expect(sink.events[2]).toMatchObject({ "worker.draining": true, "memory.heap_peak_bytes": 20 });
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sink.events).toHaveLength(3);
  });

  it("publishes reconciliation freshness and removes its heartbeat on shutdown", async () => {
    vi.useFakeTimers();
    const stop = startWorkerHealth(
      { reconciled: () => 123, jobsDownSince: () => undefined },
      () => undefined,
    );
    await vi.advanceTimersByTimeAsync(30_000);
    const heartbeat = JSON.parse(files.writeFile.mock.calls.at(-1)![1] as string);
    expect(heartbeat.reconciled).toBe(123);
    await stop();
    expect(files.unlink).toHaveBeenCalled();
    const calls = files.writeFile.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(files.writeFile).toHaveBeenCalledTimes(calls);
  });

  it("replaces the heartbeat path with a fresh file instead of writing through it", async () => {
    vi.useFakeTimers();
    const stop = startWorkerHealth(
      { reconciled: () => 1, jobsDownSince: () => undefined },
      () => undefined,
    );
    await vi.advanceTimersByTimeAsync(30_000);
    const [written, , options] = files.writeFile.mock.calls.at(-1)!;
    // An entry another process planted at the heartbeat path is replaced by the rename, never
    // followed, so the worker cannot be made to truncate a file of someone else's choosing.
    expect(written).not.toBe(WORKER_HEALTH_FILE);
    expect(String(written).startsWith(`${WORKER_HEALTH_FILE}.`)).toBe(true);
    expect(options).toEqual({ flag: "wx", mode: 0o600 });
    expect(files.rename).toHaveBeenCalledWith(written, WORKER_HEALTH_FILE);
    await stop();
  });

  it("removes the temporary file when the write itself fails", async () => {
    vi.useFakeTimers();
    files.writeFile.mockRejectedValueOnce(new Error("ENOSPC"));
    const stop = startWorkerHealth(
      { reconciled: () => 1, jobsDownSince: () => undefined },
      () => undefined,
    );
    await vi.advanceTimersByTimeAsync(30_000);
    // Without this, a full disk leaves one temporary per attempt in the directory the heartbeat
    // shares with everything else.
    expect(files.unlink).toHaveBeenCalled();
    await stop();
  });
  it("reports a job runner down past the limit, not one relaunching within it", async () => {
    vi.useFakeTimers();
    const downSince = Date.now();
    const onJobsDown = vi.fn();
    const stop = startWorkerHealth(
      { reconciled: () => Date.now(), jobsDownSince: () => downSince },
      onJobsDown,
    );
    await vi.advanceTimersByTimeAsync(JOBS_DOWN_LIMIT_MS);
    expect(onJobsDown).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onJobsDown).toHaveBeenCalledWith(JOBS_DOWN_LIMIT_MS + 30_000);
    await stop();
  });

  it("Docker probes reject stale heartbeats and stalled reconciliation", () => {
    expect(workerHealthIsFresh({ heartbeat: 1_000_000, reconciled: 1_000_000 }, 1_000_000)).toBe(
      true,
    );
    expect(
      workerHealthIsFresh(
        { heartbeat: 1_000_000, reconciled: 1_000_000, jobsDownSince: 1_000_000 - 60_000 },
        1_000_000,
      ),
    ).toBe(true);
    for (const health of [
      {},
      { heartbeat: 0, reconciled: 1_000_000 },
      { heartbeat: 1_000_000, reconciled: 0 },
      { heartbeat: "invalid", reconciled: NaN },
      { heartbeat: 1_000_000 - 90_001, reconciled: 1_000_000 },
      { heartbeat: 1_000_000, reconciled: 1_000_000 - 300_001 },
      { heartbeat: 1_000_000 + 5_001, reconciled: 1_000_000 },
      {
        heartbeat: 1_000_000,
        reconciled: 1_000_000,
        jobsDownSince: 1_000_000 - JOBS_DOWN_LIMIT_MS - 1,
      },
    ]) {
      expect(workerHealthIsFresh(health, 1_000_000)).toBe(false);
    }
    for (const name of ["images", "prod", "topology", ""]) {
      const suffix = name ? `.${name}` : "";
      const source = readFileSync(
        new URL(`../../../infra/compose/docker-compose${suffix}.yml`, import.meta.url),
        "utf8",
      );
      expect(source.slice(source.indexOf("\n  worker:"))).toContain(
        'test: ["CMD", "node", "dist/health-check.js"]',
      );
    }
  });
});
