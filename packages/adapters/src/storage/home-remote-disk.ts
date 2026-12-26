import { randomUUID } from "node:crypto";
import {
  access,
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile as readFsFile,
  statfs,
  writeFile as writeFsFile,
} from "node:fs/promises";
import path from "node:path";
import type {
  AdapterContext,
  ComputerFileEntry,
  HomeExportOptions,
  PortableFile,
  RemoteDiskMount,
  RemoteDiskProvider,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import { SandboxFileTooLargeError, WorkspaceTooLargeError } from "@rakazo/adapter-kit";
import { deadlineSignal, mapConcurrent, retry } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { normalizeWorkspacePath } from "../computers/screens/computer-support.js";
import { LocalAgentHomeStore, newRevision } from "./home.js";
import {
  CACHE_DIRECTORY_SIGNATURE,
  isInsideDirectorySet,
  MAX_CACHE_DIRECTORY_TAG_BYTES,
  shouldSkipPortableWorkspaceFile,
  WORKSPACE_SAVE_LIMITS,
} from "./workspace-save-policy.js";

/** Orphaned disks older than this are swept by the worker reconciler. */
const STALE_REMOTE_DISK_MS = 24 * 60 * 60_000;
/** Only sweep stale mount tokens on stopped/suspended rows untouched for at least 5 minutes. */
const STALE_MOUNT_TOKEN_GRACE_MS = 5 * 60_000;
const HYDRATE_DISK_RESERVE_BYTES = 256 * 1024 * 1024;
const FREE_DISK_CHECK_BYTES = 16 * 1024 * 1024;
const FILE_DISK_OVERHEAD_BYTES = 4096;
const SWEEP_TIMEOUT_MS = 10 * 60_000;
const SWEEP_OP_TIMEOUT_MS = 60_000;
const SWEEP_LOOKUP_BATCH = 500;
const UPLOAD_CONCURRENCY = 8;

export interface RemoteDiskHomeRecord {
  provider: string;
  diskId: string;
  mountTokenId: string | null;
  homeRevision?: string | null;
}

/** Database persistence for a computer's remote home disk and active mount revocation token. */
export interface RemoteDiskHomeRecords {
  load(homeKey: string): Promise<RemoteDiskHomeRecord | undefined>;
  /** Attaches a newly created disk only if the computer has none yet. */
  attach(homeKey: string, provider: string, diskId: string): Promise<boolean>;
  /** Records the active mount token only if `diskId` and `expectedTokenId` still match. */
  setMountToken(
    homeKey: string,
    diskId: string,
    expectedTokenId: string | null,
    tokenId: string | null,
  ): Promise<boolean>;
  /** Clears the stored mount token only if it still matches `tokenId`. */
  clearMountToken(homeKey: string, tokenId: string): Promise<void>;
  /** Returns the subset of `diskIds` still referenced by a Computer row. */
  ownedDiskIds(diskIds: readonly string[]): Promise<Set<string>>;
  /** Lists stopped/suspended computers that still hold an unrevoked mount token past grace age. */
  staleMountTokens?(
    provider: string,
    olderThan: Date,
  ): Promise<Array<{ homeKey: string; diskId: string; tokenId: string }>>;
}

export class PrismaRemoteDiskHomeRecords implements RemoteDiskHomeRecords {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Lifecycle claims (booting, suspending) fence on `Computer.updatedAt`, so recording remote disk
   * metadata must leave `updatedAt` unchanged. Matches `PrismaAgentHomeRecords.updateKeepingClaim`.
   */
  private async updateKeepingClaim(
    reason: string,
    homeKey: string,
    where: Record<string, unknown>,
    data: Record<string, unknown>,
  ): Promise<boolean> {
    const readRow = () =>
      runAsSystem("read computer claim stamp", () =>
        this.prisma.computer.findUnique({
          where: { homeKey },
          select: { id: true, updatedAt: true },
        }),
      );
    const claimMoved = Symbol("claimMoved");
    return retry(
      async () => {
        const row = await readRow();
        if (!row) return false;
        const updated = await runAsSystem(reason, () =>
          this.prisma.computer.updateMany({
            where: { ...where, id: row.id, updatedAt: row.updatedAt },
            data: { ...data, updatedAt: row.updatedAt },
          }),
        );
        if (updated.count === 1) return true;
        const current = await readRow();
        if (!current || current.updatedAt.getTime() === row.updatedAt.getTime()) return false;
        throw claimMoved;
      },
      { attempts: 5, delayMs: 0, retryable: (error) => error === claimMoved },
    ).catch((error: unknown) => {
      if (error === claimMoved) return false;
      throw error;
    });
  }

  async load(homeKey: string): Promise<RemoteDiskHomeRecord | undefined> {
    const row = await runAsSystem("read computer remote disk record", () =>
      this.prisma.computer.findUnique({
        where: { homeKey },
        select: {
          homeDiskProvider: true,
          homeDiskId: true,
          homeDiskMountTokenId: true,
          homeRevision: true,
        },
      }),
    );
    if (!row?.homeDiskId || !row.homeDiskProvider) return undefined;
    return {
      provider: row.homeDiskProvider,
      diskId: row.homeDiskId,
      mountTokenId: row.homeDiskMountTokenId,
      homeRevision: row.homeRevision,
    };
  }

  async attach(homeKey: string, provider: string, diskId: string): Promise<boolean> {
    return this.updateKeepingClaim(
      "attach computer remote disk",
      homeKey,
      { homeDiskId: null },
      { homeDiskProvider: provider, homeDiskId: diskId },
    );
  }

  async setMountToken(
    homeKey: string,
    diskId: string,
    expectedTokenId: string | null,
    tokenId: string | null,
  ): Promise<boolean> {
    return this.updateKeepingClaim(
      "record computer remote disk mount token",
      homeKey,
      { homeDiskId: diskId, homeDiskMountTokenId: expectedTokenId },
      { homeDiskMountTokenId: tokenId },
    );
  }

  async clearMountToken(homeKey: string, tokenId: string): Promise<void> {
    await this.updateKeepingClaim(
      "clear computer remote disk mount token",
      homeKey,
      { homeDiskMountTokenId: tokenId },
      { homeDiskMountTokenId: null },
    );
  }

  async ownedDiskIds(diskIds: readonly string[]): Promise<Set<string>> {
    const owned = new Set<string>();
    for (let start = 0; start < diskIds.length; start += SWEEP_LOOKUP_BATCH) {
      const batch = diskIds.slice(start, start + SWEEP_LOOKUP_BATCH);
      const rows = await runAsSystem("find owned computer remote disks", () =>
        this.prisma.computer.findMany({
          where: { homeDiskId: { in: batch } },
          select: { homeDiskId: true },
        }),
      );
      for (const row of rows) {
        if (row.homeDiskId) owned.add(row.homeDiskId);
      }
    }
    return owned;
  }

  async staleMountTokens(
    provider: string,
    olderThan: Date,
  ): Promise<Array<{ homeKey: string; diskId: string; tokenId: string }>> {
    const rows = await runAsSystem("find stale computer remote disk mount tokens", () =>
      this.prisma.computer.findMany({
        where: {
          state: { in: ["stopped", "suspended"] },
          // A retained guest can still have unflushed writes on this mount.
          // Resume or destroy owns its token until the guest is gone.
          providerRef: null,
          updatedAt: { lt: olderThan },
          homeDiskProvider: provider,
          homeDiskId: { not: null },
          homeDiskMountTokenId: { not: null },
        },
        select: { homeKey: true, homeDiskId: true, homeDiskMountTokenId: true },
        take: SWEEP_LOOKUP_BATCH,
      }),
    );
    return rows
      .filter((row): row is { homeKey: string; homeDiskId: string; homeDiskMountTokenId: string } =>
        Boolean(row.homeDiskId && row.homeDiskMountTokenId),
      )
      .map((row) => ({
        homeKey: row.homeKey,
        diskId: row.homeDiskId,
        tokenId: row.homeDiskMountTokenId,
      }));
  }
}

/**
 * Computer homes stored on a provider-neutral remote POSIX disk (such as Archil).
 *
 * Compatible Linux sandboxes mount the disk directly at their workspace root via
 * `RemoteDiskSandbox` and skip tar export/import completely; non-FUSE sandboxes and stopped-home
 * reads use the disk's direct object API. An optional `migrationSource` hydrates a newly created
 * disk once from a prior local or object home store so existing deployments migrate seamlessly.
 */
export class RemoteDiskAgentHomeStore extends LocalAgentHomeStore {
  readonly diskProvider: RemoteDiskProvider;
  readonly migrationSource: LocalAgentHomeStore | undefined;
  private readonly providerId: string;

  constructor(
    root: string,
    disk: RemoteDiskProvider,
    private readonly records: RemoteDiskHomeRecords,
    migrationSource?: LocalAgentHomeStore,
    saveLimits?: WorkspaceExportLimits,
  ) {
    super(root, saveLimits);
    this.diskProvider = disk;
    this.migrationSource = migrationSource;
    this.providerId = disk.describe().id;
  }

  override describe() {
    return {
      id: `remote-disk:${this.providerId}`,
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { revisions: false },
    };
  }

  /** Returns the computer's remote disk record if one is attached for the active provider. */
  async loadDisk(homeKey: string): Promise<RemoteDiskHomeRecord | undefined> {
    const record = await this.records.load(homeKey);
    if (!record || record.provider !== this.providerId) return undefined;
    return record;
  }

  /**
   * Ensures a remote disk exists for `homeKey`. When migrating an existing computer that already
   * had a saved home in `migrationSource`, streams its files into the new disk once before
   * attaching it to the computer row.
   */
  async ensureDisk(homeKey: string, context: AdapterContext): Promise<string> {
    const existing = await this.loadDisk(homeKey);
    if (existing) return existing.diskId;

    const created = await this.diskProvider.createDisk({ homeKey }, context);
    try {
      if (this.migrationSource) {
        await this.hydrateFromMigrationSource(homeKey, created.diskId, context);
      }
    } catch (error) {
      await bestEffort(
        "delete unattached remote disk after failed migration",
        this.diskProvider.deleteDisk(created.diskId, backgroundContext(context)),
      );
      throw error;
    }

    // Never delete `created.diskId` if `attach` throws: Postgres may have committed before the
    // client lost the response, and `sweep()` cleans up genuinely unattached orphans later.
    const attached = await this.records.attach(homeKey, this.providerId, created.diskId);
    if (attached) return created.diskId;

    // Another caller cleanly won the create race (or the computer row was deleted): delete ours.
    await bestEffort(
      "delete duplicate remote disk after race",
      this.diskProvider.deleteDisk(created.diskId, backgroundContext(context)),
    );
    const winner = await this.loadDisk(homeKey);
    if (!winner) throw new Error("Computer does not exist to attach remote disk");
    return winner.diskId;
  }

  /**
   * Brings the host's bind-mounted home cache (`DATA_DIR/homes/<homeKey>`) into sync with the
   * remote disk for server-mounted providers like Docker, atomically replacing stale files.
   */
  async hydrate(
    homeKey: string,
    context: AdapterContext,
    options?: { mount?: "fresh" | "reconnect" },
  ): Promise<void> {
    await this.withBotWrite(homeKey, async () => {
      const hasCache = await directoryExists(this.pathFor(homeKey));
      if (options?.mount === "reconnect" && hasCache) return;
      const record = await this.loadDisk(homeKey);
      if (!record) {
        if (this.migrationSource && "hydrate" in this.migrationSource) {
          const hydrator = this.migrationSource as {
            hydrate?: (key: string, opts?: { mount?: "fresh" | "reconnect" }) => Promise<void>;
          };
          await hydrator.hydrate?.(homeKey, options);
        }
        return;
      }
      // If this host's bind-mounted directory already holds the computer's latest recorded
      // revision (e.g. Docker restart after a skipped oversized checkpoint), keep it intact.
      if (
        hasCache &&
        record.homeRevision &&
        record.homeRevision !== "empty" &&
        (await this.localRevision(homeKey)) === record.homeRevision
      ) {
        await bestEffort("refresh mounted home timestamp", this.touchRevision(homeKey));
        return;
      }
      await this.replaceHome(homeKey, async (staging) => {
        const limits = this.saveLimits ?? WORKSPACE_SAVE_LIMITS;
        const available = await availableDiskBytes(staging);
        let totalBytes = 0;
        let diskBytes = 0;
        let totalFiles = 0;
        let uncheckedBytes = 0;
        for await (const file of this.diskProvider.exportFiles(record.diskId, context)) {
          totalFiles += 1;
          if (totalFiles > limits.maxFiles) throw new WorkspaceTooLargeError("files");
          totalBytes += file.content.byteLength;
          const fileDiskBytes = file.content.byteLength + FILE_DISK_OVERHEAD_BYTES;
          diskBytes += fileDiskBytes;
          uncheckedBytes += fileDiskBytes;
          if (totalBytes > limits.maxBytes || diskBytes > available) {
            throw new WorkspaceTooLargeError("bytes");
          }
          if (uncheckedBytes >= FREE_DISK_CHECK_BYTES) {
            uncheckedBytes = 0;
            if ((await availableDiskBytes(staging)) < 0) throw new WorkspaceTooLargeError("bytes");
          }
          const target = safeRestorePath(staging, file.path);
          if (!target) continue;
          await mkdir(path.dirname(target), { recursive: true });
          await writeFsFile(target, file.content);
          if (file.executable) await chmod(target, 0o755);
        }
      });
      if (record.homeRevision && record.homeRevision !== "empty") {
        await this.writeRevision(homeKey, record.homeRevision);
      }
    });
  }

  /** Mints a fresh per-session mount credential after revoking any prior session's token. */
  async issueMount(
    homeKey: string,
    diskId: string,
    sessionId: string,
    context: AdapterContext,
  ): Promise<RemoteDiskMount> {
    const current = await this.loadDisk(homeKey);
    if (current?.mountTokenId) {
      // Fail closed if revoking the previous token fails so stale credentials are never orphaned.
      await this.diskProvider.revokeMount(current.diskId, current.mountTokenId, context);
      await this.records.clearMountToken(homeKey, current.mountTokenId);
    }
    const mount = await this.diskProvider.issueMount(diskId, { sessionId }, context);
    let recorded = false;
    try {
      // Compare-and-swap against null so concurrent starts cannot overwrite each other's active token.
      recorded = await this.records.setMountToken(homeKey, diskId, null, mount.tokenId);
    } catch (error) {
      await bestEffort(
        "revoke unrecorded remote disk mount token",
        this.diskProvider.revokeMount(diskId, mount.tokenId, backgroundContext(context)),
      );
      throw error;
    }
    if (!recorded) {
      await bestEffort(
        "revoke remote disk mount token after concurrent change",
        this.diskProvider.revokeMount(diskId, mount.tokenId, backgroundContext(context)),
      );
      throw new Error("Computer remote disk mount state changed concurrently");
    }
    return mount;
  }

  /** Revokes the computer's active mount token (or a specific `tokenId`) and clears its record. */
  async revokeActiveMountToken(
    homeKey: string,
    context: AdapterContext,
    tokenIdOverride?: string,
  ): Promise<void> {
    const record = await this.loadDisk(homeKey);
    if (!record) return;
    const tokenId = tokenIdOverride ?? record.mountTokenId;
    if (!tokenId) return;
    await this.diskProvider.revokeMount(record.diskId, tokenId, context);
    await this.records.clearMountToken(homeKey, tokenId);
  }

  /** Reads a file directly from the remote disk without waking any sandbox. */
  async readStoppedFile(
    homeKey: string,
    filePath: string,
    context: AdapterContext,
    options: { maxBytes: number },
  ): Promise<Uint8Array | undefined> {
    const record = await this.loadDisk(homeKey);
    if (!record) return undefined;
    try {
      return await this.diskProvider.readFile(record.diskId, filePath, context, options);
    } catch (error) {
      if (error instanceof SandboxFileTooLargeError) throw error;
      if (isMissingFileError(error)) return undefined;
      throw error;
    }
  }

  /** Lists a folder directly from the remote disk without waking any sandbox. */
  async listStoppedFiles(
    homeKey: string,
    dirPath: string,
    context: AdapterContext,
  ): Promise<ComputerFileEntry[] | undefined> {
    const record = await this.loadDisk(homeKey);
    if (!record) return undefined;
    return this.diskProvider.listFiles(record.diskId, dirPath, context);
  }

  override async checkout(botId: string, dest: string, context: AdapterContext): Promise<string> {
    await mkdir(dest, { recursive: true });
    for await (const file of this.exportHome(botId, context)) {
      const target = safeRestorePath(dest, file.path);
      if (!target) continue;
      await mkdir(path.dirname(target), { recursive: true });
      await writeFsFile(target, file.content);
      if (file.executable) await chmod(target, 0o755);
    }
    return "working";
  }

  /**
   * Records that this host's bind-mounted `DATA_DIR/homes/<homeKey>` directory matches `revision`
   * after a host-mounted checkpoint (Docker) succeeds, so restarts keep newer unsaved local work.
   */
  async markHostCacheRevision(homeKey: string, revision: string): Promise<void> {
    await this.withBotWrite(homeKey, async () => {
      await this.writeRevision(homeKey, revision);
    });
  }

  /**
   * In-guest mounted checkpoints advance the computer's revision without touching this host's
   * local cache marker, so a later Docker start on this host still hydrates from the remote disk.
   */
  override async revise(_botId: string): Promise<string> {
    return newRevision();
  }

  override async withRevisionWrite<T>(
    botId: string,
    publish: (revision: string, writeMarker: () => Promise<string>) => Promise<T>,
  ): Promise<T> {
    return this.withBotWrite(botId, () => {
      const revision = newRevision();
      return publish(revision, () => Promise.resolve(revision));
    });
  }

  override async commit(botId: string, src: string, context: AdapterContext): Promise<string> {
    return this.withBotWrite(botId, async () => {
      const diskId = await this.ensureDisk(botId, context);
      const stagedEntries = await collectStagedFilePaths(src, src);
      const desired = new Set(stagedEntries.map((entry) => entry.rel));

      // Stream one file from disk per worker slot instead of buffering the whole home in memory.
      // Catch per-file errors inside mapConcurrent without detaching sibling SDK uploads so every
      // already-started putObject completes before withBotWrite releases its lock.
      let firstError: unknown;
      let hasError = false;
      await mapConcurrent(stagedEntries, UPLOAD_CONCURRENCY, async (entry) => {
        if (hasError) return;
        try {
          context.signal.throwIfAborted();
          const content = await readFsFile(entry.full);
          await this.diskProvider.writeFile(
            diskId,
            { path: entry.rel, content, executable: entry.executable },
            context,
          );
        } catch (error) {
          if (!hasError) {
            hasError = true;
            firstError = error;
          }
        }
      });
      if (hasError) throw firstError;

      const existing = await this.diskProvider.listAllFilePaths(diskId, "", context);
      const desiredDirs = new Set<string>();
      for (const key of desired) {
        let slash = key.indexOf("/");
        while (slash > 0) {
          desiredDirs.add(key.slice(0, slash));
          slash = key.indexOf("/", slash + 1);
        }
      }
      const cacheDirs = new Set<string>();
      for (const key of existing) {
        if (!key.endsWith("/CACHEDIR.TAG")) continue;
        const dir = key.slice(0, key.length - "/CACHEDIR.TAG".length);
        // If the checkpoint staged files in this directory without CACHEDIR.TAG, the folder was
        // repurposed for ordinary files and the old tag must be deleted rather than kept.
        if (desiredDirs.has(dir) && !desired.has(key)) continue;
        try {
          const bytes = await this.diskProvider.readFile(diskId, key, context, {
            maxBytes: MAX_CACHE_DIRECTORY_TAG_BYTES,
          });
          if (Buffer.from(bytes).toString("utf8").startsWith(CACHE_DIRECTORY_SIGNATURE)) {
            cacheDirs.add(dir);
          }
        } catch (error) {
          if (error instanceof SandboxFileTooLargeError || isMissingFileError(error)) continue;
          throw error;
        }
      }
      const stale = existing.filter(
        (key) =>
          !desired.has(key) &&
          !shouldSkipPortableWorkspaceFile(key) &&
          !isInsideDirectorySet(key, cacheDirs),
      );
      if (stale.length) {
        await this.diskProvider.deleteFiles(diskId, stale, context);
      }

      const revision = newRevision();
      // Only update this host's local cache revision marker when committing directly from this
      // host's bind-mounted home directory (Docker), never from a remote sandbox staging export.
      if (path.resolve(src) === path.resolve(this.pathFor(botId))) {
        return this.writeRevision(botId, revision);
      }
      return revision;
    });
  }

  override async *exportHome(
    botId: string,
    context: AdapterContext,
    options: HomeExportOptions = {},
  ): AsyncGenerator<PortableFile> {
    context.signal.throwIfAborted();
    const record = await this.loadDisk(botId);
    context.signal.throwIfAborted();
    if (!record) {
      if (this.migrationSource) yield* this.migrationSource.exportHome(botId, context, options);
      return;
    }
    yield* this.diskProvider.exportFiles(record.diskId, context, options);
  }

  override async readFile(
    botId: string,
    filePath: string,
    context: AdapterContext,
    options?: { maxBytes?: number },
  ): Promise<string> {
    const record = await this.loadDisk(botId);
    if (!record) {
      if (this.migrationSource)
        return this.migrationSource.readFile(botId, filePath, context, options);
      throw missingFileError(filePath);
    }
    const bytes = await this.diskProvider.readFile(record.diskId, filePath, context, options);
    return Buffer.from(bytes).toString("utf8");
  }

  override async writeFile(
    botId: string,
    filePath: string,
    content: string,
    context: AdapterContext,
  ): Promise<void> {
    await this.withBotWrite(botId, async () => {
      const diskId = await this.ensureDisk(botId, context);
      await this.diskProvider.writeFile(
        diskId,
        { path: filePath, content: Buffer.from(content, "utf8") },
        context,
      );
    });
  }

  override async list(botId: string, dirPath: string, context: AdapterContext) {
    const record = await this.loadDisk(botId);
    if (!record) {
      if (this.migrationSource) return this.migrationSource.list(botId, dirPath, context);
      return [];
    }
    const entries = await this.diskProvider.listFiles(record.diskId, dirPath, context);
    return entries.map(({ path: entryPath, kind, size }) => ({
      path: entryPath,
      kind,
      size,
    }));
  }

  override async removeFolders(
    botId: string,
    parent: string,
    names: readonly string[],
  ): Promise<boolean> {
    return this.withBotWrite(botId, async () => {
      const context = defaultContext();
      const record = await this.loadDisk(botId);
      if (!record) {
        return this.migrationSource
          ? this.migrationSource.removeFolders(botId, parent, names)
          : false;
      }
      const keys: string[] = [];
      for (const name of names) {
        const normalized = normalizeWorkspacePath(`${parent}/${name}`);
        if (!normalized) continue;
        const found = await this.diskProvider.listAllFilePaths(record.diskId, normalized, context);
        for (const key of found) keys.push(key);
      }
      if (!keys.length) return false;
      await this.diskProvider.deleteFiles(record.diskId, keys, context);
      return true;
    });
  }

  /**
   * Evicts this host's local `DATA_DIR/homes/<homeKey>` cache only while the computer still has
   * an attached remote disk as its authoritative store. Safe to run outside a DB transaction
   * before retention clears `homeDiskId`: if the transaction aborts, the remote disk still holds
   * all files; if it commits, no stale local copy remains to resurrect on next boot.
   */
  async evictLocalCache(homeKey: string): Promise<void> {
    await this.withBotWrite(homeKey, async () => {
      if (!(await this.loadDisk(homeKey))) return;
      await this.removeCopy(homeKey);
    });
  }

  /**
   * Only removes this host's local cache copy; never deletes the remote disk before the computer's
   * database deletion commits. Once the computer row is gone, `sweep()` deletes the unowned disk.
   */
  override async remove(botId: string): Promise<void> {
    await this.migrationSource?.remove(botId);
    await super.remove(botId);
  }

  /**
   * Retries revoking any stale mount tokens left on computers without a guest after transient
   * errors, then deletes orphaned Rakazo-owned remote disks past grace age.
   */
  async sweep(now = Date.now(), signal?: AbortSignal): Promise<number> {
    const context = defaultContext(SWEEP_TIMEOUT_MS, signal);
    context.signal.throwIfAborted();
    const opContext = () => ({
      ...context,
      signal: deadlineSignal(SWEEP_OP_TIMEOUT_MS, context.signal),
    });
    if (this.records.staleMountTokens) {
      const staleTokens = await this.records.staleMountTokens(
        this.providerId,
        new Date(now - STALE_MOUNT_TOKEN_GRACE_MS),
      );
      for (const entry of staleTokens) {
        context.signal.throwIfAborted();
        await bestEffort(
          "retry revoking stale remote disk mount token",
          this.revokeActiveMountToken(entry.homeKey, opContext(), entry.tokenId),
        );
      }
    }
    context.signal.throwIfAborted();
    if (!this.diskProvider.listOwnedDiskIds) return 0;
    const candidates: string[] = [];
    for await (const entry of this.diskProvider.listOwnedDiskIds(context)) {
      context.signal.throwIfAborted();
      // Never delete a disk whose age cannot be verified or that is still within the grace window.
      if (!entry.createdAt || now - entry.createdAt.getTime() < STALE_REMOTE_DISK_MS) continue;
      candidates.push(entry.diskId);
    }
    if (!candidates.length) return 0;
    context.signal.throwIfAborted();
    const owned = await this.records.ownedDiskIds(candidates);
    let removed = 0;
    for (const diskId of candidates) {
      if (owned.has(diskId)) continue;
      context.signal.throwIfAborted();
      await this.diskProvider.deleteDisk(diskId, opContext());
      removed += 1;
    }
    return removed;
  }

  private async hydrateFromMigrationSource(
    homeKey: string,
    diskId: string,
    context: AdapterContext,
  ): Promise<void> {
    if (!this.migrationSource) return;
    // Stream directly with bounded in-flight uploads instead of buffering the entire home in RAM.
    const inFlight = new Set<Promise<void>>();
    let firstError: unknown;
    let hasError = false;
    try {
      for await (const file of this.migrationSource.exportHome(homeKey, context)) {
        if (hasError) break;
        context.signal.throwIfAborted();
        const upload = this.diskProvider
          .writeFile(diskId, file, context)
          .catch((error: unknown) => {
            if (!hasError) {
              hasError = true;
              firstError = error;
            }
          })
          .finally(() => {
            inFlight.delete(upload);
          });
        inFlight.add(upload);
        if (inFlight.size >= UPLOAD_CONCURRENCY) {
          await Promise.race(inFlight);
        }
      }
    } finally {
      await Promise.allSettled(inFlight);
    }
    if (hasError) throw firstError;
  }
}

interface StagedFileRef {
  rel: string;
  full: string;
  executable: boolean;
}

async function collectStagedFilePaths(
  root: string,
  current: string,
  collected: StagedFileRef[] = [],
): Promise<StagedFileRef[]> {
  const entries = await readdir(current, { withFileTypes: true }).catch((error: unknown) => {
    if (isMissingFileError(error)) return [];
    throw error;
  });
  for (const entry of entries) {
    const full = path.join(current, entry.name);
    const rel = path.relative(root, full).split(path.sep).join("/");
    if (!rel || shouldSkipPortableWorkspaceFile(rel)) continue;
    const info = await lstat(full);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      await collectStagedFilePaths(root, full, collected);
    } else if (info.isFile()) {
      collected.push({ rel, full, executable: (info.mode & 0o111) !== 0 });
    }
  }
  return collected;
}

