import { deferred } from "@rakazo/core/test-async";
import { DatabaseOutage } from "@rakazo/db";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ABANDONED_LAST_ATTEMPT_ERROR } from "./job-give-up.js";
import {
  createAbandonedWorkerSweeper,
  JOB_WORKER_LEASE_GRACE_MS,
  JOB_WORKER_LEASE_TTL_MS,
  startJobWorkerLease,
} from "./job-worker-leases.js";

const offLogger = () => installLogger(createLogger({ service: "test", level: "off", sinks: [] }));

afterEach(() => {
  offLogger();
});

describe("startJobWorkerLease", () => {
  it("renews the worker pool's lease while it runs and deletes it when released", async () => {
    vi.useFakeTimers();
    const query = vi.fn(async () => ({ rows: [] }));
    const lease = startJobWorkerLease({ query } as never, "pool-abc", {
      ttlMs: 50,
      heartbeatMs: 10,
    });

    expect(query).toHaveBeenCalledWith(expect.stringContaining("insert into leases"), [
      "job-worker:pool-abc",
      50,
    ]);
    await vi.advanceTimersByTimeAsync(25);
    expect(query).toHaveBeenCalledTimes(3);

    await lease.release();
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining("delete from leases"), [
      "job-worker:pool-abc",
    ]);
    const calls = query.mock.calls.length;
    await vi.advanceTimersByTimeAsync(25);
    expect(query).toHaveBeenCalledTimes(calls);
  });

  it("uses the shared defaults when no lease timing is given", async () => {
    vi.useFakeTimers();
    const query = vi.fn(async () => ({ rows: [] }));
    const lease = startJobWorkerLease({ query } as never, "pool-defaults");
    expect(query).toHaveBeenCalledWith(expect.stringContaining("insert into leases"), [
      "job-worker:pool-defaults",
      JOB_WORKER_LEASE_TTL_MS,
    ]);
    await lease.release();
  });

  it("keeps heartbeating after a failed renewal and logs it when it is not an outage", async () => {
    vi.useFakeTimers();
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    const failure = new Error("permission denied");
    const query = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue({ rows: [] });
    const lease = startJobWorkerLease({ query } as never, "pool-abc", {
      ttlMs: 50,
      heartbeatMs: 10,
    });

    await vi.advanceTimersByTimeAsync(10);

    expect(sink.events).toContainEqual(
      expect.objectContaining({
        message: "job worker lease renewal failed",
        "queue.worker_id": "pool-abc",
        error: expect.objectContaining({ message: "permission denied" }),
      }),
    );
    expect(query).toHaveBeenCalledTimes(2);
    await lease.release();
  });

  it("reports an unavailable database through the process outage instead of logging each renewal", async () => {
    vi.useFakeTimers();
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    const outage = new DatabaseOutage();
    const query = vi.fn().mockRejectedValueOnce(refused).mockResolvedValue({ rows: [] });
    const lease = startJobWorkerLease({ query } as never, "pool-abc", {
      ttlMs: 50,
      heartbeatMs: 10,
      outage,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(outage.unavailable).toBe(true);
    expect(sink.events).toContainEqual(
      expect.objectContaining({
        message: "database unavailable; backing off",
        "outage.source": "job worker lease",
      }),
    );
    expect(
      sink.events.filter((event) => event.message === "job worker lease renewal failed"),
    ).toEqual([]);

    await vi.advanceTimersByTimeAsync(10);
    expect(outage.unavailable).toBe(false);
    expect(sink.events).toContainEqual(
      expect.objectContaining({ message: "database available again" }),
    );
    await lease.release();
  });

  it("waits for a renewal in flight before deleting the row, so the renewal cannot write it back", async () => {
    vi.useFakeTimers();
    const renewal = deferred<{ rows: never[] }>();
    const query = vi.fn().mockReturnValueOnce(renewal.promise).mockResolvedValue({ rows: [] });
    const lease = startJobWorkerLease({ query } as never, "pool-abc", {
      ttlMs: 50,
      heartbeatMs: 10,
    });

    const released = lease.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(query).toHaveBeenCalledTimes(1);

    renewal.resolve({ rows: [] });
    await released;
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining("delete from leases"), [
      "job-worker:pool-abc",
    ]);
    expect(await lease.release()).toBeUndefined();
    expect(query).toHaveBeenCalledTimes(2);
  });
});

