import { randomUUID } from "node:crypto";
import { teamChatAmbientJob } from "@rakazo/adapter-kit";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { Pool } from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { ABANDONED_LAST_ATTEMPT_ERROR } from "./job-give-up.js";
import { createAbandonedWorkerSweeper } from "./job-worker-leases.js";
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

describePostgres("abandoned worker sweep (PostgreSQL contract)", () => {
  it("frees a lapsed worker's jobs and named queues while leaving a live worker's alone", async () => {
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    const publisher = new GraphileJobPublisher(testPool());
    const run = randomUUID();
    const dead = `pool-dead-${run}`;
    const live = `pool-live-${run}`;
    const runningKey = `contract:sweep:running:${run}`;
    const lastKey = `contract:sweep:last:${run}`;
    const liveKey = `contract:sweep:live:${run}`;
    const deadQueue = `team_chat.ambient:${run}`;
    const liveQueue = `team_chat.ambient:${run}-live`;
    try {
      await publisher.enqueue({ ...teamChatAmbientJob(run, new Date()), replaceKey: runningKey });
      await publisher.enqueue({ ...teamChatAmbientJob(run, new Date()), replaceKey: lastKey });
      await publisher.enqueue({
        ...teamChatAmbientJob(`${run}-live`, new Date()),
        replaceKey: liveKey,
      });
      // The dead worker holds two jobs (one on its last attempt) and their queue; the live
      // worker holds its own job and queue.
      await testPool().query(
        `update graphile_worker._private_jobs
         set attempts = case when key = $2 then max_attempts else 1 end,
             locked_by = case when key = $3 then $4 else $5 end,
             locked_at = now()
         where key = any($1::text[])`,
        [[runningKey, lastKey, liveKey], lastKey, liveKey, live, dead],
      );
      await testPool().query(
        `update graphile_worker._private_job_queues
         set locked_at = now(), locked_by = case when queue_name = $1 then $2 else $3 end
         where queue_name = any($4::text[])`,
        [deadQueue, dead, live, [deadQueue, liveQueue]],
      );
      await testPool().query(
        `insert into leases ("key", "fence", "expiresAt")
         values ('job-worker:' || $1, nextval('leases_fence_seq'), now() - interval '5 minutes'),
                ('job-worker:' || $2, nextval('leases_fence_seq'), now() + interval '1 minute')`,
        [dead, live],
      );

      await createAbandonedWorkerSweeper(testPool())();

      const jobs = await testPool().query<{
        key: string;
        locked_by: string | null;
        last_error: string | null;
      }>(
        "select key, locked_by, last_error from graphile_worker._private_jobs where key = any($1::text[])",
        [[runningKey, lastKey, liveKey]],
      );
      const byKey = Object.fromEntries(jobs.rows.map((row) => [row.key, row]));
      expect(byKey[runningKey]?.locked_by).toBeNull();
      expect(byKey[lastKey]).toMatchObject({
        locked_by: null,
        last_error: ABANDONED_LAST_ATTEMPT_ERROR,
      });
      expect(byKey[liveKey]?.locked_by).toBe(live);

      const queues = await testPool().query<{ queue_name: string; locked_by: string | null }>(
        "select queue_name, locked_by from graphile_worker._private_job_queues where queue_name = any($1::text[])",
        [[deadQueue, liveQueue]],
      );
      const byQueue = Object.fromEntries(queues.rows.map((row) => [row.queue_name, row]));
      expect(byQueue[deadQueue]?.locked_by).toBeNull();
      expect(byQueue[liveQueue]?.locked_by).toBe(live);

      const leases = await testPool().query<{ key: string }>(
        "select key from leases where key = any($1::text[])",
        [[`job-worker:${dead}`, `job-worker:${live}`]],
      );
      expect(leases.rows.map((row) => row.key)).toEqual([`job-worker:${live}`]);
      expect(sink.events).toContainEqual(
        expect.objectContaining({
          message: "job.gave_up",
          "job.type": "team_chat.ambient",
          error: expect.objectContaining({ message: ABANDONED_LAST_ATTEMPT_ERROR }),
        }),
      );
    } finally {
      installLogger(createLogger({ service: "test", level: "off", sinks: [] }));
      await testPool().query(
        "delete from graphile_worker._private_jobs where key = any($1::text[])",
        [[runningKey, lastKey, liveKey]],
      );
      await testPool().query("delete from leases where key = any($1::text[])", [
        [`job-worker:${dead}`, `job-worker:${live}`],
      ]);
      await testPool().query(
        "delete from graphile_worker._private_job_queues where queue_name = any($1::text[])",
        [[deadQueue, liveQueue]],
      );
      await publisher.close();
    }
  });
});
