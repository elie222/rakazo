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
import type { HomeArchiveLimits } from "./home-archive.js";
import {
  ByteReader,
  DEFAULT_HOME_ARCHIVE_LIMITS,
  packHome,
  packWorkspace,
} from "./home-archive.js";
import { compressHome, decodeHome } from "./home-blocks.js";
import type { BlockPlan } from "./home-incremental.js";
import {
  blockOwners,
  blocksPresent,
  planBlocks,
  readBlocks,
  writeBlocks,
} from "./home-incremental.js";
import type { AgentHomeRecords, StoredHome } from "./home-records.js";
import { createHomeKey } from "./home-records.js";
import {
  HomeSaveConflictError,
  HomeVersionNotFoundError,
  homeVersionDay,
} from "./home-versions.js";
import { WORKSPACE_SAVE_LIMITS } from "./workspace-save-policy.js";

export type WorkspaceStream = {
  files: AsyncIterable<PortableFile | StreamedPortableFile>;
  beforePublish: () => Promise<void>;
};

export function packCheckpoint(
  source: string | WorkspaceStream,
  limits: HomeArchiveLimits,
  save: WorkspaceExportLimits | undefined,
  record: (name: string, size?: number) => void,
) {
  return typeof source === "object"
    ? packWorkspace(source.files, limits, save ?? WORKSPACE_SAVE_LIMITS, record)
    : packHome(source, limits, save, record);
}

export function largeBlockRevision(stored: StoredHome) {
  const { revision, inventory } = stored;
  if (!revision || !blockOwners(revision)) return;
  // Earlier versions may have no current inventory. Never assume they fit on disk.
  if (inventory?.revision === revision && inventory.bytes <= WORKSPACE_SAVE_LIMITS.maxBytes) return;
  return revision;
}

export const HOMES_PREFIX = "homes/";

// Bot and profile deletion run back to back. Bound the index to one immutable
// archive and fall back to scanning if a team has too many entries.
export function teamEntries(key: string) {
  const inventory = { bytes: 0, files: 0, largestFileBytes: 0 };
  const entries = new Set<string>();
  const isTeamEntry = (name: string) => /^(bots|\.browser-profiles)\/[^/]+$/.test(name);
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

function measured(source: AsyncIterable<Buffer>) {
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
  storage: Pick<ObjectStorage, "get" | "put">,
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

export function planHomeBlocks(
  storage: Pick<ObjectStorage, "get" | "put">,
  stored: StoredHome,
  previous: string | null,
  signal?: AbortSignal,
) {
  return planBlocks(
    previous,
    previous ? downloadObject(storage, stored, previous, signal) : undefined,
  );
}

export async function uploadHome(
  storage: Pick<ObjectStorage, "get" | "put">,
  stored: StoredHome,
  plan: string | BlockPlan,
  source: AsyncIterable<Buffer>,
  compress: boolean,
  signal?: AbortSignal,
) {
  const archive = measured(source);
  const revision = typeof plan === "string" ? plan : plan.revision;
  const blocks =
    typeof plan === "string"
      ? undefined
      : await writeBlocks(storage, stored, plan, archive.stream, signal);
  const body = blocks?.source ?? archive.stream;
  const object = measured(
    sealArtifact(
      stored.key,
      sealedId(stored.storageId, revision),
      compress ? compressHome(body) : body,
    ),
  );
  await storage.put(objectKey(stored.storageId, revision), object.stream, signal);
  return { archive, bytes: object.bytes() + (blocks?.bytes ?? 0), reused: blocks?.reused };
}

function downloadObject(
  storage: Pick<ObjectStorage, "get" | "put">,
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

/** Only compare a completed remote export. A mounted home can still change as we read it. */
export async function reuseCheckpoint(
  records: AgentHomeRecords,
  homeKey: string,
  stored: StoredHome,
  source: AsyncIterable<Buffer>,
  previous: AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
) {
  // Pruning keeps the first revision of each UTC day. Give a new day its
  // own recovery point without moving the date of an older one.
  const history = await records.versions(homeKey);
  const saved = history?.versions.find((v) => v.revision === stored.revision);
  if (!saved || homeVersionDay(saved.savedAt) !== homeVersionDay(new Date())) return false;
  const reader = new ByteReader(previous, signal);
  const started = performance.now();
  let compared = 0;
  try {
    for await (const chunk of source) {
      const matches = await bestEffort("compare saved workspace", reader.matches(chunk));
      signal?.throwIfAborted();
      if (!matches) return false;
      compared += chunk.length;
    }
    const complete = await bestEffort("verify saved workspace", reader.atEnd());
    signal?.throwIfAborted();
    if (!complete) return false;
  } finally {
    await reader.close();
  }
  const current = await records.cacheState(homeKey);
  signal?.throwIfAborted();
  if (
    current?.storageId !== stored.storageId ||
    current.storedRevision !== stored.revision ||
    current.restoreId !== stored.restoreId
  )
    throw new HomeSaveConflictError();
  getLogger().info("home.storage.reused", {
    "home.archive.bytes": compared,
    "home.verify.ms": Math.round(performance.now() - started),
  });
  return true;
}
