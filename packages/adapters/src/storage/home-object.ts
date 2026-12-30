import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import type {
  ObjectStorage,
  PortableFile,
  StreamedPortableFile,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import type { DataKey } from "@rakazo/db";
import { ContentDecryptionError, openArtifact, sealArtifact } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { newRevision } from "./home.js";
import type { ArchiveChunk, HomeArchiveLimits } from "./home-archive.js";
import {
  ByteReader,
  checkHomeArchive,
  DEFAULT_HOME_ARCHIVE_LIMITS,
  hashHomeArchive,
  packHome,
  packWorkspace,
  StoredPart,
} from "./home-archive.js";
import { compressHome, decodeHome } from "./home-blocks.js";
import type { BlockPlan, StoredParts } from "./home-incremental.js";
import {
  blockOwners,
  blocksPresent,
  checkWrittenBlocks,
  matchesBlocks,
  newRevisionId,
  planBlocks,
  readBlocks,
  writeBlocks,
} from "./home-incremental.js";
import type { AgentHomeRecords, StoredHome } from "./home-records.js";
import { createHomeKey } from "./home-records.js";
import { SaveProgress } from "./home-save-progress.js";
import {
  HomeSaveConflictError,
  HomeVersionNotFoundError,
  homeVersionDay,
} from "./home-versions.js";
import { teamFolder } from "./packed-files.js";
import { WORKSPACE_SAVE_LIMITS } from "./workspace-save-policy.js";

export type WorkspaceStream = {
  /** Receives the parts an incremental save can reuse, so the files made of them need no copying. */
  files: (stock?: StoredParts) => AsyncIterable<PortableFile | StreamedPortableFile>;
  beforePublish: () => Promise<void>;
  /** Copies everything into a fresh baseline, after an earlier part turned out unreadable. */
  fresh?: boolean;
};

export function packCheckpoint(
  source: string | WorkspaceStream,
  limits: HomeArchiveLimits,
  save: WorkspaceExportLimits | undefined,
  record: (name: string, size?: number) => void,
  stock?: StoredParts,
): AsyncIterable<ArchiveChunk> {
  return typeof source === "object"
    ? packWorkspace(source.files(stock), limits, save ?? WORKSPACE_SAVE_LIMITS, record)
    : packHome(source, limits, save, record);
}

export const HOMES_PREFIX = "homes/";

// Bot and profile deletion run back to back. Bound the index to one immutable
// archive and fall back to scanning if a team has too many entries.
export function teamEntries(key: string) {
  const inventory = { bytes: 0, files: 0, largestFileBytes: 0 };
  const entries = new Set<string>();
  const isTeamEntry = (name: string) => Boolean(name) && teamFolder(name) === name;
  return {
    key,
    inventory,
    record(name: string, size?: number) {
      if (size !== undefined) {
        inventory.files++;
        inventory.bytes += size;
        inventory.largestFileBytes = Math.max(inventory.largestFileBytes, size);
      }
      if (entries.size < 4096 && isTeamEntry(name)) entries.add(name);
    },
    contains(targets: string[]) {
      if (entries.size >= 4096 || !targets.every(isTeamEntry)) return undefined;
      return targets.some((name) => entries.has(name));
    },
  };
}

export function objectKey(storageId: string, revision: string) {
  return `${HOMES_PREFIX}${storageId}/${revision}`;
}

export async function restoreStoredVersion(
  storage: ObjectStorage,
  records: AgentHomeRecords,
  homeKey: string,
  revision: string,
) {
  const listed = await records.versions(homeKey);
  if (
    !listed?.versions.some((version) => version.revision === revision) ||
    !(await storedRevisions(storage, listed.storageId, [revision])).has(revision)
  )
    throw new HomeVersionNotFoundError();
  const owners = blockOwners(revision);
  if (owners) {
    const stored = await records.load(homeKey);
    if (
      !stored ||
      stored.storageId !== listed.storageId ||
      !(await blocksPresent(storage, stored, owners, downloadObject(storage, stored, revision)))
    )
      throw new HomeVersionNotFoundError();
  }
  await records.restore(homeKey, listed.storageId, revision);
}

export async function storedRevisions(
  storage: ObjectStorage,
  storageId: string,
  revisions: string[],
) {
  const present = new Set<string>();
  if (!revisions.length) return present;
  // Keep blocks/ out of history listings. Older, nonstandard keys still need a full prefix scan.
  const prefix =
    revisions.length === 1
      ? revisions[0]!
      : revisions.every((r) => r.startsWith("rev-"))
        ? "rev-"
        : "";
  const wanted = new Set(revisions);
  const root = objectKey(storageId, "");
  for await (const object of storage.list(root + prefix)) {
    const revision = object.key.slice(root.length);
    if (wanted.has(revision)) present.add(revision);
    if (present.size === wanted.size) break;
  }
  return present;
}

/** Bound into every sealed segment, so an object moved to another home or revision fails. */
function sealedId(storageId: string, revision: string) {
  return `home/${storageId}/${revision}`;
}

/** One portable revision for a transfer, without publishing a save on the source. */
export function exportLocalHome(
  directory: string,
  computerId: string,
  spaceKey: DataKey,
  limits: WorkspaceExportLimits,
) {
  async function* archive() {
    if (!(await lstat(directory)).isDirectory()) throw new Error("Invalid local home directory");
    yield* packHome(directory, DEFAULT_HOME_ARCHIVE_LIMITS, limits);
  }
  const { key, wrapped } = createHomeKey(computerId, spaceKey);
  const revision = newRevision();
  return {
    columns: { homeStorageId: key.id, homeStorageKey: wrapped, homeStorageRevision: revision },
    path: objectKey(key.id, revision),
    body: sealArtifact(key, sealedId(key.id, revision), archive()),
  };
}

async function* wholeArchive(source: AsyncIterable<ArchiveChunk>) {
  for await (const chunk of source) {
    if (chunk instanceof StoredPart) throw new Error("Only an incremental save can reuse parts");
    if (chunk.length) yield chunk;
  }
}

function measured<T extends ArchiveChunk>(source: AsyncIterable<T>) {
  let bytes = 0;
  async function* stream() {
    for await (const chunk of source) {
      bytes += chunk.length;
      yield chunk;
    }
  }
  return { stream: stream(), bytes: () => bytes };
}

/** Decrypted archive bytes of one revision; any tampering fails authentication. */
export function downloadHome(
  storage: Pick<ObjectStorage, "get">,
  stored: StoredHome,
  revision: string,
  signal?: AbortSignal,
) {
  return readBlocks(
    storage,
    stored,
    revision,
    downloadObject(storage, stored, revision, signal),
    signal,
  );
}

/** Reads a whole stored revision back, checking its structure. */
export async function archiveDigest(
  storage: Pick<ObjectStorage, "get">,
  stored: StoredHome,
  revision: string,
  limits: HomeArchiveLimits,
  signal?: AbortSignal,
) {
  const digest = createHash("sha256");
  const archive = downloadHome(storage, stored, revision, signal);
  await checkHomeArchive(hashHomeArchive(archive, digest, signal), limits);
  return digest.digest("hex");
}

export async function planHomeBlocks(
  storage: Pick<ObjectStorage, "get" | "put" | "list" | "delete">,
  stored: StoredHome,
  current: string | null,
  source: string | WorkspaceStream,
  signal?: AbortSignal,
) {
  const fresh = typeof source === "object" && !!source.fresh;
  const previous = fresh ? null : current;
  const own = newRevisionId();
  // Staged files stay on this host, so only a save streamed from the computer is worth resuming.
  const progress =
    typeof source === "object"
      ? await SaveProgress.open(storage, stored, own, { fresh, signal })
      : undefined;
  return planBlocks(
    storage,
    stored,
    previous,
    previous ? downloadObject(storage, stored, previous, signal) : undefined,
    { own, progress },
  );
}

export async function uploadHome(
  storage: Pick<ObjectStorage, "get" | "put">,
  stored: StoredHome,
  plan: string | BlockPlan,
  source: AsyncIterable<ArchiveChunk>,
  compress: boolean,
  signal?: AbortSignal,
) {
  const archive = measured(source);
  const revision = typeof plan === "string" ? plan : plan.revision;
  const keepProgress = async (error: unknown) => {
    if (typeof plan === "object") await plan.progress?.record();
    throw error;
  };
  const blocks =
    typeof plan === "string"
      ? undefined
      : await writeBlocks(storage, stored, plan, archive.stream, signal).catch(keepProgress);
  if (blocks?.unchanged) {
    if (typeof plan === "object") await plan.progress?.clear();
    return { archive, bytes: 0, reused: blocks.reused, unchanged: true as const };
  }
  const body = blocks?.source ?? wholeArchive(archive.stream);
  const object = measured(
    sealArtifact(
      stored.key,
      sealedId(stored.storageId, revision),
      compress ? compressHome(body) : body,
    ),
  );
  await storage
    .put(objectKey(stored.storageId, revision), object.stream, signal)
    .catch(keepProgress);
  const owners = blockOwners(revision);
  // Each day's first save is its own baseline, so it is always read back in full. A streamed save
  // already read back each part as it was written.
  const full = !owners || (owners.base === owners.own && !blocks?.verified);
  const check = async (expected: string, limits: HomeArchiveLimits) => {
    if (blocks) {
      const index = downloadObject(storage, stored, revision, signal);
      const parts = { entries: blocks.entries, written: full ? [] : blocks.written };
      await checkWrittenBlocks(storage, stored, revision, parts, index, signal);
    }
    if (!full) return;
    // Reading an incremental archive checks every part against its hash in the index.
    const digest = await archiveDigest(storage, stored, revision, limits, signal);
    if ((blocks?.digestible ?? true) && digest !== expected)
      throw new Error("Stored home does not match what was uploaded");
  };
  const written = object.bytes() + (blocks?.bytes ?? 0);
  return {
    archive,
    bytes: written,
    reused: blocks?.reused,
    unchanged: false as const,
    full,
    check,
  };
}

export function downloadObject(
  storage: Pick<ObjectStorage, "get">,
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
      storage.get(objectKey(stored.storageId, revision), signal),
    ),
    signal,
  );
}

