import { randomBytes } from "node:crypto";
import type { ComputerBackup } from "@rakazo/contracts";
import { ComputerHomeInventorySchema } from "@rakazo/contracts";
import { retry } from "@rakazo/core";
import type {
  ContentKeyRing,
  ContentLocation,
  DataKey,
  HeldLease,
  Pool,
  PrismaClient,
} from "@rakazo/db";
import {
  assertLeaseHeld,
  ContentDecryptionError,
  ciphertextKeyId,
  decryptText,
  encryptText,
  readJsonColumn,
  runAsSystem,
} from "@rakazo/db";
import type { CacheWork, HomeCacheState } from "./home-cache-lock.js";
import {
  HomeCacheBusyError,
  homeCacheLock,
  homeCacheState,
  retryCacheLock,
  withHomeCacheLock,
} from "./home-cache-lock.js";
import type { HomeVersions } from "./home-versions.js";
import {
  loadHomeVersions,
  pruneHomeVersions,
  recordHomeVersion,
  restoreHomeVersion,
  storedHomeRevisions,
} from "./home-versions.js";

/** Where a home's revisions are stored and the key that seals them. */
export interface StoredHome {
  /** Random, so object keys say nothing about the bot, user or space. */
  storageId: string;
  /** The current revision, or null before the first save. */
  revision: string | null;
  inventory?: (ComputerBackup & { revision: string }) | null;
  key: DataKey;
  restoreId: string | null;
}

export type ExportClaim = {
  state: "suspending";
  providerRef?: string;
  updatedAt: { gte: Date; lt: Date };
};

export type MountedHomeCheckpoint = { lease: HeldLease; at: Date; screenGeneration: number };

type HomePublication = {
  /** Keep a competing import as a restorable version without changing the current revision. */
  recoveryOf?: string;
  restoreId: string | null;
  isCurrent: (proposal?: string) => Promise<boolean>;
  writeProposal: () => Promise<string>;
  checkpoint?: MountedHomeCheckpoint;
};

/** The database side of stored homes: one row per home, deleted with its computer. */
export interface AgentHomeRecords {
  /** Undefined until the home is first saved, or when it has no computer. */
  load(homeKey: string): Promise<StoredHome | undefined>;
  /** Creates the storage id and data key on first save. Undefined when there is no computer. */
  create(homeKey: string): Promise<StoredHome | undefined>;
  /**
   * Moves the current revision from `from` to `to` and keeps `to` as a version; false when another
   * save got there first.
   */
  advance(
    homeKey: string,
    storageId: string,
    from: string | null,
    to: string,
    publication?: HomePublication,
    inventory?: ComputerBackup,
    claim?: ExportClaim,
  ): Promise<boolean>;
  /** Forgets the versions no longer kept and returns their revisions, never the current one. */
  prune(homeKey: string, storageId: string, now: Date): Promise<string[]>;
  /** The kept versions, current included. Undefined when the home is not stored. */
  versions(homeKey: string): Promise<HomeVersions | undefined>;
  /** Makes a kept version current, keeping the one it replaces. */
  restore(homeKey: string, storageId: string, revision: string): Promise<void>;
  /** The current and kept revisions of each storage id that still belongs to a home. */
  revisions(storageIds: readonly string[]): Promise<Map<string, Set<string>>>;
  cacheState(homeKey: string): Promise<HomeCacheState | undefined>;
  withCacheLock<T>(homeKey: string, work: CacheWork<T>): Promise<T>;
}

async function lockCache(tx: Pick<PrismaClient, "$queryRaw">, homeKey: string) {
  const rows = await tx.$queryRaw<{ acquired: boolean }[]>(homeCacheLock(homeKey));
  if (!rows[0]?.acquired) throw new HomeCacheBusyError();
}

/** Data keys live on the home's computer row, wrapped by the space's content key. */
export class PrismaAgentHomeRecords implements AgentHomeRecords {
  constructor(
    private readonly prisma: Pick<
      PrismaClient,
      "computer" | "computerHomeVersion" | "$transaction"
    >,
    private readonly ring: Pick<ContentKeyRing, "current" | "byId">,
    private readonly pool?: Pool,
  ) {}

