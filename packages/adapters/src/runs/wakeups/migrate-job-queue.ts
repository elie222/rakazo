import { makeWorkerUtils } from "graphile-worker";

/**
 * Install or upgrade graphile-worker's schema. Runs as the migration role during
 * `pnpm db:migrate`, so the runtime role only needs grants on that schema.
 */
export async function migrateJobQueue(connectionString: string): Promise<void> {
  const utils = await makeWorkerUtils({ connectionString });
  try {
    await utils.migrate();
  } finally {
    await utils.release();
  }
}