export type ExportCounts = { bytes: number; files: number; checksum?: number };

// Hints can rule out reuse. Only an authenticated byte comparison can confirm it.
export function exportsDiffer(a: ExportCounts, b: ExportCounts) {
  return (
    a.bytes !== b.bytes ||
    a.files !== b.files ||
    (a.checksum !== undefined && b.checksum !== undefined && a.checksum !== b.checksum)
  );
}

async function matchesArchive(
  source: AsyncIterable<Buffer>,
  previous: AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
) {
  const reader = new ByteReader(previous, signal);
  let compared = 0;
  try {
    for await (const chunk of source) {
      const matches = await bestEffort("compare saved workspace", reader.matches(chunk));
      signal?.throwIfAborted();
      if (!matches) return;
      compared += chunk.length;
    }
    const complete = await bestEffort("verify saved workspace", reader.atEnd());
    signal?.throwIfAborted();
    return complete ? compared : undefined;
  } finally {
    await reader.close();
  }
}

/** Only compare a completed remote export. A mounted home can still change as we read it. */
export async function reuseCheckpoint(
  storage: Pick<ObjectStorage, "get" | "list">,
  records: AgentHomeRecords,
  homeKey: string,
  stored: StoredHome,
  revision: string,
  source: AsyncIterable<Buffer>,
  signal?: AbortSignal,
) {
  // Pruning keeps the first revision of each UTC day. Give a new day its
  // own recovery point without moving the date of an older one.
  const history = await records.versions(homeKey);
  const saved = history?.versions.find((v) => v.revision === stored.revision);
  if (!saved || homeVersionDay(saved.savedAt) !== homeVersionDay(new Date())) return false;
  const started = performance.now();
  const owners = blockOwners(revision);
  const compared = owners
    ? await bestEffort(
        "compare saved workspace blocks",
        matchesBlocks(
          storage,
          stored,
          owners,
          source,
          downloadObject(storage, stored, revision, signal),
          signal,
        ),
      )
    : await matchesArchive(source, downloadHome(storage, stored, revision, signal), signal);
  signal?.throwIfAborted();
  if (compared === undefined) return false;
  await confirmUnchanged(
    records,
    homeKey,
    stored,
    { bytes: () => compared },
    started,
    source,
    signal,
  );
  return true;
}