  // The caller already decided who may use this home; the row only says where it is stored.
  private row(homeKey: string) {
    return runAsSystem("resolve where an agent home is stored", () =>
      this.prisma.computer.findUnique({
        where: { homeKey },
        select: {
          id: true,
          spaceId: true,
          homeStorageId: true,
          homeStorageKey: true,
          homeStorageRevision: true,
          homeInventory: true,
          homeRestoreId: true,
          homeRevisionAt: true,
          updatedAt: true,
        },
      }),
    );
  }

  /**
   * Lifecycle claims (booting, suspending) fence on the computer's updatedAt, so recording where
   * a home is stored must leave it unchanged. Writing it back would race a claim landing between
   * the read and the write, so the write also requires the value it read and retries if a claim
   * moved it. `alsoWrite` commits with the update or not at all. Resolves to the row as it was
   * before the write, or undefined when nothing matched.
   */
  private async updateKeepingClaim(
    reason: string,
    homeKey: string,
    where: Record<string, unknown>,
    data: Record<string, unknown>,
    alsoWrite?: (
      tx: Pick<PrismaClient, "computerHomeVersion">,
      row: { id: string; homeRevisionAt: Date | null; updatedAt: Date },
    ) => Promise<unknown>,
    lease?: HeldLease,
    isCurrent?: () => Promise<boolean>,
  ) {
    const moved = new Error("Computer lifecycle claim changed");
    return retry(
      async () => {
        const row = await this.row(homeKey);
        if (!row) return undefined;
        const updated = await retryCacheLock(() =>
          runAsSystem(reason, () =>
            this.prisma.$transaction(async (tx) => {
              if (lease) {
                lease.signal.throwIfAborted();
                await assertLeaseHeld(tx, lease);
              }
              if (isCurrent) {
                await lockCache(tx, homeKey);
                if (!(await isCurrent())) return false;
              }
              const { count } = await tx.computer.updateMany({
                where: { ...where, id: row.id, updatedAt: row.updatedAt },
                data: { ...data, updatedAt: row.updatedAt },
              });
              if (count === 1) await alsoWrite?.(tx, row);
              return count === 1;
            }),
          ),
        );
        if (updated) return row;
        const current = await this.row(homeKey);
        if (!current || current.updatedAt.getTime() === row.updatedAt.getTime()) return undefined;
        throw moved;
      },
      { attempts: 5, delayMs: 0, retryable: (error) => error === moved },
    ).catch((error: unknown) => {
      if (error !== moved) throw error;
      return undefined;
    });
  }

  async load(homeKey: string): Promise<StoredHome | undefined> {
    const row = await this.row(homeKey);
    if (!row?.homeStorageId || !row.homeStorageKey) return undefined;
    return {
      storageId: row.homeStorageId,
      revision: row.homeStorageRevision,
      inventory: readJsonColumn(
        ComputerHomeInventorySchema.nullable(),
        row.homeInventory,
        { table: "computers", column: "homeInventory", id: row.id },
        { fallback: null },
      ),
      restoreId: row.homeRestoreId,
      key: await this.unwrap({
        ...row,
        homeStorageId: row.homeStorageId,
        homeStorageKey: row.homeStorageKey,
      }),
    };
  }

  async create(homeKey: string): Promise<StoredHome | undefined> {
    const row = await this.row(homeKey);
    if (!row) return undefined;
    if (!row.homeStorageId) {
      const { key, wrapped } = createHomeKey(row.id, await this.ring.current(row.spaceId));
      // Two first saves can race; the loser uses the winner's key.
      await this.updateKeepingClaim(
        "create an agent home's storage key",
        homeKey,
        { homeStorageId: null },
        { homeStorageId: key.id, homeStorageKey: wrapped, homeStorageRevision: null },
      );
    }
    return this.load(homeKey);
  }