describe("createAbandonedWorkerSweeper", () => {
  function fakePool(results: {
    expired?: Array<{ key: string }>;
    lastAttempts?: unknown[];
    unlockError?: Error;
    rollbackError?: Error;
  }) {
    const statements: Array<{ sql: string; params?: unknown[] }> = [];
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      statements.push({ sql, params });
      if (sql.includes("from leases")) return { rows: results.expired ?? [] };
      if (sql.includes("as task_identifier")) return { rows: results.lastAttempts ?? [] };
      if (sql.includes("force_unlock_workers") && results.unlockError) throw results.unlockError;
      if (sql === "rollback" && results.rollbackError) throw results.rollbackError;
      return { rows: [] };
    });
    const release = vi.fn();
    const connect = vi.fn(async () => ({ query, release }));
    return { pool: { connect }, client: { query, release }, statements };
  }

  it("frees an expired worker's jobs and named queues, reports its last attempts and drops the lease", async () => {
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    const { pool, client, statements } = fakePool({
      expired: [{ key: "job-worker:pool-dead" }, { key: "job-worker:pool-older" }],
      lastAttempts: [
        {
          id: "41",
          task_identifier: "task.callback",
          payload: {},
          attempts: 1,
          max_attempts: 1,
          created_at: new Date("2026-01-01T00:00:00.000Z"),
        },
      ],
    });

    await createAbandonedWorkerSweeper(pool as never)();

    expect(statements[0]?.sql).toBe("begin");
    const select = statements[1]!;
    expect(select.sql).toContain(`from leases`);
    expect(select.sql).toContain(
      `"expiresAt" < clock_timestamp() - $2::float8 * interval '1 millisecond'`,
    );
    expect(select.sql).toContain("for update skip locked");
    expect(select.params).toEqual(["job-worker:", JOB_WORKER_LEASE_GRACE_MS, 100]);

    expect(statements[2]).toEqual({
      sql: expect.stringContaining("from graphile_worker._private_jobs as jobs"),
      params: [["pool-dead", "pool-older"]],
    });
    expect(statements[3]).toEqual({
      sql: expect.stringContaining("set last_error = $2::text"),
      params: [["41"], ABANDONED_LAST_ATTEMPT_ERROR],
    });
    expect(statements[4]).toEqual({
      sql: "select graphile_worker.force_unlock_workers($1::text[])",
      params: [["pool-dead", "pool-older"]],
    });
    expect(statements[5]).toEqual({
      sql: expect.stringContaining(`delete from leases where "key" = any($1::text[])`),
      params: [["job-worker:pool-dead", "job-worker:pool-older"]],
    });
    expect(statements.at(-1)?.sql).toBe("commit");
    expect(client.release).toHaveBeenCalledWith(false);
    expect(sink.events).toContainEqual(
      expect.objectContaining({
        message: "job.gave_up",
        "job.type": "task.callback",
        "job.queue_id": "41",
        error: expect.objectContaining({ message: ABANDONED_LAST_ATTEMPT_ERROR }),
      }),
    );
    expect(sink.events).toContainEqual(
      expect.objectContaining({
        message: "jobs.workers_unlocked",
        "workers.unlocked": 2,
        "jobs.gave_up": 1,
      }),
    );
  });

  it("leaves every lease alone until it has been lapsed for the grace period", async () => {
    const { pool, client, statements } = fakePool({ expired: [] });

    await createAbandonedWorkerSweeper(pool as never)();

    expect(statements.map((statement) => statement.sql)).toEqual([
      "begin",
      expect.stringContaining("from leases"),
      "commit",
    ]);
    expect(client.release).toHaveBeenCalledWith(false);
  });

  it("rolls the sweep back when unlocking fails, so the lease is not dropped without its locks", async () => {
    const { pool, client, statements } = fakePool({
      expired: [{ key: "job-worker:pool-dead" }],
      unlockError: new Error("function graphile_worker.force_unlock_workers does not exist"),
    });

    await expect(createAbandonedWorkerSweeper(pool as never)()).rejects.toThrow(
      "force_unlock_workers does not exist",
    );

    expect(statements.some((statement) => statement.sql.includes("delete from leases"))).toBe(
      false,
    );
    expect(statements.at(-1)?.sql).toBe("rollback");
    expect(client.release).toHaveBeenCalledWith(false);
  });

  it("discards a connection whose rollback failed", async () => {
    const { pool, client } = fakePool({
      expired: [{ key: "job-worker:pool-dead" }],
      unlockError: new Error("connection closed"),
      rollbackError: new Error("connection closed"),
    });

    await expect(createAbandonedWorkerSweeper(pool as never)()).rejects.toThrow(
      "connection closed",
    );

    expect(client.release).toHaveBeenCalledWith(true);
  });
});