/**
 * Resolves a portable POSIX relative file path inside `root`, rejecting any escape on either
 * POSIX or Windows hosts (e.g. a POSIX filename containing `\` on a Windows host).
 */
function safeRestorePath(root: string, relativePath: string): string | undefined {
  if (!relativePath || (path.sep === "\\" && relativePath.includes("\\"))) return undefined;
  const base = path.resolve(root);
  const resolved = path.resolve(base, relativePath);
  if (resolved !== base && !resolved.startsWith(`${base}${path.sep}`)) return undefined;
  return resolved === base ? undefined : resolved;
}

async function availableDiskBytes(directory: string): Promise<number> {
  const stats = await bestEffort(
    "check free disk space for remote home hydrate",
    statfs(directory),
  );
  if (!stats) return Number.POSITIVE_INFINITY;
  return Number(stats.bavail) * Number(stats.bsize) - HYDRATE_DISK_RESERVE_BYTES;
}

async function directoryExists(dir: string): Promise<boolean> {
  return access(dir).then(
    () => true,
    () => false,
  );
}

function defaultContext(timeoutMs = 60_000, parent?: AbortSignal): AdapterContext {
  const id = randomUUID();
  return {
    operationId: id,
    traceId: id,
    spaceId: "system",
    userId: "system",
    signal: deadlineSignal(timeoutMs, parent),
  };
}

function backgroundContext(context: AdapterContext): AdapterContext {
  return {
    ...context,
    signal: AbortSignal.timeout(30_000),
  };
}

function missingFileError(filePath: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`ENOENT: no such file: ${filePath}`), { code: "ENOENT" });
}

function isMissingFileError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: string }).code === "ENOENT",
  );
}