  async advance(
    homeKey: string,
    storageId: string,
    from: string | null,
    to: string,
    publication?: HomePublication,
    inventory?: ComputerBackup,
    claim?: ExportClaim,
  ) {
    const checkpoint = publication?.checkpoint;
    // Prisma can expire a transaction while a filesystem rename is still running.
    // Finish the rename under the cache lock first, then recheck the marker under
    // the publication lock. Never hold a pool connection while requesting another.
    const prepared =
      publication &&
      (await this.withCacheLock(homeKey, async (state, hasVersion) => {
        checkpoint?.lease.signal.throwIfAborted();
        const current = await state();
        if (
          current?.storageId !== storageId ||
          current.storedRevision !== from ||
          current.restoreId !== publication.restoreId ||
          !(await publication.isCurrent())
        )
          return undefined;
        // A recovery may have committed since the reader checked history. Its
        // version does not change the current revision, so check under this lock.
        if (publication.recoveryOf && (await hasVersion(storageId, publication.recoveryOf)))
          return undefined;
        return publication.writeProposal();
      }));
    const row = await this.updateKeepingClaim(
      "record an agent home's saved revision",
      homeKey,
      {
        homeStorageId: storageId,
        homeStorageRevision: from,
        // updateKeepingClaim also compares the latest row stamp. Keep the original
        // claim in AND so a retry cannot adopt a newer suspension on the same disk.
        ...(claim && { AND: [claim] }),
        ...(publication && { homeRestoreId: publication.restoreId }),
        ...(checkpoint && { state: "running", screenGeneration: checkpoint.screenGeneration }),
      },
      {
        homeStorageRevision: publication?.recoveryOf ? from : to,
        ...(inventory &&
          !publication?.recoveryOf && { homeInventory: { ...inventory, revision: to } }),
        ...(checkpoint && { homeRevision: to, homeRevisionAt: checkpoint.at }),
      },
      async (tx, before) => {
        await recordHomeVersion(tx, before, storageId, from, to);
        checkpoint?.lease.signal.throwIfAborted();
      },
      checkpoint?.lease,
      publication && (async () => prepared !== undefined && publication.isCurrent(prepared)),
    );
    return row !== undefined;
  }

  prune(homeKey: string, storageId: string, now: Date) {
    return pruneHomeVersions(this.prisma, homeKey, storageId, now);
  }

  versions(homeKey: string) {
    return loadHomeVersions(this.prisma, homeKey);
  }

  restore(homeKey: string, storageId: string, revision: string) {
    return restoreHomeVersion(this.prisma, homeKey, storageId, revision);
  }

  async withCacheLock<T>(homeKey: string, work: CacheWork<T>) {
    if (this.pool) return withHomeCacheLock(this.pool, homeKey, work);
    return retryCacheLock(() =>
      runAsSystem("coordinate home cache readers and eviction", () =>
        this.prisma.$transaction(async (tx) => {
          await lockCache(tx, homeKey);
          return work(
            () => homeCacheState(homeKey, tx),
            async (storageId, revision) =>
              (
                await tx.computerHomeVersion.findMany({
                  where: { storageId, revision },
                  select: { revision: true },
                })
              ).length > 0,
          );
        }),
      ),
    );
  }

  cacheState(homeKey: string) {
    return homeCacheState(homeKey, this.prisma);
  }

  revisions(storageIds: readonly string[]) {
    return storedHomeRevisions(this.prisma, storageIds);
  }

  /** A wrapped key copied to another computer row, or another space, fails to unwrap. */
  private async unwrap(row: {
    id: string;
    spaceId: string;
    homeStorageId: string;
    homeStorageKey: string;
  }): Promise<DataKey> {
    const spaceKeyId = ciphertextKeyId(row.homeStorageKey);
    if (!spaceKeyId) throw new ContentDecryptionError("Stored home key is malformed");
    const spaceKey = await this.ring.byId(spaceKeyId);
    if (spaceKey.spaceId !== row.spaceId)
      throw new ContentDecryptionError("Stored home key belongs to another space");
    const key = Buffer.from(
      decryptText(spaceKey, keyLocation(row.id, row.homeStorageId), row.homeStorageKey),
      "base64",
    );
    if (key.length !== 32) throw new ContentDecryptionError("Stored home key is malformed");
    return { id: row.homeStorageId, spaceId: row.spaceId, version: 1, key };
  }
}

function keyLocation(computerId: string, storageId: string): ContentLocation {
  return { table: "computers", column: "homeStorageKey", rowId: computerId, owner: storageId };
}

export function createHomeKey(computerId: string, spaceKey: DataKey) {
  const id = randomBytes(16).toString("hex");
  const key = randomBytes(32);
  return {
    key: { id, spaceId: spaceKey.spaceId, version: 1, key },
    wrapped: encryptText(spaceKey, keyLocation(computerId, id), key.toString("base64")),
  };
}
