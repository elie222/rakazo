import { deferred } from "@autobots/core/test-async";
import { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GraphileJobPublisher } from "./wakeup.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

let pool: Pool | undefined;
function testPool(): Pool {
  pool ??= new Pool({ connectionString: databaseUrl, max: 4 });
  return pool;
}
afterEach(async () => {
  await pool?.end();
  pool = undefined;
});

describePostgres("Graphile named-queue order (PostgreSQL contract)", () => {
  it("says when the last unfinished job of a named queue is due, a replaced one in its place", async () => {
    const publisher = new GraphileJobPublisher(testPool());
    const suffix = `${process.pid}-${Date.now()}`;
    const queueName = `contract:pending-until:${suffix}`;
    const job = (key: string, runAt: Date, queue = queueName) => ({
      name: "history.compact" as const,
      payload: { threadId: key },
      availableAt: runAt,
      replaceKey: `${queue}:${key}`,
      queueName: queue,
      maxAttempts: 3,
    });
    const soon = new Date(Date.now() + 60 * 60 * 1000);
    const later = new Date(Date.now() + 2 * 60 * 60 * 1000);
    const elsewhere = new Date(Date.now() + 3 * 60 * 60 * 1000);
    const keys = [`${queueName}:soon`, `${queueName}:later`, `${queueName}-other:other`];
    const none = { until: null, own: false };
    try {
      expect(await publisher.pendingUntil(queueName)).toEqual(none);
      await publisher.enqueue(job("soon", soon));
      await publisher.enqueue(job("later", later));
      await publisher.enqueue(job("other", elsewhere, `${queueName}-other`));
      expect(await publisher.pendingUntil(queueName)).toEqual({ until: later, own: false });
      // With a job's key, only the jobs queued ahead of it count, as for its redelivery, and the
      // answer says whether it is queued itself.
      expect(await publisher.pendingUntil(queueName, keys[1])).toEqual({ until: soon, own: true });
      expect(await publisher.pendingUntil(queueName, keys[0])).toEqual({ until: null, own: true });
      expect(await publisher.pendingUntil(queueName, `${queueName}:missing`)).toEqual({
        until: later,
        own: false,
      });
      // A job written again under its key, in a transaction or not, keeps its id and so its place:
      // due after the job recorded behind it, it still counts as ahead of that one.
      const tx = {
        $executeRawUnsafe: (query: string, ...values: unknown[]) => testPool().query(query, values),
      };
      const idOf = "select id from graphile_worker._private_jobs where key = $1";
      const first = (await testPool().query(idOf, [keys[0]])).rows[0];
      const late = new Date(later.getTime() + 60_000);
      await publisher.enqueueIn(tx, job("soon", late));
      expect(await publisher.pendingUntil(queueName, keys[1])).toEqual({ until: late, own: true });
      await publisher.enqueue(job("soon", soon));
      expect((await testPool().query(idOf, [keys[0]])).rows[0]).toEqual(first);

      // A job that used up its tries is finished, though its row stays.
      await testPool().query(
        "update graphile_worker._private_jobs set attempts = max_attempts where key = $1",
        [keys[1]],
      );
      expect(await publisher.pendingUntil(queueName)).toEqual({ until: soon, own: false });
      // One on its last try while a worker holds it is not.
      await testPool().query(
        "update graphile_worker._private_jobs set attempts = max_attempts, locked_at = now(), locked_by = 'contract' where key = $1",
        [keys[1]],
      );
      expect(await publisher.pendingUntil(queueName)).toEqual({ until: later, own: false });

      await publisher.cancel(keys[0]!);
      await testPool().query("delete from graphile_worker._private_jobs where key = $1", [keys[1]]);
      expect(await publisher.pendingUntil(queueName)).toEqual(none);
    } finally {
      await testPool().query("delete from graphile_worker._private_jobs where key = any($1)", [
        keys,
      ]);
      await publisher.close();
    }
  });

  it("makes the followers at the head of a named queue due now, in their order", async () => {
    const publisher = new GraphileJobPublisher(testPool());
    const queueName = `contract:followers:${process.pid}-${Date.now()}`;
    const hour = 60 * 60 * 1000;
    const base = Date.now() + hour;
    const job = (name: string, runAt: number, follower: boolean, queue = queueName) => ({
      name: "messaging.inbound_settle" as const,
      payload: {
        provider: "contract",
        handle: `${queue}:${name}`,
        identityId: "contract",
        spaceId: "contract",
        botId: "contract",
        receivedAt: 0,
        text: "",
        attachments: [],
        ...(follower ? { follower: true } : {}),
      },
      availableAt: new Date(runAt),
      replaceKey: `${queue}:${name}`,
      queueName: queue,
      maxAttempts: 3,
    });
    const jobs = [
      // The one settling, then two that wait only for it, then one still downloading elsewhere
      // and the follower behind that.
      job("settling", base, false),
      job("first", base + 1, true),
      job("second", base + 2, true),
      job("downloading", base + hour, false),
      job("behind", base + hour + 1, true),
      job("elsewhere", base + 1, true, `${queueName}-other`),
    ];
    const runAt = async (key: string) =>
      (
        await testPool().query<{ run_at: Date }>(
          "select run_at from graphile_worker._private_jobs where key = $1",
          [key],
        )
      ).rows[0]!.run_at.getTime();
    const tx = {
      $executeRawUnsafe: (query: string, ...values: unknown[]) => testPool().query(query, values),
    };
    try {
      for (const queued of jobs) await publisher.enqueue(queued);
      // Held, so no worker of another suite takes a job made due here.
      await testPool().query(
        "update graphile_worker._private_job_queues set locked_at = now(), locked_by = 'contract' where queue_name = any($1)",
        [[queueName, `${queueName}-other`]],
      );
      const before = Date.now();
      await publisher.releaseFollowersIn(tx, queueName, jobs[0]!.replaceKey);
      const after = Date.now();
      const first = await runAt(jobs[1]!.replaceKey);
      expect(first).toBeGreaterThanOrEqual(before - 1_000);
      expect(first).toBeLessThanOrEqual(after);
      expect(await runAt(jobs[2]!.replaceKey)).toBe(first + 1);
      expect(await runAt(jobs[0]!.replaceKey)).toBe(base);
      expect(await runAt(jobs[3]!.replaceKey)).toBe(base + hour);
      expect(await runAt(jobs[4]!.replaceKey)).toBe(base + hour + 1);
      expect(await runAt(jobs[5]!.replaceKey)).toBe(base + 1);

      // A job running at the head holds its followers until it settles and releases them.
      await testPool().query(
        "update graphile_worker._private_jobs set locked_at = now(), locked_by = 'contract' where key = $1",
        [jobs[3]!.replaceKey],
      );
      await publisher.releaseFollowersIn(tx, queueName);
      expect(await runAt(jobs[4]!.replaceKey)).toBe(base + hour + 1);
    } finally {
      await testPool().query("delete from graphile_worker._private_jobs where key = any($1)", [
        jobs.map((queued) => queued.replaceKey),
      ]);
      await publisher.close();
    }
  });

  it("serializes overlapping cancel+release and follower enqueue+release transactions without deadlocking", async () => {
    const publisher = new GraphileJobPublisher(testPool());
    const queueName = `contract:lock-order:${process.pid}-${Date.now()}`;
    const hour = 60 * 60 * 1000;
    const base = Date.now() + hour;
    const job = (name: string, runAt: number, follower: boolean) => ({
      name: "messaging.inbound_settle" as const,
      payload: {
        provider: "contract",
        handle: `${queueName}:${name}`,
        identityId: "contract",
        spaceId: "contract",
        botId: "contract",
        receivedAt: 0,
        text: "",
        attachments: [],
        ...(follower ? { follower: true } : {}),
      },
      availableAt: new Date(runAt),
      replaceKey: `${queueName}:${name}`,
      queueName,
      maxAttempts: 3,
    });
    const keys = [
      `${queueName}:leader-1`,
      `${queueName}:follower-1`,
      `${queueName}:leader-2`,
      `${queueName}:follower-2`,
      `${queueName}:leader-3`,
    ];
    const runAt = async (key: string) =>
      (
        await testPool().query<{ run_at: Date }>(
          "select run_at from graphile_worker._private_jobs where key = $1",
          [key],
        )
      ).rows[0]?.run_at.getTime();
    const blockedOn = (holderPid: number) =>
      testPool()
        .query<{ pid: number }>(
          "select pid from pg_stat_activity where wait_event_type = 'Lock' and pg_blocking_pids(pid) @> array[$1::int]",
          [holderPid],
        )
        .then(({ rows }) => rows.map((row) => row.pid));
    const runTx = async (
      work: (
        tx: { $executeRawUnsafe: (query: string, ...values: unknown[]) => Promise<unknown> },
        pid: number,
      ) => Promise<void>,
    ) => {
      const client = await testPool().connect();
      try {
        await client.query("begin");
        const { rows } = await client.query<{ pid: number }>("select pg_backend_pid() as pid");
        const tx = {
          $executeRawUnsafe: (query: string, ...values: unknown[]) => client.query(query, values),
        };
        await work(tx, rows[0]!.pid);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    };

    const releases: Array<() => void> = [];
    const pending: Array<Promise<unknown>> = [];
    const track = <T>(op: Promise<T>): Promise<T> => {
      pending.push(
        op.then(
          () => undefined,
          () => undefined,
        ),
      );
      return op;
    };

    try {
      // Case 1: leader cancels and releases first, paused before commit while follower hands off.
      await publisher.enqueue(job("leader-1", base, false));
      await publisher.enqueue(job("follower-1", base + 10, false));
      await testPool().query(
        "update graphile_worker._private_job_queues set locked_at = now(), locked_by = 'contract' where queue_name = $1",
        [queueName],
      );
      const leader1Paused = deferred<number>();
      const allowLeader1Commit = deferred();
      releases.push(() => allowLeader1Commit.resolve());
      const before1 = Date.now();
      const txLeader1 = track(
        runTx(async (tx, pid) => {
          await publisher.lockQueueIn(tx, queueName);
          await publisher.cancelIn(tx, keys[0]!);
          await publisher.releaseFollowersIn(tx, queueName, keys[0]);
          leader1Paused.resolve(pid);
          await allowLeader1Commit.promise;
        }),
      );
      const leader1Pid = await leader1Paused.promise;
      const txFollower1 = track(
        runTx(async (tx) => {
          await publisher.lockQueueIn(tx, queueName);
          await publisher.enqueueIn(tx, job("follower-1", base + 1, true));
          await publisher.releaseFollowersIn(tx, queueName);
        }),
      );
      await vi.waitFor(async () => expect(await blockedOn(leader1Pid)).not.toEqual([]), {
        interval: 25,
        timeout: 5_000,
      });
      allowLeader1Commit.resolve();
      await Promise.all([txLeader1, txFollower1]);
      expect(await runAt(keys[0]!)).toBeUndefined();
      const due1 = await runAt(keys[1]!);
      expect(due1).toBeGreaterThanOrEqual(before1 - 1_000);
      expect(due1).toBeLessThanOrEqual(Date.now());
      await publisher.cancel(keys[1]!);

      // Case 2: follower replaces an already-committed follower row and pauses before commit while
      // leader cancels and releases; locking before mutations prevents both the race and deadlock.
      await publisher.enqueue(job("leader-2", base, false));
      await publisher.enqueue(job("follower-2", base + 2, true));
      const follower2Paused = deferred<number>();
      const allowFollower2Commit = deferred();
      releases.push(() => allowFollower2Commit.resolve());
      const before2 = Date.now();
      const txFollower2 = track(
        runTx(async (tx, pid) => {
          await publisher.lockQueueIn(tx, queueName);
          await publisher.enqueueIn(tx, job("follower-2", base + 1, true));
          await publisher.releaseFollowersIn(tx, queueName);
          follower2Paused.resolve(pid);
          await allowFollower2Commit.promise;
        }),
      );
      const follower2Pid = await follower2Paused.promise;
      const txLeader2 = track(
        runTx(async (tx) => {
          await publisher.lockQueueIn(tx, queueName);
          await publisher.cancelIn(tx, keys[2]!);
          await publisher.releaseFollowersIn(tx, queueName, keys[2]);
        }),
      );
      await vi.waitFor(async () => expect(await blockedOn(follower2Pid)).not.toEqual([]), {
        interval: 25,
        timeout: 5_000,
      });
      allowFollower2Commit.resolve();
      await Promise.all([txFollower2, txLeader2]);
      expect(await runAt(keys[2]!)).toBeUndefined();
      const due2 = await runAt(keys[3]!);
      expect(due2).toBeGreaterThanOrEqual(before2 - 1_000);
      expect(due2).toBeLessThanOrEqual(Date.now());
      await publisher.cancel(keys[3]!);

      // Case 3: releaseFollowersIn alone (as in settleInboundMessage) acquires the same lock.
      await publisher.enqueue(job("leader-3", base, false));
      const holderPaused = deferred<number>();
      const allowHolderCommit = deferred();
      releases.push(() => allowHolderCommit.resolve());
      const txHolder = track(
        runTx(async (tx, pid) => {
          await publisher.lockQueueIn(tx, queueName);
          holderPaused.resolve(pid);
          await allowHolderCommit.promise;
        }),
      );
      const holderPid = await holderPaused.promise;
      const txReleaseOnly = track(
        runTx(async (tx) => {
          await publisher.releaseFollowersIn(tx, queueName, keys[4]);
        }),
      );
      await vi.waitFor(async () => expect(await blockedOn(holderPid)).not.toEqual([]), {
        interval: 25,
        timeout: 5_000,
      });
      allowHolderCommit.resolve();
      await Promise.all([txHolder, txReleaseOnly]);
    } finally {
      for (const release of releases) release();
      await Promise.allSettled(pending);
      await testPool().query("delete from graphile_worker._private_jobs where key = any($1)", [
        keys,
      ]);
      await publisher.close();
    }
  });
});
