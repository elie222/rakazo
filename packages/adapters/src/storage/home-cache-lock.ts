import type { SandboxProvider } from "@rakazo/adapter-kit";
import { deadlineSignal, retry } from "@rakazo/core";
import type { Pool, PoolClient, PrismaClient } from "@rakazo/db";
import { Prisma, runAsSystem } from "@rakazo/db";
import { sandboxKindCapabilities } from "../computers/sandbox/sandbox-kind-capabilities.js";

export interface HomeCacheState {
  id: string;
  spaceId: string;
  userId: string;
  providerRef: string | null;
  kind: string;
  state: string;
  storageId: string | null;
  storedRevision: string | null;
  restoreId: string | null;
  updatedAt: Date;
}

export interface HomeCacheOptions {
  pool?: Pool;
  sandbox?: Pick<SandboxProvider, "hasMountedHome">;
  signal?: AbortSignal;
}

export function sameComputer(
  before: HomeCacheState | undefined,
  current: HomeCacheState | undefined,
) {
  return (
    current?.id === before?.id &&
    current?.storageId === before?.storageId &&
    current?.restoreId === before?.restoreId &&
    current?.storedRevision === before?.storedRevision &&
    current?.kind === before?.kind &&
    current?.state === before?.state &&
    current?.providerRef === before?.providerRef &&
    current?.updatedAt.getTime() === before?.updatedAt.getTime()
  );
}

/** Probe optional mounts outside the lock. A changed lifecycle stamp invalidates the result. */
export async function canDetachHome(
  homeKey: string,
  row: HomeCacheState,
  { sandbox, signal }: HomeCacheOptions,
) {
  if (row.state === "booting") return false;
  const mount = sandboxKindCapabilities(row.kind).serverHomeMount;
  if (mount !== "optional") return mount === "never";
  // A missing pod in the current namespace says nothing about a live pod in a previous one.
  if (
    row.state !== "stopped" &&
    row.state !== "suspended" &&
    !(row.state === "error" && !row.providerRef)
  )
    return false;
  if (!sandbox?.hasMountedHome) return false;
  const operationId = "home-cache-cleanup";
  return (
    (await sandbox.hasMountedHome(
      { id: row.id, botId: homeKey, providerRef: row.providerRef ?? "", kind: row.kind },
      {
        operationId,
        traceId: operationId,
        spaceId: row.spaceId,
        userId: row.userId,
        signal: deadlineSignal(5000, signal),
      },
    )) === false
  );
}

const cacheFields = {
  id: true,
  spaceId: true,
  userId: true,
  providerRef: true,
  updatedAt: true,
  kind: true,
  state: true,
  homeStorageId: true,
  homeStorageKey: true,
  homeStorageRevision: true,
  homeRestoreId: true,
} as const;

type CacheRow = Prisma.ComputerGetPayload<{ select: typeof cacheFields }>;

function cacheState(row: CacheRow | null | undefined): HomeCacheState | undefined {
  if (!row) return;
  const { homeStorageId, homeStorageKey, homeStorageRevision, homeRestoreId, ...computer } = row;
  return {
    ...computer,
    storageId: homeStorageId,
    restoreId: homeRestoreId,
    storedRevision: homeStorageId && homeStorageKey ? homeStorageRevision : null,
  };
}

export async function homeCacheState(homeKey: string, db: Pick<PrismaClient, "computer">) {
  return runAsSystem("check whether a cached home can be removed", async () =>
    cacheState(await db.computer.findUnique({ where: { homeKey }, select: cacheFields })),
  );
}

export function homeCacheLock(homeKey: string) {
  return Prisma.sql`SELECT pg_try_advisory_xact_lock(hashtext('home-cache'), hashtext(${homeKey})) AS acquired`;
}

export class HomeCacheBusyError extends Error {
  constructor() {
    super("Home cache is busy");
  }
}

// A stalled filesystem operation must not tie up a connection per waiter.
// Retry outside the transaction, only when the lock was never acquired.
export function retryCacheLock<T>(work: () => Promise<T>) {
  return retry(work, {
    attempts: 8,
    delayMs: [20, 50, 100, 200, 400, 600, 800],
    retryable: (error) => error instanceof HomeCacheBusyError,
  });
}

async function tryCacheLock(client: PoolClient, homeKey: string) {
  const lock = homeCacheLock(homeKey);
  const result = await client.query<{ acquired: boolean }>(lock.text, lock.values);
  return result.rows[0]?.acquired;
}

// pg needs the same fields as Prisma, with the timestamp interpreted as UTC.
const columns = Object.keys(cacheFields).map((field) =>
  field === "updatedAt" ? `"updatedAt" AT TIME ZONE 'UTC' AS "updatedAt"` : `"${field}"`,
);
const CACHE_STATE = `SELECT ${columns.join(", ")} FROM computers WHERE "homeKey" = $1`;

/** A transaction deadline cannot cancel a filesystem operation that is already in flight. */
function cacheTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>) {
  return runAsSystem("coordinate home cache operations", async () => {
    const client = await pool.connect();
    let destroy = true;
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL idle_in_transaction_session_timeout = 0");
      let result: T;
      try {
        result = await work(client);
      } catch (error) {
        await client.query("ROLLBACK");
        destroy = false;
        throw error;
      }
      await client.query("COMMIT");
      destroy = false;
      return result;
    } finally {
      client.release(destroy);
    }
  });
}

export type CacheWork<T> = (
  state: () => Promise<HomeCacheState | undefined>,
  hasVersion: (storageId: string, revision: string) => Promise<boolean>,
) => Promise<T>;

export function withHomeCacheLock<T>(pool: Pool, homeKey: string, work: CacheWork<T>) {
  return retryCacheLock(() =>
    cacheTransaction(pool, async (client) => {
      if (!(await tryCacheLock(client, homeKey))) throw new HomeCacheBusyError();
      return work(
        async () => cacheState((await client.query<CacheRow>(CACHE_STATE, [homeKey])).rows[0]),
        async (storageId, revision) =>
          (
            await client.query(
              'SELECT 1 FROM computer_home_versions WHERE "storageId" = $1 AND revision = $2',
              [storageId, revision],
            )
          ).rowCount === 1,
      );
    }),
  );
}

/** The row lock fences boot claims. Busy homes wait for a later sweep. */
export function withHomeEvictionLock<T>(
  pool: Pool,
  homeKey: string,
  work: (current: HomeCacheState | undefined) => Promise<T>,
) {
  return cacheTransaction(pool, async (client) => {
    if (!(await tryCacheLock(client, homeKey))) return;
    const locked = await client
      .query<CacheRow>(`${CACHE_STATE} FOR UPDATE NOWAIT`, [homeKey])
      .catch((error: unknown) => {
        // COMMIT rolls back an aborted transaction. Keep the connection for the next user.
        if ((error as { code?: string })?.code === "55P03") return undefined;
        throw error;
      });
    if (locked) return work(cacheState(locked.rows[0]));
  });
}
