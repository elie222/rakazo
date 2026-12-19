import { createHash } from "node:crypto";
import type { StatsFs } from "node:fs";
import { mkdir, stat, statfs } from "node:fs/promises";
import path from "node:path";
import type {
  AdapterContext,
  AgentHomeStore,
  ObjectStorage,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import { WorkspaceTooLargeError } from "@rakazo/adapter-kit";
import { retry, settleWithTimeout } from "@rakazo/core";
import { ContentDecryptionError, LeaseLostError, openArtifact } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { sandboxKindCapabilities } from "../computers/sandbox/sandbox-kind-capabilities.js";
import { LocalAgentHomeStore, newRevision } from "./home.js";
import type { HomeArchiveLimits } from "./home-archive.js";
import {
  checkHomeArchive,
  DEFAULT_HOME_ARCHIVE_LIMITS,
  hashHomeArchive,
  packHome,
  unpackHome,
} from "./home-archive.js";
import { decodeHome } from "./home-blocks.js";
import type { HomeCacheOptions, HomeCacheState } from "./home-cache-lock.js";
import { canDetachHome, sameComputer, withHomeEvictionLock } from "./home-cache-lock.js";
import { HOMES_PREFIX, objectKey, sealedHome, sealedId } from "./home-object.js";
import type { AgentHomeRecords, MountedHomeCheckpoint, StoredHome } from "./home-records.js";
import { RemoteDiskAgentHomeStore } from "./home-remote-disk.js";
import type { HomeVersion } from "./home-versions.js";
import {
  cacheProposal,
  HomeSaveConflictError,
  HomeVersionNotFoundError,
  proposalSuperseded,
} from "./home-versions.js";
import { stagingPeers } from "./workspace-staging.js";

// Bot and profile deletion run back to back. Bound the index to one immutable
// archive and fall back to scanning if a team has too many entries.
function teamEntries(key: string) {
  const entries = new Set<string>();
  const isTeamEntry = (name: string) => /^(bots|\.browser-profiles)\/[^/]+$/.test(name);
  return {
    key,
    record(name: string) {
      if (entries.size < 4096 && isTeamEntry(name)) entries.add(name);
    },
    contains(targets: string[]) {
      if (entries.size >= 4096 || !targets.every(isTeamEntry)) return undefined;
      return targets.some((name) => entries.has(name));
    },
  };
}

type FileEdit = { filePath: string; content: string };

/** A remote computer's cached copy nothing has read for this long is removed. */
export const IDLE_CACHE_MS = 60 * 60_000;
/** An export in progress marks its copy as used this often. */
const READER_HEARTBEAT_MS = 5 * 60_000;
/** Revisions left by a crashed save are removed once they are clearly not in progress. */
const STALE_REVISION_MS = 24 * 60 * 60_000;
/** Folder removal starts over this many times when another process saves the home meanwhile. */
const REMOVE_FOLDERS_ATTEMPTS = 3;

export type { AgentHomeRecords, StoredHome } from "./home-records.js";

class StaleHomeCacheError extends Error {
  constructor() {
    super("The cached home is older than its stored revision");
    this.name = "StaleHomeCacheError";
  }
}

export { HomeSaveConflictError } from "./home-versions.js";

/**
 * Homes whose source of truth is object storage, with `DATA_DIR/homes` as a local cache.
 *
 * Each save packs the home into one archive, seals it with the home's data key (64 KiB
 * AES-256-GCM segments bound to the storage id and revision), and uploads it as
 * `homes/<storage id>/<revision>`. The database then moves the home to that revision. A few earlier
 * revisions, spread over recent days (`keptHomeRevisions`), stay restorable; the rest are deleted.
 * Reads first bring the cache up to the stored revision, so a cache that was removed, or that
 * another host replaced, is downloaded again.
 *
 * Docker computers keep mounting the cached directory (this extends `LocalAgentHomeStore`);
 * their checkpoints upload it. Remote computers' saves upload straight from their staged files,
 * and their cached copy, used only to restore and read them, is removed after an hour unread.
 * Sandboxes never see storage credentials or object URLs: files still reach them only through
 * checkout and workspace import.
 */
export class ObjectAgentHomeStore extends LocalAgentHomeStore {
  /** Exports in progress per home, which eviction waits out. */
  private lastTeamEntries?: ReturnType<typeof teamEntries>;
  private readonly readers = new Map<string, number>();
  // A corrected edit gets a new revision immediately. Retry unchanged bytes daily
  // in case the files were corrected outside the import path.
  private readonly oversizedEdits = new Map<string, number>();
  private recoveringEdits?: Promise<void>;

  constructor(
    root: string,
    private readonly storage: ObjectStorage,
    private readonly records: AgentHomeRecords,
    private readonly limits: HomeArchiveLimits = DEFAULT_HOME_ARCHIVE_LIMITS,
    saveLimits?: WorkspaceExportLimits,
    private readonly compress = false,
  ) {
    super(root, saveLimits);
  }

  override describe() {
    return {
      id: "object-storage",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { revisions: false },
    };
  }

  override async checkout(botId: string, dest: string, context: AdapterContext) {
    return this.reading(botId, () => super.checkout(botId, dest, context));
  }

  override async *exportRoot(botId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const done = this.startReading(botId);
    try {
      await this.hydrate(botId, { signal });
      yield* super.exportRoot(botId, signal);
    } finally {
      done();
    }
  }

  override async readFile(
    botId: string,
    filePath: string,
    context: AdapterContext,
    options?: { maxBytes?: number },
  ) {
    return this.reading(botId, () => super.readFile(botId, filePath, context, options));
  }

  override async list(botId: string, dirPath: string, context: AdapterContext) {
    return this.reading(botId, () => super.list(botId, dirPath, context));
  }

  /** Hydrates, then reads the cached copy with eviction held off until the read ends. */
  private async reading<T>(botId: string, read: () => Promise<T>): Promise<T> {
    const done = this.startReading(botId);
    try {
      await this.hydrate(botId);
      return await read();
    } finally {
      done();
    }
  }

  /**
   * Counts a read of the cached copy, which eviction here waits out. A long read also keeps the
   * copy marked as used, so other processes' idle eviction leaves it alone.
   */
  private startReading(botId: string) {
    this.readers.set(botId, (this.readers.get(botId) ?? 0) + 1);
    const timer = setInterval(
      () =>
        void bestEffort(
          "refresh active home read",
          this.records.withCacheLock(botId, () => this.touchRevision(botId)),
        ),
      READER_HEARTBEAT_MS,
    );
    timer.unref();
    return () => {
      clearInterval(timer);
      const left = (this.readers.get(botId) ?? 1) - 1;
      if (left) this.readers.set(botId, left);
      else this.readers.delete(botId);
    };
  }

  override async writeFile(
    botId: string,
    filePath: string,
    content: string,
    _context: AdapterContext,
  ) {
    await retry(
      () => this.reading(botId, () => this.saveCache(botId, undefined, { filePath, content })),
      {
        attempts: 3,
        delayMs: 0,
        retryable: (error) => error instanceof StaleHomeCacheError,
      },
    );
  }

  /**
   * Removes the folders from the stored copy too, so no host or later boot gets them back.
   * A remote computer can save between the download and this save (deleting a bot stops its
   * runs, which saves the computer); its files are then the stored copy, so removal starts
   * over from them. A Docker computer's mounted copy is never replaced, so that still fails.
   */
  override async removeFolders(botId: string, parent: string, names: readonly string[]) {
    return retry(() => this.reading(botId, () => this.removeFoldersOnce(botId, parent, names)), {
      attempts: REMOVE_FOLDERS_ATTEMPTS,
      delayMs: 0,
      retryable: async (error) =>
        (error instanceof StaleHomeCacheError || error instanceof HomeSaveConflictError) &&
        !(await this.isLiveCache(botId)),
    });
  }

  private async removeFoldersOnce(botId: string, parent: string, names: readonly string[]) {
    const home = await this.records.load(botId);
    const stored = home?.revision;
    const before = await this.localRevision(botId);
    const pending = cacheProposal(before);
    const unsavedEdit = pending?.edit && pending.revision !== stored;
    const removed = await super.removeFolders(botId, parent, names);
    if (!removed) {
      if (!stored || before === stored) return false;
      // A concurrent save may have packed the folder before we removed it, even
      // when its proposal has since committed. Check the archive before reporting success.
      const targets = names.map((name) => path.posix.join(parent, name));
      const key = objectKey(home.storageId, stored);
      let present =
        this.lastTeamEntries?.key === key ? this.lastTeamEntries.contains(targets) : undefined;
      if (present === undefined) {
        const index = teamEntries(key);
        const wanted = new Set(targets);
        present = false;
        await checkHomeArchive(this.download(home, stored), this.limits, (entry) => {
          index.record(entry);
          if (wanted.has(entry)) present = true;
        });
        this.lastTeamEntries = index;
      }
      if (!present) return false;
    }
    await this.revise(botId).catch(async (error) => {
      // Before publication, restore stored folders so a retry can remove them again.
      // After publication, keep the live copy: the UPDATE may have committed without a
      // reply. Hydration settles it before a retry inspects the folders. A home never
      // stored keeps its only copy.
      if (stored && !unsavedEdit) {
        const remove = await this.withBotWrite(botId, () =>
          this.records.withCacheLock(botId, async () => {
            if ((await this.localRevision(botId)) === before) return this.detachIdleCache(botId);
          }),
        );
        await remove?.();
      }
      // The computer was deleted meanwhile, and its stored home with it.
      if (!(await this.records.cacheState(botId))) return;
      throw error;
    });
    return removed;
  }

  /**
   * Saves the cached copy, which a Docker computer has been changing in place. Refused when
   * the cache is missing or older than the stored revision, so a stale or empty copy never
   * replaces a newer one, even if another host saves while this one packs.
   */
  override async revise(botId: string, checkpoint?: MountedHomeCheckpoint): Promise<string> {
    return this.saveCache(botId, checkpoint);
  }

  private saveCache(botId: string, checkpoint?: MountedHomeCheckpoint, edit?: FileEdit) {
    return this.withBotWrite(botId, async () => {
      checkpoint?.lease.signal.throwIfAborted();
      const { stored, local, marker } = await this.loadCacheRevision(botId, "save");
      const base = stored?.revision ?? null;
      if (base && (local !== base || !(await this.hasCache(botId))))
        throw new StaleHomeCacheError();
      return (
        await this.upload(botId, {
          base,
          checkpoint,
          edit,
          marker,
          restoreId: stored?.restoreId ?? null,
        })
      ).revision;
    });
  }

  /**
   * Saves a remote computer's exported files from `src` without copying them into the cache.
   * A cached copy this makes stale is downloaded again when next read, and removed once idle.
   */
  override async commit(botId: string, src: string, _context: AdapterContext): Promise<string> {
    return this.withBotWrite(
      botId,
      async () => (await this.upload(botId, { source: src })).revision,
    );
  }

  /**
   * Removes this host's copy of a remote computer's home once the bucket holds it and no export
   * here is reading it; it is downloaded again when next needed. A copy this host downloaded from
   * storage is still a cache when the record no longer names a revision (retention deleted the
   * home), so it goes too, as hydrate does on read. A home never stored keeps its only copy.
   * Never call it for a Docker computer, which works directly in the copy.
   */
  async evictCache(
    botId: string,
    options: HomeCacheOptions & { idleBefore?: number; pendingEdits?: string[] } = {},
  ): Promise<boolean> {
    const { idleBefore, signal, pool } = options;
    const idle = async () => {
      if (signal?.aborted || this.readers.has(botId)) return false;
      if (idleBefore === undefined) return true;
      const used = await this.revisionUsedAt(botId);
      return used !== undefined && used <= idleBefore;
    };
    if (!(await idle())) return false;
    let before = await this.records.cacheState(botId);
    if (before && !(await canDetachHome(botId, before, options))) return false;
    if (this.isWriting(botId)) return false;
    let marker = await this.localRevision(botId);
    const proposal = cacheProposal(marker);
    let keepRejected = false;
    if (
      proposal &&
      before &&
      proposal.storageId === before.storageId &&
      (proposal.base === before.storedRevision ||
        (proposal.edit && before.storedRevision && proposal.revision !== before.storedRevision)) &&
      !(await proposalSuperseded(this.records, botId, proposal, before.restoreId))
    ) {
      if (
        !proposal.edit ||
        proposal.checkpoint ||
        idleBefore === undefined ||
        signal?.aborted ||
        !marker
      )
        return false;
      if (options.pendingEdits) {
        options.pendingEdits.push(botId);
        return false;
      }
      const stored = await this.records.load(botId);
      if (
        stored?.storageId !== proposal.storageId ||
        stored.revision !== before.storedRevision ||
        stored.restoreId !== before.restoreId ||
        this.isWriting(botId)
      )
        return false;
      const original = marker;
      if (proposal.base === stored.revision) {
        // A failed import may be the only copy. Retry it against its original base.
        if (this.oversizedEdits.has(proposal.revision)) return false;
        const saved = await this.withBotWrite(botId, async () => {
          if (!(await idle()) || (await this.localRevision(botId)) !== original) return;
          return this.upload(botId, { recovery: stored, marker: original, signal }).catch(
            (error: unknown) => {
              if (!(error instanceof WorkspaceTooLargeError)) throw error;
              this.oversizedEdits.set(proposal.revision, Date.now());
              return undefined;
            },
          );
        });
        if (!saved) return false;
        marker = await this.localRevision(botId);
        if (cacheProposal(marker)?.revision !== saved.revision) return false;
        before = { ...before, storedRevision: saved.revision };
      } else {
        // A competing checkpoint won. Keep the import in history only.
        const recovery = await this.withBotWrite(botId, () =>
          this.resolveCacheRevision(botId, stored, original, "read", signal),
        );
        if (!recovery.recoveredMarker && !recovery.keepRejected) return false;
        marker = recovery.recoveredMarker ?? original;
        keepRejected = !!recovery.keepRejected;
      }
    }
    const detach = async (current: HomeCacheState | undefined) => {
      if (!sameComputer(before, current) || marker !== (await this.localRevision(botId))) return;
      if (!current?.storedRevision && !(await this.isDownloaded(botId))) return;
      if ((await idle()) && !signal?.aborted)
        return this.detachIdleCache(botId, signal, keepRejected);
    };
    if (this.isWriting(botId)) return false;
    const remove = await this.withBotWrite(botId, () =>
      pool
        ? withHomeEvictionLock(pool, botId, detach)
        : this.records.withCacheLock(botId, async (state) => detach(await state())),
    );
    if (!remove) return false;
    await remove();
    return true;
  }

  /** Leave several reader heartbeats even when disk space is low. */
  async evictIdleCaches(
    now = Date.now(),
    options: HomeCacheOptions & { space?: Pick<StatsFs, "bavail" | "blocks"> } = {},
  ): Promise<number> {
    const { space, signal } = options;
    for (const [revision, rejectedAt] of this.oversizedEdits) {
      if (now - rejectedAt >= 24 * 60 * 60_000) this.oversizedEdits.delete(revision);
    }
    const homes = await this.localHomes();
    const disk =
      space ??
      (await bestEffort(
        "check free space for home cache cleanup",
        statfs(path.join(this.root, "homes")).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
          return undefined;
        }),
      ));
    const idleMs = disk && disk.bavail < disk.blocks / 4 ? 3 * READER_HEARTBEAT_MS : IDLE_CACHE_MS;
    await this.removeRejectedHomes(now - idleMs, signal);
    let evicted = 0;
    const sweep = async (keys: string[], pendingEdits?: string[]) => {
      for (const botId of keys) {
        if (signal?.aborted) break;
        if (
          await bestEffort(
            "evict idle home cache",
            this.evictCache(botId, { ...options, idleBefore: now - idleMs, pendingEdits }),
          )
        )
          evicted += 1;
      }
    };
    // Reclaim downloads first. Recheck each pending home from scratch before
    // recovery and let the next scheduled sweep run even if storage stalls.
    const pending: string[] = [];
    await sweep(homes, pending);
    if (pending.length && !signal?.aborted && !this.recoveringEdits) {
      this.recoveringEdits = sweep(pending).finally(() => {
        this.recoveringEdits = undefined;
      });
      await settleWithTimeout(this.recoveringEdits, 30_000);
    }
    return evicted;
  }

  /**
   * Brings the cached copy up to the stored revision. A home never saved to object storage
   * keeps its local copy, so homes from before object storage keep working until they are
   * migrated or next saved. A remote computer's copy of a stored home whose stored copy was
   * since deleted is removed, so the deleted files never reach a computer again.
   */
  async hydrate(
    botId: string,
    { mount, signal }: { mount?: "fresh" | "reconnect"; signal?: AbortSignal } = {},
  ): Promise<void> {
    await this.withBotWrite(botId, () =>
      retry(
        async () => {
          signal?.throwIfAborted();
          // A running computer's mounted copy can be newer than any save, so it is never replaced.
          // A folder whose revision was forgotten is not that copy, even once something recreates it.
          if (
            mount === "reconnect" &&
            (await this.localRevision(botId)) &&
            (await this.hasCache(botId))
          )
            return;
          // A reader either refreshes the idle cutoff before eviction or sees the detached copy gone.
          const marker = await this.records.withCacheLock(botId, async () => {
            await this.touchRevision(botId);
            return this.localRevision(botId);
          });
          const { stored, local, fromStorage, recoveredMarker, keepRejected } =
            await this.loadCacheRevision(botId, mount === "fresh" ? "boot" : "read", signal);
          signal?.throwIfAborted();
          const publish = (install: () => Promise<void>) =>
            this.records.withCacheLock(botId, async (state) => {
              const current = await state();
              signal?.throwIfAborted();
              if (
                (current?.storedRevision ?? null) !== (stored?.revision ?? null) ||
                (current?.restoreId ?? null) !== (stored?.restoreId ?? null) ||
                (await this.localRevision(botId)) !== (recoveredMarker ?? marker)
              )
                throw new StaleHomeCacheError();
              await install();
            });
          if (!stored?.revision) {
            if (fromStorage && !(await this.isLiveCache(botId)))
              await publish(() => this.removeCopy(botId));
            return;
          }
          // A removed cache directory leaves its marker behind; only a present copy counts.
          if (local === stored.revision && (await this.hasCache(botId))) {
            // Copies downloaded before downloads were recorded are recognized by matching the revision.
            if (!fromStorage) await this.markDownloaded(botId);
            return;
          }
          const revision = stored.revision;
          await this.replaceHome(
            botId,
            async (staging) => {
              const claim = await this.createStaging();
              try {
                await unpackHome(
                  this.download(stored, revision, signal),
                  staging,
                  this.limits,
                  signal,
                  stagingPeers(claim.path),
                );
              } finally {
                await claim.remove();
              }
              signal?.throwIfAborted();
            },
            (install) =>
              publish(async () => {
                await install(keepRejected);
                await this.markDownloaded(botId);
                await super.writeRevision(botId, revision);
              }),
          );
        },
        { attempts: 3, delayMs: 0, retryable: (error) => error instanceof StaleHomeCacheError },
      ),
    );
  }

  /**
   * Cached saves retain their proposed revision and base in the marker. Unlike a plain
   * downloaded revision, this is a live copy: an unresolved or competing save must never
   * cause hydration to replace it before another copy is safe.
   */
  private async loadCacheRevision(
    botId: string,
    mode: "read" | "save" | "boot",
    signal?: AbortSignal,
  ) {
    // Read in this order: a newly stored revision must see the proposal published before
    // its UPDATE, even when another process saves while the database read is in flight.
    const stored = await this.records.load(botId);
    const marker = await this.localRevision(botId);
    return { marker, ...(await this.resolveCacheRevision(botId, stored, marker, mode, signal)) };
  }

  private async resolveCacheRevision(
    botId: string,
    stored: StoredHome | undefined,
    local: string | undefined,
    mode: "read" | "save" | "boot",
    signal?: AbortSignal,
  ) {
    const pending = cacheProposal(local);
    if (!pending) return { stored, local, fromStorage: await this.isDownloaded(botId) };
    // A published proposal means the copy is, or was, stored.
    const fromStorage = true;
    if (!(await this.hasCache(botId))) return { stored, local: undefined, fromStorage };
    // An explicit restore supersedes this proposal even on a fresh Docker boot.
    // A reconnect to a live mount already returned before reaching this point.
    if (stored?.storageId === pending.storageId && (pending.restoreId ?? null) !== stored.restoreId)
      return { stored, local: undefined, fromStorage };
    // A rejected checkpoint can describe live files on a reconnect, but it
    // cannot stand in for a saved revision when provisioning a new mount.
    if (
      mode === "boot" &&
      pending.checkpoint &&
      stored?.revision &&
      stored.revision !== pending.revision
    )
      return { stored, local: undefined, fromStorage, keepRejected: true };
    if (
      stored?.storageId !== pending.storageId ||
      (stored.revision !== pending.revision && stored.revision !== pending.base)
    ) {
      if (await this.isLiveCache(botId)) throw new HomeSaveConflictError();
      // Before replacing a conflicting import, keep its bytes in version history.
      if (pending.edit && local && stored?.storageId === pending.storageId && stored.revision) {
        // Wait for any transaction that installed this recovery marker before
        // checking version history. A rollback leaves the edit pending.
        await this.records.withCacheLock(botId, async () => {
          if ((await this.localRevision(botId)) !== local) throw new StaleHomeCacheError();
        });
        if (await proposalSuperseded(this.records, botId, pending, stored.restoreId))
          return { stored, local: undefined, fromStorage };
        const recovered = await this.upload(botId, {
          recovery: stored,
          marker: local,
          conflict: true,
          signal,
        }).catch((error: unknown) => {
          if (error instanceof WorkspaceTooLargeError) return undefined;
          throw error;
        });
        if (!recovered) return { stored, local: undefined, fromStorage, keepRejected: true };
        // A failed download can now retry without creating another recovery version.
        await this.records.withCacheLock(botId, async () => {
          if (cacheProposal(await this.localRevision(botId))?.revision !== recovered.revision)
            throw new StaleHomeCacheError();
          await super.writeRevision(botId, recovered.revision, true);
        });
        return { stored, local: undefined, fromStorage, recoveredMarker: recovered.revision };
      }
      return { stored, local: undefined, fromStorage };
    }
    if (stored.revision === pending.revision)
      return { stored, local: pending.revision, fromStorage };
    if (await proposalSuperseded(this.records, botId, pending, stored.restoreId))
      return { stored, local: undefined, fromStorage };
    // An edit can still be uploading, or need correction before it fits. Readers must
    // neither race its writer nor require a successful upload to open the local copy.
    // Reads must never retry a fenced checkpoint without the lease and generation.
    // An explicit save already packs the current bytes with its own claim.
    if (pending.edit || pending.checkpoint || mode === "save")
      return { stored, local: pending.base, fromStorage: stored.revision !== null };
    // Still at the base: save the latest local bytes with the usual compare-and-swap.
    // Never republish the old upload: it may have been swept during the outage.
    const { revision } = await this.upload(botId, {
      recovery: stored,
      marker: local,
      signal,
    });
    return { stored: { ...stored, revision }, local: revision, fromStorage };
  }

  /**
   * Stops trusting the revision of a cached copy that is gone, so a folder recreated later (by a
   * boot, the Docker supervisor or a failed start) is downloaded into rather than taken for that
   * copy. Only the marker is cleared, never files: a read in another process may be restoring
   * the folder meanwhile, and that copy is then merely downloaded again before the next boot.
   */
  async forgetMissingCache(botId: string): Promise<void> {
    await this.withBotWrite(botId, async () => {
      if (!(await this.hasCache(botId)) && (await this.localRevision(botId)))
        await super.writeRevision(botId, "");
    });
  }

  private async isLiveCache(botId: string) {
    const kind = (await this.records.cacheState(botId))?.kind;
    return kind === undefined || sandboxKindCapabilities(kind).serverHomeMount === "always";
  }

  private async hasCache(botId: string) {
    await this.recoverInterruptedCommit(botId);
    return stat(this.pathFor(botId)).then(
      (info) => info.isDirectory(),
      () => false,
    );
  }

  /**
   * Packs, seals and uploads the cached copy, or `source` when given, then moves the home to
   * it. `base` is the stored revision the copy was checked against (default: whatever is stored
   * now); the move fails if the home has moved past it. With `verify`, the object is downloaded
   * and checked before the home points at it.
   */
  private async upload(
    botId: string,
    options: {
      base?: string | null;
      restoreId?: string | null;
      edit?: FileEdit;
      marker?: string;
      recovery?: StoredHome;
      conflict?: boolean;
      signal?: AbortSignal;
      verify?: boolean;
      source?: string;
      checkpoint?: MountedHomeCheckpoint;
    } = {},
  ): Promise<{ revision: string }> {
    const stored = options.recovery ?? (await this.records.create(botId));
    if (!stored) throw new Error("Agent home has no computer");
    const base = options.base === undefined ? stored.revision : options.base;
    const revision = newRevision();
    const restoreId = stored.restoreId;
    if (options.restoreId !== undefined && options.restoreId !== restoreId)
      throw new HomeSaveConflictError();
    const save = {
      version: 1,
      storageId: stored.storageId,
      base,
      revision,
      restoreId,
      ...(options.checkpoint && { checkpoint: true }),
    };
    const marker = options.marker;
    // Until the retry commits, its proposal must still protect the original edit.
    const previousProposal = cacheProposal(marker);
    const editing = !!options.edit || previousProposal?.edit;
    // A recovery version does not advance the checkpoint. Keep the edit's original
    // base so a rolled-back recovery cannot publish over the winning checkpoint.
    const proposal = JSON.stringify(
      editing
        ? { ...save, edit: true, base: options.conflict ? previousProposal?.base : base }
        : save,
    );
    const edit = options.edit;
    if (edit) {
      if (base !== stored.revision) throw new HomeSaveConflictError();
      await this.stageHomeEdit(botId, edit, (install) =>
        this.records.withCacheLock(botId, async (state) => {
          const current = await state();
          if (
            current?.storageId !== stored.storageId ||
            current.storedRevision !== base ||
            current.restoreId !== restoreId
          )
            throw new HomeSaveConflictError();
          const previous = await this.localRevision(botId);
          // Another process may have detached the validated copy during staging.
          if (previous !== marker || (base && (!previous || !(await this.hasCache(botId)))))
            throw new StaleHomeCacheError();
          await this.writeRevision(botId, proposal);
          try {
            await install();
          } catch (error) {
            await this.writeRevision(botId, previous ?? "");
            throw error;
          }
        }),
      );
    }
    const expectedMarker = options.edit ? proposal : marker;
    const key = objectKey(stored.storageId, revision);
    const index = teamEntries(key);
    const digest = createHash("sha256");
    const home = options.source ?? this.pathFor(botId);
    if (!base && !options.source && !options.recovery) await mkdir(home, { recursive: true });
    if ((base || options.recovery) && !options.source && !(await this.hasCache(botId)))
      throw new StaleHomeCacheError();
    const signal = options.checkpoint?.lease.signal ?? options.signal;
    const discard = () => this.storage.delete([key]).catch(() => undefined);
    signal?.throwIfAborted();
    const { archive, object } = sealedHome(
      stored,
      revision,
      hashHomeArchive(packHome(home, this.limits, this.saveLimits, index.record), digest, signal),
      this.compress,
    );
    const started = performance.now();
    await this.storage.put(key, object.stream);
    const uploaded = performance.now();
    if (signal?.aborted) {
      await discard();
      signal.throwIfAborted();
    }
    const expected = digest.digest("hex");
    if (options.verify || this.compress) {
      try {
        if ((await this.archiveDigest(stored, revision, signal)) !== expected)
          throw new Error("Stored home does not match what was uploaded");
      } catch (error) {
        await discard();
        throw error;
      }
    }
    getLogger().info("home.storage.uploaded", {
      "home.compression": this.compress ? "zstd" : "none",
      "home.archive.bytes": archive.bytes(),
      "home.object.bytes": object.bytes(),
      "home.upload.ms": Math.round(uploaded - started),
      "home.verify.ms":
        options.verify || this.compress ? Math.round(performance.now() - uploaded) : undefined,
    });
    // Only a confirmed refusal discards the upload. An error may hide a committed update, so
    // that object is left for the sweep, which keeps whatever revision the home points at.
    const advanced = await this.records
      .advance(
        botId,
        stored.storageId,
        base,
        revision,
        options.source
          ? undefined
          : {
              restoreId,
              recoveryOf: options.conflict ? previousProposal?.revision : undefined,
              isCurrent: async (expected = expectedMarker) => {
                const current = await this.localRevision(botId);
                signal?.throwIfAborted();
                return current === expected;
              },
              writeProposal: async () =>
                options.edit ? proposal : super.writeRevision(botId, proposal, !!options.recovery),
              checkpoint: options.checkpoint,
            },
      )
      .catch(async (error: unknown) => {
        if (error instanceof LeaseLostError) {
          await discard();
          throw error;
        }
        if (options.conflict) {
          // Recovery only adds history. The winning checkpoint stays current.
          const history = await bestEffort(
            "verify recovered home version",
            this.records.versions(botId),
          );
          if (
            history?.storageId === stored.storageId &&
            history.versions.some((version) => version.revision === revision)
          )
            return true;
        } else {
          const current = await this.records.load(botId).catch(() => undefined);
          if (current?.storageId === stored.storageId && current.revision === revision) return true;
        }
        throw error;
      });
    let published = revision;
    if (!advanced) {
      await discard();
      if (options.conflict) throw new StaleHomeCacheError();
      // Another process may have recovered this edit and published the same archive.
      if (!options.edit) throw new HomeSaveConflictError();
      const winner = await this.records.load(botId);
      if (
        !winner?.revision ||
        winner.revision === base ||
        winner.storageId !== stored.storageId ||
        winner.restoreId !== restoreId ||
        (await this.archiveDigest(winner, winner.revision)) !== expected
      )
        throw new HomeSaveConflictError();
      published = winner.revision;
    }
    if (editing && !options.conflict) {
      // Remember success even after version pruning. A delayed reply must never
      // clear an edit installed by another process since this upload started.
      await bestEffort(
        "confirm cached home edit",
        this.records.withCacheLock(botId, async () => {
          if ((await this.localRevision(botId)) === proposal)
            await super.writeRevision(
              botId,
              JSON.stringify({ ...save, revision: published }),
              !!options.recovery,
            );
        }),
      );
    }
    if (advanced) {
      this.lastTeamEntries = index;
      await bestEffort("home version pruning", this.pruneVersions(botId, stored.storageId));
    }
    return { revision: published };
  }

  /** The sweep removes any object whose deletion fails here, since no version row keeps it. */
  private async pruneVersions(botId: string, storageId: string) {
    const dropped = await this.records.prune(botId, storageId, new Date());
    if (dropped.length)
      await this.storage.delete(dropped.map((revision) => objectKey(storageId, revision)));
  }

  /** Earlier versions of the home that can be restored, newest first. */
  async earlierVersions(botId: string): Promise<HomeVersion[]> {
    const listed = await this.records.versions(botId);
    if (!listed) return [];
    const present = await this.storedRevisions(listed.storageId);
    return listed.versions
      .filter((version) => version.revision !== listed.current && present.has(version.revision))
      .sort((a, b) => b.savedAt.getTime() - a.savedAt.getTime());
  }

  /**
   * Makes an earlier version current. Only a computer that is not running qualifies, and its next
   * start restores it; a cached copy here is downloaded again when next read.
   */
  async restoreVersion(botId: string, revision: string): Promise<void> {
    const listed = await this.records.versions(botId);
    if (
      !listed?.versions.some((version) => version.revision === revision) ||
      !(await this.storedRevisions(listed.storageId)).has(revision)
    )
      throw new HomeVersionNotFoundError();
    await this.records.restore(botId, listed.storageId, revision);
  }

  private async storedRevisions(storageId: string) {
    const prefix = `${HOMES_PREFIX}${storageId}/`;
    const present = new Set<string>();
    for await (const object of this.storage.list(prefix))
      present.add(object.key.slice(prefix.length));
    return present;
  }

  /** Decrypted archive bytes of one revision; any tampering fails authentication. */
  private download(
    stored: StoredHome,
    revision: string,
    signal?: AbortSignal,
  ): AsyncIterable<Uint8Array> {
    return decodeHome(
      openArtifact(
        async (keyId) => {
          if (keyId !== stored.key.id)
            throw new ContentDecryptionError("Stored home belongs to another home");
          return stored.key;
        },
        sealedId(stored.storageId, revision),
        this.storage.get(objectKey(stored.storageId, revision), signal),
      ),
      signal,
    );
  }

  /**
   * Deletes objects whose home no longer exists (its computer, bot, space or account was
   * deleted, which also deleted its key), and revisions neither current nor kept as a version
   * (a crashed save's, or one whose pruning failed to delete it). Assumes the
   * bucket prefix belongs to this deployment alone; deletes nothing when the database knows
   * none of the stored homes.
   */
  async sweep(now = Date.now(), signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    const found = new Map<string, Array<{ key: string; revision: string; lastModified: Date }>>();
    for await (const object of this.storage.list(HOMES_PREFIX, signal)) {
      signal?.throwIfAborted();
      const [storageId, revision, extra] = object.key.slice(HOMES_PREFIX.length).split("/");
      if (!storageId || !revision || extra !== undefined) continue;
      found.set(storageId, [...(found.get(storageId) ?? []), { ...object, revision }]);
    }
    signal?.throwIfAborted();
    const kept = await this.records.revisions([...found.keys()]);
    // A database that knows none of the stored homes is more likely the wrong database (or
    // one this process cannot read) than one whose every home was deleted.
    if (found.size > 0 && kept.size === 0) {
      getLogger().warn("home.storage.sweep_skipped", { "home.objects.unknown": found.size });
      return 0;
    }
    const doomed = [...found].flatMap(([storageId, objects]) =>
      objects
        .filter(
          (object) =>
            !kept.has(storageId) ||
            (!kept.get(storageId)?.has(object.revision) &&
              now - object.lastModified.getTime() > STALE_REVISION_MS),
        )
        .map((object) => object.key),
    );
    signal?.throwIfAborted();
    await this.storage.delete(doomed, signal);
    return doomed.length;
  }

  /**
   * Uploads a local home and verifies the archive before recording the new revision. Skip homes
   * already stored unless the deployment is switching from local mode, where the disk copy is
   * authoritative.
   */
  async migrateLocal(
    botId: string,
    { dryRun = false, replaceStored = false } = {},
  ): Promise<"uploaded" | "would-upload" | "stored" | "no-computer"> {
    return this.withBotWrite(botId, async () => {
      const base = (await this.records.load(botId))?.revision ?? null;
      if (base && !replaceStored) return "stored";
      if (dryRun) return "would-upload";
      if (!(await this.records.create(botId))) return "no-computer";
      await this.upload(botId, { base, verify: true, marker: await this.localRevision(botId) });
      return "uploaded";
    });
  }

  private async archiveDigest(stored: StoredHome, revision: string, signal?: AbortSignal) {
    const digest = createHash("sha256");
    await checkHomeArchive(
      hashHomeArchive(this.download(stored, revision, signal), digest, signal),
      this.limits,
    );
    return digest.digest("hex");
  }
}

export { PrismaAgentHomeRecords } from "./home-records.js";

/** Returns the deployment's `ObjectAgentHomeStore`, including when wrapped by remote disks. */
export function unwrapObjectAgentHomeStore(home: AgentHomeStore): ObjectAgentHomeStore | undefined {
  if (home instanceof ObjectAgentHomeStore) return home;
  if (
    home instanceof RemoteDiskAgentHomeStore &&
    home.migrationSource instanceof ObjectAgentHomeStore
  ) {
    return home.migrationSource;
  }
  return undefined;
}
