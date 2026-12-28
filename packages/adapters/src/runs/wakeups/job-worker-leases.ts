import type { DatabaseOutage } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { Job } from "graphile-worker";
import type { Pool } from "pg";
import { ABANDONED_LAST_ATTEMPT_ERROR, recordJobGaveUp } from "./job-give-up.js";

/** Key prefix in the shared leases table for a worker pool's liveness lease. */
const LEASE_PREFIX = "job-worker:";

/**
 * How long a worker's lease outlives its last renewal. A worker renews a fifth of this while its
 * runner lives, so one that is killed leaves its lease to lapse inside a minute instead of
 * holding its jobs and named queues for Graphile's four hours.
 */
export const JOB_WORKER_LEASE_TTL_MS = 60_000;

/**
 * How long past the lapse a worker's lease is left alone. A worker that stalls (a long pause, an
 * unreachable database) can wake up and finish the job it still holds, so its locks are freed only
 * after this margin, well past the point where a live worker would have renewed.
 */
export const JOB_WORKER_LEASE_GRACE_MS = 4 * 60_000;

/** Bounds one sweep; a larger backlog is swept by the following passes. */
const SWEEP_BATCH = 100;

const RENEW_LEASE_SQL = `
  insert into leases ("key", "fence", "expiresAt")
  values (
    $1::text,
    nextval('leases_fence_seq'),
    clock_timestamp() + $2::float8 * interval '1 millisecond'
  )
  on conflict ("key") do update
    set "fence" = excluded."fence", "expiresAt" = excluded."expiresAt"`;

const DELETE_LEASE_SQL = `delete from leases where "key" = $1::text`;

const DELETE_LEASES_SQL = `delete from leases where "key" = any($1::text[])`;

interface JobWorkerLease {
  /**
   * Stops renewing and deletes the row, once any renewal in flight has settled. Never rejects:
   * a lease that cannot be deleted lapses on its own after the TTL.
   */
  release(): Promise<void>;
}

/**
 * Keeps a row for the Graphile worker pool `workerId` alive in the shared leases table until it is
 * released. Graphile records the pool id as `locked_by` on the jobs and named queues it holds, so
 * the reconciler can free whatever a worker left locked when its lease lapses.
 */
export function startJobWorkerLease(
  pool: Pick<Pool, "query">,
  workerId: string,
  options: { outage?: DatabaseOutage; ttlMs?: number; heartbeatMs?: number } = {},
): JobWorkerLease {
  const ttlMs = options.ttlMs ?? JOB_WORKER_LEASE_TTL_MS;
  const heartbeatMs = options.heartbeatMs ?? ttlMs / 5;
  const key = `${LEASE_PREFIX}${workerId}`;
  let released = false;
  let renewing: Promise<void> | undefined;
  let releasing: Promise<void> | undefined;

  const renew = async () => {
    try {
      await pool.query(RENEW_LEASE_SQL, [key, ttlMs]);
      options.outage?.succeeded();
    } catch (error) {
      if (!options.outage?.failed(error, "job worker lease", { fromDatabaseConnection: true })) {
        getLogger().error("job worker lease renewal failed", error, {
          "queue.worker_id": workerId,
        });
      }
    }
  };

  // One renewal at a time: a database that stops answering must not pile up a heartbeat every tick.
  const heartbeat = () => {
    if (released || renewing) return;
    renewing = renew().finally(() => {
      renewing = undefined;
    });
  };

  const timer = setInterval(heartbeat, heartbeatMs);
  timer.unref?.();
  heartbeat();

  return {
    release() {
      released = true;
      clearInterval(timer);
      releasing ??= (async () => {
        // A renewal still in flight could write the row back after the delete below.
        await renewing;
        try {
          await pool.query(DELETE_LEASE_SQL, [key]);
        } catch (error) {
          if (
            !options.outage?.failed(error, "job worker lease", { fromDatabaseConnection: true })
          ) {
            getLogger().error("job worker lease release failed", error, {
              "queue.worker_id": workerId,
            });
          }
        }
      })();
      return releasing;
    },
  };
}

type LockedJob = Pick<
  Job,
  "id" | "task_identifier" | "payload" | "attempts" | "max_attempts" | "created_at"
>;

/**
 * Frees the jobs and named-queue locks of every worker whose lease lapsed at least `graceMs` ago,
 * covering every task kind and named queue rather than one recovery sweep per kind. A job that
 * died on its last attempt is reported as given up here: Graphile's own four-hour expiry would
 * unlock it silently, and the last-attempt scan only sees locks that old.
 */
export function createAbandonedWorkerSweeper(
  pool: Pick<Pool, "connect">,
  options: { graceMs?: number } = {},
): () => Promise<void> {
  const graceMs = options.graceMs ?? JOB_WORKER_LEASE_GRACE_MS;
  return async () => {
    const client = await pool.connect();
    let destroy = false;
    try {
      await client.query("begin");
      const expired = await client.query<{ key: string }>(
        `select "key" from leases
         where "key" like $1::text || '%'
           and "expiresAt" < clock_timestamp() - $2::float8 * interval '1 millisecond'
         order by "key"
         limit $3
         for update skip locked`,
        [LEASE_PREFIX, graceMs, SWEEP_BATCH],
      );
      if (expired.rows.length === 0) {
        await client.query("commit");
        return;
      }
      const keys = expired.rows.map((row) => row.key);
      const workers = keys.map((key) => key.slice(LEASE_PREFIX.length));
      const lastAttempts = await client.query<LockedJob>(
        `select jobs.id, tasks.identifier as task_identifier, jobs.payload, jobs.attempts,
           jobs.max_attempts, jobs.created_at
         from graphile_worker._private_jobs as jobs
         join graphile_worker._private_tasks as tasks on tasks.id = jobs.task_id
         where jobs.locked_by = any($1::text[]) and jobs.attempts >= jobs.max_attempts`,
        [workers],
      );
      for (const job of lastAttempts.rows) {
        recordJobGaveUp(job, new Error(ABANDONED_LAST_ATTEMPT_ERROR));
      }
      if (lastAttempts.rows.length > 0) {
        await client.query(
          `update graphile_worker._private_jobs
           set last_error = $2::text, updated_at = now()
           where id = any($1::bigint[])`,
          [lastAttempts.rows.map((job) => job.id), ABANDONED_LAST_ATTEMPT_ERROR],
        );
      }
      await client.query("select graphile_worker.force_unlock_workers($1::text[])", [workers]);
      await client.query(DELETE_LEASES_SQL, [keys]);
      await client.query("commit");
      getLogger().info("jobs.workers_unlocked", {
        "workers.unlocked": workers.length,
        "jobs.gave_up": lastAttempts.rows.length,
      });
    } catch (error) {
      try {
        await client.query("rollback");
      } catch {
        destroy = true;
      }
      throw error;
    } finally {
      client.release(destroy);
    }
  };
}
