import type { DataKey, HeldLease } from "@rakazo/db";
import type { HomeCacheState } from "./home-cache-lock.js";
import type { HomeVersions } from "./home-versions.js";

/** Where a home's revisions are stored and the key that seals them. */
export interface StoredHome {
  /** Random, so object keys say nothing about the bot, user or space. */
  storageId: string;
  /** The current revision, or null before the first save. */
  revision: string | null;
  key: DataKey;
  restoreId: string | null;
}

export type MountedHomeCheckpoint = { lease: HeldLease; at: Date; screenGeneration: number };
export type HomePublication = {
  restoreId: string | null;
  isCurrent?: () => Promise<boolean>;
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
  withCacheLock<T>(
    homeKey: string,
    work: (state: () => Promise<HomeCacheState | undefined>) => Promise<T>,
  ): Promise<T>;
}
