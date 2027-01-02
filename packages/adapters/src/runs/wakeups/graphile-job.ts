import type { BackgroundJob, JobTransaction } from "@rakazo/adapter-kit";
import { wrapJobPayload } from "@rakazo/logging";

export async function enqueueGraphileJob(
  tx: JobTransaction,
  job: BackgroundJob,
  payload = wrapJobPayload(job.payload),
): Promise<void> {
  if (job.name === "run.continue") throw new Error("Runs are not started inside a transaction");
  if (job.keepExisting) throw new Error("keepExisting is not supported inside a transaction");
  await tx.$executeRawUnsafe(
    `select graphile_worker.add_job($1::text, $2::json, queue_name => $3::text,
         run_at => $4::timestamptz, max_attempts => $5::int, job_key => $6::text)`,
    job.name,
    JSON.stringify(payload),
    job.queueName ?? null,
    // As text with its zone: a Date is sent as UTC wall-clock time with none, which a database
    // session in another time zone reads as local time.
    job.availableAt?.toISOString() ?? null,
    job.maxAttempts ?? null,
    job.replaceKey ?? null,
  );
}

export async function cancelGraphileJob(tx: JobTransaction, key: string): Promise<void> {
  await tx.$executeRawUnsafe("select graphile_worker.remove_job($1::text)", key);
}
