import type { Hash } from "node:crypto";
import { createHash, randomBytes } from "node:crypto";
import type { StatsFs } from "node:fs";
import { mkdir, readdir, stat, statfs } from "node:fs/promises";
import path from "node:path";
import type {
  AdapterContext,
  AgentHomeStore,
  HomeExportOptions,
  ObjectStorage,
  PortableFile,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import { retry } from "@rakazo/core";
import type { ContentKeyRing, ContentLocation, DataKey, HeldLease, PrismaClient } from "@rakazo/db";
import {
  assertLeaseHeld,
  ContentDecryptionError,
  ciphertextKeyId,
  contentEncryptionOf,
  decryptText,
  encryptText,
  LeaseLostError,
  openArtifact,
  runAsSystem,
  sealArtifact,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { sandboxKindCapabilities } from "../computers/sandbox/sandbox-kind-capabilities.js";
import { advisoryLock } from "../locks/advisory-lock.js";
import { createObjectStorage } from "./create-object-storage.js";
import { createRemoteDiskProvider } from "./create-remote-disk.js";
import { LocalAgentHomeStore, newRevision } from "./home.js";
import type { HomeArchiveLimits } from "./home-archive.js";
import {
  checkHomeArchive,
  DEFAULT_HOME_ARCHIVE_LIMITS,
  packHome,
  unpackHome,
} from "./home-archive.js";
import type { HomeCacheOptions, HomeCacheState } from "./home-cache-lock.js";
import { canDetachHome, sameComputer, withHomeEvictionLock } from "./home-cache-lock.js";
import { PrismaRemoteDiskHomeRecords, RemoteDiskAgentHomeStore } from "./home-remote-disk.js";
import type { HomeVersion, HomeVersions } from "./home-versions.js";
import {
  cacheProposal,
  HomeSaveConflictError,
  HomeVersionNotFoundError,
  loadHomeVersions,
  pruneHomeVersions,
  recordHomeVersion,
  restoreHomeVersion,
} from "./home-versions.js";
import { workspaceSaveLimits } from "./workspace-save-policy.js";

const HOMES_PREFIX = "homes/";
/** A remote computer's cached copy nothing has read for this long is removed. */
const IDLE_CACHE_MS = 60 * 60_000;
/** An export in progress marks its copy as used this often. */
const READER_HEARTBEAT_MS = 5 * 60_000;
/** Revisions left by a crashed save are removed once they are clearly not in progress. */
const STALE_REVISION_MS = 24 * 60 * 60_000;
/** Folder removal starts over this many times when another process saves the home meanwhile. */
const REMOVE_FOLDERS_ATTEMPTS = 3;

/** Where a home's revisions are stored and the key that seals them. */
export interface StoredHome {
  /** Random, so object keys say nothing about the bot, user or space. */
  storageId: string;
  /** The current revision, or null before the first save. */
  revision: string | null;
  key: DataKey;
}

type MountedHomeCheckpoint = { lease: HeldLease; at: Date; screenGeneration: number };
type HomePublication = {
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
  private readonly readers = new Map<string, number>();

  constructor(
    root: string,
    private readonly storage: ObjectStorage,
    private readonly records: AgentHomeRecords,
    private readonly limits: HomeArchiveLimits = DEFAULT_HOME_ARCHIVE_LIMITS,
    saveLimits?: WorkspaceExportLimits,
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

  override async *exportHome(
    botId: string,
    context: AdapterContext,
    options?: HomeExportOptions,
  ): AsyncGenerator<PortableFile> {
    const done = this.startReading(botId);
    try {
      await this.hydrate(botId);
      yield* super.exportHome(botId, context, options);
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
      () => void bestEffort("refresh active home read", this.touchRevision(botId)),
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
    context: AdapterContext,
  ) {
    await this.reading(botId, async () => {
      await super.writeFile(botId, filePath, content, context);
      await this.revise(botId);
    });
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
    const stored = Boolean((await this.records.load(botId))?.revision);
    const before = await this.localRevision(botId);
    if (!(await super.removeFolders(botId, parent, names))) return false;
    await this.revise(botId).catch(async (error) => {
      // Before publication, restore stored folders so a retry can remove them again.
      // After publication, keep the live copy: the UPDATE may have committed without a
      // reply. Hydration settles it before a retry inspects the folders. A home never
      // stored keeps its only copy.
      if (stored && (await this.localRevision(botId)) === before) await this.remove(botId);
      // The computer was deleted meanwhile, and its stored home with it.
      if (!(await this.records.cacheState(botId))) return;
      throw error;
    });
    return true;
  }

  /**
   * Saves the cached copy, which a Docker computer has been changing in place. Refused when
   * the cache is missing or older than the stored revision, so a stale or empty copy never
   * replaces a newer one, even if another host saves while this one packs.
   */
  override async revise(botId: string, checkpoint?: MountedHomeCheckpoint): Promise<string> {
    return this.withBotWrite(botId, async () => {
      checkpoint?.lease.signal.throwIfAborted();
      const { stored, local } = await this.loadCacheRevision(botId, checkpoint);
      const base = stored?.revision ?? null;
      if (base && (local !== base || !(await this.hasCache(botId))))
        throw new StaleHomeCacheError();
      return (await this.upload(botId, { base, checkpoint })).revision;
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
    options: HomeCacheOptions & { idleBefore?: number } = {},
  ): Promise<boolean> {
    const { idleBefore, signal, pool } = options;
    const idle = async () => {
      if (signal?.aborted || this.readers.has(botId)) return false;
      if (idleBefore === undefined) return true;
      const used = await this.revisionUsedAt(botId);
      return used !== undefined && used <= idleBefore;
    };
    if (!(await idle())) return false;
    const before = await this.records.cacheState(botId);
    if (before && !(await canDetachHome(botId, before, options))) return false;
    const marker = await this.localRevision(botId);
    const proposal = cacheProposal(marker);
    if (
      proposal &&
      proposal.base === before?.storedRevision &&
      !(await this.wasSaved(botId, proposal))
    )
      return false;
    const detach = async (current: HomeCacheState | undefined) => {
      if (!sameComputer(before, current) || marker !== (await this.localRevision(botId))) return;
      if (!current?.storedRevision && !(await this.isDownloaded(botId))) return;
      if ((await idle()) && !signal?.aborted) return this.detachIdleCache(botId, signal);
    };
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
    const homes = await this.localHomes();
    if (!homes.length) return 0;
    const disk =
      space ?? (await bestEffort("check free space for home cache cleanup", statfs(this.root)));
    const idleMs = disk && disk.bavail < disk.blocks / 4 ? 3 * READER_HEARTBEAT_MS : IDLE_CACHE_MS;
    let evicted = 0;
    for (const botId of homes) {
      if (signal?.aborted) break;
      if (
        await bestEffort(
          "evict idle home cache",
          this.evictCache(botId, { ...options, idleBefore: now - idleMs }),
        )
      )
        evicted += 1;
    }
    return evicted;
  }

  /**
   * Brings the cached copy up to the stored revision. A home never saved to object storage
   * keeps its local copy, so homes from before object storage keep working until they are
   * migrated or next saved. A remote computer's copy of a stored home whose stored copy was
   * since deleted is removed, so the deleted files never reach a computer again.
   */
  async hydrate(botId: string, { keepLiveCache = false } = {}): Promise<void> {
    await this.withBotWrite(botId, async () => {
      // A running computer's mounted copy can be newer than any save, so it is never replaced.
      // A folder whose revision was forgotten is not that copy, even once something recreates it.
      if (keepLiveCache && (await this.localRevision(botId)) && (await this.hasCache(botId)))
        return;
      // A reader either refreshes the idle cutoff before eviction or sees the detached copy gone.
      await this.records.withCacheLock(botId, () => this.touchRevision(botId));
      const { stored, local, fromStorage } = await this.loadCacheRevision(botId);
      if (!stored?.revision) {
        if (fromStorage && !(await this.isLiveCache(botId))) await this.removeCopy(botId);
        return;
      }
      // A removed cache directory leaves its marker behind; only a present copy counts.
      if (local === stored.revision && (await this.hasCache(botId))) {
        // Copies downloaded before downloads were recorded are recognized by matching the revision.
        if (!fromStorage) await this.markDownloaded(botId);
        return;
      }
      const revision = stored.revision;
      await this.replaceHome(botId, (staging) =>
        unpackHome(this.download(stored, revision), staging, this.limits),
      );
      await this.markDownloaded(botId);
      await super.writeRevision(botId, revision);
    });
  }

  // A restore can point back to the proposal's base. Only committed saves have version rows.
  private async wasSaved(botId: string, proposal: { storageId: string; revision: string }) {
    const history = await this.records.versions(botId);
    return (
      history?.storageId === proposal.storageId &&
      history.versions.some((v) => v.revision === proposal.revision)
    );
  }

  /**
   * Cached saves retain their proposed revision and base in the marker. Unlike a plain
   * downloaded revision, this is a live copy: an unresolved or competing save must never
   * cause hydration to replace it. Keeping the proposal after success also avoids a late
   * database reply overwriting a newer save's marker in another process.
   */
  private async loadCacheRevision(botId: string, checkpoint?: MountedHomeCheckpoint) {
    // Read in this order: a newly stored revision must see the proposal published before
    // its UPDATE, even when another process saves while the database read is in flight.
    const stored = await this.records.load(botId);
    const local = await this.localRevision(botId);
    const pending = cacheProposal(local);
    if (!pending) return { stored, local, fromStorage: await this.isDownloaded(botId) };
    // A published proposal means the copy is, or was, stored.
    const fromStorage = true;
    if (!(await this.hasCache(botId))) return { stored, local: undefined, fromStorage };
    if (
      stored?.storageId !== pending.storageId ||
      (stored.revision !== pending.revision && stored.revision !== pending.base)
    ) {
      // Only a Docker computer works in the cached copy. Any other computer saves from its own
      // files, so a revision stored since the proposal supersedes this copy.
      if (!(await this.isLiveCache(botId))) return { stored, local: undefined, fromStorage };
      // An unrelated revision cannot prove whether this save committed. Replacing the
      // cache or uploading over that revision could destroy either writer's work.
      throw new HomeSaveConflictError();
    }
    if (stored.revision === pending.revision)
      return { stored, local: pending.revision, fromStorage };
    if (await this.wasSaved(botId, pending)) return { stored, local: undefined, fromStorage };
    // Still at the base: save the latest local bytes with the usual compare-and-swap.
    // Never republish the old upload: it may have been swept during the outage.
    const { revision } = await this.upload(botId, { base: stored.revision, checkpoint });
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
      verify?: boolean;
      source?: string;
      checkpoint?: MountedHomeCheckpoint;
    } = {},
  ): Promise<{ revision: string }> {
    const stored = await this.records.create(botId);
    if (!stored) throw new Error("Agent home has no computer");
    const base = options.base === undefined ? stored.revision : options.base;
    const revision = newRevision();
    const key = objectKey(stored.storageId, revision);
    const digest = createHash("sha256");
    const home = options.source ?? this.pathFor(botId);
    await mkdir(home, { recursive: true });
    const signal = options.checkpoint?.lease.signal;
    const discard = () => this.storage.delete([key]).catch(() => undefined);
    signal?.throwIfAborted();
    await this.storage.put(
      key,
      sealArtifact(
        stored.key,
        sealedId(stored.storageId, revision),
        tap(packHome(home, this.limits, this.saveLimits), digest, signal),
      ),
    );
    if (signal?.aborted) {
      await discard();
      signal.throwIfAborted();
    }
    if (options.verify)
      await this.verify(stored, revision, digest.digest("hex")).catch(async (error) => {
        await discard();
        throw error;
      });
    const proposal = JSON.stringify({ version: 1, storageId: stored.storageId, base, revision });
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
              writeProposal: () => super.writeRevision(botId, proposal),
              checkpoint: options.checkpoint,
            },
      )
      .catch(async (error: unknown) => {
        if (error instanceof LeaseLostError) {
          await discard();
          throw error;
        }
        const current = await this.records.load(botId).catch(() => undefined);
        if (current?.storageId === stored.storageId && current.revision === revision) return true;
        throw error;
      });
    if (!advanced) {
      await discard();
      throw new HomeSaveConflictError();
    }
    await bestEffort("home version pruning", this.pruneVersions(botId, stored.storageId));
    return { revision };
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
  private download(stored: StoredHome, revision: string): AsyncIterable<Uint8Array> {
    return openArtifact(
      async (keyId) => {
        if (keyId !== stored.key.id)
          throw new ContentDecryptionError("Stored home belongs to another home");
        return stored.key;
      },
      sealedId(stored.storageId, revision),
      this.storage.get(objectKey(stored.storageId, revision)),
    );
  }

  /**
   * Deletes objects whose home no longer exists (its computer, bot, space or account was
   * deleted, which also deleted its key), and revisions neither current nor kept as a version
   * (a crashed save's, or one whose pruning failed to delete it). Assumes the
   * bucket prefix belongs to this deployment alone; deletes nothing when the database knows
   * none of the stored homes.
   */
  async sweep(now = Date.now()): Promise<number> {
    const found = new Map<string, Array<{ key: string; revision: string; lastModified: Date }>>();
    for await (const object of this.storage.list(HOMES_PREFIX)) {
      const [storageId, revision, extra] = object.key.slice(HOMES_PREFIX.length).split("/");
      if (!storageId || !revision || extra !== undefined) continue;
      found.set(storageId, [...(found.get(storageId) ?? []), { ...object, revision }]);
    }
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
    await this.storage.delete(doomed);
    return doomed.length;
  }

  /** Home keys with a directory in the local cache, for migration. */
  async localHomes(): Promise<string[]> {
    const entries = await readdir(path.join(this.root, "homes"), { withFileTypes: true }).catch(
      () => [],
    );
    return entries
      .filter(
        (entry) =>
          entry.isDirectory() && !entry.name.startsWith(".") && !entry.name.endsWith(".previous"),
      )
      .map((entry) => entry.name)
      .sort();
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
      await this.upload(botId, { base, verify: true });
      return "uploaded";
    });
  }

  private async verify(stored: StoredHome, revision: string, expected: string) {
    const digest = createHash("sha256");
    await checkHomeArchive(tap(this.download(stored, revision), digest), this.limits);
    if (digest.digest("hex") !== expected)
      throw new Error("Stored home does not match what was uploaded");
  }
}

/** Data keys live on the home's computer row, wrapped by the space's content key. */
export class PrismaAgentHomeRecords implements AgentHomeRecords {
  constructor(
    private readonly prisma: Pick<
      PrismaClient,
      "computer" | "computerHomeVersion" | "$transaction"
    >,
    private readonly ring: Pick<ContentKeyRing, "current" | "byId">,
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
  ) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const row = await this.row(homeKey);
      if (!row) return undefined;
      const updated = await runAsSystem(reason, () =>
        this.prisma.$transaction(async (tx) => {
          if (lease) {
            lease.signal.throwIfAborted();
            await assertLeaseHeld(tx, lease);
          }
          const { count } = await tx.computer.updateMany({
            where: { ...where, id: row.id, updatedAt: row.updatedAt },
            data: { ...data, updatedAt: row.updatedAt },
          });
          if (count === 1) await alsoWrite?.(tx, row);
          return count === 1;
        }),
      );
      if (updated) return row;
      const current = await this.row(homeKey);
      if (!current || current.updatedAt.getTime() === row.updatedAt.getTime()) return undefined;
    }
    return undefined;
  }

  async load(homeKey: string): Promise<StoredHome | undefined> {
    const row = await this.row(homeKey);
    if (!row?.homeStorageId || !row.homeStorageKey) return undefined;
    return {
      storageId: row.homeStorageId,
      revision: row.homeStorageRevision,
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
      const storageId = randomBytes(16).toString("hex");
      const wrapped = encryptText(
        await this.ring.current(row.spaceId),
        keyLocation(row.id, storageId),
        randomBytes(32).toString("base64"),
      );
      // Two first saves can race; the loser uses the winner's key.
      await this.updateKeepingClaim(
        "create an agent home's storage key",
        homeKey,
        { homeStorageId: null },
        { homeStorageId: storageId, homeStorageKey: wrapped, homeStorageRevision: null },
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
  ) {
    const checkpoint = publication?.checkpoint;
    const row = await this.updateKeepingClaim(
      "record an agent home's saved revision",
      homeKey,
      {
        homeStorageId: storageId,
        homeStorageRevision: from,
        ...(checkpoint && { state: "running", screenGeneration: checkpoint.screenGeneration }),
      },
      {
        homeStorageRevision: to,
        ...(checkpoint && { homeRevision: to, homeRevisionAt: checkpoint.at }),
      },
      async (tx, before) => {
        await recordHomeVersion(tx, before, storageId, from, to);
        checkpoint?.lease.signal.throwIfAborted();
        // The successful CAS holds the row lock until commit. A losing save never touches
        // the marker, and a lost commit reply still leaves a recoverable proposal.
        await publication?.writeProposal();
      },
      checkpoint?.lease,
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

  async withCacheLock<T>(
    homeKey: string,
    work: (state: () => Promise<HomeCacheState | undefined>) => Promise<T>,
  ) {
    return runAsSystem("coordinate home cache readers and eviction", () =>
      this.prisma.$transaction(async (tx) => {
        await advisoryLock(tx, "home-cache", homeKey);
        return work(() => this.cacheState(homeKey, tx));
      }),
    );
  }

  async cacheState(homeKey: string, db: Pick<PrismaClient, "computer"> = this.prisma) {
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
        },
      }),
    );
    return row
      ? {
          id: row.id,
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

  async revisions(storageIds: readonly string[]) {
    const kept = new Map<string, Set<string>>();
    for (let start = 0; start < storageIds.length; start += 1000) {
      const batch = storageIds.slice(start, start + 1000);
      const rows = await runAsSystem("find which stored agent homes still exist", () =>
        this.prisma.computer.findMany({
          where: { homeStorageId: { in: batch } },
          select: {
            homeStorageId: true,
            homeStorageRevision: true,
            homeVersions: {
              where: { storageId: { in: batch } },
              select: { storageId: true, revision: true },
            },
          },
        }),
      );
      for (const row of rows) {
        if (!row.homeStorageId) continue;
        const revisions = new Set(row.homeStorageRevision ? [row.homeStorageRevision] : []);
        for (const version of row.homeVersions)
          if (version.storageId === row.homeStorageId) revisions.add(version.revision);
        kept.set(row.homeStorageId, revisions);
      }
    }
    return kept;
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

/**
 * Where homes live: `HOME_STORAGE=local` keeps them under `DATA_DIR` even when object storage is
 * configured for files; `object` (the default) stores them in object storage when it is set.
 */
export function homeStorageMode(env: NodeJS.ProcessEnv = process.env): "local" | "object" {
  const mode = env.HOME_STORAGE?.trim().toLowerCase() || "object";
  if (mode !== "local" && mode !== "object")
    throw new Error('HOME_STORAGE must be "local" or "object"');
  return mode;
}

/**
 * The home store for this deployment: remote POSIX disk when `REMOTE_DISK_PROVIDER` is configured
 * (and `HOME_STORAGE` is not `local`), object storage when `OBJECT_STORAGE_BUCKET` is set and
 * `HOME_STORAGE` is not `local`, otherwise homes stay on local disk under `DATA_DIR`.
 */
export function createAgentHomeStore(
  dataDir: string,
  prisma: PrismaClient,
  env: NodeJS.ProcessEnv = process.env,
  /** Read once at startup; defaults to the environment's `WORKSPACE_SAVE_MAX_GB`. */
  saveLimits: WorkspaceExportLimits = workspaceSaveLimits(env),
): LocalAgentHomeStore {
  const localOnly = homeStorageMode(env) === "local";
  const storage = localOnly ? undefined : createObjectStorage(env);
  let base: LocalAgentHomeStore;
  if (!storage) {
    base = new LocalAgentHomeStore(dataDir, saveLimits);
  } else {
    const ring = contentEncryptionOf(prisma)?.ring;
    if (!ring) throw new Error("Storing homes in object storage needs content encryption keys");
    base = new ObjectAgentHomeStore(
      dataDir,
      storage,
      new PrismaAgentHomeRecords(prisma, ring),
      DEFAULT_HOME_ARCHIVE_LIMITS,
      saveLimits,
    );
  }
  const remoteDisk = localOnly ? undefined : createRemoteDiskProvider(env);
  if (!remoteDisk) return base;
  return new RemoteDiskAgentHomeStore(
    dataDir,
    remoteDisk,
    new PrismaRemoteDiskHomeRecords(prisma),
    base,
    saveLimits,
  );
}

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

function objectKey(storageId: string, revision: string) {
  return `${HOMES_PREFIX}${storageId}/${revision}`;
}

/** Bound into every sealed segment, so an object moved to another home or revision fails. */
function sealedId(storageId: string, revision: string) {
  return `home/${storageId}/${revision}`;
}

function keyLocation(computerId: string, storageId: string): ContentLocation {
  return { table: "computers", column: "homeStorageKey", rowId: computerId, owner: storageId };
}

async function* tap<T extends Uint8Array>(
  source: AsyncIterable<T>,
  hash: Hash,
  signal?: AbortSignal,
): AsyncGenerator<T> {
  for await (const chunk of source) {
    signal?.throwIfAborted();
    hash.update(chunk);
    yield chunk;
  }
}