/** Keeps the current revision for an identical export, unless another save replaced it. */
export async function confirmUnchanged(
  records: AgentHomeRecords,
  homeKey: string,
  stored: StoredHome,
  archive: { bytes: () => number },
  started: number,
  source: AsyncIterable<Buffer> | string | WorkspaceStream,
  signal?: AbortSignal,
) {
  if (typeof source === "object" && "beforePublish" in source) await source.beforePublish();
  const current = await records.cacheState(homeKey);
  signal?.throwIfAborted();
  if (
    current?.storageId !== stored.storageId ||
    !stored.revision ||
    current.storedRevision !== stored.revision ||
    current.restoreId !== stored.restoreId
  )
    throw new HomeSaveConflictError();
  getLogger().info("home.storage.reused", {
    "home.archive.bytes": archive.bytes(),
    "home.verify.ms": Math.round(performance.now() - started),
  });
  return { revision: stored.revision };
}

export function isMissingObjectError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as {
    name?: unknown;
    code?: unknown;
    statusCode?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  return (
    candidate.name === "NoSuchKey" ||
    candidate.code === "NoSuchKey" ||
    candidate.name === "NotFound" ||
    candidate.code === "NotFound" ||
    candidate.statusCode === 404 ||
    candidate.$metadata?.httpStatusCode === 404
  );
}
