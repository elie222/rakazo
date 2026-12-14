import type { SandboxProvider } from "@rakazo/adapter-kit";
import { deadlineSignal } from "@rakazo/core";
import type { Pool, PrismaClient } from "@rakazo/db";
import { Prisma, runAsSystem } from "@rakazo/db";
import { sandboxKindCapabilities } from "../computers/sandbox/sandbox-kind-capabilities.js";

export interface HomeCacheState {
  id: string;
  spaceId: string;
  userId: string;
  providerRef: string | null;
  kind: string;
  state: string;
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

export async function homeCacheState(homeKey: string, db: Pick<PrismaClient, "computer">) {
  const row = await runAsSystem("check whether a cached home can be removed", () =>
    db.computer.findUnique({
      where: { homeKey },
      select: {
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
      },
    }),
  );
  return row
    ? {
        id: row.id,
        restoreId: row.homeRestoreId,
        spaceId: row.spaceId,
        userId: row.userId,
        providerRef: row.providerRef,
        updatedAt: row.updatedAt,
        kind: row.kind,
        state: row.state,
        storedRevision: row.homeStorageId && row.homeStorageKey ? row.homeStorageRevision : null,
      }
    : undefined;
}

export function homeCacheLock(homeKey: string, mode: "wait" | "try") {
  const key = Prisma.sql`hashtext('home-cache'), hashtext(${homeKey})`;
  return mode === "wait"
    ? Prisma.sql`SELECT pg_advisory_xact_lock(${key})`
    : Prisma.sql`SELECT pg_try_advisory_xact_lock(${key}) AS acquired`;
}

/**
 * Keep the transaction open through the filesystem rename, without Prisma's interactive
 * transaction deadline. The row lock fences boot claims, including remote disk hydration.
 * Recursive deletion and provider calls stay outside the transaction.
 */
export function withHomeEvictionLock<T>(
  pool: Pool,
  homeKey: string,
  work: (current: HomeCacheState | undefined) => Promise<T>,
) {
  return runAsSystem("detach an idle cached home", async () => {
    const client = await pool.connect();
    let destroy = true;
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL idle_in_transaction_session_timeout = 0");
      const lock = homeCacheLock(homeKey, "try");
      const resultLock = await client.query<{ acquired: boolean }>(lock.text, lock.values);
      if (!resultLock.rows[0]?.acquired) {
        await client.query("ROLLBACK");
        destroy = false;
        return;
      }
      const locked = await client
        .query<HomeCacheState>(
          `SELECT id, "spaceId", "userId", kind, state, "providerRef", "homeRestoreId" AS "restoreId", "updatedAt" AT TIME ZONE 'UTC' AS "updatedAt",
          CASE WHEN "homeStorageId" IS NOT NULL AND "homeStorageKey" IS NOT NULL THEN "homeStorageRevision" END AS "storedRevision"
         FROM computers WHERE "homeKey" = $1 FOR UPDATE NOWAIT`,
          [homeKey],
        )
        .catch((error: unknown) => {
          // NOWAIT contention is a normal skip. A missing row still needs orphan cleanup.
          if ((error as { code?: string })?.code === "55P03") return undefined;
          throw error;
        });
      if (!locked) {
        await client.query("ROLLBACK");
        destroy = false;
        return;
      }
      const result = await work(locked.rows[0]);
      await client.query("COMMIT");
      destroy = false;
      return result;
    } finally {
      client.release(destroy);
    }
  });
}
